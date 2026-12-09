import { t } from './i18n';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, cp, lstat, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Actor, Branch, Commit, CommitSigningSettings, CodexThreadHistory, CodexThreadSummary, ConversationArchive, FileChange, FileDiff, FileMetadata, FilePreview, PullRequest, Repository, Step, StepHistoryBoundary, StepUndoRequest } from '../shared/types';
import { runCommand } from './process';
import { isValidBranchName } from '../shared/branch-name';
import { parseCommitMessageEnvelope } from '../shared/commit-message';
import { readCommitSigning, withCommitSigningTransaction, writeCommitSigning } from './commit-signing';
import { createPullRequest as createGitHubPullRequest, listPullRequests } from './github';

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const execFileAsync = promisify(execFile);
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
type State = { version: 1; repositoryPath: string; branch: string; head: string; baselineTree: string; lastTree: string; steps: Step[]; archived?: ConversationArchive };
type ChangedPath = FileChange & { previousPath?: string };
export type TreeFileEntry = { path: string; mode: string; type: string; object: string };
export type TreeFileChangeIdentity = { path: string; before: TreeFileEntry | null; after: TreeFileEntry | null };
type PendingCommit = { oldHead: string; newHead: string; state: State; indexHash: string };
type PendingPull = { version: 1; before: State; after: State };
type PendingStepUndo = { version: 1; before: State; after: State; action: StepUndoRequest['action']; stepId: string };
export interface CarrySnapshot { baseTree: string; tree: string; sourceBranch: string }
export interface BranchSnapshot { head: string; baselineTree: string; tree: string; steps: Step[] }
export type GitTarget = { remote: string; branch: string };
export interface StepSummaryExpectation { workspacePath: string; conversationId?: string; beforeTree: string; afterTree: string; title: string; summary?: string }
export interface StepHeadChange { workspacePath: string; branch: string; previousHead: string; currentHead: string; stepCount: number; conversationIds: string[] }
export class StepHistoryChangedError extends Error {
  constructor(readonly change: StepHeadChange, readonly service: RepositoryService) { super(t('repo.headChanged')); }
}
export class RepositoryBranchChangedError extends Error {
  constructor(readonly expectedBranch: string, readonly actualBranch: string) { super(t('repo.branchChanged', { expected: expectedBranch, actual: actualBranch })); }
}

/** Owns one selected worktree, its private snapshots, and serialized mutations. */
export class RepositoryService {
  private path = '';
  private state!: State;
  private stateFile = '';
  private directory = '';
  private queue: Promise<unknown> = Promise.resolve();
  private conversationId?: string;
  private pendingActions = 0;
  private publishedSnapshot?: { repository: Repository; capturedAt: string };

  constructor(
    private readonly dataDirectory: string,
    private readonly expectedBranch?: string,
    private readonly resolveTarget?: (operation: 'pull' | 'push') => Promise<GitTarget>,
    private readonly storageDirectory?: string,
    private readonly captureHistoryBoundary?: () => Promise<StepHistoryBoundary | undefined>
  ) {}
  get currentPath(): string { return this.path; }
  get archived(): ConversationArchive | undefined { return this.state?.archived; }
  assertWritable(): void { if (this.archived) throw new Error(t('repo.archivedReadOnly')); }
  /** Returns the last complete observation without joining the Git operation queue. */
  readSnapshot(): { repository: Repository | null; capturedAt: string | null; pending: boolean } {
    const snapshot = this.publishedSnapshot;
    return {
      repository: snapshot ? structuredClone(snapshot.repository) : null,
      capturedAt: snapshot?.capturedAt ?? null,
      pending: this.pendingActions > 0,
    };
  }
  getCommitSigning(): Promise<CommitSigningSettings> { return this.serial(() => withCommitSigningTransaction(args => this.git(args), () => readCommitSigning(args => this.git(args)))); }
  setCommitSigning(settings: CommitSigningSettings): Promise<CommitSigningSettings> { return this.write(() => withCommitSigningTransaction(args => this.git(args), () => writeCommitSigning(args => this.git(args), settings))); }
  headTree(): Promise<string> { return this.serial(async () => this.treeForHead(this.archived ? this.state.head : await this.head())); }
  turnSource(): Promise<{ beforeTree: string; afterTree: string }> { return this.serial(async () => { await this.synchronize(); return { beforeTree: this.state.lastTree, afterTree: await this.snapshot() }; }); }
  /** Resolves normal external commits and rejects an obsolete timeline before a Git operation begins. */
  assertCurrentHead(): Promise<void> { return this.serial(async () => { await this.synchronize(); await this.assertHead(); }); }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    ++this.pendingActions;
    const result = this.queue.then(action).finally(() => { --this.pendingActions; });
    this.queue = result.catch(() => undefined);
    return result;
  }

  private write<T>(action: () => Promise<T>): Promise<T> {
    return this.serial(() => { this.assertWritable(); return action(); });
  }

  private async git(args: string[], options: { input?: string | Buffer; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number } = {}): Promise<string> {
    if (!this.path) throw new Error(t('repo.openFirst'));
    return runCommand('git', ['-c', 'core.quotePath=false', ...args], { cwd: this.path, ...options, env: { GIT_TERMINAL_PROMPT: '0', ...options.env } });
  }

  private async optionalGit(args: string[]): Promise<string> {
    try { return (await this.git(args)).trim(); } catch { return ''; }
  }

  private async head(): Promise<string> { return this.optionalGit(['rev-parse', '--verify', 'HEAD']); }
  private async target(operation: 'pull' | 'push'): Promise<GitTarget> {
    if (this.resolveTarget) return this.resolveTarget(operation);
    const local = await this.git(['symbolic-ref', '--quiet', '--short', 'HEAD']).then(value => value.trim());
    let remote = await this.optionalGit(['config', '--get', `branch.${local}.remote`]) || 'origin';
    const merge = await this.optionalGit(['config', '--get', `branch.${local}.merge`]);
    let branch = merge.startsWith('refs/heads/') ? merge.slice(11) : local;
    if (operation === 'push') {
      const pushRemote = await this.optionalGit(['config', '--get', `branch.${local}.pushRemote`]) || await this.optionalGit(['config', '--get', 'remote.pushDefault']);
      const mode = await this.optionalGit(['config', '--get', 'push.default']);
      if ((pushRemote && pushRemote !== remote) || mode === 'current') branch = local;
      if (pushRemote) remote = pushRemote;
    }
    return { remote, branch };
  }
  private async upstream(target: GitTarget): Promise<string> {
    return this.optionalGit(['rev-parse', '--verify', '--symbolic-full-name', `refs/remotes/${target.remote}/${target.branch}`]);
  }
  private async branch(): Promise<string> { return await this.optionalGit(['symbolic-ref', '--short', 'HEAD']) || `detached:${(await this.head()).slice(0, 12)}`; }
  private async treeForHead(head: string): Promise<string> {
    return head ? (await this.git(['rev-parse', `${head}^{tree}`])).trim() : (await this.git(['hash-object', '-w', '-t', 'tree', '--stdin'], { input: '' })).trim();
  }

  private async atomicJson(path: string, data: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, JSON.stringify(data, null, 2), { mode: 0o600 }); await rename(temporary, path); }
    finally { await rm(temporary, { force: true }); }
  }
  private async persist(): Promise<void> { await this.atomicJson(this.stateFile, this.state); }

  private async currentHistoryBoundary(): Promise<Pick<Step, 'historyBoundary'>> {
    const historyBoundary = await this.captureHistoryBoundary?.();
    return historyBoundary === undefined ? {} : { historyBoundary: structuredClone(historyBoundary) };
  }

  private copyHistoryBoundary(step?: Step): Pick<Step, 'historyBoundary'> {
    return step?.historyBoundary === undefined ? {} : { historyBoundary: structuredClone(step.historyBoundary) };
  }

  private async withIndex<T>(tree: string, action: (env: NodeJS.ProcessEnv, indexPath: string) => Promise<T>): Promise<T> {
    const indexPath = join(this.directory, `index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: indexPath };
    try { await this.git(['read-tree', tree], { env }); return await action(env, indexPath); }
    finally { await rm(indexPath, { force: true }); await rm(`${indexPath}.lock`, { force: true }); }
  }

  private async snapshot(): Promise<string> {
    if (this.archived) return this.state.lastTree;
    const tree = await this.treeForHead(await this.head());
    return this.withIndex(tree, async env => {
      await this.git(['add', '--all', '--', '.'], { env, timeout: 120_000 });
      return (await this.git(['write-tree'], { env })).trim();
    });
  }

  private async pin(tree: string, name: string): Promise<void> {
    await this.git(['update-ref', `refs/agent-git/${hash(this.path).slice(0, 16)}/${name}`, tree]);
  }

  private async loadState(): Promise<void> {
    const actualBranch = await this.branch();
    const branch = this.expectedBranch ?? actualBranch;
    const head = await this.head();
    this.stateFile = join(this.directory, `${hash(branch).slice(0, 20)}.json`);
    try {
      const parsed = JSON.parse(await readFile(this.stateFile, 'utf8')) as State;
      if (parsed.version !== 1 || parsed.repositoryPath !== this.path || parsed.branch !== branch || !Array.isArray(parsed.steps)) throw new Error(t('repo.invalidStepData'));
      this.state = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (branch !== actualBranch) throw new RepositoryBranchChangedError(branch, actualBranch);
      const tree = await this.treeForHead(head);
      this.state = { version: 1, repositoryPath: this.path, branch, head, baselineTree: tree, lastTree: tree, steps: [] };
      await this.pin(tree, `baseline-${hash(branch).slice(0, 16)}`);
      await this.persist();
    }
    if (this.archived) return;
    if (branch !== actualBranch) throw new RepositoryBranchChangedError(branch, actualBranch);
    await this.recoverCommit();
    await this.recoverPull();
    await this.recoverStepUndo();
    await this.synchronizeHead();
    const grouped = new Set(this.state.steps.filter(step => step.kind === 'commit').map(step => step.commitSha));
    const missing = [...new Set(this.state.steps.filter(step => step.commitSha && step.kind !== 'commit').map(step => step.commitSha!))].filter(sha => !grouped.has(sha));
    for (const sha of missing) {
      const children = this.state.steps.filter(step => step.commitSha === sha && step.kind !== 'commit');
      const [title, date] = (await this.git(['show', '-s', '--format=%s%n%cI', sha])).trim().split('\n');
      const afterTree = await this.treeForHead(sha), beforeTree = children[0].beforeTree;
      this.state.steps.splice(this.state.steps.findIndex(step => step.id === children.at(-1)!.id) + 1, 0, { id: `commit:${sha}`, kind: 'commit', title, actor: 'human', source: 'manual', createdAt: date, beforeTree, afterTree, baseHead: children[0].baseHead, files: await this.changedFiles(beforeTree, afterTree), conversationId: children[0].conversationId, commitSha: sha, childStepIds: children.map(step => step.id), ...this.copyHistoryBoundary(children.at(-1)) });
    }
    if (missing.length) await this.persist();
  }

  private async synchronizeHead(): Promise<void> {
    const head = await this.head();
    if (head === this.state.head) return;
    const oldHead = this.state.head;
    if (oldHead && head) {
      const descendant = await this.git(['merge-base', '--is-ancestor', oldHead, head]).then(() => true, () => false);
      // Rewritten history requires archiving the original timeline, even when every Step was committed.
      if (!descendant) return;
      const commits = (await this.git(['rev-list', '--first-parent', '--reverse', `${oldHead}..${head}`])).trim().split('\n').filter(Boolean);
      const prior = structuredClone(this.state);
      try {
        for (const sha of commits) {
          const afterTree = await this.treeForHead(sha), beforeTree = await this.treeForHead(this.state.head);
          const pending = this.state.steps.filter(step => !step.commitSha);
          const matched = pending.findIndex(step => step.afterTree === afterTree);
          const childIds = (matched >= 0 ? pending.slice(0, matched + 1) : pending).map(step => step.id), chosen = new Set(childIds);
          const [title, date] = (await this.git(['show', '-s', '--format=%s%n%cI', sha])).trim().split('\n');
          const commit: Step = { id: `commit:${sha}`, kind: 'commit', title, actor: 'human', source: 'external', createdAt: date, beforeTree, afterTree, baseHead: this.state.head, files: await this.changedFiles(beforeTree, afterTree), conversationId: this.conversationId ?? pending[0]?.conversationId ?? this.state.steps.at(-1)?.conversationId, commitSha: sha, childStepIds: childIds, ...(childIds.length ? this.copyHistoryBoundary(pending.find(step => step.id === childIds.at(-1))) : await this.currentHistoryBoundary()) };
          const steps = this.state.steps.map(step => chosen.has(step.id) ? { ...step, commitSha: sha } : !step.commitSha ? { ...step, baseHead: sha } : step);
          const insertion = childIds.length ? steps.findIndex(step => step.id === childIds.at(-1)) + 1 : steps.length;
          steps.splice(insertion, 0, commit);
          if (matched < 0 && pending.length && this.state.lastTree !== afterTree) {
            const remainderFiles = await this.changedFiles(afterTree, this.state.lastTree);
            if (remainderFiles.length) steps.push({ id: randomUUID(), title: t('repo.step.externalChanges'), actor: 'human', source: 'external', createdAt: new Date().toISOString(), beforeTree: afterTree, afterTree: this.state.lastTree, baseHead: sha, files: remainderFiles, conversationId: commit.conversationId, ...await this.currentHistoryBoundary() });
          }
          this.state = { ...this.state, steps, head: sha, baselineTree: afterTree, lastTree: pending.length > childIds.length || (matched < 0 && pending.length) ? this.state.lastTree : afterTree };
        }
        await this.persist(); return;
      } catch (error) { this.state = prior; throw error; }
    }
    if (this.state.steps.some(step => !step.commitSha)) return;
    const tree = await this.treeForHead(head);
    this.state.head = head; this.state.baselineTree = tree; this.state.lastTree = tree;
    await this.pin(tree, `baseline-${hash(this.state.branch).slice(0, 16)}`);
    await this.persist();
  }

  private async synchronize(): Promise<void> {
    if (!this.path) throw new Error(t('repo.openFirst'));
    if (this.archived) return;
    const branch = await this.branch();
    if (this.expectedBranch && branch !== this.expectedBranch) throw new RepositoryBranchChangedError(this.expectedBranch, branch);
    if (branch !== this.state.branch) await this.loadState();
    else { await this.recoverCommit(); await this.recoverPull(); await this.recoverStepUndo(); await this.synchronizeHead(); }
  }

  private async assertHead(): Promise<void> {
    this.assertWritable();
    const branch = await this.branch(), head = await this.head();
    if (branch !== this.state.branch) throw new RepositoryBranchChangedError(this.state.branch, branch);
    if (head !== this.state.head) throw new StepHistoryChangedError({ workspacePath: this.path, branch, previousHead: this.state.head, currentHead: head, stepCount: this.state.steps.length, conversationIds: [...new Set(this.state.steps.flatMap(step => step.conversationId ? [step.conversationId] : []))] }, this);
  }

  /** Freezes the recorded timeline only after confirmation for this exact HEAD change. */
  archiveHeadChange(expected: StepHeadChange): Promise<Repository> {
    return this.serial(async () => {
      if (!this.path) {
        this.path = await realpath(expected.workspacePath);
        this.directory = this.storageDirectory ?? join(resolve(this.dataDirectory), hash(this.path));
        await this.loadState();
      } else await this.synchronize();
      if (this.archived) return this.refreshInternal();
      const branch = await this.branch(), head = await this.head();
      if (this.path !== expected.workspacePath || branch !== expected.branch || this.state.branch !== branch || this.state.head !== expected.previousHead || head !== expected.currentHead || head === this.state.head) throw new Error(t('repo.archiveChanged'));
      const prior = this.state;
      // Pin both ends independently so old Steps remain readable after Git maintenance.
      const archiveRef = `archive/${hash(prior.branch).slice(0, 20)}`;
      if (prior.head) await this.pin(prior.head, `${archiveRef}/head`);
      await this.pin(prior.baselineTree, `${archiveRef}/baseline`); await this.pin(prior.lastTree, `${archiveRef}/last`);
      for (const step of prior.steps) {
        await this.pin(step.beforeTree, `archive/${hash(step.id)}/before`);
        await this.pin(step.afterTree, `archive/${hash(step.id)}/after`);
      }
      if (await this.head() !== head || await this.branch() !== branch) throw new Error(t('repo.archiveChanged'));
      this.state = { ...prior, archived: { reason: 'head-changed', archivedAt: new Date().toISOString(), previousHead: prior.head, currentHead: head } };
      try { await this.persist(); } catch (error) { this.state = prior; throw error; }
      return this.refreshInternal();
    });
  }

  open(path: string): Promise<Repository> {
    return this.serial(async () => {
      const selected = await realpath(path);
      const root = (await runCommand('git', ['rev-parse', '--show-toplevel'], { cwd: selected })).trim();
      if (!root) throw new Error(t('repo.worktreeRequired'));
      const canonical = await realpath(root);
      const prior = { path: this.path, directory: this.directory, state: this.state, stateFile: this.stateFile, conversationId: this.conversationId, publishedSnapshot: this.publishedSnapshot };
      this.path = canonical;
      if (prior.path !== canonical) { this.conversationId = undefined; this.publishedSnapshot = undefined; }
      this.directory = this.storageDirectory ?? join(resolve(this.dataDirectory), hash(canonical));
      if (this.directory === canonical || this.directory.startsWith(`${canonical}${sep}`)) {
        Object.assign(this, prior); throw new Error(t('repo.storageOutside'));
      }
      try {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        if (this.storageDirectory) {
          const legacy = join(resolve(this.dataDirectory), hash(canonical));
          try { await stat(join(this.directory, `${hash(await this.branch()).slice(0, 20)}.json`)); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await cp(legacy, this.directory, { recursive: true, force: false }).catch(cause => { if (cause.code !== 'ENOENT') throw cause; }); }
        }
        await this.loadState();
        if (!this.archived) await this.checkpointInternal(t('repo.step.existingChanges'), 'human', 'completed', 'external');
        return await this.refreshInternal();
      } catch (error) { Object.assign(this, prior); throw error; }
    });
  }

  refresh(): Promise<Repository> { return this.serial(() => this.refreshInternal()); }

  exportBranch(): Promise<BranchSnapshot> {
    return this.serial(async () => {
      await this.synchronize(); await this.assertHead();
      await this.checkpointInternal(t('repo.step.externalChanges'), 'human', 'completed', 'external');
      return structuredClone({ head: this.state.head, baselineTree: this.state.baselineTree, tree: this.state.lastTree, steps: this.state.steps });
    });
  }

  importBranch(snapshot: BranchSnapshot): Promise<Repository> {
    return this.write(async () => {
      await this.assertClean();
      if (snapshot.head !== this.state.head || this.state.steps.length) throw new Error(t('repo.invalidStepData'));
      const ids = new Map(snapshot.steps.map(step => [step.id, step.kind === 'commit' ? step.id : randomUUID()]));
      const targetHistory = await this.currentHistoryBoundary();
      const steps = structuredClone(snapshot.steps).map(step => {
        // Branch carry preserves the code timeline, but the target has its own discussion.
        delete step.historyBoundary;
        return { ...step, id: ids.get(step.id)!, conversationId: this.conversationId, ...structuredClone(targetHistory),
          ...(step.childStepIds ? { childStepIds: step.childStepIds.map(id => ids.get(id)!) } : {}) };
      });
      await this.pin(snapshot.baselineTree, `baseline-${hash(this.state.branch).slice(0, 16)}`);
      await this.pin(snapshot.tree, 'branch-snapshot');
      for (const step of steps) {
        const refId = hash(step.id);
        await this.pin(step.beforeTree, `step-bases/${refId}`); await this.pin(step.afterTree, `steps/${refId}`);
        if (step.carry) {
          await this.pin(step.carry.baseTree, `carry-bases/${refId}`); await this.pin(step.carry.tree, `carry-snapshots/${refId}`);
        }
        if (step.pull) await this.pin(step.pull.head, `pull-parents/${refId}`);
      }
      const beforeTree = await this.treeForHead(this.state.head);
      await this.assertClean();
      await this.withIndex(beforeTree, async env => {
        await this.git(['update-index', '--refresh'], { env });
        await this.git(['read-tree', '-m', '-u', beforeTree, snapshot.tree], { env });
      });
      const prior = this.state;
      this.state = { ...prior, baselineTree: snapshot.baselineTree, lastTree: snapshot.tree, steps };
      try { await this.persist(); } catch (error) { this.state = prior; throw error; }
      return this.refreshInternal();
    });
  }

  exportCarry(): Promise<CarrySnapshot> {
    return this.serial(async () => {
      await this.synchronize(); await this.assertHead();
      const baseTree = await this.treeForHead(this.state.head), tree = await this.snapshot();
      const id = randomUUID();
      await this.pin(baseTree, `carry-bases/${id}`); await this.pin(tree, `carry-snapshots/${id}`);
      return { baseTree, tree, sourceBranch: this.state.branch };
    });
  }

  importCarry(carry: CarrySnapshot): Promise<Repository> {
    return this.write(async () => {
      await this.assertClean();
      if (!carry || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(carry.baseTree) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(carry.tree) || typeof carry.sourceBranch !== 'string') throw new Error(t('repo.invalidStepData'));
      const beforeTree = await this.treeForHead(this.state.head);
      for (const tree of [carry.baseTree, carry.tree]) {
        if ((await this.git(['cat-file', '-t', tree])).trim() !== 'tree') throw new Error(t('repo.invalidStepData'));
      }
      if (carry.baseTree === carry.tree) return this.refreshInternal();
      // These objects only supply an explicit merge base; no branch or HEAD moves.
      const identity = { GIT_AUTHOR_NAME: 'Agent Git', GIT_AUTHOR_EMAIL: 'agent-git@localhost', GIT_COMMITTER_NAME: 'Agent Git', GIT_COMMITTER_EMAIL: 'agent-git@localhost' };
      const base = (await this.git(['-c', 'commit.gpgsign=false', 'commit-tree', carry.baseTree], { input: 'Temporary carry merge base\n', env: identity })).trim();
      const target = (await this.git(['-c', 'commit.gpgsign=false', 'commit-tree', beforeTree, '-p', base], { input: 'Temporary carry target\n', env: identity })).trim();
      const source = (await this.git(['-c', 'commit.gpgsign=false', 'commit-tree', carry.tree, '-p', base], { input: 'Temporary carried changes\n', env: identity })).trim();
      // --stdin returns a structured merge status and preserves real command failures.
      const fields = (await this.git(['merge-tree', '--write-tree', '--stdin', '--name-only', '--no-messages'], { input: `${target} ${source}\n` })).split('\0');
      const [status, afterTree] = fields;
      if (!['0', '1'].includes(status) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(afterTree)) throw new Error(t('repo.invalidStepData'));
      const conflict = status === '0';
      const conflictPaths: string[] = [];
      if (conflict) for (const path of fields.slice(2)) { if (!path) break; conflictPaths.push(path); }
      const files = await this.changedFiles(beforeTree, afterTree);
      // Binary and modify/delete conflicts may keep the target bytes unchanged.
      for (const path of conflictPaths) if (!files.some(file => file.path === path)) files.push({ path, status: 'U', additions: 0, deletions: 0 });
      const id = randomUUID();
      await this.pin(beforeTree, `step-bases/${id}`); await this.pin(afterTree, `steps/${id}`);
      await this.assertClean();
      await this.withIndex(beforeTree, async env => {
        await this.git(['update-index', '--refresh'], { env });
        await this.git(['read-tree', '-m', '-u', beforeTree, afterTree], { env });
      });
      const prior = this.state;
      const step: Step = { id, title: t('repo.step.carriedChanges', { branch: carry.sourceBranch }), actor: 'human', source: 'manual', conversationId: this.conversationId, createdAt: new Date().toISOString(), beforeTree, afterTree, baseHead: prior.head, files, outcome: conflict ? 'failed' : 'completed', ...await this.currentHistoryBoundary(), ...(conflict ? { conflict: true, conflictFiles: conflictPaths, carry: { ...carry } } : {}) };
      this.state = { ...prior, lastTree: afterTree, steps: [...prior.steps, step] };
      try { await this.persist(); } catch (error) { this.state = prior; throw error; }
      return this.refreshInternal();
    });
  }

  setConversation(id: string, previousId?: string): Promise<Repository> {
    return this.serial(async () => {
      await this.synchronize();
      if (!id || id.length > 256 || id.includes('\0')) throw new Error(t('harness.invalidThreadHistory'));
      if (this.archived) { this.conversationId = id; return this.refreshInternal(); }
      const prior = this.state;
      const steps = prior.steps.map(step => !step.conversationId || (previousId && step.conversationId === previousId) ? { ...step, conversationId: id } : step);
      this.state = { ...prior, steps };
      try { await this.persist(); } catch (error) { this.state = prior; throw error; }
      this.conversationId = id;
      return this.refreshInternal();
    });
  }

  captureExternalChanges(): Promise<Repository> {
    return this.serial(async () => {
      if (this.archived) return this.refreshInternal();
      await this.synchronize(); await this.assertHead();
      const tree = await this.snapshot(); if (tree === this.state.lastTree) return this.refreshInternal();
      const latest = this.state.steps.at(-1);
      if (latest?.source === 'external' && !latest.commitSha && latest.conversationId === this.conversationId) {
        const files = await this.changedFiles(latest.beforeTree, tree);
        const prior = this.state, steps = prior.steps.slice(0, -1);
        if (files.length) {
          await this.pin(tree, `steps/${latest.id}`);
          const updated = { ...latest, afterTree: tree, files };
          delete updated.historyBoundary;
          Object.assign(updated, await this.currentHistoryBoundary());
          steps.push(updated);
        }
        this.state = { ...prior, lastTree: tree, steps };
        try { await this.persist(); } catch (error) { this.state = prior; throw error; }
        return this.refreshInternal();
      }
      await this.checkpointInternal(t('repo.step.externalChanges'), 'human', 'completed', 'external');
      return this.refreshInternal();
    });
  }

  draftConversations(cwd: string): Promise<CodexThreadSummary[]> {
    return this.serial(async () => {
      if (cwd !== this.path) throw new Error(t('harness.threadOutsideWorkspace'));
      await this.synchronize();
      const groups = new Map<string, Step[]>();
      for (const step of this.state.steps) if (step.conversationId?.startsWith('draft:')) {
        const group = groups.get(step.conversationId) ?? []; group.push(step); groups.set(step.conversationId, group);
      }
      return [...groups].map(([id, steps]) => ({ id, title: steps[0].title, preview: steps[0].files.map(file => file.path).join(', '), cwd, createdAt: steps[0].createdAt, updatedAt: steps.at(-1)!.createdAt, source: 'local' }));
    });
  }

  async readDraftConversation(cwd: string, id: string): Promise<CodexThreadHistory> {
    const thread = (await this.draftConversations(cwd)).find(thread => thread.id === id);
    if (!thread) throw new Error(t('harness.invalidThreadHistory'));
    return { thread, messages: [], notifications: [] };
  }

  private async changedFiles(before: string, after: string): Promise<ChangedPath[]> {
    if (before === after) return [];
    const names = (await this.git(['diff', '--name-status', '-z', '--find-renames', before, after, '--'])).split('\0');
    const stats = (await this.git(['diff', '--numstat', '-z', '--find-renames', before, after, '--'])).split('\0');
    const counts = new Map<string, { additions: number; deletions: number }>();
    for (let i = 0; i < stats.length && stats[i]; i++) {
      const record = stats[i]; const first = record.indexOf('\t'); const second = record.indexOf('\t', first + 1);
      const additions = Number(record.slice(0, first)); const deletions = Number(record.slice(first + 1, second));
      let path = record.slice(second + 1);
      if (!path) { i++; path = stats[++i]; }
      counts.set(path, { additions: Number.isFinite(additions) ? additions : 0, deletions: Number.isFinite(deletions) ? deletions : 0 });
    }
    const result: ChangedPath[] = [];
    for (let i = 0; i < names.length && names[i]; i++) {
      const status = names[i]; const old = names[++i]; const path = status.startsWith('R') || status.startsWith('C') ? names[++i] : old;
      result.push({ path, status: status[0], ...counts.get(path) ?? { additions: 0, deletions: 0 }, ...(path !== old ? { previousPath: old } : {}) });
    }
    return result;
  }

  /**
   * Remote commits already brought in by uncommitted Pull Steps. Pulling with local Steps records a
   * snapshot merge instead of moving HEAD, so "behind" must count from HEAD plus these, not HEAD alone.
   */
  private pendingPullHeads(): string[] {
    return this.state.steps.filter(step => step.pull && !step.commitSha).map(step => step.pull!.head).filter(head => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head));
  }

  /** Commits in `target` that neither HEAD nor a pending Pull Step contains. */
  private async behindCount(target: string): Promise<number> {
    const pending = this.pendingPullHeads();
    const output = await this.optionalGit(['rev-list', '--count', target, '--not', 'HEAD', ...pending]);
    return Number(output.trim()) || 0;
  }

  private async remoteStatus(): Promise<Pick<Repository, 'remote' | 'upstream' | 'ahead' | 'behind' | 'gitAvailability'>> {
    const [push, pull] = await Promise.all([
      this.target('push').catch(() => undefined),
      this.target('pull').catch(() => undefined)
    ]);
    const [pushUrl, pullUrl, pushRef, pullRef, head] = await Promise.all([
      push ? this.optionalGit(['remote', 'get-url', '--push', push.remote]) : '',
      pull ? this.optionalGit(['remote', 'get-url', pull.remote]) : '',
      push ? this.upstream(push) : '',
      pull ? this.upstream(pull) : '',
      this.head()
    ]);
    const canPush = !!pushUrl && !!head, canPull = !!pullUrl && !!pullRef;
    const remotes = await this.optionalGit(['remote']);
    const [ahead, behind] = await Promise.all([
      canPush && push ? this.optionalGit(pushRef ? ['rev-list', '--count', `${pushRef}..HEAD`] : ['rev-list', '--count', 'HEAD', '--not', `--remotes=${push.remote}`]) : '',
      canPull && head ? this.behindCount(pullRef).then(String) : ''
    ]);
    return { remote: pushUrl || pullUrl || undefined, upstream: canPull ? pullRef : undefined, ahead: Number(ahead) || 0, behind: Number(behind) || 0, gitAvailability: { fetch: !!remotes, pull: canPull, push: canPush } };
  }

  private async refreshInternal(): Promise<Repository> {
    await this.synchronize();
    const head = this.archived ? this.state.head : await this.head();
    const currentTree = await this.snapshot();
    const mergeBase = head ? (await this.optionalGit(['rev-parse', '--verify', '--quiet', 'refs/heads/main']) ? 'main' : 'HEAD') : '';
    const [files, names, branchOutput, mergedOutput, log, remoteStatus] = await Promise.all([
      this.changedFiles(await this.treeForHead(head), currentTree),
      this.git(['ls-tree', '-r', '--name-only', '-z', currentTree]),
      this.git(['for-each-ref', '--format=%(refname:short)%00%(HEAD)%00%(refname)%00%(upstream:short)', 'refs/heads', 'refs/remotes']),
      mergeBase ? this.git(['for-each-ref', '--format=%(refname:short)', '--merged', mergeBase, 'refs/heads']) : Promise.resolve(''),
      head ? this.git(['log', '-30', '--format=%H%x00%h%x00%s%x00%an%x00%aI%x00%P', head]) : Promise.resolve(''),
      this.archived ? Promise.resolve({ ahead: 0, behind: 0, gitAvailability: { fetch: false, pull: false, push: false } }) : this.remoteStatus()
    ]);
    const merged = new Set(mergedOutput.trim().split('\n').filter(Boolean));
    const branches: Branch[] = branchOutput.trim().split('\n').filter(Boolean).map(line => {
      const [name, mark, full, tracking] = line.split('\0');
      const remote = full.startsWith('refs/remotes/');
      return { name, ref: full, current: mark === '*', remote, ...(!remote && tracking ? { upstream: tracking } : {}), ...(remote ? {} : { merged: merged.has(name) }) };
    }).filter(branch => !branch.name.endsWith('/HEAD'));
    const commits: Commit[] = log.trim().split('\n').filter(Boolean).map(line => {
      const [sha, shortSha, subject, author, date, parents] = line.split('\0'); return { sha, shortSha, subject, author, date, parents: parents ? parents.split(' ') : [] };
    });
    const repository: Repository = { path: this.path, name: basename(this.path), branch: this.archived ? this.state.branch : await this.branch(), head, ...remoteStatus, files, filePaths: names.split('\0').filter(Boolean), branches, commits, steps: structuredClone(this.state.steps), ...(this.archived ? { archived: structuredClone(this.archived) } : {}) };
    this.publishedSnapshot = { repository: structuredClone(repository), capturedAt: new Date().toISOString() };
    return repository;
  }

  private async safePath(path: string, writing = false): Promise<string> {
    if (!this.path) throw new Error(t('repo.openFirst'));
    if (!path || isAbsolute(path) || path.includes('\0') || path.includes('\\') || path.split('/').some(part => part === '..' || part.toLowerCase() === '.git')) throw new Error(t('repo.pathBoundary'));
    const full = resolve(this.path, path);
    if (!relative(this.path, full) || relative(this.path, full).startsWith(`..${sep}`)) throw new Error(t('repo.invalidRepositoryPath'));
    const parts = relative(this.path, full).split(sep); let current = this.path;
    for (let index = 0; index < parts.length; index++) {
      current = join(current, parts[index]);
      try {
        const entry = await lstat(current);
        if (entry.isSymbolicLink()) {
          const target = await realpath(current);
          if (!(target === this.path || target.startsWith(`${this.path}${sep}`))) throw new Error(t('repo.symlinkOutside'));
          if (writing) throw new Error(t('repo.symlinkWrite'));
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (!writing) throw error;
      }
    }
    return full;
  }

  private decodeText(buffer: Buffer): string {
    if (buffer.includes(0)) throw new Error(t('repo.binaryFile'));
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
    catch { throw new Error(t('repo.invalidUtf8')); }
  }

  private async archivedFileObject(path: string): Promise<string> {
    if (!path || isAbsolute(path) || path.includes('\0') || path.split('/').some(part => part === '..' || part.toLowerCase() === '.git')) throw new Error(t('repo.invalidPath'));
    return (await this.git(['rev-parse', '--verify', `${this.state.lastTree}:${path}`])).trim();
  }

  private async fileMetadata(path: string): Promise<FileMetadata> {
    if (this.archived) {
      const object = await this.archivedFileObject(path);
      const type = (await this.git(['cat-file', '-t', object])).trim();
      return { path, type: type === 'blob' ? 'file' : type === 'tree' ? 'directory' : 'other', ...(type === 'blob' ? { size: Number((await this.git(['cat-file', '-s', object])).trim()) } : {}) };
    }
    const full = await this.safePath(path), info = await stat(full);
    return { path: full, type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other', ...(info.isFile() ? { size: info.size } : {}), modifiedAt: info.mtime.toISOString() };
  }

  private async fileBytes(path: string): Promise<Buffer> {
    if (this.archived) {
      const object = await this.archivedFileObject(path);
      if ((await this.git(['cat-file', '-t', object])).trim() !== 'blob') throw new Error(t('repo.regularFileRequired'));
      if (Number((await this.git(['cat-file', '-s', object])).trim()) > MAX_FILE_BYTES) throw new Error(t('repo.readSizeLimit'));
      return (await execFileAsync('git', ['cat-file', 'blob', object], { cwd: this.path, encoding: 'buffer', maxBuffer: MAX_FILE_BYTES, timeout: 30_000 })).stdout;
    }
    const full = await this.safePath(path); const info = await stat(full);
    if (!info.isFile()) throw new Error(t('repo.regularFileRequired'));
    if (info.size > MAX_FILE_BYTES) throw new Error(t('repo.editorSizeLimit'));
    const data = await readFile(full); if (data.length > MAX_FILE_BYTES) throw new Error(t('repo.readSizeLimit'));
    return data;
  }

  readFile(path: string): Promise<string> {
    return this.serial(async () => this.decodeText(await this.fileBytes(path)));
  }

  filePathForReveal(path: string): Promise<string> {
    return this.serial(async () => {
      if (this.archived) throw new Error(t('repo.archivedReadOnly'));
      if (typeof path !== 'string') throw new Error(t('repo.invalidPath'));
      return this.safePath(path);
    });
  }

  readFilePreview(path: string): Promise<FilePreview> {
    return this.serial(async () => {
      const metadata = await this.fileMetadata(path);
      if (metadata.type !== 'file') return { kind: 'metadata', metadata, reason: 'not-file' };
      if (metadata.size !== undefined && metadata.size > MAX_FILE_BYTES) return { kind: 'metadata', metadata, reason: 'too-large' };
      const data = await this.fileBytes(path);
      try { return { kind: 'text', content: this.decodeText(data) }; }
      catch { /* Non-text files may still support image previews. */ }
      const prefix = data.subarray(0, 12);
      let mime: string | undefined;
      if (prefix.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) mime = 'image/png';
      else if (prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) mime = 'image/jpeg';
      else if (['GIF87a', 'GIF89a'].includes(prefix.subarray(0, 6).toString('ascii'))) mime = 'image/gif';
      else if (prefix.subarray(0, 4).toString('ascii') === 'RIFF' && prefix.subarray(8, 12).toString('ascii') === 'WEBP') mime = 'image/webp';
      else if (prefix[0] === 0x42 && prefix[1] === 0x4d) mime = 'image/bmp';
      else if (prefix.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0]))) mime = 'image/x-icon';
      if (mime) return { kind: 'image', dataUrl: `data:${mime};base64,${data.toString('base64')}`, metadata };
      return { kind: 'binary', metadata };
    });
  }

  private async currentFileBytes(path: string): Promise<Buffer | null> {
    try {
      const info = await lstat(path);
      if (!info.isFile()) throw new Error(t('repo.regularFileRequired'));
      if (info.size > MAX_FILE_BYTES) throw new Error(t('repo.overwriteSizeLimit'));
      const bytes = await readFile(path);
      if (bytes.length > MAX_FILE_BYTES) throw new Error(t('repo.readSizeLimit'));
      return bytes;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  saveFile(path: string, content: string, expectedContent?: string | null): Promise<Repository> {
    return this.write(async () => {
      await this.synchronize(); await this.assertHead();
      const bytes = Buffer.from(content, 'utf8');
      if (bytes.length > MAX_FILE_BYTES) throw new Error(t('repo.editorSizeLimit'));
      const full = await this.safePath(path, true);
      const originalBytes = await this.currentFileBytes(full);
      if (expectedContent !== undefined && (expectedContent === null ? originalBytes !== null : originalBytes === null || !originalBytes.equals(Buffer.from(expectedContent, 'utf8')))) {
        throw new Error(t('repo.staleEditor'));
      }
      if ((await this.git(['ls-files', '--error-unmatch', '--', path]).catch(() => '')).trim() === '') {
        const ignored = await this.optionalGit(['check-ignore', '--', path]);
        if (ignored) throw new Error(t('repo.ignoredFile'));
      }
      await this.checkpointInternal(t('repo.step.externalChanges'), 'human', 'completed', 'external');
      let mode = 0o644;
      try { const info = await lstat(full); if (!info.isFile()) throw new Error(t('repo.regularFileRequired')); if (info.size > MAX_FILE_BYTES) throw new Error(t('repo.overwriteSizeLimit')); mode = info.mode & 0o777; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await mkdir(dirname(full), { recursive: true });
      const temporary = join(dirname(full), `.agent-git-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, bytes, { mode }); await chmod(temporary, mode); await this.safePath(path, true);
        const currentBytes = await this.currentFileBytes(full);
        if (originalBytes === null ? currentBytes !== null : currentBytes === null || !originalBytes.equals(currentBytes)) {
          throw new Error(t('repo.saveConflict'));
        }
        await rename(temporary, full);
      }
      finally { await rm(temporary, { force: true }); }
      await this.checkpointInternal(t('repo.step.edit', { path }), 'human', 'completed', 'editor');
      return this.refreshInternal();
    });
  }

  checkpoint(title = t('repo.step.savedChanges'), actor: Actor = 'human', outcome: Step['outcome'] = 'completed', source: Step['source'] = actor === 'human' ? 'manual' : 'agent', turnContext?: Step['turnContext']): Promise<Repository> {
    return this.write(async () => { await this.synchronize(); await this.checkpointInternal(title, actor, outcome, source, turnContext); return this.refreshInternal(); });
  }

  renameStep(id: string, title: string, allowAgent = false): Promise<Repository> {
    return this.write(async () => {
      await this.synchronize();
      const step = this.state.steps.find(item => item.id === id);
      if (!step) throw new Error(t('repo.stepsMissing'));
      if (step.actor !== 'human' && !allowAgent) throw new Error(t('repo.stepTitleAgentOwned'));
      const nextTitle = title.trim();
      if (!nextTitle || nextTitle.length > 240 || /[\r\n]/.test(nextTitle)) throw new Error(t('repo.invalidStepTitle'));
      const prior = this.state;
      this.state = { ...prior, steps: prior.steps.map(item => item.id === id ? { ...item, title: nextTitle } : item) };
      try { await this.persist(); } catch (error) { this.state = prior; throw error; }
      return this.refreshInternal();
    });
  }

  /** Undo one recorded delta without moving HEAD or writing to the user's index. */
  undoStep(request: StepUndoRequest): Promise<Repository> {
    return this.write(async () => {
      if (!request || !['revert', 'discard'].includes(request.action) || typeof request.stepId !== 'string') throw new Error(t('repo.invalidStepUndo'));
      await this.synchronize(); await this.assertHead();
      const step = this.selectSteps([request.stepId])[0];
      if (step.beforeTree !== request.beforeTree || step.afterTree !== request.afterTree) throw new Error(t('repo.stepUndoChanged'));
      const discard = request.action === 'discard';
      if (discard && (step.actor !== 'human' || step.source === 'agent' || step.commitSha || step.kind === 'commit')) throw new Error(t('repo.stepDiscardUnavailable'));
      if (!discard && this.state.steps.some(item => item.conflict && !item.commitSha)) throw new Error(t('repo.stepUndoConflictPending'));
      // Capture external edits separately so undo never absorbs or silently removes them.
      await this.checkpointInternal(t('repo.step.externalChanges'), 'human', 'completed', 'external');
      const prior = this.state, beforeTree = prior.lastTree, operationId = randomUUID();
      let afterTree: string, steps: Step[];
      if (discard) {
        const index = prior.steps.findIndex(item => item.id === step.id);
        const later = prior.steps.slice(index + 1);
        if (later.some(item => item.commitSha || item.conflict || item.pull || item.conversationId !== step.conversationId)) throw new Error(t('repo.stepUndoDependency'));
        afterTree = step.beforeTree;
        steps = prior.steps.slice(0, index);
        // Replay each later delta onto the preceding surviving tree to preserve prefix commits.
        for (const item of later) {
          const nextTree = await this.applyStepDelta(item.beforeTree, item.afterTree, afterTree);
          const files = await this.changedFiles(afterTree, nextTree);
          const updated = { ...item, beforeTree: afterTree, afterTree: nextTree, files };
          delete updated.summary;
          steps.push(updated);
          afterTree = nextTree;
        }
      } else {
        afterTree = await this.applyStepDelta(step.afterTree, step.beforeTree, beforeTree);
        if (afterTree === beforeTree) throw new Error(t('repo.stepUndoNoChanges'));
        const undo: Step = { id: operationId, title: t('repo.step.revert', { title: step.title }), actor: 'human', source: 'manual', conversationId: this.conversationId, createdAt: new Date().toISOString(), beforeTree, afterTree, baseHead: prior.head, files: await this.changedFiles(beforeTree, afterTree), outcome: 'completed', ...await this.currentHistoryBoundary() };
        steps = [...prior.steps, undo];
      }
      // Keep the original Step refs intact; pin replacement snapshots under this operation.
      await this.pin(beforeTree, `undo/${operationId}/before`);
      await this.pin(afterTree, `undo/${operationId}/after`);
      for (const item of steps.filter(item => !prior.steps.includes(item))) {
        await this.pin(item.beforeTree, `undo/${operationId}/${item.id}/before`);
        await this.pin(item.afterTree, `undo/${operationId}/${item.id}/after`);
      }
      const next: State = { ...prior, lastTree: afterTree, steps };
      const journal = `${this.stateFile}.undo-pending`;
      // Persist both histories before touching files, including when discard has no net file change.
      await this.atomicJson(journal, { version: 1, before: prior, after: next, action: request.action, stepId: step.id } satisfies PendingStepUndo);
      await this.withIndex(beforeTree, async env => {
        await this.git(['update-index', '--refresh'], { env });
        await this.assertHead();
        if (await this.snapshot() !== beforeTree) throw new Error(t('repo.workspaceChanged'));
        await this.git(['read-tree', '-m', '-u', beforeTree, afterTree], { env });
      });
      this.state = next;
      try { await this.persist(); } catch (error) { this.state = prior; throw error; }
      await rm(journal, { force: true });
      return this.refreshInternal();
    });
  }

  private async applyStepDelta(before: string, after: string, onto: string): Promise<string> {
    if (before === after) return onto;
    const patch = await this.git(['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames', before, after, '--']);
    return this.withIndex(onto, async env => {
      try { await this.git(['apply', '--cached', '--3way', '--whitespace=nowarn', '-'], { env, input: patch }); }
      catch { throw new Error(t('repo.stepUndoDependency')); }
      return (await this.git(['write-tree'], { env })).trim();
    });
  }

  private async recoverStepUndo(): Promise<void> {
    const journal = `${this.stateFile}.undo-pending`;
    let pending: PendingStepUndo;
    try { pending = JSON.parse(await readFile(journal, 'utf8')) as PendingStepUndo; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const before = pending?.before, after = pending?.after;
    if (pending?.version !== 1 || !['revert', 'discard'].includes(pending.action) || !before || !after || before.repositoryPath !== this.path || after.repositoryPath !== this.path || before.branch !== this.state.branch || after.branch !== before.branch || before.head !== after.head || !Array.isArray(before.steps) || !Array.isArray(after.steps) || !before.steps.some(step => step.id === pending.stepId)) throw new Error(t('repo.invalidStepUndo'));
    if (await this.head() !== before.head || await this.branch() !== before.branch) throw new Error(t('repo.recoveryHeadChanged'));
    const actual = JSON.stringify(this.state);
    if (actual !== JSON.stringify(before) && actual !== JSON.stringify(after)) throw new Error(t('repo.stepUndoRecovery', { journal }));
    const tree = await this.snapshot();
    if (tree === after.lastTree) {
      const prior = this.state;
      this.state = after;
      try { await this.persist(); } catch (error) { this.state = prior; throw error; }
      await rm(journal, { force: true }); return;
    }
    if (tree === before.lastTree && actual === JSON.stringify(before)) { await rm(journal, { force: true }); return; }
    throw new Error(t('repo.stepUndoRecovery', { journal }));
  }

  setStepSummary(id: string, title: string, summary: string, expected: StepSummaryExpectation): Promise<Repository> {
    return this.write(async () => {
      await this.synchronize();
      const step = this.selectSteps([id])[0];
      if (this.path !== expected.workspacePath || step.conversationId !== expected.conversationId || step.beforeTree !== expected.beforeTree || step.afterTree !== expected.afterTree || step.title !== expected.title || step.summary !== expected.summary) throw new Error('The Step changed while its summary was being generated. Try again.');
      const nextTitle = title.trim(), nextSummary = summary.trim();
      if (!nextTitle || nextTitle.length > 240 || /[\0\r\n]/.test(nextTitle)) throw new Error(t('repo.invalidStepTitle'));
      if (!nextSummary || nextSummary.length > 6000 || nextSummary.includes('\0')) throw new Error('Use a Step summary of at most 6,000 characters.');
      const prior = this.state;
      this.state = { ...prior, steps: prior.steps.map(item => item.id === id ? { ...item, title: nextTitle, summary: nextSummary } : item) };
      try { await this.persist(); } catch (error) { this.state = prior; throw error; }
      return this.refreshInternal();
    });
  }

  private async checkpointInternal(title: string, actor: Actor, outcome: Step['outcome'] = 'completed', source: Step['source'] = 'manual', turnContext?: Step['turnContext']): Promise<void> {
    await this.assertHead();
    const tree = await this.snapshot(); if (tree === this.state.lastTree) return;
    const id = randomUUID(); const beforeTree = this.state.lastTree;
    const files = await this.changedFiles(beforeTree, tree);
    if (!files.length) return;
    await this.pin(beforeTree, `step-bases/${id}`);
    await this.pin(tree, `steps/${id}`);
    const prior = this.state;
    this.state = { ...prior, lastTree: tree, steps: [...prior.steps, { id, title: title.trim() || t('repo.step.savedChanges'), actor, source, conversationId: this.conversationId, createdAt: new Date().toISOString(), beforeTree, afterTree: tree, baseHead: prior.head, files, outcome, ...await this.currentHistoryBoundary(), ...(turnContext ? { turnContext } : {}) }] };
    try { await this.persist(); } catch (error) { this.state = prior; throw error; }
  }

  private selectSteps(ids: string[]): Step[] {
    const unique = new Set(ids); const selected = this.state.steps.filter(step => unique.has(step.id));
    if (selected.length !== unique.size) throw new Error(t('repo.stepsMissing'));
    if (this.conversationId && selected.some(step => step.conversationId !== this.conversationId)) throw new Error(t('repo.stepsMissing'));
    return selected;
  }

  private async selectedTrees(ids: string[]): Promise<{ before: string; after: string; steps: Step[] }> {
    const selected = this.selectSteps(ids), children = new Set(selected.filter(step => step.kind === 'commit').flatMap(step => step.childStepIds ?? []));
    const steps = selected.filter(step => !children.has(step.id));
    if (!steps.length) return { before: await this.treeForHead(this.archived ? this.state.head : await this.head()), after: await this.snapshot(), steps };
    const before = steps[0].beforeTree;
    if (steps.every((step, index) => index === 0 || steps[index - 1].afterTree === step.beforeTree)) return { before, after: steps.at(-1)!.afterTree, steps };
    const after = await this.withIndex(before, async env => {
      for (const step of steps) {
        const patch = await this.git(['diff', '--binary', '--full-index', '--no-ext-diff', step.beforeTree, step.afterTree, '--']);
        if (!patch) continue;
        try { await this.git(['apply', '--cached', '--3way', '--whitespace=nowarn', '-'], { env, input: patch }); }
        catch { throw new Error(t('repo.stepConflict')); }
      }
      return (await this.git(['write-tree'], { env })).trim();
    });
    return { before, after, steps };
  }

  private async treeText(tree: string, path: string): Promise<{ text: string; binary: boolean }> {
    let object: string;
    try { object = (await this.git(['rev-parse', '--verify', `${tree}:${path}`])).trim(); }
    catch { return { text: '', binary: false }; }
    const type = (await this.git(['cat-file', '-t', object])).trim();
    if (type !== 'blob') return { text: t('repo.preview.nonFile'), binary: true };
    const size = Number((await this.git(['cat-file', '-s', object])).trim());
    if (size > MAX_FILE_BYTES) return { text: t('repo.preview.tooLarge'), binary: true };
    const text = await this.git(['cat-file', 'blob', object], { maxBuffer: MAX_FILE_BYTES + 1024 });
    if (text.includes('\0') || text.includes('\ufffd')) return { text: t('repo.preview.binary'), binary: true };
    return { text, binary: false };
  }

  diff(stepIds: string[], path: string): Promise<FileDiff> {
    return this.serial(async () => {
      await this.synchronize();
      if (!path || isAbsolute(path) || path.includes('\0') || path.split('/').some(part => part === '..' || part.toLowerCase() === '.git')) throw new Error(t('repo.invalidPath'));
      const { before, after, steps } = await this.selectedTrees(stepIds);
      const files = await this.changedFiles(before, after); const change = files.find(file => file.path === path);
      const [left, right] = await Promise.all([this.treeText(before, change?.previousPath ?? path), this.treeText(after, path)]);
      const comment = [...steps].reverse().flatMap(step => step.files).find(file => file.path === path && file.comment)?.comment;
      return { path, before: left.text, after: right.text, binary: left.binary || right.binary, additions: change?.additions ?? 0, deletions: change?.deletions ?? 0, comment };
    });
  }
  diffTrees(beforeTree: string, afterTree: string, path: string): Promise<FileDiff> {
    return this.serial(async () => {
      await this.synchronize();
      if (!/^[a-f0-9]{40,64}$/.test(beforeTree) || !/^[a-f0-9]{40,64}$/.test(afterTree) || !path || isAbsolute(path) || path.includes('\0') || path.split('/').some(part => part === '..' || part.toLowerCase() === '.git')) throw new Error(t('repo.invalidPath'));
      const files = await this.changedFiles(beforeTree, afterTree), change = files.find(file => file.path === path);
      if (!change) throw new Error(t('repo.stepsMissing'));
      const [left, right] = await Promise.all([this.treeText(beforeTree, change.previousPath ?? path), this.treeText(afterTree, path)]);
      return { path, before: left.text, after: right.text, binary: left.binary || right.binary, additions: change.additions, deletions: change.deletions };
    });
  }
  diffTreeFileIdentity(beforeTree: string, afterTree: string, path: string): Promise<TreeFileChangeIdentity> {
    return this.serial(async () => {
      await this.synchronize();
      if (!/^[a-f0-9]{40,64}$/.test(beforeTree) || !/^[a-f0-9]{40,64}$/.test(afterTree) || !path || isAbsolute(path) || path.includes('\0') || path.split('/').some(part => part === '..' || part.toLowerCase() === '.git')) throw new Error(t('repo.invalidPath'));
      const change = (await this.changedFiles(beforeTree, afterTree)).find(file => file.path === path);
      if (!change) throw new Error(t('repo.stepsMissing'));
      const entry = async (tree: string, entryPath: string): Promise<TreeFileEntry | null> => {
        const output = await this.git(['ls-tree', '-z', tree, '--', `:(literal)${entryPath}`]);
        if (!output) return null;
        const match = /^(\d+) ([^ ]+) ([0-9a-f]+)\t([^\0]+)\0$/.exec(output);
        if (!match) throw new Error(t('repo.invalidStepData'));
        return { mode: match[1], type: match[2], object: match[3], path: match[4] };
      };
      return { path, before: await entry(beforeTree, change.previousPath ?? path), after: await entry(afterTree, path) };
    });
  }

  snapshotAt(stepId: string): Promise<{ tree: string; baseHead: string; title: string; beforeTree: string; createdAt: string; historyBoundary?: StepHistoryBoundary; turnContext?: Step['turnContext'] }> {
    return this.serial(async () => {
      await this.synchronize();
      const step = this.selectSteps([stepId])[0];
      const child = step.kind === 'commit' ? step.childStepIds?.map(id => this.state.steps.find(item => item.id === id)).filter((item): item is Step => !!item).at(-1) : undefined;
      const history = child ?? step;
      return structuredClone({ tree: step.afterTree, baseHead: step.kind === 'commit' ? step.commitSha! : step.baseHead, title: step.title, beforeTree: this.state.steps[0]?.beforeTree ?? this.state.baselineTree,
        createdAt: history.createdAt, ...this.copyHistoryBoundary(step.historyBoundary === undefined ? history : step), ...(history.turnContext ? { turnContext: history.turnContext } : {}) });
    });
  }

  diffThrough(stepId: string, path?: string): Promise<{ stepId: string; files: FileChange[]; patch: string; diff?: FileDiff }> {
    return this.serial(async () => {
      await this.synchronize();
      const step = this.selectSteps([stepId])[0], before = this.state.steps[0]?.beforeTree ?? this.state.baselineTree;
      if (path && (isAbsolute(path) || path.includes('\0') || path.split('/').some(part => part === '..' || part === '.git'))) throw new Error(t('repo.invalidPath'));
      const files = await this.changedFiles(before, step.afterTree);
      const patch = await this.git(['diff', '--no-ext-diff', '--binary', before, step.afterTree, '--', ...(path ? [path] : [])]);
      if (!path) return { stepId, files, patch };
      const change = files.find(file => file.path === path);
      const [left, right] = await Promise.all([this.treeText(before, change?.previousPath ?? path), this.treeText(step.afterTree, path)]);
      return { stepId, files, patch, diff: { path, before: left.text, after: right.text, binary: left.binary || right.binary, additions: change?.additions ?? 0, deletions: change?.deletions ?? 0 } };
    });
  }

  diffSteps(stepIds: string[]): Promise<{ stepIds: string[]; files: FileChange[]; patch: string }> {
    return this.serial(async () => {
      await this.synchronize();
      const { before, after } = await this.selectedTrees(stepIds);
      return { stepIds, files: await this.changedFiles(before, after), patch: await this.git(['diff', '--no-ext-diff', '--binary', before, after, '--']) };
    });
  }

  private async indexPath(): Promise<string> { return resolve(this.path, (await this.git(['rev-parse', '--git-path', 'index'])).trim()); }
  private async indexHash(path: string): Promise<string> { try { return hash(await readFile(path)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'; throw error; } }

  private async assertUnstaged(headTree: string): Promise<void> {
    const copyPath = join(this.directory, `staged-check-${randomUUID()}`);
    try {
      try { await writeFile(copyPath, await readFile(await this.indexPath())); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if ((await this.git(['write-tree'], { env: { GIT_INDEX_FILE: copyPath } })).trim() !== headTree) throw new Error(t('repo.stagedChanges'));
    } catch (error) { throw new Error(t('repo.commitFailed', { error: (error as Error).message })); }
    finally { await rm(copyPath, { force: true }); await rm(`${copyPath}.lock`, { force: true }); }
  }

  private async recoverCommit(): Promise<void> {
    let pending: PendingCommit;
    try { pending = JSON.parse(await readFile(`${this.stateFile}.pending`, 'utf8')) as PendingCommit; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const head = await this.head();
    if (head === pending.oldHead) { await rm(`${this.stateFile}.pending`, { force: true }); return; }
    if (head !== pending.newHead) throw new Error(t('repo.recoveryHeadChanged'));
    const indexPath = await this.indexPath();
    let indexAligned = await this.indexHash(indexPath) === pending.indexHash;
    if (!indexAligned) {
      const copyPath = join(this.directory, `recover-index-${randomUUID()}`);
      try {
        await writeFile(copyPath, await readFile(indexPath));
        indexAligned = (await this.git(['write-tree'], { env: { GIT_INDEX_FILE: copyPath } })).trim() === pending.state.baselineTree;
      } catch { indexAligned = false; }
      finally { await rm(copyPath, { force: true }); await rm(`${copyPath}.lock`, { force: true }); }
    }
    if (!indexAligned) throw new Error(t('repo.indexRecoveryFailed', { sha: head.slice(0, 8) }));
    this.state = pending.state; await this.persist(); await rm(`${this.stateFile}.pending`, { force: true });
  }

  private async recoverPull(): Promise<void> {
    const journal = `${this.stateFile}.pull-pending`;
    let pending: PendingPull;
    try { pending = JSON.parse(await readFile(journal, 'utf8')) as PendingPull; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const before = pending?.before, after = pending?.after, step = after?.steps?.at(-1);
    if (pending?.version !== 1 || !before || !after || before.repositoryPath !== this.path || after.repositoryPath !== this.path || before.branch !== this.state.branch || after.branch !== before.branch || before.head !== after.head || !Array.isArray(before.steps) || !Array.isArray(after.steps) || after.steps.length !== before.steps.length + 1 || !step?.pull || step.beforeTree !== before.lastTree || step.afterTree !== after.lastTree || JSON.stringify(after.steps.slice(0, -1)) !== JSON.stringify(before.steps)) throw new Error('The pending Pull recovery record is invalid.');
    if (await this.head() !== before.head || await this.branch() !== before.branch) throw new Error(t('repo.recoveryHeadChanged'));
    const actual = JSON.stringify(this.state);
    if (actual !== JSON.stringify(before) && actual !== JSON.stringify(after)) throw new Error('Step history changed while a Pull update was awaiting recovery.');
    const tree = await this.snapshot();
    if (tree === after.lastTree) {
      const prior = this.state;
      this.state = after;
      try { await this.persist(); } catch (error) { this.state = prior; throw error; }
      await rm(journal, { force: true }); return;
    }
    if (tree === before.lastTree && actual === JSON.stringify(before)) {
      await rm(journal, { force: true }); return;
    }
    // Do not overwrite edits or accept a partially applied tree as the remote merge result.
    throw new Error(`The workspace changed during Pull recovery. Its original and merged snapshots are preserved in ${journal}. Restore one of those snapshots before retrying.`);
  }

  private async assertCarryConflictsResolved(selected: Step[]): Promise<void> {
    const finalTree = selected.at(-1)!.afterTree;
    const unresolved = () => new Error(t('repo.carryConflictUnresolved'));
    const entry = async (tree: string, path: string): Promise<{ mode: string; object: string } | undefined> => {
      const value = await this.git(['ls-tree', '-z', tree, '--', `:(literal)${path}`]);
      if (!value) return undefined;
      const match = /^(\d+) blob ([a-f0-9]+)\t/.exec(value);
      if (!match || !['100644', '100755'].includes(match[1])) throw unresolved();
      return { mode: match[1], object: match[2] };
    };
    for (const [index, step] of selected.entries()) {
      if (!step.conflict) continue;
      const paths = step.conflictFiles;
      if (!step.carry || !paths?.length || index === selected.length - 1) throw unresolved();
      for (const path of paths) {
        // Only a later recorded edit to this path can resolve its conflict.
        if (!selected.slice(index + 1).some(next => next.files.some(file => file.path === path))) throw unresolved();
        const [base, target, source, merged] = await Promise.all([
          entry(step.carry.baseTree, path), entry(step.beforeTree, path), entry(step.carry.tree, path), entry(step.afterTree, path),
        ]);
        // A missing base is valid for add/add text conflicts; both added sides must be regular files.
        // Deletions, renames, mode changes, and non-regular files still need an explicit resolution protocol.
        if (!target || !source || !merged || [target, source, merged].some(item => item.mode !== (base?.mode ?? target.mode))) throw unresolved();
        const original = await this.treeText(step.afterTree, path);
        const opening = /^<{7,}(?=[ \t]|\r?$)/m.exec(original.text)?.[0];
        if (original.binary || !opening) throw unresolved();
        const width = opening.length;
        if (!new RegExp(`^={${width}}\\r?$`, 'm').test(original.text) || !new RegExp(`^>{${width}}(?=[ \\t]|\\r?$)`, 'm').test(original.text)) throw unresolved();
        const resolved = await entry(finalTree, path);
        if (resolved && (resolved.mode !== merged.mode || resolved.object === merged.object)) throw unresolved();
        const final = await this.treeText(finalTree, path);
        if (final.binary || new RegExp(`^(?:<{${width}}|>{${width}}|\\|{${width}})(?=[ \\t]|\\r?$)|^={${width}}\\r?$`, 'm').test(final.text)) throw unresolved();
      }
    }
  }

  private async selectedPullParents(selected: Step[]): Promise<string[]> {
    const parents: string[] = [];
    for (const step of selected) {
      if (!step.pull) continue;
      const { head } = step.pull;
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || (await this.git(['cat-file', '-t', head])).trim() !== 'commit') throw new Error(t('repo.invalidStepData'));
      if (head !== this.state.head && !parents.includes(head)) parents.push(head);
    }
    return parents;
  }

  commitSteps(ids: string[], message: string, signingEnabled?: boolean): Promise<Repository> {
    return this.write(async () => {
      if (signingEnabled !== undefined && typeof signingEnabled !== 'boolean') throw new Error('Invalid commit signing option.');
      await this.synchronize(); await this.assertHead();
      if (!message.trim()) throw new Error(t('repo.commitMessageRequired'));
      if (parseCommitMessageEnvelope(message)) throw new Error(t('repo.commitMessageJson'));
      const requested = this.selectSteps(ids); const pending = this.state.steps.filter(step => !step.commitSha);
      if (!requested.length) throw new Error(t('repo.selectStep'));
      if (requested.some(step => step.commitSha)) throw new Error(t('repo.alreadyCommitted'));
      const selected = pending.slice(0, pending.findIndex(step => step.id === requested.at(-1)!.id) + 1);
      if (await this.snapshot() !== this.state.lastTree) throw new Error(t('repo.unrecordedChanges'));
      await this.assertCarryConflictsResolved(selected);
      const oldHead = this.state.head; const headTree = await this.treeForHead(oldHead);
      await this.assertUnstaged(headTree);
      const selectedTree = selected.at(-1)!.afterTree;
      const pullParents = await this.selectedPullParents(selected);
      if (selectedTree === headTree && !pullParents.length) throw new Error(t('repo.noNetChanges'));
      const indexPath = await this.indexPath(); const originalIndexHash = await this.indexHash(indexPath);
      const newHead = await withCommitSigningTransaction(args => this.git(args), async () => {
        // Keep the signing configuration that this App commit uses internally consistent.
        const signing = await readCommitSigning(args => this.git(args));
        const overrides = ['openpgp', 'ssh'].includes(signing.format)
          ? ['-c', `gpg.format=${signing.format}`, ...(signing.key ? ['-c', `user.signingkey=${signing.key}`] : []), ...(signing.program ? ['-c', `${signing.format === 'ssh' ? 'gpg.ssh.program' : 'gpg.openpgp.program'}=${signing.program}`] : [])]
          : [];
        // Formats unsupported by the settings UI retain their existing Git configuration.
        const commitArgs = [...overrides, 'commit-tree', selectedTree, ...(oldHead ? ['-p', oldHead] : []), ...pullParents.flatMap(parent => ['-p', parent]), ...((signingEnabled ?? signing.enabled) ? ['-S'] : ['--no-gpg-sign']), '-F', '-'];
        return (await this.git(commitArgs, { input: message.trim() + '\n', timeout: 120_000 })).trim();
      });
      const originalState = this.state;
      const chosen = new Set(selected.map(step => step.id));
      const steps = this.state.steps.map(step => chosen.has(step.id) ? { ...step, commitSha: newHead } : !step.commitSha ? { ...step, baseHead: newHead } : step);
      steps.splice(steps.findIndex(step => step.id === selected.at(-1)!.id) + 1, 0, { id: `commit:${newHead}`, kind: 'commit', title: message.trim().split('\n')[0], actor: 'human', source: 'manual', createdAt: new Date().toISOString(), beforeTree: headTree, afterTree: selectedTree, baseHead: oldHead, files: await this.changedFiles(headTree, selectedTree), conversationId: this.conversationId, commitSha: newHead, childStepIds: selected.map(step => step.id), ...this.copyHistoryBoundary(selected.at(-1)) });
      const nextState: State = { ...this.state, head: newHead, baselineTree: selectedTree, steps };
      await this.withIndex(selectedTree, async (_env, temporaryIndex) => {
        const nextIndex = await readFile(temporaryIndex); const lockPath = `${indexPath}.lock`;
        let handle;
        try { handle = await open(lockPath, 'wx', 0o600); }
        catch { throw new Error(t('repo.indexBusy')); }
        let headChanged = false; let indexChanged = false;
        try {
          if (await this.indexHash(indexPath) !== originalIndexHash) throw new Error(t('repo.indexChanged'));
          await this.assertUnstaged(headTree);
          await this.assertHead();
          if (await this.snapshot() !== this.state.lastTree) throw new Error(t('repo.workspaceChanged'));
          await handle.writeFile(nextIndex); await handle.sync(); await handle.close(); handle = undefined;
          await this.atomicJson(`${this.stateFile}.pending`, { oldHead, newHead, state: nextState, indexHash: hash(nextIndex) } satisfies PendingCommit);
          await this.git(['update-ref', '-m', `commit: ${message.trim().split('\n')[0]}`, 'HEAD', newHead, oldHead || '0'.repeat(newHead.length)]);
          headChanged = true;
          await rename(lockPath, indexPath); indexChanged = true;
          this.state = nextState;
          try { await this.persist(); } catch (error) { this.state = originalState; throw error; }
          await rm(`${this.stateFile}.pending`, { force: true });
        } catch (error) {
          if (headChanged && !indexChanged) {
            try { if (oldHead) await this.git(['update-ref', 'HEAD', oldHead, newHead]); else await this.git(['update-ref', '-d', 'HEAD', newHead]); }
            catch { throw new Error(t('repo.rollbackFailed', { sha: newHead, error: (error as Error).message })); }
          }
          throw error;
        } finally {
          await handle?.close();
          if (!indexChanged) await rm(lockPath, { force: true });
        }
      });
      return this.refreshInternal();
    });
  }

  private async assertClean(): Promise<void> {
    await this.synchronize(); await this.assertHead();
    if (this.state.steps.some(step => !step.commitSha) || await this.snapshot() !== await this.treeForHead(await this.head()) || (await this.git(['status', '--porcelain'])).trim()) {
      throw new Error(t('repo.cleanRequired'));
    }
  }

  private async switchTarget(name: string): Promise<void> {
    if (!name || name.startsWith('-')) throw new Error(t('repo.invalidBranch'));
    const remoteRef = `refs/remotes/${name}`;
    const remote = await this.optionalGit(['show-ref', '--verify', '--hash', remoteRef]);
    const localName = name.replace(/^[^/]+\//, '');
    const local = remote ? await this.optionalGit(['show-ref', '--verify', '--hash', `refs/heads/${localName}`]) : '';
    await this.git(remote ? local ? ['switch', localName] : ['switch', '--track', name] : ['switch', name]);
    await this.loadState();
  }

  createBranch(name: string): Promise<Repository> {
    return this.write(async () => {
      if (typeof name !== 'string' || !isValidBranchName(name)) throw new Error(t('repo.invalidBranch'));
      try { await this.git(['check-ref-format', '--branch', name]); }
      catch { throw new Error(t('repo.invalidBranch')); }
      await this.assertClean();
      await this.git(['switch', '-c', name]); await this.loadState(); return this.refreshInternal();
    });
  }

  checkoutBranch(name: string, mode?: 'carry' | 'hide'): Promise<Repository> {
    return this.write(async () => {
      await this.synchronize();
      const sourceBranch = this.state.branch;
      if (!mode) { await this.assertClean(); await this.switchTarget(name); return this.refreshInternal(); }
      await this.checkpointInternal(t('repo.step.externalChanges'), 'human', 'completed', 'external');
      const sourceHead = this.state.head;
      const sourceTree = this.state.lastTree;
      const combinedPatch = await this.git(['diff', '--binary', '--full-index', '--no-ext-diff', sourceHead, sourceTree, '--']);
      if (combinedPatch) await this.git(['stash', 'push', '--include-untracked', '-m', `Agent Git: ${mode} changes from ${sourceBranch}`]);
      await this.switchTarget(name);
      if (mode === 'hide' || !combinedPatch) return this.refreshInternal();
      try {
        await this.git(['apply', '--3way', '--whitespace=nowarn', '-'], { input: combinedPatch });
        await this.checkpointInternal(t('repo.step.carriedChanges', { branch: sourceBranch }), 'human', 'completed', 'manual');
      } catch {
        const marker: Step = { id: randomUUID(), title: t('repo.step.carriedChanges', { branch: sourceBranch }), actor: 'human', source: 'manual', conversationId: this.conversationId, createdAt: new Date().toISOString(), beforeTree: this.state.lastTree, afterTree: this.state.lastTree, baseHead: this.state.head, files: [], outcome: 'failed', conflict: true, ...await this.currentHistoryBoundary() };
        const prior = this.state; this.state = { ...prior, steps: [...prior.steps, marker] };
        try { await this.persist(); } catch (error) { this.state = prior; throw error; }
      }
      return this.refreshInternal();
    });
  }

  private async pullSnapshot(target: GitTarget, fetched: string): Promise<Repository> {
    await this.assertHead();
    const head = this.state.head;
    const ancestors = head ? (await this.git(['merge-base', '--all', head, fetched])).trim().split('\n').filter(Boolean) : [''];
    if (ancestors.length !== 1) throw new Error('This pull has multiple merge bases. Resolve its history before creating a Pull Step.');
    const ancestor = ancestors[0];
    const baseTree = await this.treeForHead(ancestor), remoteTree = await this.treeForHead(fetched);
    const beforeTree = await this.snapshot();
    const identity = { GIT_AUTHOR_NAME: 'Agent Git', GIT_AUTHOR_EMAIL: 'agent-git@localhost', GIT_COMMITTER_NAME: 'Agent Git', GIT_COMMITTER_EMAIL: 'agent-git@localhost' };
    const base = (await this.git(['-c', 'commit.gpgsign=false', 'commit-tree', baseTree], { input: 'Temporary pull merge base\n', env: identity })).trim();
    const ours = (await this.git(['-c', 'commit.gpgsign=false', 'commit-tree', beforeTree, '-p', base], { input: 'Temporary local pull snapshot\n', env: identity })).trim();
    const theirs = (await this.git(['-c', 'commit.gpgsign=false', 'commit-tree', remoteTree, '-p', base], { input: 'Temporary remote pull snapshot\n', env: identity })).trim();
    const fields = (await this.git(['merge-tree', '--write-tree', '--stdin', '--name-only', '--no-messages'], { input: `${ours} ${theirs}\n` })).split('\0');
    const [status, afterTree] = fields;
    if (!['0', '1'].includes(status) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(afterTree)) throw new Error(t('repo.invalidStepData'));
    const conflict = status === '0', conflictFiles: string[] = [];
    if (conflict) for (const path of fields.slice(2)) { if (!path) break; conflictFiles.push(path); }
    const files = await this.changedFiles(beforeTree, afterTree);
    for (const path of conflictFiles) if (!files.some(file => file.path === path)) files.push({ path, status: 'U', additions: 0, deletions: 0 });
    const id = randomUUID();
    await this.pin(baseTree, `carry-bases/${id}`); await this.pin(remoteTree, `carry-snapshots/${id}`);
    await this.pin(beforeTree, `step-bases/${id}`); await this.pin(afterTree, `steps/${id}`); await this.pin(fetched, `pull-parents/${id}`);
    await this.assertHead();
    if (await this.snapshot() !== beforeTree) throw new Error(t('repo.workspaceChanged'));
    await this.checkpointInternal(t('repo.step.externalChanges'), 'human', 'completed', 'external');
    if (this.state.lastTree !== beforeTree) throw new Error(t('repo.workspaceChanged'));
    const prior = this.state;
    const step: Step = { id, title: `Pull ${target.remote}/${target.branch}`, actor: 'human', source: 'manual', conversationId: this.conversationId, createdAt: new Date().toISOString(), beforeTree, afterTree, baseHead: head, files, outcome: conflict ? 'failed' : 'completed', ...await this.currentHistoryBoundary(), pull: { ...target, head: fetched }, ...(conflict ? { conflict: true, conflictFiles, carry: { sourceBranch: `${target.remote}/${target.branch}`, baseTree, tree: remoteTree } } : {}) };
    const next: State = { ...prior, lastTree: afterTree, steps: [...prior.steps, step] };
    const journal = `${this.stateFile}.pull-pending`;
    // Persist the remote parent and both Step histories before the first workspace write.
    await this.atomicJson(journal, { version: 1, before: prior, after: next } satisfies PendingPull);
    // A private index protects the user's staging area and creates no Git merge state.
    await this.withIndex(beforeTree, async env => {
      await this.git(['update-index', '--refresh'], { env });
      await this.assertHead();
      if (await this.snapshot() !== beforeTree) throw new Error(t('repo.workspaceChanged'));
      await this.git(['read-tree', '-m', '-u', beforeTree, afterTree], { env });
    });
    this.state = next;
    try { await this.persist(); } catch (error) { this.state = prior; throw error; }
    await rm(journal, { force: true });
    return this.refreshInternal();
  }

  deleteBranch(name: string, options: { deleteRemote?: boolean } = {}): Promise<Repository> {
    return this.write(async () => {
      if (typeof name !== 'string' || !isValidBranchName(name)) throw new Error(t('repo.invalidBranch'));
      try { await this.git(['check-ref-format', '--branch', name]); }
      catch { throw new Error(t('repo.invalidBranch')); }
      if (!await this.optionalGit(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])) throw new Error(t('repo.branchMissing'));
      let remote = '', remoteBranch = '';
      if (options.deleteRemote) {
        remote = (await this.optionalGit(['config', '--get', `branch.${name}.remote`])).trim();
        const merge = (await this.optionalGit(['config', '--get', `branch.${name}.merge`])).trim();
        remoteBranch = merge.startsWith('refs/heads/') ? merge.slice(11) : '';
      }
      await this.git(['branch', '-D', '--', name]);
      if (options.deleteRemote && remote && remote !== '.' && !remote.startsWith('-') && !/[\s\u0000-\u001f\u007f]/.test(remote) && remoteBranch) {
        // A branch can be removed outside this workspace while its local tracking ref remains stale.
        // Treat that as an already-completed remote deletion instead of failing the local deletion.
        const remoteRef = `refs/heads/${remoteBranch}`;
        if (await this.optionalGit(['ls-remote', '--exit-code', '--heads', remote, remoteRef])) {
          await this.git(['push', remote, '--delete', '--', remoteBranch], { timeout: 120_000 });
        }
      }
      return this.refreshInternal();
    });
  }

  gitOperation(operation: 'fetch' | 'pull' | 'push', target?: { remote: string; branch: string }): Promise<Repository> {
    return this.write(async () => {
      if (!['fetch', 'pull', 'push'].includes(operation)) throw new Error(t('repo.unsupportedOperation'));
      await this.synchronize();
      if (operation === 'push') await this.assertHead();
      if (operation === 'pull') {
        await this.assertHead();
        if (this.state.steps.some(step => step.pull && !step.commitSha)) return this.refreshInternal();
        if (this.state.steps.some(step => step.conflict && !step.commitSha)) throw new Error(t('repo.carryConflictUnresolved'));
        const destination = target ?? await this.target('pull');
        if (!destination.remote || destination.remote.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(destination.remote) || !destination.branch || destination.branch.startsWith('-')) throw new Error(t('repo.invalidBranch'));
        await this.git(['check-ref-format', `refs/heads/${destination.branch}`]);
        // Prune stale tracking refs before deciding whether the logical branch can be pulled.
        await this.git(['fetch', '--prune', destination.remote], { timeout: 120_000 });
        const upstream = await this.upstream(destination);
        if (!upstream) throw new Error(t('repo.pullUnavailable'));
        const fetched = (await this.git(['rev-parse', '--verify', `${upstream}^{commit}`])).trim();
        await this.assertHead();
        const current = await this.refreshInternal();
        let ahead = 0, behind = 0;
        if (current.head) {
          [ahead, behind] = (await this.git(['rev-list', '--left-right', '--count', `${current.head}...${fetched}`])).trim().split(/\s+/).map(Number);
          if (!behind) return current;
        }
        if ((ahead > 0 && behind > 0) || current.files.length || current.steps.some(step => !step.commitSha) || (await this.git(['status', '--porcelain'])).trim()) return this.pullSnapshot(destination, fetched);
        await this.assertClean();
        await this.git(['merge', '--ff-only', '--no-edit', fetched], { timeout: 120_000 });
        await this.synchronizeHead(); return this.refreshInternal();
      }
      const args = operation === 'fetch' ? ['fetch', '--all', '--prune'] : target
        ? ['push', target.remote, `${this.state.head}:refs/heads/${target.branch}`]
        : await this.optionalGit(['rev-parse', '--abbrev-ref', '@{upstream}']) ? ['push'] : ['push', '--set-upstream', 'origin', await this.branch()];
      await this.git(args, { timeout: 120_000, ...(target && operation === 'push' ? { env: { LC_ALL: 'C' } } : {}) });
      await this.synchronizeHead(); return this.refreshInternal();
    });
  }

  /** Resolve the remote's default branch: origin/HEAD, then main, then master. */
  /** The remote default branch from local refs only (origin/HEAD, then main, then master); no network round trip. */
  private async defaultBase(remote: string): Promise<GitTarget | undefined> {
    const symbolic = (await this.optionalGit(['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`])).trim();
    const candidates = [symbolic.startsWith(`refs/remotes/${remote}/`) ? symbolic.slice(`refs/remotes/${remote}/`.length) : '', 'main', 'master'].filter(Boolean);
    for (const branch of candidates) {
      if (await this.optionalGit(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}^{commit}`])) return { remote, branch };
    }
    return undefined;
  }

  /**
   * Fetch the remote default branch and report how far HEAD is behind it. Returns undefined when
   * there is no remote default branch, the logical branch already is it, HEAD contains it, or a Pull Step
   * is pending. Another sync cannot be applied until that Step has been committed.
   */
  baseStatus(logicalBranch: string, remote = 'origin'): Promise<{ remote: string; branch: string; behind: number; head: string } | undefined> {
    return this.serial(async () => {
      if (this.archived) return undefined;
      await this.synchronize();
      if (this.state.steps.some(step => step.pull && !step.commitSha)) return undefined;
      if (!remote || remote.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(remote) || !(await this.optionalGit(['remote', 'get-url', '--', remote])).trim()) return undefined;
      const base = await this.defaultBase(remote);
      if (!base || logicalBranch.replace(/^refs\/heads\//, '') === base.branch) return undefined;
      // One fetch updates the tracking ref; the caller throttles how often this runs.
      await this.git(['fetch', '--quiet', base.remote, `+refs/heads/${base.branch}:refs/remotes/${base.remote}/${base.branch}`], { timeout: 120_000 });
      const fetched = (await this.git(['rev-parse', '--verify', `refs/remotes/${base.remote}/${base.branch}^{commit}`])).trim();
      const head = this.state.head || (await this.optionalGit(['rev-parse', '--verify', 'HEAD'])).trim();
      if (!head) return undefined;
      // A pending Pull Step that already brought in the default branch counts as synced.
      const behind = await this.behindCount(fetched);
      return behind ? { ...base, behind, head: fetched } : undefined;
    });
  }

  /**
   * Record the remote default branch as one Pull Step (a snapshot merge, never a history
   * rewrite). Conflicts stay in that Step for a separate resolution Step.
   */
  syncBase(target: GitTarget, expectedHead: string): Promise<Repository> {
    return this.write(async () => {
      await this.synchronize(); await this.assertHead();
      if (!target.remote || target.remote.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(target.remote) || !target.branch || target.branch.startsWith('-')) throw new Error(t('repo.invalidBranch'));
      await this.git(['check-ref-format', `refs/heads/${target.branch}`]);
      const pending = this.state.steps.find(step => step.pull && !step.commitSha);
      if (pending) {
        // A pre-send check may have completed before a manual Pull applied this exact revision.
        // Return its conflict metadata as well so the caller can still start a resolution turn.
        if (pending.pull!.remote === target.remote && pending.pull!.branch === target.branch && pending.pull!.head === expectedHead) return this.refreshInternal();
        throw new Error(t('repo.baseSyncPending'));
      }
      if (this.state.steps.some(step => step.conflict && !step.commitSha)) throw new Error(t('repo.carryConflictUnresolved'));
      await this.git(['fetch', target.remote, `refs/heads/${target.branch}`], { timeout: 120_000 });
      const fetched = (await this.git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).trim();
      // The user confirmed one remote state; a newer push needs a fresh confirmation.
      if (fetched !== expectedHead) throw new Error(t('repo.baseMoved', target));
      await this.assertHead();
      const current = await this.refreshInternal();
      if (current.head && !Number((await this.git(['rev-list', '--count', `${current.head}..${fetched}`])).trim())) return current;
      return this.pullSnapshot(target, fetched);
    });
  }

  pullRequests(): Promise<PullRequest[]> {
    return this.serial(async () => {
      await this.synchronize();
      return listPullRequests(this.path);
    });
  }

  createPullRequest(input: { title: string; body: string; draft: boolean }): Promise<string> {
    return this.write(async () => {
      await this.synchronize();
      return createGitHubPullRequest(this.path, input);
    });
  }

  updateStepComments(ids: string[], comments: { path: string; comment: string }[]): Promise<Repository> {
    return this.write(async () => {
      await this.synchronize(); this.selectSteps(ids); const selected = new Set(ids);
      const byPath = new Map(comments.map(comment => [comment.path, comment.comment.trim()]));
      const prior = this.state;
      this.state = { ...prior, steps: prior.steps.map(step => !selected.has(step.id) ? step : { ...step, files: step.files.map(file => byPath.get(file.path) ? { ...file, comment: byPath.get(file.path), commentSource: 'model' as const } : file) }) };
      try { await this.persist(); } catch (error) { this.state = prior; throw error; }
      return this.refreshInternal();
    });
  }
}

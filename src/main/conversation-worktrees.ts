import { randomUUID } from 'node:crypto';
import { conversationStorageKey } from './conversation-storage';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runCommand } from './process';
import type { ConversationArchive, HarnessId } from '../shared/types';

export interface ConversationWorktree {
  /** Stable local conversation identifier; retained after a harness assigns a session ID. */
  id: string;
  repositoryPath: string;
  worktreePath: string;
  /** User-facing branch from which this conversation was created. */
  branch: string;
  ref?: string;
  worktreeBranch: string;
  threadId?: string;
  /** Provider-native sessions are independent; threadId remains the legacy Step scope. */
  nativeThreads?: Partial<Record<HarnessId, string>>;
  /** Stable Step ownership. Legacy records retain their historical thread scope. */
  stepScope?: string;
  harness?: HarnessId;
  title?: string;
  createdAt: string;
  updatedAt: string;
  legacy?: boolean;
  pending?: boolean;
  directory?: string;
  fork?: { conversationId: string; stepId: string; title: string; historyRewound?: boolean };
  archived?: ConversationArchive;
  /** A confirmed archive still needs a replacement conversation at this exact checkout. */
  headRecoveryPending?: { branch: string; head: string; replacementId: string };
}

interface Registry {
  version: 1;
  records: ConversationWorktree[];
  selected: Record<string, string>;
}

const validText = (value: unknown): value is string => typeof value === 'string' && !!value && !/[\0\r\n]/.test(value);

/** Maps conversations to private Git worktrees without changing the source checkout. */
export class ConversationWorktrees {
  private data: Registry = { version: 1, records: [], selected: {} };
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly dataDirectory: string, private readonly conversationRoot = dataDirectory) {}

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => { await this.load(); return work(); });
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async git(cwd: string, args: string[]): Promise<string> {
    return (await runCommand('git', args, { cwd, env: { GIT_TERMINAL_PROMPT: '0' } })).trim();
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const parsed = JSON.parse(await readFile(join(this.dataDirectory, 'conversations.json'), 'utf8')) as Registry;
      if (parsed.version !== 1 || !Array.isArray(parsed.records) || !parsed.selected || typeof parsed.selected !== 'object') throw new Error('Invalid conversation worktree registry.');
      let migrated = false;
      for (const record of parsed.records) {
        if (!record || ![record.id, record.repositoryPath, record.worktreePath, record.branch, record.worktreeBranch, record.createdAt, record.updatedAt].every(validText) ||
          !isAbsolute(record.repositoryPath) || !isAbsolute(record.worktreePath) || (record.ref !== undefined && (!validText(record.ref) || !record.ref.startsWith('refs/'))) || (record.threadId !== undefined && !validText(record.threadId)) || (record.harness !== undefined && !['codex', 'claude'].includes(record.harness)) || (record.stepScope !== undefined && !validText(record.stepScope)) || (record.nativeThreads !== undefined && (!record.nativeThreads || Object.values(record.nativeThreads).some(id => id !== undefined && !validText(id))))) throw new Error('Invalid conversation worktree record.');
        if (record.archived !== undefined && (!record.archived || record.archived.reason !== 'head-changed' || !validText(record.archived.archivedAt) || typeof record.archived.previousHead !== 'string' || typeof record.archived.currentHead !== 'string')) throw new Error('Invalid conversation archive record.');
        if (record.headRecoveryPending !== undefined && (!record.archived || !record.headRecoveryPending || !validText(record.headRecoveryPending.branch) || typeof record.headRecoveryPending.head !== 'string' || !validText(record.headRecoveryPending.replacementId))) throw new Error('Invalid pending conversation recovery.');
        record.harness ??= 'codex';
        if (!record.stepScope) { record.stepScope = record.threadId ?? record.id; migrated = true; }
        // threadId predates provider switching. Bind it exactly once to the
        // provider recorded at migration time; never infer it from a later choice.
        if (record.threadId && !record.nativeThreads) { record.nativeThreads = { [record.harness]: record.threadId }; migrated = true; }
      }
      // A process exit can interrupt history migration or carry import. Retain the
      // files and recovery manifests, but never resume that unfinished workspace.
      const pending = new Set(parsed.records.filter(record => record.pending).map(record => record.id));
      this.data = { ...parsed, records: parsed.records.filter(record => !record.pending),
        selected: Object.fromEntries(Object.entries(parsed.selected).filter(([, id]) => !pending.has(id))) };
      if (pending.size || migrated) await this.persist(this.data);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.loaded = true;
  }

  private async atomicJson(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }

  private async persist(next: Registry): Promise<void> {
    await this.atomicJson(join(this.dataDirectory, 'conversations.json'), next);
    this.data = next;
  }

  private match(repositoryPath: string, id: string): ConversationWorktree | undefined {
    if (!validText(id)) return undefined;
    return this.data.records.find(record => record.repositoryPath === repositoryPath && (record.id === id || record.threadId === id || Object.values(record.nativeThreads ?? {}).includes(id)));
  }

  private timestamp(): string {
    const latest = Math.max(0, ...this.data.records.map(record => Date.parse(record.updatedAt) || 0));
    return new Date(Math.max(Date.now(), latest + 1)).toISOString();
  }

  /** Returns the canonical main worktree even when given a linked worktree or subfolder. */
  async openRepository(path: string): Promise<string> {
    const cwd = await realpath(path);
    const top = await realpath(await this.git(cwd, ['rev-parse', '--show-toplevel']));
    const commonPath = await realpath(resolve(top, await this.git(top, ['rev-parse', '--git-common-dir'])));
    const output = await this.git(top, ['worktree', 'list', '--porcelain', '-z']);
    const roots = output.split('\0').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
    if (!roots[0]) throw new Error('The repository has no working directory.');
    const root = await realpath(roots[0]);
    const rootCommon = await realpath(resolve(root, await this.git(root, ['rev-parse', '--git-common-dir'])));
    if (commonPath !== rootCommon) throw new Error('The worktree belongs to another Git repository.');
    return root;
  }

  async resolveCommit(repositoryPath: string, branch: string): Promise<string> {
    return this.resolveBranch(await this.openRepository(repositoryPath), branch);
  }

  list(repositoryPath: string): Promise<ConversationWorktree[]> {
    return this.serial(async () => structuredClone(this.data.records.filter(record => record.repositoryPath === repositoryPath && !record.pending).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))));
  }

  get(repositoryPath: string, id: string): Promise<ConversationWorktree | undefined> {
    return this.serial(async () => { const record = this.match(repositoryPath, id); return record?.pending ? undefined : structuredClone(record); });
  }

  /** Resolves an explicit stable identity without relying on the foreground conversation. */
  find(expected: { workspacePath: string; conversationId: string }): Promise<ConversationWorktree | undefined> {
    return this.serial(async () => structuredClone(this.data.records.find(record => !record.pending && record.id === expected.conversationId && record.worktreePath === expected.workspacePath)));
  }

  current(repositoryPath: string): Promise<ConversationWorktree | undefined> {
    return this.serial(async () => { const record = this.match(repositoryPath, this.data.selected[repositoryPath]); return record?.pending ? undefined : structuredClone(record); });
  }

  latest(repositoryPath: string, branch: string, options: { ref?: string; allowLegacy?: boolean } = {}): Promise<ConversationWorktree | undefined> {
    return this.serial(async () => structuredClone(this.data.records.filter(record => record.repositoryPath === repositoryPath && record.branch === branch && !record.pending && !record.archived && (options.ref === undefined || record.ref === options.ref || (options.allowLegacy && record.ref === undefined))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]));
  }

  private async resolveBranch(repositoryPath: string, branch: string): Promise<string> {
    if (!validText(branch) || branch.startsWith('-')) throw new Error('Invalid branch name.');
    const refs = branch.startsWith('refs/') ? [branch] : [`refs/heads/${branch}`, `refs/remotes/${branch}`];
    for (const ref of refs) {
      // Fork pull request heads are fetched into a private namespace that branch lists and fetch --prune leave alone.
      if (!ref.startsWith('refs/heads/') && !ref.startsWith('refs/remotes/') && !ref.startsWith('refs/agent-git/pull/')) continue;
      try {
        await this.git(repositoryPath, ['check-ref-format', ref]);
        await this.git(repositoryPath, ['show-ref', '--verify', ref]);
        return await this.git(repositoryPath, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
      } catch { /* Try the remote-tracking namespace when the local branch does not exist. */ }
    }
    throw new Error(`Branch does not exist locally: ${branch}`);
  }

  private async isUnbornBranch(repositoryPath: string, branch: string): Promise<boolean> {
    if (!validText(branch) || branch.startsWith('-')) return false;
    const ref = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
    if (!ref.startsWith('refs/heads/')) return false;
    try { await this.git(repositoryPath, ['check-ref-format', ref]); }
    catch { return false; }
    let current: string;
    try { current = await this.git(repositoryPath, ['symbolic-ref', '--quiet', 'HEAD']); }
    catch { return false; }
    if (current !== ref) return false;
    const refs = await this.git(repositoryPath, ['for-each-ref', '--format=%(refname)', ref]);
    return !refs.split('\n').includes(ref);
  }

  create(repositoryPath: string, branch: string, options: { scopeId?: string; startPoint?: string; ref?: string; pending?: boolean; harness?: HarnessId } = {}): Promise<ConversationWorktree> {
    return this.serial(async () => {
      if (options.harness !== undefined && !['codex', 'claude'].includes(options.harness)) throw new Error('Invalid conversation harness.');
      const root = await this.openRepository(repositoryPath);
      const id = options.scopeId ?? `draft:${randomUUID()}`;
      if (!validText(id) || this.match(root, id)) throw new Error('The conversation identifier is invalid or already registered.');
      if (!validText(branch) || branch.startsWith('-')) throw new Error('Invalid branch name.');
      try { await this.git(root, ['check-ref-format', branch.startsWith('refs/') ? branch : `refs/heads/${branch}`]); }
      catch { throw new Error('Invalid branch name.'); }
      let commit: string | undefined;
      if (options.startPoint !== undefined) {
        if (/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(options.startPoint)) commit = await this.git(root, ['rev-parse', '--verify', '--end-of-options', `${options.startPoint}^{commit}`]);
        else commit = await this.resolveBranch(root, options.startPoint);
      } else try { commit = await this.resolveBranch(root, branch); }
      catch (error) { if (!(await this.isUnbornBranch(root, branch))) throw error; }
      const token = randomUUID();
      const worktreeBranch = `agent-git/conversation-${token}`;
      if (!/^[a-zA-Z0-9:_.-]{1,256}$/.test(id) || id === '.' || id === '..') throw new Error('Invalid conversation ID.');
      const parent = resolve(this.conversationRoot, conversationStorageKey(id));
      const location = relative(root, parent);
      if (!location || (location !== '..' && !location.startsWith(`..${sep}`) && !isAbsolute(location))) throw new Error('Conversation worktrees must be stored outside the source repository.');
      let existingParent = parent;
      while (true) {
        try { await stat(existingParent); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; existingParent = dirname(existingParent); }
      }
      const projectedParent = resolve(await realpath(existingParent), relative(existingParent, parent));
      const projectedLocation = relative(root, projectedParent);
      if (!projectedLocation || (projectedLocation !== '..' && !projectedLocation.startsWith(`..${sep}`) && !isAbsolute(projectedLocation))) throw new Error('Conversation worktrees must be stored outside the source repository.');
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const canonicalParent = await realpath(parent);
      const canonicalLocation = relative(root, canonicalParent);
      if (!canonicalLocation || (canonicalLocation !== '..' && !canonicalLocation.startsWith(`..${sep}`) && !isAbsolute(canonicalLocation))) throw new Error('Conversation worktrees must be stored outside the source repository.');
      const worktreePath = join(canonicalParent, 'worktree');
      try {
        await stat(worktreePath);
        const retained = join(this.conversationRoot, `${conversationStorageKey(id)}.recovery-${token}`);
        await this.git(root, ['worktree', 'move', '--', worktreePath, retained]);
        await this.atomicJson(join(canonicalParent, `recovery-${token}.json`), { worktreePath: retained, id });
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await this.git(root, commit ? ['worktree', 'add', '-b', worktreeBranch, worktreePath, commit] : ['worktree', 'add', '--orphan', '-b', worktreeBranch, worktreePath]);
      const timestamp = this.timestamp();
      const record: ConversationWorktree = { id, stepScope: id, harness: options.harness ?? 'codex', directory: canonicalParent, repositoryPath: root, worktreePath, branch, ...(options.ref ? { ref: options.ref } : {}), worktreeBranch, createdAt: timestamp, updatedAt: timestamp, ...(options.pending ? { pending: true } : {}) };
      try {
        // This sibling manifest allows recovery if the central registry cannot be saved.
        await this.atomicJson(join(parent, 'conversation.json'), record);
        await this.persist({ ...this.data, records: [...this.data.records, record], selected: options.pending ? this.data.selected : { ...this.data.selected, [root]: id } });
      } catch (error) { throw new Error(`The worktree was created at ${worktreePath}, but its conversation could not be registered. The files were retained. ${String(error)}`); }
      return structuredClone(record);
    });
  }

  /** Registers a legacy thread in place; its existing Codex cwd must remain unchanged. */
  adopt(repositoryPath: string, path: string, branch: string, scopeId: string, threadId?: string): Promise<ConversationWorktree> {
    return this.serial(async () => {
      const root = await this.openRepository(repositoryPath), cwd = await realpath(path);
      const worktreePath = await realpath(await this.git(cwd, ['rev-parse', '--show-toplevel']));
      if (await this.openRepository(worktreePath) !== root || !validText(branch) || !validText(scopeId) || (threadId !== undefined && !validText(threadId))) throw new Error('Invalid legacy conversation workspace.');
      const existing = this.match(root, scopeId);
      if (existing) return structuredClone(existing);
      let worktreeBranch: string;
      try { worktreeBranch = await this.git(worktreePath, ['symbolic-ref', '--short', 'HEAD']); }
      catch { worktreeBranch = `detached:${await this.git(worktreePath, ['rev-parse', '--short', 'HEAD'])}`; }
      const timestamp = this.timestamp();
      const legacyThread = threadId ?? (!scopeId.startsWith('draft:') ? scopeId : undefined);
      const record: ConversationWorktree = { id: scopeId, stepScope: legacyThread ?? scopeId, harness: 'codex', repositoryPath: root, worktreePath, branch, worktreeBranch, ...(legacyThread ? { threadId: legacyThread, nativeThreads: { codex: legacyThread } } : {}), createdAt: timestamp, updatedAt: timestamp, legacy: true };
      await this.persist({ ...this.data, records: [...this.data.records, record], selected: { ...this.data.selected, [root]: record.id } });
      return structuredClone(record);
    });
  }

  select(repositoryPath: string, id: string, completeHeadRecovery?: { sourceIds: string[]; branch: string; head: string }): Promise<ConversationWorktree> {
    return this.serial(async () => {
      const record = this.match(repositoryPath, id);
      if (!record) throw new Error('The conversation does not belong to this repository.');
      if (await this.openRepository(record.worktreePath) !== repositoryPath) throw new Error('The conversation worktree is unavailable.');
      const branch = await this.git(record.worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '');
      if (!record.archived && branch !== record.worktreeBranch) throw new Error('The conversation worktree branch was changed outside the app. Restore its working branch before continuing.');
      const selected = { ...record, pending: false, updatedAt: this.timestamp() };
      const completed = new Set<ConversationWorktree>();
      for (const sourceId of completeHeadRecovery?.sourceIds ?? []) {
        const source = this.match(repositoryPath, sourceId), recovery = source?.headRecoveryPending;
        if (!source || source === record || !source.archived || recovery?.replacementId !== record.id || recovery.head !== completeHeadRecovery!.head || recovery.branch !== completeHeadRecovery!.branch) throw new Error('The pending conversation recovery changed.');
        completed.add(source);
      }
      // Publishing the replacement and clearing its source markers is one registry write.
      await this.persist({ ...this.data, records: this.data.records.map(item => {
        if (item === record) return selected;
        if (!completed.has(item)) return item;
        const { headRecoveryPending: _pending, ...archived } = item;
        return { ...archived, updatedAt: selected.updatedAt };
      }), selected: { ...this.data.selected, [repositoryPath]: record.id } });
      return structuredClone(selected);
    });
  }

  /** Unregisters an incomplete workspace without deleting its files or recovery manifest. */
  forget(repositoryPath: string, id: string): Promise<void> {
    return this.serial(async () => {
      const record = this.match(repositoryPath, id);
      if (!record) return;
      const selected = { ...this.data.selected };
      if (selected[repositoryPath] === record.id) delete selected[repositoryPath];
      await this.persist({ ...this.data, records: this.data.records.filter(item => item !== record), selected });
    });
  }

  bind(repositoryPath: string, id: string, harness: HarnessId, threadId: string): Promise<ConversationWorktree> {
    return this.serial(async () => {
      const record = this.match(repositoryPath, id);
      const existing = this.data.records.find(item => item !== record && (item.threadId === threadId || Object.values(item.nativeThreads ?? {}).includes(threadId!)));
      if (!record || !validText(threadId) || (existing && existing !== record)) throw new Error('Invalid conversation thread binding.');
      if (!['codex', 'claude'].includes(harness)) throw new Error('Invalid conversation harness.');
      const bound = { ...record, nativeThreads: { ...record.nativeThreads, [harness]: threadId }, updatedAt: this.timestamp() };
      await this.persist({ ...this.data, records: this.data.records.map(item => item === record ? bound : item) });
      return structuredClone(bound);
    });
  }

  update(repositoryPath: string, id: string, changes: Pick<ConversationWorktree, 'fork' | 'threadId' | 'title' | 'harness' | 'nativeThreads' | 'stepScope' | 'archived' | 'headRecoveryPending'>): Promise<ConversationWorktree> {
    return this.serial(async () => {
      const record = this.match(repositoryPath, id); if (!record) throw new Error('Conversation not found.');
      if (changes.harness !== undefined && !['codex', 'claude'].includes(changes.harness)) throw new Error('Invalid conversation harness.');
      const next = { ...record, ...changes, updatedAt: this.timestamp() };
      await this.atomicJson(join(next.directory ?? join(this.conversationRoot, next.id), 'conversation.json'), next);
      await this.persist({ ...this.data, records: this.data.records.map(item => item === record ? next : item) });
      return structuredClone(next);
    });
  }

  relocate(repositoryPath: string, id: string, directory: string, threadId?: string): Promise<ConversationWorktree> {
    return this.serial(async () => {
      const record = this.match(repositoryPath, id); if (!record) throw new Error('Conversation not found.');
      const next = { ...record, directory, worktreePath: join(directory, 'worktree'), nativeThreads: { ...record.nativeThreads, ...(threadId ? { codex: threadId } : {}) }, updatedAt: this.timestamp() };
      await this.atomicJson(join(directory, 'conversation.json'), next);
      await this.persist({ ...this.data, records: this.data.records.map(item => item === record ? next : item) });
      return structuredClone(next);
    });
  }

  remove(repositoryPath: string, id: string, removeWorktree: boolean): Promise<void> {
    return this.serial(async () => {
      const record = this.match(repositoryPath, id); if (!record) throw new Error('Conversation not found.');
      if (removeWorktree) {
        if (record.legacy || record.worktreePath === repositoryPath || !record.worktreeBranch.startsWith('agent-git/conversation-')) throw new Error('Only an application-owned worktree can be removed.');
        if (await this.openRepository(record.worktreePath) !== repositoryPath || await this.git(record.worktreePath, ['symbolic-ref', '--short', 'HEAD']) !== record.worktreeBranch) throw new Error('The conversation worktree was changed outside the app.');
        if (await this.git(record.worktreePath, ['ls-files', '--others', '--ignored', '--exclude-standard'])) throw new Error('This worktree contains ignored files. Remove or back them up before deleting the worktree.');
        await this.git(repositoryPath, ['worktree', 'remove', '--force', '--', record.worktreePath]);
      }
      const selected = { ...this.data.selected }; if (selected[repositoryPath] === record.id) delete selected[repositoryPath];
      await this.persist({ ...this.data, records: this.data.records.filter(item => item !== record), selected });
      // Retain the local history, attachments, and branch so deletion remains recoverable.
      await this.atomicJson(join(record.directory ?? join(this.conversationRoot, record.id), 'deleted.json'), { ...record, deletedAt: new Date().toISOString(), removedWorktree: removeWorktree });
    });
  }
}

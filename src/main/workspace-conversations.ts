import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { ConversationData } from './conversation-data';
import { isWorkingDirectoryPathSafe } from './conversation-storage';
import type { CodexThreadHistory, CodexThreadSummary, ConversationAttachment, ConversationForkPhase, ConversationSearchResult, CreateBranchOptions, HarnessId, PullRequestHead, QueuedAgentContent, Repository, StorageMigrationInfo } from '../shared/types';
import { ConversationWorktrees, type ConversationWorktree } from './conversation-worktrees';
import { RepositoryBranchChangedError, RepositoryService, StepHistoryChangedError, type BranchSnapshot, type CarrySnapshot, type GitTarget, type StepHeadChange } from './repository';
import type { PreferencesStore } from './preferences';
import { runCommand } from './process';
import { isCommitId, isValidBranchName } from '../shared/branch-name';
import { t } from './i18n';
import { buildAgentPrompt } from '../shared/codeSnippets';
import { historyThroughStep } from './step-history';
import { conversationTitle, isDesktopPrompt } from './conversation-titles';
import { StorageMigrationJournal } from './storage-migration';

/**
 * Fork pull request heads live outside refs/heads and refs/remotes, so no branch list, prune, or publish target
 * mistakes them for a branch. A conversation's ref carries this marker into every conversation derived from it.
 */
const pullRequestRef = (remote: string, number: number) => `refs/agent-git/pull/${remote}/${number}`;
function parsePullRequestRef(ref?: string): { remote: string; number: number } | undefined {
  const match = ref?.match(/^refs\/agent-git\/pull\/(.+)\/([1-9]\d*)$/);
  return match ? { remote: match[1], number: Number(match[2]) } : undefined;
}

interface ThreadStore {
  threads(cwd: string): Promise<CodexThreadSummary[]>;
  readThread(cwd: string, id: string): Promise<CodexThreadHistory>;
  forkThread(sourceCwd: string, id: string, targetCwd: string): Promise<CodexThreadHistory>;
}

interface SharedConversationState {
  worktrees: ConversationWorktrees;
  data: ConversationData;
  services: Map<string, RepositoryService>;
  records: Map<string, ConversationWorktree>;
  summaries: Map<string, CodexThreadSummary>;
  legacyDrafts: Map<string, CodexThreadSummary[]>;
  /**
   * Applies the persisted default permission to a genuinely new conversation.
   * It resolves once the outcome is settled: it writes the mode on success and,
   * when persistence fails, leaves the conversation on Default and reports a
   * visible notice. It must not reject, so a failed default never discards the
   * conversation or silently elevates its permission.
   */
  seedConversation?: (context: { repositoryPath: string; conversationId: string }) => Promise<void>;
  confirmHeadChange?: (change: StepHeadChange) => Promise<boolean>;
  archivedConversation?: (repository: Repository) => Promise<void>;
}

export class PushDivergedError extends Error {
  constructor(readonly target: { remote: string; branch: string }, message: string) { super(message); }
}

/** The relocation committed, but reopening its new working directory needs recovery. */
export type StorageMigrationResult = { outcome: 'migrated'; repo: Repository; threadResumable: boolean }
  | { outcome: 'recovery-required'; threadResumable: boolean; workspacePath: string; error: string };

/** Switches conversation worktrees and their histories as one workspace operation. */
export class WorkspaceConversations {
  readonly worktrees: ConversationWorktrees;
  readonly data: ConversationData;
  private active?: ConversationWorktree;
  private service: RepositoryService;
  private restoredHistory?: CodexThreadHistory;
  private summaryCache: Map<string, CodexThreadSummary>;
  private legacyDrafts: Map<string, CodexThreadSummary[]>;
  private shared: SharedConversationState;
  private readonly migrationJournal: StorageMigrationJournal;

  constructor(private directory: string, private threads: ThreadStore, private preferences: PreferencesStore, conversationRoot = join(directory, 'agent-git'), private liveHistory?: (workspacePath: string) => Pick<CodexThreadHistory, 'messages' | 'notifications'> | undefined, shared?: SharedConversationState) {
    this.shared = shared ?? { data: new ConversationData(conversationRoot), worktrees: new ConversationWorktrees(join(directory, 'conversation-worktrees'), conversationRoot), services: new Map(), records: new Map(), summaries: new Map(), legacyDrafts: new Map() };
    this.data = this.shared.data;
    this.worktrees = this.shared.worktrees;
    this.summaryCache = this.shared.summaries;
    this.legacyDrafts = this.shared.legacyDrafts;
    this.migrationJournal = new StorageMigrationJournal(join(directory, 'storage-migrations'));
    this.service = this.newService();
  }

  get repository(): RepositoryService { return this.service; }
  get root(): string { return this.active?.repositoryPath ?? ''; }
  /** Registers the hook that seeds the persisted default permission onto new conversations. */
  onNewConversation(seed: (context: { repositoryPath: string; conversationId: string }) => Promise<void>): void { this.shared.seedConversation = seed; }
  onHeadChange(confirm: (change: StepHeadChange) => Promise<boolean>): void { this.shared.confirmHeadChange = confirm; }
  onHeadChangeArchived(notify: (repository: Repository) => Promise<void>): void { this.shared.archivedConversation = notify; }
  /** Retains this conversation while another view changes its selection. */
  forkCurrent(): WorkspaceConversations {
    this.record();
    return this.forkView();
  }
  /** Creates an independent window selection over the same stores and repository services. */
  forkView(): WorkspaceConversations {
    const fork = new WorkspaceConversations(this.directory, this.threads, this.preferences, this.data.root, this.liveHistory, this.shared);
    if (this.active) {
      fork.active = this.record();
      fork.service = this.service;
    }
    fork.restoredHistory = this.restoredHistory ? structuredClone(this.restoredHistory) : undefined;
    return fork;
  }
  private remember(record: ConversationWorktree): ConversationWorktree {
    // Registered worktree paths remain authoritative for existing conversations.
    // New conversations use ConversationData's safe storage key; old sessions are
    // never relocated implicitly because provider sessions bind their cwd exactly.
    const latest = this.shared.records.get(record.id);
    const selected = latest && latest.updatedAt > record.updatedAt ? latest : record;
    this.data.registerDirectory(selected.id, this.registeredDirectory(selected));
    if (selected === record) this.shared.records.set(record.id, record);
    return selected;
  }
  private newService(record?: ConversationWorktree) {
    const existing = record && this.shared.services.get(record.worktreePath);
    if (existing) return existing;
    const service = new RepositoryService(join(this.directory, 'repositories'), record?.worktreeBranch,
      record ? operation => this.targetFor(record, operation) : undefined, record ? join(this.directoryFor(record), 'steps') : undefined,
      record ? async () => {
        const current = this.remember(record);
        const history = this.liveHistory?.(record.worktreePath) ?? await this.history(current);
        return { messageIds: [...new Set(history.messages.filter(message => !message.id.startsWith('conversation:')).map(message => message.id))], notificationIds: [...new Set(history.notifications.map(notification => notification.id))], messageTextLengths: Object.fromEntries(history.messages.map(message => [message.id, message.text.length])), pendingNotifications: structuredClone(history.notifications.filter(notification => notification.status === 'running')) };
      } : undefined);
    if (record) this.shared.services.set(record.worktreePath, service);
    return service;
  }
  private record(): ConversationWorktree {
    if (!this.active) throw new Error(t('system.conversationNotLoaded'));
    return this.remember(this.active);
  }
  private assertWritable(record = this.record()): void {
    if (this.remember(record).archived) throw new Error(t('repo.archivedReadOnly'));
  }
  private directoryFor(record: ConversationWorktree): string {
    this.remember(record);
    return this.data.directory(record.id);
  }
  private registeredDirectory(record: ConversationWorktree): string {
    if (record.directory) return record.directory;
    const parent = dirname(record.worktreePath);
    // Only historical isolated paths encode the stable ID next to `worktree`.
    // Adopted shared checkouts must retain ConversationData's old root/id store.
    return !record.legacy && basename(parent) === record.id && basename(record.worktreePath) === 'worktree'
      ? parent : this.data.legacyDirectory(record.id);
  }
  scope(): string { return this.record().stepScope ?? this.record().threadId ?? this.record().id; }
  harness(): HarnessId { return this.record().harness ?? 'codex'; }
  private nativeThread(record: ConversationWorktree, harness = record.harness ?? 'codex'): string | undefined { return record.nativeThreads?.[harness]; }
  context() { const record = this.record(); return { repositoryPath: record.repositoryPath, conversationId: record.id, workspacePath: record.worktreePath, directory: this.directoryFor(record), harness: record.harness ?? 'codex' }; }
  async chooseHarness(harness: HarnessId): Promise<Repository> {
    this.assertWritable();
    if (!['codex', 'claude'].includes(harness)) throw new Error('Select Codex or Claude Code.');
    const record = this.record();
    if ((record.harness ?? 'codex') === harness) return this.present(await this.service.refresh());
    if (record.id !== this.record().id) throw new Error(t('system.conversationChanged'));
    const saved = await this.data.history(record.id);
    // Older histories predate per-message provider attribution. Preserve their
    // actual source before the selected harness changes.
    const priorHarness = record.harness ?? 'codex';
    const attributed = saved && { ...saved, messages: saved.messages.map(message => message.role === 'assistant' && !message.harness ? { ...message, harness: priorHarness } : message) };
    this.active = this.remember(await this.worktrees.update(record.repositoryPath, record.id, { harness }));
    const live = this.liveHistory?.(record.worktreePath);
    const messages = new Map((attributed?.messages ?? []).map(message => [message.id, message]));
    for (const message of live?.messages ?? []) messages.set(message.id, message.role === 'assistant' && !message.harness ? { ...message, harness: priorHarness } : message);
    const notifications = new Map((attributed?.notifications ?? []).map(notification => [notification.id, notification]));
    for (const notification of live?.notifications ?? []) notifications.set(notification.id, notification);
    const history = { messages: [...messages.values()], notifications: [...notifications.values()], thread: this.summary(this.active) };
    await this.data.write(record.id, 'history.json', history);
    this.restoredHistory = history;
    return this.present(await this.service.refresh());
  }
  runOptions(): { threadId: string } | { freshThread: true } {
    this.assertWritable();
    const record = this.record();
    const threadId = this.nativeThread(record);
    return threadId ? { threadId } : { freshThread: true };
  }
  private summary(record: ConversationWorktree): CodexThreadSummary {
    record = this.remember(record);
    const threadId = this.nativeThread(record), key = threadId ?? record.id;
    const cached = this.summaryCache.get(key);
    return { ...this.summaryCache.get(key), id: record.id, localId: record.id, threadId,
      ...conversationTitle({ title: cached?.title ?? '', preview: cached?.preview ?? '', titleSource: cached?.titleSource }, [], t('harness.untitledThread'), record.title),
      cwd: record.worktreePath, repositoryPath: record.repositoryPath, branch: record.branch, harness: record.harness ?? 'codex', archived: record.archived,
      createdAt: record.createdAt, updatedAt: record.updatedAt, source: threadId ? record.harness === 'claude' ? 'claude' : 'appServer' : 'local' };
  }
  private async history(record: ConversationWorktree): Promise<CodexThreadHistory> {
    record = this.remember(record);
    const saved = await this.data.history(record.id);
    let history: CodexThreadHistory = saved ?? { thread: this.summary(record), messages: [], notifications: [] };
    if (record.archived) return { ...history, thread: { ...history.thread, ...this.summary(record) }, messages: [this.data.identity(record.id), ...history.messages.filter(message => !message.id.startsWith('conversation:'))] };
    const live = this.liveHistory?.(record.worktreePath);
    if (live) {
      history = { ...history, messages: [...new Map([...history.messages, ...live.messages].map(message => [message.id, message])).values()], notifications: [...new Map([...history.notifications, ...live.notifications].map(notification => [notification.id, notification])).values()] };
    } else if (this.nativeThread(record) && record.harness !== 'claude') {
      try {
        const remote = await this.threads.readThread(record.worktreePath, this.nativeThread(record)!);
        const messages = new Map(history.messages.map(message => [message.id, message]));
        const matched = new Set<string>();
        for (const message of remote.messages) {
          const local = messages.get(message.id) ?? [...messages.values()].find(item => !matched.has(item.id) && item.role === message.role && (
            item.text === message.text || (item.snippets?.length && item.role === 'user' && message.text.includes(buildAgentPrompt('', item.snippets))) ||
            (item.role === 'user' && !!item.text && isDesktopPrompt(message.text) && message.text.endsWith(buildAgentPrompt(item.text, item.snippets)))
          ));
          const id = local?.id ?? message.id;
          matched.add(id);
          messages.set(id, { ...message, id, ...(message.role === 'assistant' ? { harness: local?.harness ?? record.harness ?? 'codex' } : {}), ...(local ? { text: local.text, createdAt: local.createdAt, createdAtEstimated: local.createdAtEstimated ?? (message.createdAtEstimated && local.createdAt === message.createdAt), ...(local.userInput ? { userInput: true } : {}) } : {}), ...(local?.attachments ? { attachments: local.attachments } : {}), ...(local?.snippets ? { snippets: local.snippets } : {}), ...(local?.source ? { source: local.source } : {}) });
        }
        const notifications = new Map(history.notifications.map(notification => [notification.id, notification]));
        for (const notification of remote.notifications) {
          const local = notifications.get(notification.id);
          notifications.set(notification.id, { ...notification, ...(local ? { createdAt: local.createdAt, createdAtEstimated: local.createdAtEstimated ?? (notification.createdAtEstimated && local.createdAt === notification.createdAt) } : {}) });
        }
        history = { ...remote, messages: [...messages.values()], notifications: [...notifications.values()] };
        this.summaryCache.set(this.nativeThread(record)!, remote.thread);
      } catch (error) { throw error; }
    }
    record = this.remember(record);
    const identity = this.data.identity(record.id);
    const threadId = this.nativeThread(record);
    history = { ...history, thread: { ...this.summary(record), ...history.thread, ...conversationTitle(history.thread, history.messages, t('harness.untitledThread'), record.title), id: record.id, localId: record.id, threadId, cwd: record.worktreePath, repositoryPath: record.repositoryPath, branch: record.branch, harness: record.harness ?? 'codex' }, messages: [identity, ...history.messages.filter(message => !message.id.startsWith('conversation:'))] };
    this.summaryCache.set(threadId ?? record.id, history.thread);
    if (!live) await this.data.write(record.id, 'history.json', history);
    return history;
  }
  async current(): Promise<CodexThreadHistory> { return this.history(this.record()); }
  async rename(id: string, title: string): Promise<CodexThreadSummary> {
    if (typeof title !== 'string' || !title.trim() || title.length > 240 || /[\0\r\n]/.test(title)) throw new Error('Use a single-line conversation title of at most 240 characters.');
    const root = this.record().repositoryPath;
    const record = (await this.worktrees.list(root)).find(item => item.id === id || item.threadId === id || Object.values(item.nativeThreads ?? {}).includes(id));
    if (!record) throw new Error('Conversation not found.');
    this.assertWritable(record);
    const updated = this.remember(await this.worktrees.update(root, record.id, { title: title.trim() }));
    if (this.active?.id === updated.id) this.active = updated;
    const saved = await this.data.history(record.id);
    if (saved) await this.data.write(record.id, 'history.json', { ...saved, thread: { ...saved.thread, title: updated.title } });
    return this.summary(updated);
  }
  async search(query: string): Promise<ConversationSearchResult[]> {
    if (typeof query !== 'string' || query.length > 500 || query.includes('\0')) throw new Error('Invalid conversation search.');
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return [];
    const results: ConversationSearchResult[] = [];
    const records = (await this.worktrees.list(this.record().repositoryPath)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const item of records) {
      const record = this.remember(item);
      const history = await this.data.history(record.id);
      const summary = this.summary(record);
      const thread = { ...history?.thread, ...summary, ...conversationTitle(history?.thread ?? summary, history?.messages ?? [], t('harness.untitledThread'), record.title) };
      const message = history?.messages.find(item => item.text.toLocaleLowerCase().includes(needle));
      const text = message?.text ?? `${thread.title}\n${thread.preview}\n${thread.branch ?? ''}\n${thread.localId}`;
      const index = text.toLocaleLowerCase().indexOf(needle);
      if (index < 0) continue;
      const start = Math.max(0, index - 80), end = Math.min(text.length, index + needle.length + 160);
      results.push({ thread, snippet: `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`, messageId: message?.id });
      if (results.length >= 60) break;
    }
    return results;
  }
  async startHistory(): Promise<CodexThreadHistory> {
    const record = this.record(), saved = await this.data.history(record.id);
    return saved ?? this.history(record);
  }
  /** Reads a registered conversation's local snapshot without selecting it or contacting a provider. */
  async localSnapshot(expected: { workspacePath: string; conversationId: string }) {
    const found = await this.worktrees.find(expected);
    if (!found) throw new Error(t('system.conversationChanged'));
    const record = this.remember(found);
    if (!record.archived && !Object.values(record.nativeThreads ?? {}).some(Boolean) && !record.legacy && !await this.registeredDirectoryIsInCurrentRoot(record) && record.worktreePath !== join(this.data.defaultDirectory(record.id), 'worktree')) throw new Error('Open this legacy conversation once to finish its storage migration, then connect Discord using its updated workspace path.');
    const saved = await this.data.history(record.id);
    const latest = await this.worktrees.find(expected);
    if (!latest || latest.repositoryPath !== record.repositoryPath || latest.directory !== record.directory) throw new Error(t('system.conversationChanged'));
    const summary = this.summary(latest);
    const history: CodexThreadHistory = saved ?? { thread: summary, messages: [], notifications: [] };
    return { context: { repositoryPath: record.repositoryPath, conversationId: record.id, workspacePath: record.worktreePath }, history: { ...history, thread: { ...history.thread, ...summary, ...conversationTitle(history.thread, history.messages, t('harness.untitledThread'), latest.title) } } };
  }
  activatedHistory(): CodexThreadHistory {
    if (!this.restoredHistory) throw new Error(t('system.conversationNotLoaded'));
    const record = this.record();
    return { ...this.restoredHistory, thread: { ...this.restoredHistory.thread, ...this.summary(record) } };
  }

  present(repo: Repository): Repository {
    const record = this.active && this.record();
    if (!record || repo.path !== record.worktreePath) return repo;
    const matches = repo.branches.filter(branch => branch.name === record.branch);
    const logicalBranchRef = record.ref ?? (matches.length === 1 ? matches[0].ref : undefined);
    return { ...repo, name: basename(record.repositoryPath), repositoryPath: record.repositoryPath,
      logicalBranch: record.branch, ...(logicalBranchRef ? { logicalBranchRef } : {}), conversationId: this.scope(), localConversationId: record.id, conversationDirectory: this.directoryFor(record), harness: record.harness ?? 'codex', archived: repo.archived ?? record.archived,
      branches: repo.branches.filter(branch => !branch.name.startsWith('agent-git/conversation-')) };
  }

  private async activate(record: ConversationWorktree, candidate?: RepositoryService, knownHistory?: CodexThreadHistory, completeHeadRecovery?: { sourceIds: string[]; branch: string; head: string }): Promise<Repository> {
    const previous = this.active;
    try {
      if (!candidate) await this.migrationJournal.recover(record, this.data.defaultDirectory(record.id));
      if (!candidate && !record.archived && !Object.values(record.nativeThreads ?? {}).some(Boolean) && !record.legacy && !await this.registeredDirectoryIsInCurrentRoot(record) && record.worktreePath !== join(this.data.defaultDirectory(record.id), 'worktree')) record = await this.migrate(record);
      const history = knownHistory ?? await this.history(record);
      const service = candidate ?? this.newService(record);
      const retainedLiveService = !!service.currentPath && !!this.liveHistory?.(record.worktreePath);
      if (!service.currentPath) await service.open(record.worktreePath);
      else if (!candidate && !retainedLiveService) await service.captureExternalChanges();
      const actual = await service.refresh();
      if (actual.archived && (!record.archived || record.headRecoveryPending)) return this.resumeArchivedHeadChange(service, actual, record);
      if (!record.archived && actual.branch !== record.worktreeBranch) throw new RepositoryBranchChangedError(record.worktreeBranch, actual.branch);
      record = this.remember(record);
      const repo = retainedLiveService ? actual : await service.setConversation(record.stepScope ?? record.threadId ?? record.id, record.id);
      const selected = await this.worktrees.select(record.repositoryPath, record.id, completeHeadRecovery);
      this.active = this.remember(selected); this.service = service;
      this.summaryCache.set(history.thread.id, history.thread);
      this.restoredHistory = { ...history, thread: { ...history.thread, ...this.summary(this.record()) } };
      return this.present(repo);
    } catch (error) {
      if (previous) await this.worktrees.select(previous.repositoryPath, previous.id).catch(() => {});
      if (error instanceof StepHistoryChangedError) return this.recoverHeadChange(error);
      throw error;
    }
  }

  private async resumeArchivedHeadChange(service: RepositoryService, archived: Repository, record?: ConversationWorktree): Promise<Repository> {
    const currentHead = (await runCommand('git', ['rev-parse', '--verify', 'HEAD'], { cwd: archived.path })).trim();
    const branch = (await runCommand('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: archived.path })).trim();
    const expectedBranch = record?.headRecoveryPending?.branch ?? archived.branch;
    if (branch !== expectedBranch) throw new RepositoryBranchChangedError(expectedBranch, branch);
    const confirmedHead = record?.headRecoveryPending?.head ?? archived.archived!.currentHead;
    return this.recoverHeadChange(new StepHistoryChangedError({ workspacePath: archived.path, branch, previousHead: archived.archived!.previousHead, currentHead, stepCount: archived.steps.length, conversationIds: [...new Set(archived.steps.flatMap(step => step.conversationId ? [step.conversationId] : []))] }, service), currentHead === confirmedHead);
  }

  /** Preserves the obsolete conversation and continues from the checkout the user actually has. */
  private async recoverHeadChange(error: StepHistoryChangedError, confirmed = false): Promise<Repository> {
    const { change, service } = error;
    if (!confirmed) {
      if (!this.shared.confirmHeadChange) throw error;
      if (!await this.shared.confirmHeadChange(change)) throw new Error(t('repo.archiveCancelled'));
    }
    const root = await this.worktrees.openRepository(change.workspacePath);
    const records = (await this.worktrees.list(root)).filter(record => record.worktreePath === change.workspacePath);
    const sourceRecord = records.find(record => record.id === this.active?.id) ?? records[0];
    const histories = new Map<string, CodexThreadHistory>();
    for (const record of records) histories.set(record.id, await this.history(record));
    const legacyIds = records.length ? [] : [...new Set(change.conversationIds.length ? change.conversationIds : [this.preferences.getConversation(root) ?? this.preferences.getConversationDraft(root) ?? `draft:${randomUUID()}`])];
    const legacyHistories = new Map<string, CodexThreadHistory>();
    for (const id of legacyIds) {
      const saved = await this.data.history(id);
      const history = saved ?? (!id.startsWith('draft:') ? await this.threads.readThread(change.workspacePath, id) : undefined);
      if (history) legacyHistories.set(id, history);
    }
    // An independent state directory observes current files without reusing or changing old Steps.
    await mkdir(join(this.directory, 'head-recovery'), { recursive: true, mode: 0o700 });
    const temporary = await mkdtemp(join(this.directory, 'head-recovery', 'snapshot-'));
    try {
      const fresh = new RepositoryService(temporary);
      const current = await fresh.open(change.workspacePath);
      if (current.head !== change.currentHead || current.branch !== change.branch) throw new Error(t('repo.archiveChanged'));
      const carry = await fresh.exportCarry();
      const archived = await service.archiveHeadChange(change);
      if (!archived.archived) throw new Error(t('repo.archiveChanged'));
      if (!records.length) {
        for (const id of legacyIds) {
          const existing = await this.worktrees.get(root, id);
          const archivedId = existing && existing.worktreePath !== change.workspacePath ? `draft:${randomUUID()}` : id;
          let record = await this.worktrees.adopt(root, change.workspacePath, change.branch, archivedId);
          if (archivedId !== id) record = await this.worktrees.update(root, record.id, { stepScope: id });
          records.push(record);
          this.shared.services.set(record.worktreePath, service);
          this.remember(record);
          histories.set(record.id, legacyHistories.get(id) ?? { thread: this.summary(record), messages: [], notifications: [] });
        }
      }
      const priorRecovery = records.find(record => record.headRecoveryPending)?.headRecoveryPending;
      const recovery = priorRecovery?.head === change.currentHead && priorRecovery.branch === change.branch ? priorRecovery : { branch: change.branch, head: change.currentHead, replacementId: `draft:${randomUUID()}` };
      for (const record of records) {
        const frozen = this.remember(await this.worktrees.update(root, record.id, { archived: archived.archived, headRecoveryPending: recovery }));
        const history = histories.get(record.id)!;
        await this.data.write(record.id, 'history.json', { ...history, thread: { ...history.thread, ...this.summary(frozen) } });
        await this.shared.archivedConversation?.({ ...archived, repositoryPath: root, localConversationId: frozen.id, conversationId: frozen.stepScope ?? frozen.threadId ?? frozen.id });
      }
      const replacement = await this.create(root, sourceRecord?.branch ?? change.branch, { startPoint: change.currentHead || undefined, ref: sourceRecord?.ref, harness: sourceRecord?.harness, carry: { ...carry, sourceBranch: sourceRecord?.branch ?? change.branch }, headRecovery: { ...recovery, sourceIds: records.map(record => record.id) } });
      for (const record of records) {
        const completed = await this.worktrees.get(root, record.id);
        if (completed) this.remember(completed);
      }
      return replacement;
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }

  private async registeredDirectoryIsInCurrentRoot(record: ConversationWorktree): Promise<boolean> {
    const registered = this.registeredDirectory(record);
    const root = await realpath(this.data.root).catch(() => resolve(this.data.root));
    const directory = await realpath(registered).catch(() => resolve(registered));
    const path = relative(root, directory);
    return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !path.includes(`..${sep}`));
  }

  private async migrate(record: ConversationWorktree): Promise<ConversationWorktree> {
    return (await this.relocateStorage(record)).record;
  }

  /**
   * Moves a conversation's isolated storage to its stable hashed directory, preserving
   * history, Steps, attachments, and branch refs. Only unbound conversations can move.
   * A journal written before copying lets a later activation restore the source until
   * the registry commits, or reopen the committed destination. Interrupted copies are
   * archived. Conflicting paths or changed branches require explicit manual recovery.
   */
  private async relocateStorage(record: ConversationWorktree): Promise<{ record: ConversationWorktree; threadPreserved: boolean }> {
    if (Object.values(record.nativeThreads ?? {}).some(Boolean)) throw new Error(t('system.storageMigrationProviderBound'));
    const oldDirectory = this.directoryFor(record), directory = this.data.defaultDirectory(record.id), target = join(directory, 'worktree');
    const history = await this.history(record);
    const oldPrefix = createHash('sha256').update(record.worktreePath).digest('hex').slice(0, 16);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // A leftover target from an interrupted earlier attempt must not be blended with the
    // source through a skip-on-conflict copy, which would mix old and new data. Refuse and
    // retain that directory so the user or a recovery flow can resolve it explicitly.
    const residue = (await readdir(directory).catch(() => [])).filter(name => name !== 'worktree');
    const priorSteps = residue.includes('steps');
    const targetExists = await lstat(target).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
    if (targetExists || residue.some(name => name !== 'steps') || (priorSteps && (await readdir(join(directory, 'steps')).catch(() => [])).length)) {
      throw new Error(t('system.storageMigrationTargetOccupied', { directory }));
    }
    const localSteps = join(oldDirectory, 'steps');
    const fallbackSteps = join(this.directory, 'repositories', createHash('sha256').update(record.worktreePath).digest('hex'));
    const oldState = await readdir(localSteps).then(() => localSteps, () => fallbackSteps);
    const steps = join(directory, 'steps');
    // The whole explanation store is rewritten below once the new worktree path is known;
    // reject a malformed store now, with the same shape rules AiActions.readStore applies,
    // instead of copying it and later failing mid-rewrite or claiming a lossless move.
    let explanations: { version: 1; threads: { workspacePath?: unknown }[] } | undefined;
    try {
      const parsed = JSON.parse(await readFile(join(oldDirectory, 'explanations.json'), 'utf8'));
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.threads) || parsed.threads.some((thread: unknown) => !thread || typeof thread !== 'object' || Array.isArray(thread))) throw new Error(t('system.storageMigrationExplanationsInvalid'));
      explanations = parsed;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }

    // Track exactly the destination entries and worktree move this operation performs so a
    // failure removes only its own partial target and never discards unrelated files. A
    // deterministic cleanup keeps an ordinary caught error from leaving residue that would
    // make every later retry fail the occupied-target guard.
    await this.migrationJournal.begin(record, oldDirectory, directory);
    const created = new Set<string>();
    let worktreeMoved = false;
    const rollback = async () => {
      this.data.registerDirectory(record.id, oldDirectory);
      if (worktreeMoved) {
        try { await runCommand('git', ['worktree', 'move', '--', target, record.worktreePath], { cwd: record.repositoryPath }); worktreeMoved = false; }
        catch (moveError) {
          // The worktree is stranded at the target. Surface the real recoverable paths
          // instead of silently discarding the failure, and keep the copied state.
          throw new Error(t('system.storageMigrationRollbackFailed', { from: target, to: record.worktreePath, error: moveError instanceof Error ? moveError.message : String(moveError) }));
        }
      }
      for (const name of created) await rm(join(directory, name), { recursive: true, force: true });
      // The occupied-target guard admits only an absent or empty prior steps directory, so
      // removing the steps directory here never discards unrelated pre-existing Steps.
      await rm(steps, { recursive: true, force: true });
      await this.migrationJournal.complete(record.id);
    };

    try {
      for (const entry of await readdir(oldDirectory, { withFileTypes: true }).catch(() => [])) {
        if (entry.name === 'worktree' || entry.name === 'steps' || entry.name === 'explanations.json') continue;
        created.add(entry.name);
        await cp(join(oldDirectory, entry.name), join(directory, entry.name), { recursive: true, errorOnExist: true, force: false });
      }
      await cp(oldState, steps, { recursive: true }).catch(error => { if (error.code !== 'ENOENT') throw error; });
      for (const file of await readdir(steps).catch(() => [])) if (file.endsWith('.json')) {
        const path = join(steps, file), state = JSON.parse(await readFile(path, 'utf8'));
        state.repositoryPath = target; await writeFile(path, JSON.stringify(state, null, 2), { mode: 0o600 });
      }
      await runCommand('git', ['worktree', 'move', '--', record.worktreePath, target], { cwd: record.repositoryPath });
      worktreeMoved = true;
      const threadId = record.threadId;
      const threadPreserved = true;
      const newPrefix = createHash('sha256').update(target).digest('hex').slice(0, 16);
      const refs = (await runCommand('git', ['for-each-ref', '--format=%(refname)%00%(objectname)', `refs/agent-git/${oldPrefix}/`], { cwd: target })).trim().split('\n').filter(Boolean);
      for (const ref of refs) { const [name, object] = ref.split('\0'); await runCommand('git', ['update-ref', name.replace(oldPrefix, newPrefix), object], { cwd: target }); }
      // Do not publish the target directory yet. Readers may still hold the old
      // registry snapshot; relocation writes below use the explicit destination.
      // Rewrite the explanation store's validated workspacePath so AiActions.readStore,
      // which requires thread.workspacePath to equal the current worktree, still loads.
      if (explanations) {
        // This generated file is not handled by the copy loop. Track it before writing
        // so a later failure cannot leave retry-blocking residue behind.
        created.add('explanations.json');
        for (const thread of explanations.threads) if (thread.workspacePath === record.worktreePath) thread.workspacePath = target;
        await writeFile(join(directory, 'explanations.json'), JSON.stringify(explanations, null, 2), { mode: 0o600 });
      }
      const relocatedHistory = structuredClone(history);
      for (const message of relocatedHistory.messages) for (const attachment of message.attachments ?? []) {
        if (attachment.path === join(oldDirectory, 'tmp') || attachment.path.startsWith(`${join(oldDirectory, 'tmp')}${sep}`)) attachment.path = join(directory, 'tmp', relative(join(oldDirectory, 'tmp'), attachment.path));
      }
      await this.data.writeAt(directory, 'history.json', { ...relocatedHistory, thread: { ...relocatedHistory.thread, cwd: target, id: record.id, localId: record.id, threadId } });
      const relocated = await this.worktrees.relocate(record.repositoryPath, record.id, directory, threadId);
      // Publish the new record before its directory mapping. A reader holding an old
      // record now resolves it through this newer shared record instead of restoring
      // the source mapping after the registry commit.
      this.shared.records.set(relocated.id, relocated);
      this.data.registerDirectory(relocated.id, directory);
      // The registry is committed. A remaining journal is safe to finalize when the
      // destination is reopened; cleanup failure must not roll back committed state.
      await this.migrationJournal.complete(record.id).catch(() => {});
      return { record: relocated, threadPreserved };
    } catch (error) { await rollback(); throw error; }
  }

  /** The PATH-safe directory this conversation would move to, or undefined when that target is itself unsafe. */
  private safeMigrationTarget(record: ConversationWorktree): string | undefined {
    const target = join(this.data.defaultDirectory(record.id), 'worktree');
    return isWorkingDirectoryPathSafe(target) ? target : undefined;
  }

  /** True when a registered conversation lives at a working directory that breaks `npm` PATH discovery. */
  private pathIsUnsafe(record: ConversationWorktree): boolean {
    return !record.legacy && record.worktreePath !== record.repositoryPath
      && record.worktreeBranch.startsWith('agent-git/conversation-')
      && !isWorkingDirectoryPathSafe(record.worktreePath);
  }

  /** True when an unsafe conversation can actually be moved somewhere safe and different. */
  private usesUnsafeStorage(record: ConversationWorktree): boolean {
    return this.pathIsUnsafe(record)
      && record.worktreePath !== join(this.data.defaultDirectory(record.id), 'worktree')
      && !!this.safeMigrationTarget(record);
  }

  /**
   * Reports whether the active conversation can be upgraded to a PATH-safe storage
   * directory, so a user-facing control can offer the migration explicitly. This is an
   * advisory, synchronous summary; `migrateStorage` performs the authoritative
   * pre-migration checks before it moves anything.
   *
   * `reason` explains an ineligible conversation: `legacy`/`shared` for adopted or
   * shared checkouts, `safe` when the path already works with `npm`, and `target-unsafe`
   * when the path is broken but no safe destination exists (for example a conversation
   * already at its default directory inside a root that itself contains the delimiter),
   * so the preview never claims compatibility for a still-broken path.
   */
  storageMigration(): StorageMigrationInfo {
    const record = this.record();
    if (record.legacy || record.worktreePath === record.repositoryPath) return { eligible: false, reason: record.legacy ? 'legacy' : 'shared', resumableThread: false };
    // A path that already works with npm needs no move; report it as safe.
    if (!this.pathIsUnsafe(record)) return { eligible: false, reason: 'safe', resumableThread: true };
    // `thread/read` is not a writer lease. Preserve every native provider cwd once it
    // has been bound, rather than gambling on a point-in-time idle status.
    if (Object.values(record.nativeThreads ?? {}).some(Boolean)) return { eligible: false, reason: 'provider-bound', resumableThread: false };
    // The path is broken, but there is no safe destination to move it to (the configured
    // root is itself unsafe, or the conversation is already at its default directory).
    if (!this.usesUnsafeStorage(record)) return { eligible: false, reason: 'target-unsafe', resumableThread: false };
    return { eligible: true, resumableThread: true };
  }

  /**
   * Explicitly, and only when the conversation is idle, moves the active conversation
   * off an unsafe working directory. This is never invoked implicitly: a live thread is
   * never relocated without a user request, and the caller must serialize navigation and
   * exclude active, queued, or awaiting-approval work before calling this method.
   *
   * All preconditions are verified before any directory, worktree, or registry change:
   * the conversation must still use an unsafe path, a safe destination must exist, and
   * no native provider may be bound. Provider status is not an exclusive writer lease;
   * bound conversations keep their original cwd and use an npm-compatible alias.
   *
   * The stable conversation ID, history, Steps, and attachments are preserved. The
   * returned `threadResumable` flag indicates that no existing provider binding is lost.
   */
  async migrateStorage(): Promise<StorageMigrationResult> {
    this.assertWritable();
    const record = this.record();
    if (record.legacy || record.worktreePath === record.repositoryPath) throw new Error(t('system.storageMigrationShared'));
    if (Object.values(record.nativeThreads ?? {}).some(Boolean)) throw new Error(t('system.storageMigrationProviderBound'));
    if (!this.pathIsUnsafe(record)) throw new Error(t('system.storageMigrationUnneeded'));
    if (!this.usesUnsafeStorage(record)) throw new Error(t('system.storageMigrationTargetUnsafe'));
    await this.service.captureExternalChanges();
    const oldWorktreePath = record.worktreePath;
    const { record: migrated, threadPreserved } = await this.relocateStorage(record);
    // The cached service still points at the now-moved working directory; drop it so a
    // fresh service opens the relocated worktree and the stale entry cannot be reused.
    this.shared.services.delete(oldWorktreePath);
    const service = this.newService(migrated);
    try {
      await service.open(migrated.worktreePath);
      const repo = await this.activate(migrated, service);
      return { outcome: 'migrated', repo, threadResumable: threadPreserved };
    } catch (error) {
      // The registry has committed to the new location. Never retain the old service,
      // whose currentPath points at the moved worktree; retain a recoverable relocated
      // record for the IPC layer to reopen after retiring the stale runtime.
      this.shared.services.delete(oldWorktreePath);
      this.active = migrated;
      this.service = service;
      const history = this.restoredHistory ?? { thread: this.summary(migrated), messages: [], notifications: [] };
      this.restoredHistory = { ...history, thread: { ...history.thread, ...this.summary(migrated) } };
      return { outcome: 'recovery-required', threadResumable: threadPreserved, workspacePath: migrated.worktreePath, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Reopens a relocation whose first post-move activation failed. */
  async recoverMigratedStorage(): Promise<Repository> {
    const record = this.record();
    const saved = await this.data.history(record.id);
    const service = this.newService(record);
    await service.open(record.worktreePath);
    return this.activate(record, service, saved);
  }

  private async create(root: string, branch: string, options: { startPoint?: string; ref?: string; carry?: CarrySnapshot; branchSnapshot?: BranchSnapshot; legacyId?: string; legacyPath?: string; harness?: HarnessId; prepareDraft?: (id: string) => Promise<void>; headRecovery?: { sourceIds: string[]; branch: string; head: string; replacementId: string } } = {}): Promise<Repository> {
    const previous = this.active;
    let created: ConversationWorktree | undefined;
    try {
      let record = await this.worktrees.create(root, branch, { startPoint: options.startPoint ?? options.ref, ref: options.ref, scopeId: options.headRecovery?.replacementId ?? options.legacyId, pending: true, harness: options.legacyId ? 'codex' : options.harness ?? previous?.harness ?? 'codex' });
      created = record;
      const candidate = this.newService(record);
      await candidate.open(record.worktreePath);
      let history: CodexThreadHistory | undefined;
      if (options.legacyId && !options.legacyId.startsWith('draft:')) {
        history = await this.threads.forkThread(options.legacyPath ?? root, options.legacyId, record.worktreePath);
        record = await this.worktrees.bind(root, record.id, 'codex', history.thread.id);
        await this.data.write(record.id, 'history.json', history);
        history = await this.history(record);
      }
      await candidate.setConversation(record.stepScope ?? record.threadId ?? record.id);
      if (options.branchSnapshot) await candidate.importBranch(options.branchSnapshot);
      if (options.carry) await candidate.importCarry(options.carry);
      if (options.prepareDraft) await options.prepareDraft(record.id);
      if (options.headRecovery) {
        const source = await this.worktrees.get(root, options.headRecovery.sourceIds[0]);
        if (!source) throw new Error(t('repo.archiveChanged'));
        const currentHead = (await runCommand('git', ['rev-parse', '--verify', 'HEAD'], { cwd: source.worktreePath })).trim();
        const currentBranch = (await runCommand('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: source.worktreePath })).trim();
        if (currentHead !== options.headRecovery.head || currentBranch !== options.headRecovery.branch) throw new Error(t('repo.archiveChanged'));
      }
      const repo = await this.activate(record, candidate, history, options.headRecovery);
      // Adopted legacy conversations keep their existing (possibly absent) mode; only
      // genuinely new conversations receive the persisted default permission. The hook
      // owns the outcome: it applies the default, or falls back to Default with a visible
      // notice, and is contracted never to reject. The conversation is already activated
      // here, so this guard enforces that contract defensively — a misbehaving hook can
      // never undo a created conversation or reach the rollback below.
      if (!options.legacyId && this.shared.seedConversation) {
        await this.shared.seedConversation({ repositoryPath: record.repositoryPath, conversationId: record.id }).catch(() => {});
      }
      return repo;
    } catch (error) {
      if (created) {
        this.shared.services.delete(created.worktreePath);
        this.shared.records.delete(created.id);
        await this.worktrees.forget(root, created.id).catch(() => {});
      }
      if (previous) await this.worktrees.select(previous.repositoryPath, previous.id).catch(() => {});
      throw error;
    }
  }

  async open(path: string, options: { captureCurrent?: boolean } = {}): Promise<Repository> {
    try {
      const root = await this.worktrees.openRepository(path);
      if (this.service.currentPath && options.captureCurrent !== false) await this.service.captureExternalChanges();
      const source = this.newService();
      // An explicit conversation worktree restores that window's selection, independently
      // of whichever conversation another window selected most recently for the project.
      const requested = await realpath(path);
      const selected = (await this.worktrees.list(root)).find(record => record.worktreePath === requested && (requested !== root || !record.archived))
        ?? await this.worktrees.current(root);
      if (selected) {
        try {
          const initial = await source.open(root);
          if (initial.archived) {
            const records = (await this.worktrees.list(root)).filter(record => record.worktreePath === root);
            const pending = records.find(record => record.headRecoveryPending);
            if (pending || !records.some(record => record.archived)) return this.resumeArchivedHeadChange(source, initial, pending);
          }
          this.legacyDrafts.set(root, await source.draftConversations(root));
        }
        catch (error) { if (error instanceof StepHistoryChangedError) throw error; /* The original checkout may change independently of isolated conversations. */ }
        return this.activate(selected);
      }
      const initial = await source.open(root);
      if (initial.archived) return this.resumeArchivedHeadChange(source, initial);
      this.legacyDrafts.set(root, await source.draftConversations(root));
      let id = this.preferences.getConversation(root);
      if (id === undefined) {
        const legacy = await this.threads.threads(root).catch(() => []);
        id = legacy[0]?.id ?? null;
      }
      if (id === null) id = this.preferences.getConversationDraft(root) ?? null;
      // Old conversations share a checkout. Copy its present contents once; keep the original intact.
      const carry = await source.exportCarry();
      return this.create(root, initial.branch, { legacyId: id ?? undefined, legacyPath: root, carry });
    } catch (error) { if (error instanceof StepHistoryChangedError) return this.recoverHeadChange(error); throw error; }
  }

  async select(id: string | null, options: { captureCurrent?: boolean } = {}): Promise<Repository> {
    try {
      const active = this.record();
      if (options.captureCurrent !== false) await this.service.captureExternalChanges();
      if (id === null) {
        // A new conversation starts from the freshly fetched default branch, not from whatever branch is open.
        const base = await this.defaultBase(active.repositoryPath);
        // Started from a fetched origin/<branch>, the logical branch is that remote-tracking ref (like opening origin/main),
        // so it never silently follows a stale or diverged local <branch>. Without a remote, the local branch is used.
        if (base) return this.create(active.repositoryPath, base.remote ? `origin/${base.branch}` : base.branch, { startPoint: base.commit, ...(base.remote ? { ref: `refs/remotes/origin/${base.branch}` } : {}) });
        return this.create(active.repositoryPath, active.branch, { ref: active.ref });
      }
      const record = await this.worktrees.get(active.repositoryPath, id);
      if (record) return this.activate(record);
      // Legacy thread ownership is checked before allocating a replacement worktree.
      const history = id.startsWith('draft:') ? undefined : await this.threads.readThread(active.repositoryPath, id);
      const source = this.newService();
      const repo = await source.open(active.repositoryPath);
      if (!history) await source.readDraftConversation(active.repositoryPath, id);
      return this.create(active.repositoryPath, repo.branch, { legacyId: id, carry: await source.exportCarry() });
    } catch (error) { if (error instanceof StepHistoryChangedError) return this.recoverHeadChange(error); throw error; }
  }

  /**
   * The default branch to start a new conversation from: fetch origin's default branch (origin/HEAD, then main,
   * then master) and use its newest commit. Offline or without a remote, fall back to the locally known
   * origin/<branch> or <branch>; undefined means no default branch exists and the caller keeps the current one.
   */
  private async defaultBase(root: string): Promise<{ branch: string; commit: string; remote: boolean } | undefined> {
    const git = async (args: string[]) => (await runCommand('git', args, { cwd: root, timeout: 120_000 })).trim();
    const hasOrigin = !!await git(['remote', 'get-url', '--', 'origin']).catch(() => '');
    const head = hasOrigin ? (await git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).catch(() => '')).replace(/^refs\/remotes\/origin\//, '') : '';
    const candidates = [...new Set([head, 'main', 'master'].filter(Boolean))];
    for (const branch of candidates) {
      if (hasOrigin) {
        // Fetching only the default branch keeps this fast; failures (offline, missing branch) fall through to local refs.
        const fetched = await git(['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]).then(() => true, () => false);
        if (fetched) { const commit = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]).catch(() => ''); if (commit) return { branch, commit, remote: true }; }
      }
    }
    for (const branch of candidates) for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
      const commit = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch(() => '');
      if (commit) return { branch, commit, remote: ref.startsWith('refs/remotes/') };
    }
    return undefined;
  }

  async checkoutBranch(branch: string, mode?: 'carry' | 'hide', target?: { ref: string; remote: boolean; allowLegacy?: boolean }): Promise<Repository> {
    const active = this.record();
    if (active.archived && mode !== 'hide') this.assertWritable(active);
    if (mode !== undefined && mode !== 'carry' && mode !== 'hide') throw new Error(t('repo.invalidBranch'));
    // A remote-tracking branch opens or resumes its own isolated conversation. carry would combine the
    // current conversation's work into that remote target, so only hide is supported here.
    if (target?.remote && mode !== 'hide') throw new Error(t('repo.remoteCheckoutHideOnly'));
    await this.service.captureExternalChanges();
    const source = await this.service.refresh();
    if (!mode && (source.files.length || source.steps.some(step => !step.commitSha))) throw new Error(t('repo.cleanRequired'));
    if (mode === 'carry') {
      const carry = { ...await this.service.exportCarry(), sourceBranch: active.branch };
      return this.create(active.repositoryPath, branch, { ref: target?.ref, carry });
    }
    const latest = await this.worktrees.latest(active.repositoryPath, branch, target && { ref: target.ref, allowLegacy: target.allowLegacy });
    return latest ? this.activate(latest) : this.create(active.repositoryPath, branch, { startPoint: target?.ref, ref: target?.ref });
  }

  /**
   * Opens the newest conversation on a pull request's head branch whose history already contains the
   * pull request head. A conversation behind the pull request would resolve conflicts on stale code, so
   * when none qualifies a new conversation starts from the freshly fetched head branch, where its
   * resolution can be published back to the pull request.
   */
  async openPullRequest(pr: PullRequestHead, remote: string, options: { captureCurrent?: boolean } = {}): Promise<Repository> {
    const active = this.record(), root = active.repositoryPath;
    if (!pr || !Number.isSafeInteger(pr.number) || pr.number < 1 || typeof pr.headRefName !== 'string' || !isValidBranchName(pr.headRefName) || typeof pr.headRefOid !== 'string' || !isCommitId(pr.headRefOid) || typeof pr.isCrossRepository !== 'boolean') throw new Error(t('github.invalidPrData'));
    if (typeof remote !== 'string' || !remote || remote === '.' || remote.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(remote)) throw new Error(t('repo.invalidBranch'));
    if (options.captureCurrent !== false) await this.service.captureExternalChanges();
    // A fork's head branch is not on the base remote; GitHub publishes every pull request head there as refs/pull/<number>/head.
    const fork = pr.isCrossRepository, forkRef = pullRequestRef(remote, pr.number), tracking = `${remote}/${pr.headRefName}`;
    const [source, target, label] = fork ? [`refs/pull/${pr.number}/head`, forkRef, `${remote}/pull/${pr.number}/head`] : [`refs/heads/${pr.headRefName}`, `refs/remotes/${tracking}`, tracking];
    // An unknown head commit or a removed worktree fails the check, which correctly rules a candidate out.
    const contains = (revision: string, cwd: string) => runCommand('git', ['merge-base', '--is-ancestor', pr.headRefOid, revision], { cwd }).then(() => true, () => false);
    const candidates = (await this.worktrees.list(root)).filter(record => !record.archived).filter(record => fork ? record.ref === forkRef
      : !parsePullRequestRef(record.ref) && [pr.headRefName, tracking].includes(record.branch.replace(/^refs\/heads\//, '')));
    for (const record of candidates) {
      if (!await contains('HEAD', record.worktreePath)) continue;
      return record.id === active.id ? this.present(await this.service.refresh()) : this.activate(record);
    }
    try { await runCommand('git', ['fetch', '--no-tags', remote, `+${source}:${target}`], { cwd: root, timeout: 120_000, env: { GIT_TERMINAL_PROMPT: '0' } }); }
    catch (error) { throw new Error(t('repo.pullRequestHeadUnavailable', { branch: label, error: error instanceof Error ? error.message : String(error) })); }
    // A same-named branch of another repository is not this pull request; never start from code that lacks its head.
    if (!await contains(target, root)) throw new Error(t('repo.pullRequestHeadMismatch', { branch: label, number: pr.number }));
    return this.create(root, fork ? pr.headRefName : tracking, { startPoint: target, ref: target });
  }

  /** The repository GitHub views read from; a fork pull request conversation still lists its base repository. */
  async githubTarget(): Promise<GitTarget> {
    const record = this.record();
    return this.targetFor(record, parsePullRequestRef(record.ref) ? 'pull' : 'push');
  }

  async createBranch(branch: string, options: CreateBranchOptions = { base: 'current', carry: true }, prepareDraft?: (id: string) => Promise<void>): Promise<Repository> {
    this.assertWritable();
    const active = this.record();
    if (typeof branch !== 'string' || !isValidBranchName(branch)) throw new Error(t('repo.invalidBranch'));
    if (!options || !['current', 'main'].includes(options.base) || typeof options.carry !== 'boolean') throw new Error(t('system.branchOptionsInvalid'));
    let mainHead: string | undefined;
    if (options.base === 'main') {
      // Pull updates origin/main and the isolated conversation, but leaves the original local main unchanged.
      // Use the fetched main commit so a clean branch includes those updates without carrying any Steps.
      for (const ref of ['refs/remotes/origin/main', 'refs/heads/main']) {
        try { mainHead = await this.worktrees.resolveCommit(active.repositoryPath, ref); break; }
        catch { /* Fall back to local main when no fetched origin/main is available. */ }
      }
      if (!mainHead) throw new Error(t('system.branchMainMissing'));
    }
    await this.service.captureExternalChanges();
    const repo = await this.service.refresh();
    try { await runCommand('git', ['check-ref-format', '--branch', branch], { cwd: repo.path }); }
    catch { throw new Error(t('repo.invalidBranch')); }
    const snapshot = options.carry && options.base === 'current' ? await this.service.exportBranch() : undefined;
    const carry = options.carry && options.base === 'main' ? { ...await this.service.exportCarry(), sourceBranch: active.branch } : undefined;
    const head = mainHead ?? snapshot?.head ?? repo.head;
    if (!head) throw new Error(t('system.branchCommitRequired'));
    await runCommand('git', ['branch', '--', branch, head], { cwd: repo.path });
    try { return await this.create(active.repositoryPath, branch, { startPoint: head, ref: `refs/heads/${branch}`, branchSnapshot: snapshot, carry, prepareDraft }); }
    catch (error) { throw new Error(t('system.branchCreatedButConversationFailed', { branch, error: error instanceof Error ? error.message : String(error) })); }
  }

  /** Copies draft images before activation; no agent turn or conversation message is created. */
  async createBranchFromDraft(branch: string, draft: QueuedAgentContent): Promise<{ repository: Repository; draft: QueuedAgentContent }> {
    if (!draft || typeof draft.prompt !== 'string' || draft.prompt.length > 2_000_000
      || (draft.attachments !== undefined && (!Array.isArray(draft.attachments) || draft.attachments.length > 12))
      || (draft.snippets !== undefined && (!Array.isArray(draft.snippets) || draft.snippets.length > 20))) throw new Error(t('system.validTask'));
    buildAgentPrompt(draft.prompt, draft.snippets);
    const images = await this.data.draftImages(this.context().conversationId, (draft.attachments ?? []).map(file => file?.id));
    const attachments: ConversationAttachment[] = [];
    const repository = await this.createBranch(branch, { base: 'main', carry: false }, async id => {
      for (const image of images) attachments.push(await this.data.attachment(id, image));
    });
    return { repository, draft: { prompt: draft.prompt, attachments, snippets: structuredClone(draft.snippets ?? []) } };
  }

  async bind(threadId: string, harness = this.harness()): Promise<Repository> {
    this.assertWritable();
    const active = this.record();
    const record = await this.worktrees.bind(active.repositoryPath, active.id, harness, threadId);
    this.active = this.remember(record);
    const repo = await this.service.setConversation(this.scope(), record.id);
    return this.present(repo);
  }

  async saveHistory(messages: CodexThreadHistory['messages'], notifications: CodexThreadHistory['notifications']): Promise<void> {
    this.assertWritable();
    let record = this.record();
    const saved = await this.data.history(record.id);
    record = this.remember(record);
    const mergedMessages = new Map((saved?.messages ?? []).map(message => [message.id, message]));
    for (const message of messages) mergedMessages.set(message.id, message);
    const mergedNotifications = new Map((saved?.notifications ?? []).map(notification => [notification.id, notification]));
    for (const notification of notifications) mergedNotifications.set(notification.id, notification);
    const historyMessages = [...mergedMessages.values()];
    const summary = this.summary(record);
    const thread = { ...summary, ...conversationTitle(summary, historyMessages, t('harness.untitledThread'), record.title) };
    this.summaryCache.set(this.nativeThread(record) ?? record.id, thread);
    await this.data.write(record.id, 'history.json', { thread, messages: historyMessages, notifications: [...mergedNotifications.values()] });
  }

  private async historyAtStep(source: ConversationWorktree, snapshot: Awaited<ReturnType<RepositoryService['snapshotAt']>>) {
    if (snapshot.historyBoundary) {
      const saved = await this.data.history(source.id);
      if (saved) {
        const lengths = snapshot.historyBoundary.messageTextLengths ?? {};
        const messages = new Map(saved.messages.map(message => [message.id, message]));
        const completeText = snapshot.historyBoundary.messageIds.every(id => messages.has(id) && Number.isInteger(lengths[id]) && lengths[id] >= 0 && messages.get(id)!.text.length >= lengths[id]);
        const pending = new Set(snapshot.historyBoundary.pendingNotifications?.map(notification => notification.id));
        const recordedActivities = new Set(snapshot.historyBoundary.notificationIds);
        const completedActivities = saved.notifications.every(notification => !recordedActivities.has(notification.id) || notification.status !== 'running' || pending.has(notification.id));
        if (completeText && completedActivities) {
          try { return { sourceHistory: saved, history: historyThroughStep(saved, snapshot) }; }
          catch { /* Missing recorded activities still require the native history fallback. */ }
        }
      }
    }
    const sourceHistory = await this.history(source);
    return { sourceHistory, history: historyThroughStep(sourceHistory, snapshot) };
  }

  async forkFromStep(stepId: string, onProgress?: (phase: ConversationForkPhase) => void): Promise<Repository> {
    this.assertWritable();
    const source = this.record(), sourceService = this.service;
    onProgress?.('history');
    const snapshot = await this.service.snapshotAt(stepId), { sourceHistory, history } = await this.historyAtStep(source, snapshot);
    onProgress?.('workspace');
    await this.create(source.repositoryPath, source.branch, { startPoint: snapshot.baseHead || undefined, ref: source.ref, harness: source.harness ?? 'codex' });
    const record = this.record();
    try {
      onProgress?.('restore');
      this.active = this.remember(await this.worktrees.update(source.repositoryPath, record.id, { fork: { conversationId: source.id, stepId, title: snapshot.title, historyRewound: true }, threadId: this.active?.threadId }));
      const note = { id: `fork:${record.id}`, role: 'system' as const, text: t('system.stepRewindHistory', { step: snapshot.title, id: stepId }), createdAt: new Date().toISOString() };
      await this.data.write(record.id, 'history.json', { thread: this.summary(this.record()), messages: [...history.messages, note], notifications: history.notifications });
      const repo = await this.service.importCarry({ baseTree: await this.service.headTree(), tree: snapshot.tree, sourceBranch: source.branch });
      this.restoredHistory = await this.history(this.record());
      return this.present(repo);
    } catch (error) { await this.activate(source, sourceService, sourceHistory); throw error; }
  }

  async remove(id: string, removeWorktree: boolean): Promise<Repository> {
    const source = this.record(), record = await this.worktrees.get(source.repositoryPath, id);
    if (!record) throw new Error('Conversation not found.');
    await this.history(record);
    if (record.id === source.id) await this.service.captureExternalChanges();
    if (record.id === source.id) {
      const other = (await this.worktrees.list(source.repositoryPath)).find(item => item.id !== record.id);
      if (other) await this.activate(other); else await this.create(source.repositoryPath, source.branch, { ref: source.ref });
    }
    try {
      await this.worktrees.remove(source.repositoryPath, id, removeWorktree);
      this.shared.services.delete(record.worktreePath);
      this.shared.records.delete(record.id);
    }
    catch (error) { if (record.id === source.id) await this.activate(source).catch(() => {}); throw error; }
    return this.present(await this.service.refresh());
  }

  /** Removes another conversation without changing this workspace's active service or selection. */
  async removeInactive(id: string, removeWorktree: boolean): Promise<void> {
    const source = this.record(), record = await this.worktrees.get(source.repositoryPath, id);
    if (!record) throw new Error('Conversation not found.');
    if (record.id === source.id) throw new Error(t('system.conversationChanged'));
    // Read the target history before removal so the same storage and worktree safety checks as
    // current-conversation deletion still run, while leaving the foreground service untouched.
    await this.history(record);
    await this.worktrees.remove(source.repositoryPath, id, removeWorktree);
    this.shared.services.delete(record.worktreePath);
    this.shared.records.delete(record.id);
  }

  async deleteBranch(name: string, options: { deleteRemote?: boolean } = {}): Promise<Repository> {
    this.assertWritable();
    const active = this.record();
    const ref = `refs/heads/${name}`;
    if (active.ref === ref || (!active.ref && active.branch === name)) throw new Error(t('repo.cannotDeleteCurrent'));
    // Ref-less records predate exact logical-ref tracking. Retain them rather than risk deleting an
    // old remote conversation whose display name happens to match this local branch.
    const records = (await this.worktrees.list(active.repositoryPath)).filter(record => record.ref === ref);
    for (const record of records) await this.remove(record.id, true);
    return this.present(await this.service.deleteBranch(name, options));
  }

  forkNotice(): string | undefined { const fork = this.record().fork; return fork ? t(fork.historyRewound ? 'system.stepRewindHistory' : 'system.stepRewind', { step: fork.title, id: fork.stepId }) : undefined; }

  async publishTarget(operation: 'pull' | 'push' = 'push'): Promise<GitTarget> {
    return this.targetFor(this.record(), operation);
  }

  private async targetFor(record: ConversationWorktree, operation: 'pull' | 'push'): Promise<GitTarget> {
    const git = async (args: string[]) => (await runCommand('git', args, { cwd: record.worktreePath })).trim();
    const actual = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(async () => `detached:${(await git(['rev-parse', '--verify', 'HEAD'])).slice(0, 12)}`);
    if (actual !== record.worktreeBranch) throw new RepositoryBranchChangedError(record.worktreeBranch, actual);
    const fork = parsePullRequestRef(record.ref);
    if (fork) {
      if (operation === 'push') throw new Error(t('repo.forkPullRequestPublishUnavailable', { number: fork.number, branch: record.branch, worktreeBranch: record.worktreeBranch }));
      // The base repository stays readable, but none of its branches is this pull request.
      return { remote: fork.remote, branch: `pull/${fork.number}/head` };
    }
    const logical = record.branch.replace(/^refs\/heads\//, '');
    let remote = 'origin', branch = logical;
    // An explicit remote-tracking ref must keep its remote identity even when a local branch has the
    // same short name (for example refs/heads/origin/main). Otherwise publishing could target
    // origin/origin/main instead of origin/main.
    const local = record.ref?.startsWith('refs/remotes/') ? '' : await git(['show-ref', '--verify', `refs/heads/${logical}`]).catch(() => '');
    if (local) {
      remote = await git(['config', '--get', `branch.${logical}.remote`]).catch(() => 'origin');
      const merge = await git(['config', '--get', `branch.${logical}.merge`]).catch(() => '');
      if (merge.startsWith('refs/heads/')) branch = merge.slice(11);
      if (operation === 'push') {
        const pushRemote = await git(['config', '--get', `branch.${logical}.pushRemote`]).catch(() => '') || await git(['config', '--get', 'remote.pushDefault']).catch(() => '');
        const pushMode = await git(['config', '--get', 'push.default']).catch(() => '');
        if ((pushRemote && pushRemote !== remote) || pushMode === 'current') branch = logical;
        if (pushRemote) remote = pushRemote;
      }
    } else {
      const tracked = (record.ref?.startsWith('refs/remotes/') ? record.ref : logical).replace(/^refs\/remotes\//, '');
      const remotes = (await git(['remote'])).split('\n').filter(Boolean).sort((a, b) => b.length - a.length);
      const match = remotes.find(name => tracked.startsWith(`${name}/`));
      if (match) { remote = match; branch = tracked.slice(match.length + 1); }
    }
    if (!remote || remote === '.' || remote.startsWith('-') || !branch || branch.startsWith('agent-git/conversation-')) throw new Error(t('repo.invalidBranch'));
    await git(['check-ref-format', `refs/heads/${branch}`]);
    return { remote, branch };
  }

  /** How far this conversation is behind its remote's default branch, or undefined when it is current. */
  async baseStatus(): Promise<{ remote: string; branch: string; behind: number; head: string } | undefined> {
    const record = this.record();
    const remote = await this.targetFor(record, 'pull').then(target => target.remote, () => 'origin');
    return this.service.baseStatus(record.branch, remote);
  }

  async syncBase(target: GitTarget, expectedHead: string): Promise<Repository> {
    this.assertWritable();
    return this.present(await this.service.syncBase(target, expectedHead));
  }

  async gitOperation(operation: 'fetch' | 'pull' | 'push'): Promise<Repository> {
    this.assertWritable();
    const record = this.record(), fork = parsePullRequestRef(record.ref);
    // A fork conversation may fetch its base repository, but pulling there would merge an unrelated branch.
    if (fork && operation !== 'fetch') throw new Error(t('repo.forkPullRequestPublishUnavailable', { number: fork.number, branch: record.branch, worktreeBranch: record.worktreeBranch }));
    const target = operation === 'fetch' ? undefined : await this.publishTarget(operation);
    try { return this.present(await this.service.gitOperation(operation, target)); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (operation === 'push' && target && /\[rejected\].*\((?:non-fast-forward|fetch first)\)/i.test(message)) throw new PushDivergedError(target, message);
      throw error;
    }
  }

  /** Reconciles an external rewrite before a Git mutation; callers must require another explicit operation afterward. */
  async prepareGitOperation(operation: 'fetch' | 'pull' | 'push'): Promise<Repository | undefined> {
    if (operation === 'fetch') return undefined;
    this.assertWritable();
    try { await this.service.assertCurrentHead(); }
    catch (error) {
      if (error instanceof StepHistoryChangedError) return this.recoverHeadChange(error);
      throw error;
    }
    return undefined;
  }

  async list(): Promise<CodexThreadSummary[]> {
    const active = this.record(), records = await this.worktrees.list(active.repositoryPath);
    const directories = [...new Set([active.repositoryPath, ...records.filter(record => !record.archived && this.nativeThread(record, 'codex')).map(record => record.worktreePath)])];
    const pages = await Promise.all(directories.map(cwd => this.threads.threads(cwd).catch(() => [])));
    for (const thread of pages.flat()) this.summaryCache.set(thread.id, thread);
    for (const item of records) {
      const record = this.remember(item);
      const history = await this.data.history(record.id);
      if (history) this.summaryCache.set(this.nativeThread(record) ?? record.id, { ...history.thread, ...conversationTitle(history.thread, history.messages, t('harness.untitledThread'), record.title) });
    }
    const registered = new Set(records.flatMap(record => [record.id, record.threadId, ...Object.values(record.nativeThreads ?? {})].filter(Boolean)));
    const legacy = [...pages[0], ...this.legacyDrafts.get(active.repositoryPath) ?? []].filter(thread => !registered.has(thread.id)).map(thread => ({ ...thread, ...conversationTitle(thread, [], t('harness.untitledThread')), repositoryPath: active.repositoryPath, harness: 'codex' as const }));
    return [...records.map(record => this.summary(this.remember(record))), ...legacy].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

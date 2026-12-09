import type { LanguagePreference, LanguageSettings } from './i18n';
import type { DraftSettings, DraftSettingsState, ProjectDraftSettingsUpdate } from './draft-settings';
import type { GitHubApi } from './github-types';
import type { BridgeApi, BridgeStatus, DiscordSettings } from './bridge-types';
import type { AiActionsApi, ExplanationProgress, SidecarApi, SidecarSettings } from './ai-types';
import type { ApprovalApi, ApprovalTarget, ApprovalRemember, ApprovalSuggestion, ApprovalContext } from './approval-types';
export type Actor = 'human' | 'codex' | 'claude';
export type HarnessId = 'codex' | 'claude';
export interface FileChange { path: string; status: string; additions: number; deletions: number; comment?: string; commentSource?: 'model' }
export interface CodeSnippet { question?: string; id: string; path: string; side: 'file' | 'before' | 'after'; startLine: number; startColumn: number; endLine: number; endColumn: number; text: string; stepIds: string[] }
export interface StepHistoryBoundary { messageIds: string[]; notificationIds: string[]; messageTextLengths?: Record<string, number>; pendingNotifications?: AgentNotification[] }
export interface StepTurnContext { userRequest: string; finalAnswer: string; snippets?: CodeSnippet[] }
export interface StepUndoRequest { stepId: string; action: 'revert' | 'discard'; beforeTree: string; afterTree: string }
export interface Step { id: string; title: string; summary?: string; actor: Actor; createdAt: string; beforeTree: string; afterTree: string; baseHead: string; files: FileChange[]; conversationId?: string; source?: 'editor' | 'agent' | 'external' | 'manual'; commitSha?: string; kind?: 'change' | 'commit'; childStepIds?: string[]; outcome?: 'completed' | 'interrupted' | 'failed'; turnContext?: StepTurnContext; historyBoundary?: StepHistoryBoundary; conflict?: boolean; conflictFiles?: string[]; carry?: { sourceBranch: string; baseTree: string; tree: string }; pull?: { remote: string; branch: string; head: string } }
export interface Branch { name: string; ref: string; current: boolean; remote: boolean; upstream?: string; merged?: boolean }
export interface CreateBranchOptions { base: 'current' | 'main'; carry: boolean }
export interface Commit { sha: string; shortSha: string; subject: string; author: string; date: string; parents: string[] }
export interface ConversationArchive { reason: 'head-changed'; archivedAt: string; previousHead: string; currentHead: string }
export interface Repository { archived?: ConversationArchive; path: string; name: string; branch: string; head: string; repositoryPath?: string; logicalBranch?: string; logicalBranchRef?: string; conversationId?: string; localConversationId?: string; conversationDirectory?: string; harness?: HarnessId; remote?: string; upstream?: string; gitAvailability?: { fetch: boolean; pull: boolean; push: boolean }; ahead: number; behind: number; files: FileChange[]; filePaths: string[]; branches: Branch[]; commits: Commit[]; steps: Step[] }
export interface FileDiff { path: string; before: string; after: string; binary: boolean; additions: number; deletions: number; comment?: string }
export interface FileMetadata { path: string; type: 'file' | 'directory' | 'other'; size?: number; modifiedAt?: string }
export type FilePreview = { kind: 'text'; content: string }
  | { kind: 'image'; dataUrl: string; metadata: FileMetadata }
  | { kind: 'binary'; metadata: FileMetadata }
  | { kind: 'metadata'; metadata: FileMetadata; reason: 'not-file' | 'too-large' };
export interface PullRequest { number: number; title: string; state: string; url: string; headRefName: string; headRefOid?: string; isCrossRepository?: boolean; baseRefName?: string; mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; author: string; isDraft: boolean }
/**
 * The pull request state a conversation must already contain before it is reused to resolve conflicts.
 * A cross-repository (fork) head branch is not on the base remote, so it is read from refs/pull/<number>/head.
 */
export interface PullRequestHead { number: number; headRefName: string; headRefOid: string; isCrossRepository: boolean }
export interface HarnessStatus { id: Actor; installed: boolean; authenticated?: boolean; version?: string; detail?: string }
export interface ConversationAttachment { id: string; name: string; path: string; kind: 'image' | 'text'; size: number; dataUrl?: string }
export interface DiscordMessageSource { provider: 'discord'; id: string; channelId: string; sender: string }
export interface ChatMessage { id: string; role: 'user' | 'assistant' | 'system' | 'tool'; text: string; createdAt: string; createdAtEstimated?: boolean; harness?: HarnessId; phase?: 'commentary' | 'final_answer'; source?: DiscordMessageSource; /** Original desktop input, before provider instructions and attachment expansion. */ userInput?: boolean; attachments?: ConversationAttachment[]; snippets?: CodeSnippet[] }
export interface CodexThreadSummary { archived?: ConversationArchive; id: string; localId?: string; threadId?: string; title: string; /** Local title provenance; absent for older or provider-generated summaries. */ titleSource?: 'request' | 'custom'; preview: string; cwd: string; repositoryPath?: string; branch?: string; harness?: HarnessId; createdAt: string; updatedAt: string; model?: string; effort?: string; originator?: string; source: string }
export interface CodexThreadHistory { thread: CodexThreadSummary; messages: ChatMessage[]; notifications: AgentNotification[] }
export interface ConversationSearchResult { thread: CodexThreadSummary; snippet: string; messageId?: string }
export interface AgentSelection { model?: string; effort?: string }
export interface EditorTab { path: string; mode: 'edit' | 'diff'; stepIds: string[] }
export type ApprovalAnswer = string | string[];
export interface ApprovalRequest { id: string; title: string; detail: string; choices: string[]; kind?: 'approval' | 'question'; questionOptions?: { label: string; description?: string }[]; multiSelect?: boolean; isSecret?: boolean; target?: ApprovalTarget; context?: ApprovalContext; reviewing?: boolean; reviewReason?: string }
export interface AgentModel { id: string; model: string; displayName: string; description: string; isDefault: boolean; defaultReasoningEffort: string; supportedReasoningEfforts: { reasoningEffort: string; description: string }[] }
export interface AgentFilePatch { path: string; diff: string; additions: number; deletions: number }
export interface AgentNotification {
  id: string;
  kind: 'reasoning' | 'command' | 'tool' | 'plan' | 'status' | 'warning';
  title: string;
  text: string;
  status: 'running' | 'completed' | 'failed';
  createdAt: string;
  createdAtEstimated?: boolean;
  category?: 'read' | 'search' | 'list' | 'command' | 'edit' | 'tool' | 'agent';
  command?: string;
  cwd?: string;
  input?: string;
  exitCode?: number;
  backgroundTask?: { id: string; outputFile?: string };
  files?: string[];
  changes?: AgentFilePatch[];
  /** Provider connection lifecycle, distinct from an agent tool invocation. */
  serviceStatus?: boolean;
  /** Public request lifecycle; answers and secret prompts are never stored here. */
  request?: { kind: 'approval' | 'question'; state: 'pending' | 'resolved' };
}
export interface QueuedAgentRequest { id: string; request: AgentRequest; createdAt: string; sending?: boolean; editing?: boolean; deliveryUnconfirmed?: boolean }
export interface AgentState { phase: 'idle' | 'starting' | 'running' | 'saving' | 'stopping'; canSteer: boolean; queue: QueuedAgentRequest[] }
export type ConversationForkPhase = 'history' | 'workspace' | 'restore' | 'activate';
export interface DesktopViewState { workspacePath: string; stepIds: string[]; path: string; mode: 'edit' | 'diff'; tab: 'changes' | 'files' | 'history' | 'pipelines' | 'prs'; dirty: boolean; editorTabs?: EditorTab[]; expandedCommits?: string[] }
/** Window-local drafts and navigation; shared conversation history remains owned by main. */
export interface WindowCache { workspacePath: string; prompt: string; attachments: ConversationAttachment[]; snippets: CodeSnippet[]; view?: DesktopViewState }
export interface ProjectOpenResult { windowId: number; repository?: Repository }
export type DesktopViewCommand = { action: 'select'; workspacePath: string; stepIds: string[]; path?: string; mode?: 'edit' | 'diff'; tab?: DesktopViewState['tab']; noSave?: boolean }
  | { action: 'settings'; tab?: 'general' | 'approvals' | 'profile' | 'appearance' | 'sidecar' | 'secrets' }
  | { action: 'tab-close'; workspacePath: string; path?: string; all?: boolean; others?: boolean }
  | { action: 'quick-open'; query?: string }
  | { action: 'save'; workspacePath: string }
  | { action: 'flush' }
  | { action: 'flush-release' }
  | { action: 'commit-expand'; workspacePath: string; stepId: string; expanded: boolean }
  | { action: 'integrations'; panel: 'github' | 'bridges' };
export interface ConversationRuntimeStatus { conversationId: string; workspacePath: string; state: AgentState; approval: ApprovalRequest | null; activity?: string; busy?: boolean; deleting?: boolean }
/** Advisory summary of whether the active conversation can move to a PATH-safe storage directory. */
export interface StorageMigrationInfo { eligible: boolean; reason?: 'safe' | 'legacy' | 'shared' | 'target-unsafe' | 'provider-bound'; resumableThread: boolean; npmCommand?: string; npmDirectory?: string }
export interface StorageMigrationOutcome { outcome: 'migrated' | 'recovered' | 'recovery-required'; history: CodexThreadHistory; threadResumable: boolean; recovery?: { workspacePath: string; error: string } }
export type AgentEvent = (
  | { type: 'conversation-runtime'; runtime: ConversationRuntimeStatus }
  | { type: 'conversations-changed'; repositoryPath: string }
  | { type: 'approval-settings-changed' }
  | { type: 'bridge-status'; statuses: BridgeStatus[] }
  | { type: 'conversation-fork-progress'; workspacePath: string; stepId: string; phase: ConversationForkPhase }
  | { type: 'explanation-progress'; progress: ExplanationProgress }
  | { type: 'view-command'; id: string; command: DesktopViewCommand }
  | { type: 'settings-changed'; theme?: ThemeSettings; input?: InputSettings; language?: LanguageSettings; drafts?: DraftSettings; projectDrafts?: { repositoryPath: string; overrides: Partial<DraftSettings> }; agent?: AgentSelection; harness?: HarnessId; sidecar?: SidecarSettings; secrets?: SecretInfo[]; discord?: DiscordSettings }
  | { type: 'caffeine'; enabled: boolean }
  | { type: 'message'; message: ChatMessage }
  | { type: 'delta'; text: string; messageId: string; harness?: HarnessId }
  | { type: 'activity'; text: string }
  | { type: 'notification'; notification: AgentNotification }
  | { type: 'turn'; turnId: string | null }
  | { type: 'thread'; threadId: string }
  | { type: 'conversation'; history: CodexThreadHistory | null; scopeId?: string }
  | { type: 'conversation-removed'; repositoryPath: string; conversationId: string; workspacePath: string }
  | { type: 'state'; state: AgentState }
  | { type: 'approval'; request: ApprovalRequest }
  | { type: 'approval-resolved'; id: string }
  | { type: 'finished'; outcome: 'completed' | 'interrupted' | 'failed'; error?: string }
  | { type: 'push-diverged'; workspacePath: string; remote: string; branch: string }
  | { type: 'repository'; repository: Repository }) & { workspacePath?: string; conversationId?: string; selected?: boolean };
/** The remote default branch state a user confirmed syncing before a turn. */
export interface BaseSyncTarget { remote: string; branch: string; head: string }
export interface BaseStatus extends BaseSyncTarget { behind: number }
export interface AgentRequest { prompt: string; model?: string; effort?: string; harness: 'codex' | 'claude'; rebase?: boolean; resolveStepId?: string; syncBase?: BaseSyncTarget; attachments?: ConversationAttachment[]; snippets?: CodeSnippet[]; source?: DiscordMessageSource }
export type QueuedAgentContent = Pick<AgentRequest, 'prompt' | 'attachments' | 'snippets'>;
export interface ProfileInfo { path: string; explicit: boolean; launchCommand?: string }
export interface ProfileSummary { path: string; registry: 'found' | 'missing'; repositories: number; conversations: number; launchCommand?: string }
export interface AppInfo { version: string; platform: string; harnesses: HarnessStatus[]; github: { installed: boolean; authenticated: boolean; detail?: string }; recentPaths: string[]; profile: ProfileInfo }
export interface ThemeSettings { mode: 'system' | 'light' | 'dark'; customCss: string; customCssPath?: string }
export interface InputSettings { sendShortcut: 'enter' | 'mod-enter' }
export interface CommitSigningSettings { enabled: boolean; format: string; key: string; program: string; hasDefaultKeyCommand?: boolean }
/** A stored secret as the renderer and MCP see it: its name and age, never its value. */
export interface SecretInfo { name: string; updatedAt: string }
export interface SecretsApi {
  list(): Promise<SecretInfo[]>;
  set(name: string, value: string): Promise<SecretInfo>;
  remove(name: string): Promise<boolean>;
  /** Whether the user agreed that Agent Git may decrypt stored secrets for connections. */
  consent(): Promise<boolean>;
  grantConsent(): Promise<boolean>;
}
export interface DesktopApi {
  approvals: ApprovalApi;
  secrets: SecretsApi;
  ai: AiActionsApi;
  sidecar: SidecarApi;
  github: GitHubApi;
  bridges: BridgeApi;
  getAgentSelection(harness?: HarnessId): Promise<AgentSelection>;
  setAgentSelection(selection: AgentSelection, harness?: HarnessId): Promise<AgentSelection>;
  setConversationHarness(harness: HarnessId): Promise<Repository>;
  searchConversations(query: string): Promise<ConversationSearchResult[]>;
  renameConversation(id: string, title: string): Promise<CodexThreadSummary>;
  importBridgeMessage(id: string, messageId: string, action: 'queue' | 'steer', expected?: { workspacePath: string; conversationId: string }): Promise<void>;
  getLanguage(): Promise<LanguageSettings>;
  setLanguage(preference: LanguagePreference): Promise<LanguageSettings>;
  getInputSettings(): Promise<InputSettings>;
  setInputSettings(settings: InputSettings): Promise<InputSettings>;
  getDraftSettings(): Promise<DraftSettings>;
  setDraftSettings(update: Partial<DraftSettings>): Promise<DraftSettings>;
  getDraftSettingsState(repositoryPath?: string): Promise<DraftSettingsState>;
  setProjectDraftSettings(repositoryPath: string, update: ProjectDraftSettingsUpdate): Promise<DraftSettingsState>;
  getCommitSigning(workspacePath: string): Promise<CommitSigningSettings>;
  setCommitSigning(settings: CommitSigningSettings, workspacePath: string): Promise<CommitSigningSettings>;
  chooseCommitSigningPath(kind: 'key' | 'program'): Promise<string | null>;
  info(): Promise<AppInfo>;
  chooseProfile(): Promise<ProfileSummary | null>;
  inspectProfile(path: string): Promise<ProfileSummary>;
  openProfile(path: string): Promise<void>;
  copyText(text: string): Promise<void>;
  openRepository(path?: string): Promise<Repository | null>;
  cloneRepository(url: string): Promise<Repository | null>;
  openProject(path?: string): Promise<ProjectOpenResult | null>;
  cloneProject(url: string): Promise<ProjectOpenResult | null>;
  openDemo(): Promise<Repository>;
  refresh(): Promise<Repository>;
  readFile(path: string): Promise<string>;
  readFilePreview(path: string): Promise<FilePreview>;
  revealFile(path: string, workspacePath: string): Promise<void>;
  saveFile(path: string, content: string, expectedContent?: string, workspacePath?: string): Promise<Repository>;
  saveLiveFile(path: string, content: string, expectedContent?: string, workspacePath?: string): Promise<Repository>;
  checkpoint(title?: string, actor?: Actor): Promise<Repository>;
  renameStep(stepId: string, title: string): Promise<Repository>;
  undoStep(request: StepUndoRequest, workspacePath: string): Promise<Repository>;
  diff(stepIds: string[], path: string): Promise<FileDiff>;
  commitSteps(stepIds: string[], message: string, workspacePath?: string, signingEnabled?: boolean): Promise<Repository>;
  createBranch(name: string, options?: CreateBranchOptions, workspacePath?: string): Promise<Repository>;
  createBranchFromDraft(name: string, draft: QueuedAgentContent, workspacePath: string): Promise<{ repository: Repository; draft: QueuedAgentContent }>;
  checkoutBranch(name: string, mode?: 'carry' | 'hide', ref?: string, workspacePath?: string): Promise<Repository>;
  deleteBranch(name: string, options?: { deleteRemote?: boolean }): Promise<Repository>;
  gitOperation(operation: 'fetch' | 'pull' | 'push'): Promise<Repository>;
  pullRequests(): Promise<PullRequest[]>;
  createPullRequest(input: {title: string; body: string; draft: boolean; base?: string}): Promise<string>;
  openExternal(url: string): Promise<void>;
  startAgent(input: AgentRequest, workspacePath?: string, conversationId?: string): Promise<void>;
  agentModels(harness?: HarnessId): Promise<AgentModel[]>;
  listConversations(): Promise<CodexThreadSummary[]>;
  currentConversation(): Promise<CodexThreadHistory | null>;
  selectConversation(threadId: string | null): Promise<CodexThreadHistory | null>;
  startSigningAssistant(input: AgentRequest, workspacePath: string): Promise<Repository>;
  startBranchCleanup(input: Pick<AgentRequest, 'harness' | 'model' | 'effort'>, workspacePath: string): Promise<Repository>;
  /** Switches to a conversation on the pull request head that contains its head commit, or starts one, then runs the request there. */
  resolvePullRequest(pr: PullRequestHead, input: AgentRequest, workspacePath: string): Promise<Repository>;
  conversationScope(): Promise<string>;
  forkConversation(stepId: string): Promise<CodexThreadHistory>;
  deleteConversation(id: string, removeWorktree: boolean): Promise<Repository | null>;
  storageMigration(): Promise<StorageMigrationInfo>;
  migrateStorage(): Promise<StorageMigrationOutcome>;
  recoverStorageMigration(): Promise<StorageMigrationOutcome>;
  addAttachment(input: { name: string; dataUrl: string }): Promise<ConversationAttachment>;
  editQueuedAgent(id: string, prompt: string, workspacePath?: string): Promise<void>;
  saveQueuedAgentEdit(id: string, content: QueuedAgentContent, workspacePath?: string): Promise<void>;
  holdQueuedAgent(id: string, editing: boolean, workspacePath?: string): Promise<QueuedAgentRequest>;
  getCaffeine(): Promise<boolean>;
  setCaffeine(enabled: boolean): Promise<boolean>;
  conversationRuntimes(): Promise<ConversationRuntimeStatus[]>;
  agentState(): Promise<AgentState>;
  agentApproval(): Promise<ApprovalRequest | null>;
  queueAgent(input: AgentRequest): Promise<void>;
  baseStatus(workspacePath: string): Promise<BaseStatus | null>;
  steerAgent(prompt: string, queuedId?: string, workspacePath?: string, extras?: Pick<AgentRequest, 'attachments' | 'snippets'>): Promise<void>;
  removeQueuedAgent(id: string, workspacePath?: string): Promise<void>;
  moveQueuedAgent(id: string, beforeId: string | null, workspacePath?: string): Promise<void>;
  cancelAgent(): Promise<void>;
  approveAgent(id: string, choice: ApprovalAnswer, remember?: ApprovalRemember): Promise<void>;
  suggestApproval(id: string): Promise<ApprovalSuggestion>;
  commentSteps(stepIds: string[]): Promise<Repository>;
  getTheme(): Promise<ThemeSettings>;
  setTheme(settings: ThemeSettings): Promise<ThemeSettings>;
  loadCustomCss(): Promise<ThemeSettings | null>;
  readWindowCache(): Promise<WindowCache | undefined>;
  updateWindowCache(cache: WindowCache): Promise<void>;
  newWindow(): Promise<{ windowId: number }>;
  reportView(state: DesktopViewState): Promise<void>;
  completeViewCommand(id: string, error?: string): Promise<void>;
  onAgentEvent(listener: (event: AgentEvent) => void): () => void;
}
declare global { interface Window { desktop: DesktopApi } }

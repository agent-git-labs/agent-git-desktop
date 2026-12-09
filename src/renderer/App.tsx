import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowRight, ArrowUp, ArrowUpRight, Check, CheckCheck, ChevronDown, ChevronRight, CircleDot, Cloud, CloudOff, Coffee, Command, FileCode2, Files, FolderGit2, FolderOpen, GitBranch, GitCommitHorizontal, Github, GitPullRequest, History, LoaderCircle, MessageSquare, Monitor, Moon, Plus, RefreshCw, Search, Settings2, Sparkles, Sun, Trash2, UserRound, Workflow, X, AppWindow } from 'lucide-react';
import { CodeEditor } from './CodeEditor';
import { IconButton } from './IconButton';
import { HelpIconButton } from './HelpIconButton';
import { Sheet } from './Sheet';
import { ResizeHandle } from './ResizeHandle';
import { StepCard } from './StepCard';
import { Welcome } from './Welcome';
import { GuidedTour, type TourStep } from './GuidedTour';
import { ForkProgress, type PendingFork } from './ForkProgress';
import { MarkdownMessage } from './MarkdownMessage';
import { resolveMessageLink } from './markdownLinks';
import { CodeSnippetAttachments } from './CodeSnippetAttachments';
import { SidecarSettingsPanel } from './SidecarSettingsPanel';
import { useSidecarLabels } from './sidecar-labels';
import { useAiLabels } from './ai-labels';
import { AiDraftButton } from './AiDraftButton';
import './AiActions.css';
import type { AiDraftKind, ExplanationThread, SidecarAutomatic, SidecarSettings } from '../shared/ai-types';
import { ImagePreview } from './ImagePreview';
import { FileMetadataPreview } from './FileMetadataPreview';
import { useBaseStatus } from './useBaseStatus';
import { ChatComposer, type PromptAction } from './ChatComposer';
import { QueuedMessages } from './QueuedMessages';
import { ApprovalPanel, ApprovalSettingsPanel, DefaultApprovalMode } from './ApprovalPanel';
import { useApprovalSettings } from './useApprovalSettings';
import { AgentNotificationCard } from './AgentNotificationCard';
import { AgentActivityGroup } from './AgentActivityGroup';
import { AgentTurnActivity } from './AgentTurnActivity';
import { BackgroundTasks } from './BackgroundTasks';
import { buildConversationTimeline, collapseCompletedActivity } from './conversationTimeline';
import { useAgentModels } from './useAgentModels';
import { useConversations } from './useConversations';
import { idleAgentState, useConversationRuntimes } from './useConversationRuntimes';
import { ConversationPicker } from './ConversationPicker';
import { GitHubPanel } from './GitHubPanel';
import { BranchPullRequest } from './BranchPullRequest';
import { usePullRequests } from './usePullRequests';
import { CommitSigningSettings } from './CommitSigningSettings';
import { isCommitSigningConfigured } from '../shared/commit-signing';
import { ProfileSettings } from './ProfileSettings';
import { SecretsSettings } from './SecretsSettings';
import { isValidBranchName } from '../shared/branch-name';
import { BridgePanel } from './BridgePanel';
import { AppIcon } from './AppIcon';
import { EditorTabs } from './EditorTabs';
import { QuickOpen } from './QuickOpen';
import { useNavigationLabels } from './navigation-i18n';
import { useArchiveLabels } from './archive-labels';
import { useI18n } from './i18n';
import { localeNames, locales, type LanguagePreference, type TranslationKey, type TranslationParams } from '../shared/i18n';
import type { Actor, AgentEvent, AgentRequest, AgentState, AppInfo, BaseStatus, Branch, CodeSnippet, ConversationAttachment, DesktopViewCommand, DesktopViewState, EditorTab, FileDiff, FilePreview, InputSettings, PullRequest, Repository, Step, StorageMigrationInfo, ThemeSettings, WindowCache } from '../shared/types';
import type { BridgeStatus } from '../shared/bridge-types';
import { uiErrorMessage } from '../shared/error-text';
import { pullRequestConflictPrompt } from '../shared/pull-request-prompt';
import { flushSettingsWrites, trackSettingsWrite } from './pendingSettings';

const DEFAULT_THEME: ThemeSettings = { mode: 'system', customCss: '' };
const exampleCss = `:root {\n  --color-accent: #8461c5;\n  --sidebar-width: 250px;\n  --chat-width: 360px;\n  --font-size-code: 13px;\n}\n\n/* Style individual regions with semantic selectors. */\n[data-part="step-card"] {\n  border-radius: 12px;\n}`;
const api = window.desktop;
const basename = (path: string) => path.split('/').pop() || path;
const unique = <T,>(array: T[]) => [...new Set(array)];
interface ComposerDraft { prompt: string; attachments: ConversationAttachment[]; snippets: CodeSnippet[] }
interface QueuedMessageEdit { id: string; workspacePath: string; draft: ComposerDraft }
interface BranchStart { workspacePath: string; conversationId: string; draft: ComposerDraft; selection: Pick<AgentRequest, 'harness' | 'model' | 'effort'> }
interface BranchSend { workspacePath: string; conversationId: string; draft: ComposerDraft; input: AgentRequest }

export default function App() {
  const sidecarLabels = useSidecarLabels();
  const { t, preference, setLanguage, formatDate, formatNumber } = useI18n();
  const navigation = useNavigationLabels();
  const archiveLabels = useArchiveLabels();
  const aiLabels = useAiLabels();
  const [aiDraft, setAiDraft] = useState('');
  const [aiDraftError, setAiDraftError] = useState('');
  const [snippetDraft, setSnippetDraft] = useState<{ workspacePath: string; snippet: CodeSnippet; editing: boolean } | null>(null);
  const [snippetQuestion, setSnippetQuestion] = useState('');
  const [diffLayout, setDiffLayout] = useState<'split' | 'unified'>('split');
  const draftRequest = useRef(0);
  const draftScope = useRef('');
  const formatTime = (date: string) => formatDate(date, { hour: '2-digit', minute: '2-digit' });
  const actorLabel = (actor: Actor) => actor === 'human' ? t('ui.actor.you') : actor === 'claude' ? 'Claude Code' : 'Codex';
  const [languageSaving, setLanguageSaving] = useState(false);
  const [inputSettings, setInputSettings] = useState<InputSettings>({ sendShortcut: 'mod-enter' });
  const [inputReady, setInputReady] = useState(false);
  const [inputSaving, setInputSaving] = useState(false);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [infoLoading, setInfoLoading] = useState(true);
  const [infoError, setInfoError] = useState('');
  const [repo, setRepo] = useState<Repository | null>(null);
  const [stepExplanations, setStepExplanations] = useState<ExplanationThread[]>([]);
  const liveConversationScope = useRef('');
  const liveLocalConversationId = useRef('');
  const explanationRequest = useRef(0);
  const [explanationRefresh, setExplanationRefresh] = useState(0);
  const [theme, setTheme] = useState<ThemeSettings>(DEFAULT_THEME);
  const confirmedTheme = useRef<ThemeSettings>(DEFAULT_THEME);
  confirmedTheme.current = theme;
  const [systemDark, setSystemDark] = useState(matchMedia('(prefers-color-scheme: dark)').matches);
  const [tab, setTab] = useState<DesktopViewState['tab']>('changes');
  const [search, setSearch] = useState('');
  const [path, setPath] = useState('');
  const [editorLocation, setEditorLocation] = useState<{ path: string; line: number; column?: number } | null>(null);
  const [tourIndex, setTourIndex] = useState<number | null>(null);
  const [tourSelection, setTourSelection] = useState<{ path: string } | null>(null);
  const [commentLocation, setCommentLocation] = useState<{ workspacePath: string; path: string; selectionKey: string } | null>(null);
  const diffComment = useRef<HTMLElement>(null);
  const [editorTabs, setEditorTabs] = useState<EditorTab[]>([]);
  const openTabs = useRef<EditorTab[]>([]);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickOpenQuery, setQuickOpenQuery] = useState('');
  const [branchSearch, setBranchSearch] = useState('');
  const [content, setContent] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [editorMode, setEditorMode] = useState<'edit' | 'diff'>('diff');
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ key: TranslationKey; params?: TranslationParams } | null>(null);
  const [busy, setBusy] = useState<TranslationKey | ''>('');
  const [pendingFork, setPendingFork] = useState<PendingFork | null>(null);
  const forkRequest = useRef<PendingFork | null>(null);
  const [agentPending, setAgentPending] = useState(false);
  const [deferredApproval, setDeferredApproval] = useState<string | null>(null);
  const [conversationSelecting, setConversationSelecting] = useState(false);
  const conversationSelectionPending = useRef(false);
  const runtimes = useConversationRuntimes();
  const runtime = runtimes.get(repo?.path ?? '');
  const agentState = runtime?.state ?? idleAgentState();
  const runtimeBusy = !!runtime?.busy;
  const approval = runtime?.approval ?? null;
  const activity = runtime?.activity ?? '';
  const [prompt, setPrompt] = useState('');
  const [attachments, setAttachments] = useState<ConversationAttachment[]>([]);
  const [snippets, setSnippets] = useState<CodeSnippet[]>([]);
  const [queuedEdit, setQueuedEdit] = useState<QueuedMessageEdit | null>(null);
  const queuedEditRef = useRef<QueuedMessageEdit | null>(null);
  const [queueEditPending, setQueueEditPending] = useState(false);
  const [attachmentsPending, setAttachmentsPending] = useState(false);
  const attachmentUploadPending = useRef(false);
  const composerDraft = useRef<ComposerDraft>({ prompt, attachments, snippets });
  composerDraft.current = { prompt, attachments, snippets };
  const [windowCacheReady, setWindowCacheReady] = useState(!api?.readWindowCache);
  const windowCacheLoaded = useRef(!api?.readWindowCache);
  const windowCacheRead = useRef<Promise<void> | undefined>(undefined);
  const windowCacheWrite = useRef<Promise<void>>(Promise.resolve());
  const windowCacheTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const windowCacheRestoreFailed = useRef(false);
  const flushInProgress = useRef(false);
  const pendingWindowFlush = useRef<Promise<void> | undefined>(undefined);
  const [windowFlushing, setWindowFlushing] = useState(false);
  const cachedView = useRef<DesktopViewState | undefined>(undefined);
  const currentView = useRef<DesktopViewState>({ workspacePath: '', stepIds: [], path: '', mode: 'diff', tab: 'changes', dirty: false });
  const [caffeine, setCaffeine] = useState(false);
  const [expandedCommits, setExpandedCommits] = useState<string[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deletingConversation, setDeletingConversation] = useState<string | null>(null);
  const [modal, setModal] = useState<'settings' | 'commit' | 'branch' | 'start-branch' | 'switch' | 'clone' | 'pr' | 'rebase' | 'sync-base' | 'delete-conversation' | 'delete-branch' | 'migrate-storage' | 'github' | 'bridges' | null>(null);
  const [storageInfo, setStorageInfo] = useState<StorageMigrationInfo | null>(null);
  const [migratePending, setMigratePending] = useState(false);
  const [rebaseTarget, setRebaseTarget] = useState<{ workspacePath: string; remote: string; branch: string } | null>(null);
  // A new turn paused because the conversation is behind its remote default branch.
  const [baseSync, setBaseSync] = useState<{ workspacePath: string; status: BaseStatus; input: AgentRequest; text: string; attachments: ConversationAttachment[]; snippets: CodeSnippet[] } | null>(null);
  const [settingsTab, setSettingsTab] = useState<'general' | 'approvals' | 'appearance' | 'sidecar' | 'secrets' | 'profile'>('general');
  const [commitMessage, setCommitMessage] = useState('');
  const [commitSigning, setCommitSigning] = useState<{ workspacePath: string; configured: boolean; sign: boolean } | null>(null);
  const [branchName, setBranchName] = useState('');
  const [branchBase, setBranchBase] = useState<'' | 'current' | 'main'>('main');
  const [branchCarry, setBranchCarry] = useState<'' | 'carry' | 'leave'>('leave');
  const [branchWorkspace, setBranchWorkspace] = useState('');
  const [branchCreating, setBranchCreating] = useState(false);
  const [branchError, setBranchError] = useState('');
  const branchCreationPending = useRef(false);
  const [branchStart, setBranchStart] = useState<BranchStart | null>(null);
  const branchStartRef = useRef<BranchStart | null>(null);
  const [branchNaming, setBranchNaming] = useState(false);
  const branchNamePending = useRef(false);
  const branchNameRequest = useRef(0);
  const [branchSend, setBranchSend] = useState<BranchSend | null>(null);
  const branchSendRef = useRef<BranchSend | null>(null);
  const [branchTarget, setBranchTarget] = useState<Branch | null>(null);
  const [branchDelete, setBranchDelete] = useState<Branch | null>(null);
  const [deleteRemote, setDeleteRemote] = useState(false);
  const [cloneUrl, setCloneUrl] = useState('');
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const draftFields = useRef({ commitMessage, prTitle, prBody, prBase: '' });
  const [prBase, setPrBase] = useState('');
  const [prError, setPrError] = useState('');
  const prDialogVersion = useRef(0);
  draftFields.current = { commitMessage, prTitle, prBody, prBase };
  const [draft, setDraft] = useState(true);
  const [githubSessionVersion, setGitHubSessionVersion] = useState(0);
  const [branchesOpen, setBranchesOpen] = useState(false);
  const [repositoriesOpen, setRepositoriesOpen] = useState(false);
  const [themeDraft, setThemeDraft] = useState(DEFAULT_THEME);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState('');
  const [loadedFile, setLoadedFile] = useState('');
  const chatEnd = useRef<HTMLDivElement>(null);
  const repositoryControl = useRef<HTMLDivElement>(null);
  const branchControl = useRef<HTMLDivElement>(null);
  const followConversation = useRef(true);
  const stepTimeline = useRef<HTMLDivElement>(null);
  const pendingCommitReveal = useRef<string | null>(null);
  const loadRequest = useRef(0);
  const editorSelection = useRef(0);
  const editorContentVersion = useRef(0);
  const infoRequest = useRef(0);
  const previousRunning = useRef(false);
  const autoSettings = useRef<SidecarAutomatic>({});
  const agentActionPending = useRef(false);
  const inputSettingsVersion = useRef(0);
  const themeSettingsVersion = useRef(0);
  const handleViewCommand = useRef<(id: string, command: DesktopViewCommand) => Promise<void>>(async () => {});
  const stepScope = useRef('');
  const initialStepSelectionPending = useRef(false);
  const activeEditorWorktree = useRef('');
  const activeRepositoryRoot = useRef('');
  const liveSaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const editorSave = useRef<Promise<boolean> | undefined>(undefined);
  const liveEditLine = useRef(1);
  const saveLiveNow = useRef<(force?: boolean) => void>(() => {});
  const archived = !!repo?.archived;
  const liveArchived = useRef(archived);
  liveArchived.current = archived;
  const running = agentState.phase !== 'idle';
  const pendingPull = repo?.steps.find(step => step.pull && !step.commitSha);
  // Base-branch checks run while typing (at most every 30 s) so sending never waits on git network calls.
  const baseCheck = useBaseStatus(workspacePath => api.baseStatus(workspacePath), repo?.path, prompt, !archived && !running && !pendingPull);
  const repositoryRoot = repo?.repositoryPath ?? repo?.path;
  const currentBranch = repo?.logicalBranch ?? repo?.branch;
  const currentBranchRef = repo?.logicalBranchRef;
  const onMainBranch = currentBranchRef
    ? currentBranchRef === 'refs/heads/main' || /^refs\/remotes\/[^/]+\/main$/.test(currentBranchRef)
    : currentBranch === 'main' || repo?.branches.some(branch => branch.remote && branch.name === currentBranch && /^[^/]+\/main$/.test(branch.name)) === true;
  const isCurrentBranch = (branch: Branch) =>
    (!!branch.ref && !!currentBranchRef && branch.ref === currentBranchRef) ||
    (!currentBranchRef && !branch.remote && branch.name === currentBranch);
  const gitAvailability = repo?.gitAvailability ?? { fetch: !!repo?.remote, pull: !!repo?.remote && !!repo?.upstream, push: !!repo?.remote && !!repo?.head };
  const mainBranchAvailable = repo?.branches.some(branch => (!branch.remote && branch.name === 'main') || (branch.remote && branch.name === 'origin/main')) ?? false;
  const conversations = useConversations(repositoryRoot);
  const approvals = useApprovalSettings(repo?.path, repo?.localConversationId ?? conversations.scopeId);
  const currentDraftScope = JSON.stringify([repo?.path, repo?.archived, modal, selected]);
  draftScope.current = currentDraftScope;
  useEffect(() => { ++draftRequest.current; setAiDraft(''); setAiDraftError(''); }, [currentDraftScope]);
  useEffect(() => { ++prDialogVersion.current; setPrError(''); }, [repo?.path, modal]);
  const { messages, notifications } = conversations;
  const canChooseHarness = conversations.ready;
  const dirty = content !== savedContent;
  const idleWorkspaceBusy = agentState.phase === 'idle' && runtimeBusy;
  const locked = !windowCacheReady || running || idleWorkspaceBusy || !!busy || !!pendingFork || agentPending || conversations.loading || !!queuedEdit || !!branchSend;
  const workspaceLocked = locked || !!agentState.queue.length;
  const mutationLocked = archived || locked;
  const workspaceMutationLocked = archived || workspaceLocked;
  const projectOpeningLocked = !windowCacheReady || !!busy || !!pendingFork || conversationSelecting || !!branchSend;
  const conversationLocked = !windowCacheReady || !!busy || !!pendingFork || agentPending || conversations.loading || conversationSelecting || !!queuedEdit || !!branchSend;
  const migrationLocked = archived || conversationLocked || running || !!agentState.queue.length || !!approval;
  const conversationSteps = conversations.ready ? repo?.steps.filter(step => step.conversationId === conversations.scopeId) ?? [] : [];
  liveConversationScope.current = conversations.scopeId;
  liveLocalConversationId.current = repo?.localConversationId ?? repo?.conversationId ?? '';
  const explanationsForStep = (step: Step) => stepExplanations.filter(thread => thread.target.stepIds.includes(step.id));
  useEffect(() => {
    const request = ++explanationRequest.current, workspacePath = repo?.path, scope = conversations.scopeId;
    if (!workspacePath || !api?.ai?.explanations) { setStepExplanations([]); return; }
    void api.ai.explanations(workspacePath).then(threads => {
      if (request === explanationRequest.current && activeEditorWorktree.current === workspacePath && conversations.scopeId === scope) setStepExplanations(threads);
    }).catch(cause => {
      if (request === explanationRequest.current && activeEditorWorktree.current === workspacePath && conversations.scopeId === scope) setError(uiErrorMessage(cause));
    });
    return () => { if (request === explanationRequest.current) ++explanationRequest.current; };
  }, [repo?.path, conversations.scopeId, conversationSteps.map(step => step.id).join(','), explanationRefresh]);
  useEffect(() => { setStepExplanations([]); }, [conversations.scopeId, repo?.path]);
  const selectedSteps = conversationSteps.filter(step => selected.includes(step.id));
  const diffSnapshot = selected.length ? selectedSteps.map(step => `${step.beforeTree}:${step.afterTree}`).join(',') : repo?.steps.at(-1)?.afterTree ?? repo?.head;
  const selectedFiles = unique(selectedSteps.flatMap(step => step.files.map(file => file.path)));
  const fileComments = new Map<string, { stepId: string; text: string }>();
  for (const step of selectedSteps.length ? selectedSteps : conversationSteps) {
    for (const file of step.files) if (file.comment?.trim()) fileComments.set(file.path, { stepId: step.id, text: file.comment });
  }
  const selectedComment = selectedSteps.length ? fileComments.get(path)?.text : undefined;
  const harness = repo?.harness ?? conversations.current?.harness ?? 'codex';
  const lastCommitStep = selectedSteps.at(-1);
  const commitSteps = lastCommitStep ? (conversationSteps.slice(0, conversationSteps.findIndex(step => step.id === lastCommitStep.id) + 1).filter(step => !step.commitSha)) : [];
  const commitFiles = unique(commitSteps.flatMap(step => step.files.map(file => file.path)));
  const commitSigningReady = !!commitSigning && commitSigning.workspacePath === repo?.path;
  const currentHarness = info?.harnesses.find(item => item.id === harness);
  const models = useAgentModels(!!repo && !!currentHarness?.installed, harness);
  const conflictResolutionDisabled = workspaceMutationLocked || !conversations.ready || models.loading || !currentHarness?.installed;
  // Resolving a listed pull request moves to another conversation, so an agent running in this one does not block it.
  const pullRequestResolutionDisabled = archived || !!busy || !!pendingFork || agentPending || conversations.loading || conversationSelecting || !conversations.ready || models.loading || !currentHarness?.installed;
  const branchCleanupDisabled = workspaceMutationLocked || conversationSelecting || !conversations.ready || models.loading || !currentHarness?.installed;
  const resolvedTheme = theme.mode === 'system' ? systemDark ? 'dark' : 'light' : theme.mode;
  const fileKey = JSON.stringify([repo?.path, path, editorMode, selected]);
  const fileReady = loadedFile === fileKey;
  const pullRequests = usePullRequests(api?.github, repo?.path, repo?.remote, !!repo?.remote);
  const editable = !archived && editorMode === 'edit' && fileReady && !fileLoading && !fileError && preview?.kind === 'text';
  const liveEditor = useRef({ workspacePath: '', path: '', content: '', savedContent: '', mode: editorMode, selectionKey: '', running: false, canSteer: false, editable: false, busy: false });
  liveEditor.current = { workspacePath: repo?.path ?? '', path, content, savedContent, mode: editorMode, selectionKey: selected.join(','), running, canSteer: agentState.canSteer, editable, busy: !!busy };
  currentView.current = { workspacePath: repo?.path ?? '', stepIds: selected, path, mode: editorMode, tab, dirty, editorTabs, expandedCommits };
  const lastLiveEdit = useRef(0);
  const lastEditorSaveError = useRef('');
  const editorRefreshVersion = useRef(0);
  const refreshSharedEditor = useRef<() => void>(() => {});
  const modifierLabel = (info?.platform ?? (navigator.platform.includes('Mac') ? 'darwin' : '')) === 'darwin' ? '⌘' : 'Ctrl';
  const settingsShortcut = modifierLabel === '⌘' ? '⌘,' : 'Ctrl+,';
  const modifierEnter = modifierLabel === '⌘' ? '⌘Enter' : 'Ctrl+Enter';
  const queuedEditUnavailable = !!queuedEdit && !agentState.queue.some(entry => entry.id === queuedEdit.id && entry.editing);
  useEffect(() => {
    if (queuedEditUnavailable && !agentPending) setError(t('system.queuedUnavailable'));
  }, [queuedEditUnavailable, agentPending, t]);

  async function perform<T,>(label: TranslationKey, work: () => Promise<T>, apply?: (result: T) => void, onError: (message: string) => void = setError): Promise<T | undefined> {
    liveEditor.current.busy = true; setBusy(label); setError('');
    try { const result = await work(); apply?.(result); return result; }
    catch (cause) { onError(uiErrorMessage(cause)); return undefined; }
    finally { liveEditor.current.busy = false; setBusy(''); }
  }
  function updateEditorTabs(next: EditorTab[]) { openTabs.current = next; setEditorTabs(next); }
  function clearEditor(worktreePath: string) {
    updateEditorTabs([]); setQuickOpen(false); setBranchSearch('');
    setEditorLocation(null);
    activeEditorWorktree.current = worktreePath;
    ++loadRequest.current; ++editorSelection.current;
    if (liveSaveTimer.current) clearTimeout(liveSaveTimer.current);
    liveSaveTimer.current = undefined;
    pendingCommitReveal.current = null;
    stepScope.current = ''; initialStepSelectionPending.current = false;
    liveEditor.current = { ...liveEditor.current, workspacePath: worktreePath, path: '', content: '', savedContent: '', selectionKey: '', editable: false };
    setPath(''); setSelected([]); setContent(''); setSavedContent(''); setDiff(null); setPreview(null);
    setLoadedFile(''); setFileLoading(false); setFileError('');
  }
  function syncEditorRuntime(workspacePath: string) {
    const state = runtimes.get(workspacePath)?.state ?? idleAgentState();
    liveEditor.current.running = state.phase !== 'idle'; liveEditor.current.canSteer = state.canSteer;
  }
  function acceptRepository(next: Repository) {
    windowCacheRestoreFailed.current = false;
    liveArchived.current = !!next.archived;
    if (next.archived) {
      liveEditor.current.editable = false;
      if (liveSaveTimer.current) clearTimeout(liveSaveTimer.current);
      liveSaveTimer.current = undefined;
      ++draftRequest.current; setAiDraft(''); setSnippetDraft(null);
      setBaseSync(null); setRebaseTarget(null);
    }
    baseCheck.observe(next);
    runtimes.select(next.path, next.localConversationId ?? next.conversationId ?? '');
    const root = next.repositoryPath ?? next.path;
    const rootChanged = activeRepositoryRoot.current !== root;
    if (rootChanged || activeEditorWorktree.current !== next.path) {
      if (branchSendRef.current && next.path !== branchSendRef.current.workspacePath) { branchSendRef.current = null; setBranchSend(null); }
      if (branchStartRef.current && !branchCreationPending.current) {
        stopBranchName(); branchStartRef.current = null; setBranchStart(null); setModal(null);
      }
      if (queuedEditRef.current) { queuedEditRef.current = null; setQueuedEdit(null); setPrompt(''); }
      // Context navigation may originate from an MCP conversation_fork event.
      // Do not retain a failure banner from the previous worktree.
      setError('');
      activeRepositoryRoot.current = root;
      clearEditor(next.path);
      syncEditorRuntime(next.path); previousRunning.current = false;
      setDeferredApproval(null);
      setAttachments([]); setSnippets([]); setSnippetDraft(null); setSnippetQuestion(''); setExpandedCommits([]);
      setStepExplanations([]);
      setTab('changes'); setSearch('');
      setBranchesOpen(false); setRepositoriesOpen(false); setRebaseTarget(null);
      if (rootChanged) setPrompt('');
      void refreshInfo().catch(() => {});
    }
    else {
      setSelected(ids => ids.filter(id => next.steps.some(step => step.id === id)));
      const remaining = new Set(next.steps.map(step => step.id));
      if (openTabs.current.some(item => item.stepIds.some(id => !remaining.has(id)))) {
        updateEditorTabs(openTabs.current.map(item => ({ ...item, stepIds: item.stepIds.filter(id => remaining.has(id)) })));
      }
    }
    setRepo(next);
    if (!rootChanged && activeEditorWorktree.current === next.path) refreshSharedEditor.current();
  }
  refreshSharedEditor.current = () => {
    const editor = { ...liveEditor.current };
    if (!editor.path || editor.mode !== 'edit' || editor.content !== editor.savedContent || !editor.editable || editorSave.current || flushInProgress.current) return;
    const request = ++editorRefreshVersion.current, version = editorContentVersion.current, selection = editorSelection.current;
    void api.readFilePreview(editor.path).then(value => {
      const latest = liveEditor.current;
      if (request !== editorRefreshVersion.current || version !== editorContentVersion.current || selection !== editorSelection.current || latest.workspacePath !== editor.workspacePath || latest.path !== editor.path || latest.mode !== 'edit' || latest.content !== latest.savedContent || editorSave.current) return;
      if (value.kind === 'text' && value.content === latest.content) return;
      const text = value.kind === 'text' ? value.content : '';
      liveEditor.current.content = text; liveEditor.current.savedContent = text;
      setPreview(value); setContent(text); setSavedContent(text);
    }).catch(cause => {
      if (request === editorRefreshVersion.current && version === editorContentVersion.current && selection === editorSelection.current && activeEditorWorktree.current === editor.workspacePath && liveEditor.current.path === editor.path) setError(uiErrorMessage(cause));
    });
  };
  async function refreshInfo() {
    const request = ++infoRequest.current;
    setInfoLoading(true); setInfoError('');
    try {
      const next = await api.info();
      if (request === infoRequest.current) setInfo(next);
    } catch (cause) {
      if (request === infoRequest.current) setInfoError(uiErrorMessage(cause));
    } finally { if (request === infoRequest.current) setInfoLoading(false); }
  }
  function switchRepository(next: Repository | null) {
    if (!next) return;
    acceptRepository(next);
    clearEditor(next.path);
    conversations.reopen(next.repositoryPath ?? next.path);
    if ((next.repositoryPath ?? next.path) !== repositoryRoot) setPrompt('');
    syncEditorRuntime(next.path); setTab('changes');
    setNotice({ key: 'ui.notice.opened', params: { name: next.name } });
  }
  const open = async (folder?: string) => {
    if (flushInProgress.current || projectOpeningLocked) return;
    if (api.openProject) {
      await perform('ui.repo.open', async () => { await reportWindowCache(); return api.openProject(folder); }, result => { if (result?.repository) switchRepository(result.repository); });
    } else {
      if (workspaceLocked || !await saveEditor()) return;
      await perform('ui.repo.open', () => api.openRepository(folder), switchRepository);
    }
  };
  const chooseRepository = (target: string) => { setRepositoriesOpen(false); if (target !== repositoryRoot) void open(target); };
  const toggleRepositories = () => { if (!repositoriesOpen) void refreshInfo(); setRepositoriesOpen(opened => !opened); };
  const addRepository = () => { setRepositoriesOpen(false); setModal('clone'); };
  const cloneRepository = async () => {
    const url = cloneUrl.trim(); if (!url || projectOpeningLocked) return;
    if (api.cloneProject) {
      await perform('ui.repo.clone', async () => { await reportWindowCache(); return api.cloneProject(url); }, result => { if (result?.repository) switchRepository(result.repository); setModal(null); setCloneUrl(''); });
    } else {
      if (workspaceLocked) return;
      await perform('ui.repo.clone', () => api.cloneRepository(url), next => { if (next) switchRepository(next); setModal(null); setCloneUrl(''); });
    }
  };
  const refresh = () => perform('ui.repo.refresh', () => api.refresh(), acceptRepository);
  function openSettings() {
    if (modal === 'settings') return;
    setThemeDraft(theme); setSettingsTab('general'); setModal('settings');
  }
  async function changeInputSettings(sendShortcut: InputSettings['sendShortcut']) {
    const request = ++inputSettingsVersion.current;
    setInputSaving(true);
    try {
      const next = await trackSettingsWrite(api.setInputSettings({ sendShortcut }));
      if (request === inputSettingsVersion.current) setInputSettings(next);
    } catch (cause) { setError(uiErrorMessage(cause)); }
    finally { if (request === inputSettingsVersion.current) setInputSaving(false); }
  }
  async function changeTheme(work: () => Promise<ThemeSettings | null>, label: TranslationKey, close = false) {
    const request = ++themeSettingsVersion.current;
    await perform(label, () => trackSettingsWrite(work()), next => {
      if (!next) return;
      if (request === themeSettingsVersion.current) { setTheme(next); setThemeDraft(next); }
      if (close) { setModal(null); setNotice({ key: 'ui.notice.appearanceUpdated' }); }
    });
  }
  function reportWindowCache(force = false): Promise<void> {
    if (!api?.updateWindowCache || !windowCacheLoaded.current || windowCacheRestoreFailed.current || flushInProgress.current && !force) return Promise.resolve();
    if (windowCacheTimer.current) clearTimeout(windowCacheTimer.current);
    windowCacheTimer.current = undefined;
    const editor = liveEditor.current;
    const pendingView = cachedView.current?.workspacePath === activeEditorWorktree.current ? cachedView.current : undefined;
    const view: DesktopViewState = pendingView ?? { ...currentView.current, workspacePath: activeEditorWorktree.current, path: editor.path, mode: editor.mode, stepIds: editor.selectionKey ? editor.selectionKey.split(',') : [], dirty: editor.content !== editor.savedContent, editorTabs: openTabs.current };
    // A held queue entry is shared state. Only its original unsent composer draft belongs in this cache.
    const draft = queuedEditRef.current?.draft ?? composerDraft.current;
    const cache: WindowCache = structuredClone({ workspacePath: activeEditorWorktree.current, ...draft, view });
    const pending = windowCacheWrite.current.catch(() => {}).then(async () => {
      if (cache.workspacePath !== activeEditorWorktree.current) return;
      try { await api.updateWindowCache(cache); }
      catch (cause) { if (cache.workspacePath === activeEditorWorktree.current) throw cause; }
    });
    windowCacheWrite.current = pending;
    return pending;
  }
  handleViewCommand.current = async (id, command) => {
    try {
      if (flushInProgress.current && command.action !== 'flush' && command.action !== 'flush-release') throw new Error(t('system.busy'));
      if (command.action === 'flush') {
        if (!flushInProgress.current && !pendingWindowFlush.current) {
          flushInProgress.current = true; setWindowFlushing(true);
          const pending = (async () => {
            await windowCacheRead.current;
            await flushSettingsWrites();
            if (agentActionPending.current || conversationSelectionPending.current || attachmentUploadPending.current || liveEditor.current.busy) throw new Error(t('system.busy'));
            if (!await saveEditor()) throw new Error(lastEditorSaveError.current || navigation.saveBeforeClose);
            const edit = queuedEditRef.current;
            if (edit) {
              const draft = composerDraft.current;
              if (!draft.prompt.trim() && !draft.attachments.length && !draft.snippets.length) throw new Error(t('system.validTask'));
              await api.saveQueuedAgentEdit(edit.id, draft, edit.workspacePath);
              finishQueuedEdit(edit);
            }
            await reportWindowCache(true);
            const editor = liveEditor.current;
            await api.reportView?.({ ...currentView.current, workspacePath: activeEditorWorktree.current, path: editor.path, mode: editor.mode, stepIds: editor.selectionKey ? editor.selectionKey.split(',') : [], dirty: editor.content !== editor.savedContent, editorTabs: openTabs.current });
          })();
          pendingWindowFlush.current = pending;
          void pending.then(() => {
            if (pendingWindowFlush.current === pending) pendingWindowFlush.current = undefined;
          }, () => {
            if (pendingWindowFlush.current !== pending) return;
            pendingWindowFlush.current = undefined; flushInProgress.current = false; setWindowFlushing(false);
          });
        }
        // Concurrent close requests share the flush; an already frozen window acknowledges without rewriting.
        await pendingWindowFlush.current;
      } else if (command.action === 'flush-release') {
        flushInProgress.current = false; setWindowFlushing(false);
      } else if (command.action === 'settings') {
        openSettings();
        setSettingsTab(command.tab ?? 'general');
      } else if (command.action === 'integrations') {
        if (command.panel === 'bridges') setBridgeFocus(undefined);
        setModal(command.panel);
      } else if (command.action === 'quick-open') {
        setQuickOpenQuery(command.query ?? ''); setQuickOpen(true);
      } else if (command.action === 'save') {
        if (command.workspacePath !== activeEditorWorktree.current) throw new Error(t('system.conversationChanged'));
        if (!await saveEditor()) throw new Error(t('ui.error.saveBeforeAgent'));
        await api.reportView?.({ workspacePath: command.workspacePath, stepIds: selected, path: liveEditor.current.path, mode: liveEditor.current.mode, tab, dirty: false, editorTabs: openTabs.current, expandedCommits });
      } else if (command.action === 'tab-close') {
        if (command.workspacePath !== activeEditorWorktree.current) throw new Error(t('system.conversationChanged'));
        if (!await closeEditorTabs(command.path, command.all ? 'all' : command.others ? 'others' : undefined)) throw new Error(t('ui.error.saveBeforeAgent'));
        const editor = liveEditor.current;
        await api.reportView?.({ workspacePath: command.workspacePath, stepIds: editor.selectionKey ? editor.selectionKey.split(',') : [], path: editor.path, mode: editor.mode, tab, dirty: false, editorTabs: openTabs.current, expandedCommits });
      } else if (command.action === 'commit-expand') {
        if (command.workspacePath !== activeEditorWorktree.current) throw new Error(t('system.conversationChanged'));
        if (!conversationSteps.some(step => step.id === command.stepId && step.kind === 'commit')) throw new Error(t('repo.stepsMissing'));
        const next = command.expanded ? unique([...expandedCommits, command.stepId]) : expandedCommits.filter(id => id !== command.stepId);
        pendingCommitReveal.current = command.expanded ? command.stepId : null;
        setExpandedCommits(next);
        await api.reportView?.({ workspacePath: command.workspacePath, stepIds: selected, path, mode: editorMode, tab, dirty, editorTabs: openTabs.current, expandedCommits: next });
      } else if (command.action === 'select') {
        const editor = liveEditor.current;
        if (!repo || repo.path !== command.workspacePath || editor.workspacePath !== command.workspacePath) throw new Error(t('system.conversationChanged'));
        // An external navigation command is observational only. Check the renderer's live buffer
        // at execution time, because it may have changed after the main process accepted it.
        if (editor.content !== editor.savedContent && command.noSave) throw new Error(t('repo.staleEditor'));
        if (editor.content !== editor.savedContent && !await saveEditor()) throw new Error(t('ui.error.saveBeforeAgent'));
        if (editor.busy || conversations.loading) throw new Error(t('system.busy'));
        if (new Set(command.stepIds).size !== command.stepIds.length || command.stepIds.some(id => !conversationSteps.some(step => step.id === id))) throw new Error(t('repo.stepsMissing'));
        const files = conversationSteps.filter(step => command.stepIds.includes(step.id)).flatMap(step => step.files.map(file => file.path));
        const nextPath = command.path ?? (command.stepIds.length ? files.includes(editor.path) ? editor.path : files[0] ?? '' : editor.path);
        if (nextPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(nextPath) || nextPath.includes('\0') || nextPath.split(/[\\/]/).some(part => part === '..' || part.toLowerCase() === '.git')) throw new Error(t('repo.invalidPath'));
        if (command.stepIds.length && nextPath && !files.includes(nextPath)) throw new Error(t('repo.stepsMissing'));
        const next: DesktopViewState = { workspacePath: command.workspacePath, stepIds: [...command.stepIds], path: nextPath, mode: command.mode ?? editor.mode, tab: command.tab ?? tab, dirty: false };
        stepScope.current = conversations.scopeId; initialStepSelectionPending.current = false;
        const parents = conversationSteps.filter(step => step.kind === 'commit' && step.childStepIds?.some(id => next.stepIds.includes(id))).map(step => step.id);
        setExpandedCommits(ids => unique([...ids, ...parents]));
        await showFile(next.path, next.mode, next.stepIds, true);
        setTab(next.tab);
        await api.reportView?.({ ...next, editorTabs: openTabs.current, expandedCommits: unique([...expandedCommits, ...parents]) });
        if (activeEditorWorktree.current !== next.workspacePath) throw new Error(t('system.conversationChanged'));
      }
      await api.completeViewCommand?.(id);
    } catch (cause) {
      if (command.action === 'flush') setError(uiErrorMessage(cause));
      await api.completeViewCommand?.(id, cause instanceof Error ? cause.message : String(cause));
    }
  };

  useEffect(() => {
    if (!api) { setError(t('ui.error.desktop')); return; }
    void refreshInfo();
    void api.getCaffeine?.().then(setCaffeine).catch(() => {});
    const themeRequest = themeSettingsVersion.current;
    void api.getTheme().then(settings => { if (themeRequest === themeSettingsVersion.current) setTheme(settings); }).catch(cause => setError(uiErrorMessage(cause)));
    const request = inputSettingsVersion.current;
    void api.getInputSettings().then(settings => { if (request === inputSettingsVersion.current) setInputSettings(settings); }).catch(cause => setError(uiErrorMessage(cause))).finally(() => setInputReady(true));
    const media = matchMedia('(prefers-color-scheme: dark)'); const listener = () => setSystemDark(media.matches);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }, []);
  useLayoutEffect(() => {
    if (!windowCacheReady) return;
    void api?.reportView?.({ workspacePath: repo?.path ?? '', stepIds: selected, path, mode: editorMode, tab, dirty, editorTabs, expandedCommits }).catch(cause => setError(uiErrorMessage(cause)));
  }, [windowCacheReady, repo?.path, selected.join(','), path, editorMode, tab, dirty, editorTabs, expandedCommits]);
  useLayoutEffect(() => {
    if (!windowFlushing) return;
    // Modal dialogs escape ancestor inertness, so freeze their inputs explicitly during close.
    const dialogs = [...document.querySelectorAll('dialog')].map(dialog => ({ dialog, inert: dialog.inert }));
    for (const { dialog } of dialogs) dialog.inert = true;
    return () => { for (const { dialog, inert } of dialogs) dialog.inert = inert; };
  }, [windowFlushing]);
  useEffect(() => {
    if (!api?.readWindowCache) return;
    let alive = true;
    windowCacheRead.current = (async () => {
      let restoringCache: WindowCache | undefined;
      try {
        const cache = await api.readWindowCache();
        if (!alive) return;
        restoringCache = cache;
        if (cache?.workspacePath) {
          const repository = await api.openRepository(cache.workspacePath);
          if (!alive || !repository) return;
          switchRepository(repository);
          if (repository.path === cache.workspacePath) {
            cachedView.current = cache.view;
            restoreComposerDraft(cache);
          }
        }
      } catch (cause) {
        if (alive) {
          windowCacheRestoreFailed.current = true;
          if (restoringCache) restoreComposerDraft({ prompt: restoringCache.prompt, attachments: [], snippets: [] });
          setError(uiErrorMessage(cause));
        }
      }
      finally {
        if (alive) { windowCacheLoaded.current = true; setWindowCacheReady(true); }
      }
    })();
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    if (!windowCacheReady || !api?.updateWindowCache) return;
    windowCacheTimer.current = setTimeout(() => { void reportWindowCache().catch(cause => setError(uiErrorMessage(cause))); }, 150);
    return () => { if (windowCacheTimer.current) clearTimeout(windowCacheTimer.current); };
  }, [windowCacheReady, conversations.ready, repo?.path, prompt, attachments, snippets, path, selected, editorMode, tab, dirty, editorTabs, expandedCommits]);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
    let style = document.getElementById('custom-user-css');
    if (!style) { style = document.createElement('style'); style.id = 'custom-user-css'; document.head.appendChild(style); }
    style.textContent = theme.customCss;
  }, [theme, resolvedTheme]);
  useEffect(() => {
    if (!api) return;
    let subscribed = true, restoringWorkspace = false;
    const restoreRunningWorkspace = (state: AgentState) => {
      if (typeof api.readWindowCache === 'function') return;
      if (state.phase === 'idle' || activeEditorWorktree.current || restoringWorkspace) return;
      restoringWorkspace = true;
      void api.refresh().then(current => {
        if (!subscribed || activeEditorWorktree.current) return;
        if (!runtimes.get(current.path)) runtimes.receive({ type: 'state', state, workspacePath: current.path, conversationId: current.localConversationId ?? current.conversationId ?? '' });
        acceptRepository(current);
      })
        .catch(cause => { if (subscribed) setError(uiErrorMessage(cause)); }).finally(() => { restoringWorkspace = false; });
    };
    const unsubscribe = api.onAgentEvent((event: AgentEvent) => {
      const updatedRuntime = runtimes.receive(event);
      if (updatedRuntime?.workspacePath === activeEditorWorktree.current) syncEditorRuntime(updatedRuntime.workspacePath);
      conversations.receive(event);
      if (event.type === 'conversation-runtime') return;
      if (event.workspacePath && event.workspacePath !== activeEditorWorktree.current && !(event.type === 'repository' && event.selected)) return;
      if (event.type === 'conversation-fork-progress' && event.stepId === forkRequest.current?.stepId && event.workspacePath === forkRequest.current.workspacePath) {
        const next = { ...forkRequest.current, phase: event.phase };
        forkRequest.current = next; setPendingFork(next);
      }
      if (event.type === 'view-command') void handleViewCommand.current(event.id, event.command).catch(cause => setError(uiErrorMessage(cause)));
      if (event.type === 'settings-changed') {
        if (event.theme) {
          ++themeSettingsVersion.current;
          const previous = confirmedTheme.current, next = event.theme;
          confirmedTheme.current = next;
          setTheme(next);
          setThemeDraft(draft => ({
            ...next,
            ...(draft.mode !== previous.mode ? { mode: draft.mode } : {}),
            ...(draft.customCss !== previous.customCss || draft.customCssPath !== previous.customCssPath ? { customCss: draft.customCss, customCssPath: draft.customCssPath } : {}),
          }));
        }
        if (event.input) { ++inputSettingsVersion.current; setInputSettings(event.input); setInputReady(true); setInputSaving(false); }
      }
      if (event.type === 'caffeine') setCaffeine(event.enabled);
      const editor = liveEditor.current;
      if (event.type === 'notification' && event.notification.category === 'edit' && editor.path && event.notification.files?.some(file => file === editor.path || file === `${editor.workspacePath}/${editor.path}`)) saveLiveNow.current(true);
      if (event.type === 'conversation') runtimes.select(activeEditorWorktree.current, event.history?.thread.localId ?? event.history?.thread.id ?? '');
      if (event.type === 'state') restoreRunningWorkspace(event.state);
      if (event.type === 'repository') acceptRepository(event.repository);
      if (event.type === 'push-diverged' && event.workspacePath === activeEditorWorktree.current) {
        setRebaseTarget(event); setModal('rebase');
      }
      if (event.type === 'finished' && (!event.workspacePath || event.workspacePath === activeEditorWorktree.current)) {
        if (event.workspacePath === activeEditorWorktree.current && event.conversationId === liveLocalConversationId.current) setExplanationRefresh(version => version + 1);
        if (event.error) setError(uiErrorMessage(event.error)); else setNotice({ key: event.outcome === 'completed' ? 'ui.notice.turnSaved' : 'ui.notice.turnStopped' });
      }
    });
    const stopRestoring = runtimes.restoreSelected(restoreRunningWorkspace, cause => setError(uiErrorMessage(cause)));
    return () => { subscribed = false; stopRestoring(); unsubscribe(); };
  }, [conversations.receive, runtimes.receive, runtimes.restoreSelected]);
  useLayoutEffect(() => { followConversation.current = true; chatEnd.current?.scrollIntoView({ behavior: 'auto' }); }, [conversations.scopeId]);
  useEffect(() => { if (followConversation.current) chatEnd.current?.scrollIntoView({ behavior: 'auto' }); }, [messages, notifications, activity, approval, agentState.queue, running]);
  // Live channel state drives the composer channel button; main pushes updates as 'bridge-status' events.
  const [bridgeStatuses, setBridgeStatuses] = useState<BridgeStatus[]>([]);
  const [bridgeFocus, setBridgeFocus] = useState<string>();
  useEffect(() => {
    let alive = true;
    void window.desktop.bridges?.statuses?.().then(list => { if (alive) setBridgeStatuses(list); }).catch(() => {});
    const unsubscribe = window.desktop.onAgentEvent(event => { if (event.type === 'bridge-status') setBridgeStatuses(event.statuses); });
    return () => { alive = false; unsubscribe(); };
  }, []);
  useEffect(() => {
    const apply = (sidecar: SidecarSettings | undefined) => { autoSettings.current = sidecar?.[harness]?.automatic ?? {}; };
    void window.desktop.sidecar.read().then(apply).catch(() => {});
    const unsubscribe = window.desktop.onAgentEvent(event => { if (event.type === 'settings-changed' && event.sidecar) apply(event.sidecar); });
    return () => unsubscribe();
  }, [harness]);
  useEffect(() => {
    let active = true;
    setCommitSigning(null);
    const workspacePath = repo?.path;
    if (modal !== 'commit' || !workspacePath) return;
    void api.getCommitSigning(workspacePath).then(settings => {
      if (!active) return;
      const configured = isCommitSigningConfigured(settings);
      setCommitSigning({ workspacePath, configured, sign: configured && settings.enabled });
    }).catch(cause => { if (active) setError(uiErrorMessage(cause)); });
    return () => { active = false; };
  }, [modal, repo?.path]);
  useEffect(() => {
    if (previousRunning.current && !running && repo && !liveArchived.current) {
      const latest = conversationSteps.at(-1);
      if (latest && latest.actor !== 'human' && latest.files.length) showFile(latest.files[0].path, 'diff', [latest.id]);
      if (latest && latest.actor !== 'human' && latest.files.length) void autoStepActions(latest);
    }
    previousRunning.current = running;
  }, [running]);
  useEffect(() => {
    if (!conversations.ready || !repo || archived) { setStorageInfo(null); return; }
    let cancelled = false;
    if (!window.desktop.storageMigration) return;
    void window.desktop.storageMigration().then(info => { if (!cancelled) setStorageInfo(info); }).catch(() => { if (!cancelled) setStorageInfo(null); });
    return () => { cancelled = true; };
  }, [conversations.ready, conversations.scopeId, repo?.path, archived]);
  useEffect(() => {
    if (!conversations.ready || !repo) return;
    const scopeChanged = stepScope.current !== conversations.scopeId;
    if (scopeChanged) { stepScope.current = conversations.scopeId; initialStepSelectionPending.current = true; }
    const restored = cachedView.current;
    if (restored) {
      cachedView.current = undefined;
      if (restored.workspacePath === repo.path) {
        initialStepSelectionPending.current = false;
        const available = new Set(repo.steps.map(step => step.id));
        const restoredSteps = restored.stepIds.filter(id => available.has(id));
        const restoredPath = repo.filePaths.includes(restored.path) || repo.steps.some(step => step.files.some(file => file.path === restored.path)) ? restored.path : '';
        updateEditorTabs((restored.editorTabs ?? []).filter(item => repo.filePaths.includes(item.path) || repo.steps.some(step => step.files.some(file => file.path === item.path))).map(item => ({ ...item, stepIds: item.stepIds.filter(id => available.has(id)) })));
        setExpandedCommits((restored.expandedCommits ?? []).filter(id => available.has(id)));
        setTab(restored.tab);
        void showFile(restoredPath, restored.mode, restoredSteps, true);
        return;
      }
    }
    if (dirty) return;
    const steps = repo.steps.filter(step => step.conversationId === conversations.scopeId);
    if (!initialStepSelectionPending.current || !steps.length) return;
    initialStepSelectionPending.current = false;
    const latest = steps.at(-1);
    showFile(latest?.files[0]?.path ?? '', 'diff', latest ? [latest.id] : [], true);
  }, [windowCacheReady, conversations.scopeId, conversations.ready, repo?.branch, conversationSteps.map(step => step.id).join(',')]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(null), 5000); return () => clearTimeout(timer); }, [notice]);
  useEffect(() => {
    if (!repo || !path || (editorMode === 'edit' && dirty)) return;
    const request = ++loadRequest.current;
    setFileLoading(true); setFileError('');
    const read = editorMode === 'edit' ? api.readFilePreview(path).then(value => {
      if (request !== loadRequest.current) return;
      setPreview(value);
      const text = value.kind === 'text' ? value.content : '';
      setContent(text); setSavedContent(text); setLoadedFile(fileKey);
    }) : api.diff(selected, path).then(value => { if (request === loadRequest.current) { setDiff(value); setLoadedFile(fileKey); } });
    void read.catch(cause => { if (request === loadRequest.current) { const message = cause instanceof Error ? cause.message : String(cause); setError(message); setFileError(message); setLoadedFile(fileKey); } }).finally(() => { if (request === loadRequest.current) setFileLoading(false); });
    return () => { if (request === loadRequest.current) ++loadRequest.current; };
  }, [repo?.path, path, editorMode, selected.join(','), diffSnapshot]);
  useEffect(() => {
    if (editorMode !== 'diff' || !selected.length) return;
    setDiff(current => current?.path === path && current.comment !== selectedComment ? { ...current, comment: selectedComment } : current);
  }, [editorMode, path, selected.join(','), selectedComment, diff?.path, diff?.comment]);
  useLayoutEffect(() => {
    if (!commentLocation) return;
    if (commentLocation.workspacePath !== repo?.path || commentLocation.path !== path || commentLocation.selectionKey !== selected.join(',') || editorMode !== 'diff' || fileError) {
      setCommentLocation(null); return;
    }
    if (!fileReady || fileLoading || !diffComment.current) return;
    diffComment.current.scrollIntoView({ block: 'nearest' });
    diffComment.current.focus({ preventScroll: true });
    setCommentLocation(null);
  }, [commentLocation, repo?.path, path, selected.join(','), editorMode, fileReady, fileLoading, fileError, selectedComment]);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (flushInProgress.current) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'p' && repo && !modal) { event.preventDefault(); setQuickOpenQuery(''); setQuickOpen(true); }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'w' && path && !modal && !quickOpen) { event.preventDefault(); void closeEditorTabs(); }
      if (event.ctrlKey && event.key === 'Tab' && editorTabs.length > 1 && !modal && !quickOpen) {
        event.preventDefault();
        const index = editorTabs.findIndex(item => item.path === path), next = editorTabs[(index + (event.shiftKey ? -1 : 1) + editorTabs.length) % editorTabs.length];
        void showFile(next.path, next.mode, next.stepIds);
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 's') { event.preventDefault(); if (repo && dirty && !locked) void save(); }
      if ((event.metaKey || event.ctrlKey) && event.key === 'o') { event.preventDefault(); if (!locked) void open(); }
      if ((event.metaKey || event.ctrlKey) && event.key === ',') { event.preventDefault(); openSettings(); }
    };
    window.addEventListener('keydown', handler); return () => window.removeEventListener('keydown', handler);
  }, [repo, dirty, locked, content, path, theme, t, editable, modal, editorTabs, quickOpen]);
  useEffect(() => {
    if (!branchesOpen) return;
    const dismiss = (event: PointerEvent) => { if (!branchControl.current?.contains(event.target as Node)) setBranchesOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setBranchesOpen(false); };
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('keydown', escape);
    return () => { window.removeEventListener('pointerdown', dismiss); window.removeEventListener('keydown', escape); };
  }, [branchesOpen]);
  useEffect(() => {
    if (!repositoriesOpen) return;
    const dismiss = (event: PointerEvent) => { if (!repositoryControl.current?.contains(event.target as Node)) setRepositoriesOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setRepositoriesOpen(false); };
    window.addEventListener('pointerdown', dismiss); window.addEventListener('keydown', escape);
    return () => { window.removeEventListener('pointerdown', dismiss); window.removeEventListener('keydown', escape); };
  }, [repositoriesOpen]);

  async function saveEditor(): Promise<boolean> {
    if (editorSave.current) { if (!await editorSave.current) return false; return saveEditor(); }
    const editor = { ...liveEditor.current };
    if (editor.content === editor.savedContent) return true;
    if (liveArchived.current || !editor.editable || editor.mode !== 'edit' || !editor.path || editor.busy) return false;
    lastEditorSaveError.current = '';
    const selection = editorSelection.current, line = liveEditLine.current;
    const pending = (async () => {
      try {
        const next = await api.saveLiveFile(editor.path, editor.content, editor.savedContent, editor.workspacePath);
        if (selection !== editorSelection.current || editor.workspacePath !== activeEditorWorktree.current) return false;
        acceptRepository(next); liveEditor.current.savedContent = editor.content; setSavedContent(editor.content);
        if (liveEditor.current.running && liveEditor.current.canSteer) await api.steerAgent(t('ui.editor.agentEdit', { path: editor.path, line }), undefined, editor.workspacePath);
        return true;
      } catch (cause) { lastEditorSaveError.current = uiErrorMessage(cause); setError(lastEditorSaveError.current); return false; }
    })();
    editorSave.current = pending;
    try { if (!await pending) return false; }
    finally { if (editorSave.current === pending) editorSave.current = undefined; }
    return liveEditor.current.content !== liveEditor.current.savedContent ? saveEditor() : true;
  }
  const save = () => saveEditor();
  function changeEditor(next: string) {
    if (liveArchived.current) return;
    // An external read can finish after typing starts; it must not replace this window's local buffer.
    ++loadRequest.current;
    ++editorContentVersion.current;
    const previous = liveEditor.current.content;
    liveEditor.current.content = next;
    setContent(next);
    const length = Math.min(previous.length, next.length);
    let offset = 0; while (offset < length && previous[offset] === next[offset]) offset++;
    liveEditLine.current = next.slice(0, offset).split('\n').length;
    lastLiveEdit.current = Date.now();
    if (!liveEditor.current.running || liveEditor.current.mode !== 'edit') return;
    if (liveSaveTimer.current) clearTimeout(liveSaveTimer.current);
    liveSaveTimer.current = setTimeout(() => saveLiveNow.current(), 2000);
  }
  async function saveLiveEdit(_force = false) { if (liveEditor.current.running) await saveEditor(); }
  saveLiveNow.current = force => { if (liveSaveTimer.current) clearTimeout(liveSaveTimer.current); liveSaveTimer.current = undefined; void saveLiveEdit(force); };
  useEffect(() => () => { if (liveSaveTimer.current) clearTimeout(liveSaveTimer.current); }, []);
  async function showFile(nextPath: string, mode: 'edit' | 'diff', stepIds = selected, discardConfirmed = false): Promise<boolean> {
    const editor = liveEditor.current, selectionKey = stepIds.join(',');
    if (nextPath === editor.path && mode === editor.mode && selectionKey === editor.selectionKey) return true;
    const workspacePath = editor.workspacePath;
    if (!discardConfirmed && !await saveEditor()) return false;
    if (workspacePath !== activeEditorWorktree.current) return false;
    ++loadRequest.current;
    ++editorSelection.current;
    if (liveSaveTimer.current) clearTimeout(liveSaveTimer.current);
    liveSaveTimer.current = undefined;
    liveEditor.current = { ...liveEditor.current, path: nextPath, mode, selectionKey, content: '', savedContent: '', editable: false };
    if (nextPath) {
      const next: EditorTab = { path: nextPath, mode, stepIds: [...stepIds] };
      updateEditorTabs(openTabs.current.some(item => item.path === nextPath) ? openTabs.current.map(item => item.path === nextPath ? next : item) : [...openTabs.current, next]);
    }
    setLoadedFile(''); setFileLoading(!!nextPath); setFileError('');
    setPath(nextPath); setEditorMode(mode); setSelected(stepIds); setContent(''); setSavedContent('');
    setEditorLocation(null);
    return true;
  }
  async function openMessageLink(href: string) {
    if (!repo) return;
    const link = resolveMessageLink(href, repo);
    if (!link) { setError(t('ui.chat.unavailableLink')); return; }
    try {
      if (link.kind === 'external') { await api.openExternal(link.url); return; }
      const workspace = repo.path;
      if (!await showFile(link.path, 'edit', []) || activeEditorWorktree.current !== workspace || liveEditor.current.path !== link.path) return;
      setTab('files'); setSearch('');
      setEditorLocation(link.line ? { path: link.path, line: link.line, column: link.column } : null);
    } catch (cause) { setError(uiErrorMessage(cause)); }
  }
  async function commitSelectedSteps() {
    if (!repo || !commitSigning || commitSigning.workspacePath !== repo.path || mutationLocked || !commitMessage.trim()) return;
    await perform('ui.commit.create', () => api.commitSteps(commitSteps.map(step => step.id), commitMessage.trim(), repo.path, commitSigning.sign), next => {
      acceptRepository(next); setModal(null); setNotice({ key: 'ui.notice.commitCreated' });
    });
  }
  async function createPullRequest() {
    if (!repo || mutationLocked || !prTitle.trim()) return;
    const version = prDialogVersion.current;
    setPrError(''); setAiDraftError('');
    await perform('ui.pr.create', () => api.createPullRequest({ title: prTitle.trim(), body: prBody, draft, ...(prBase.trim() ? { base: prBase.trim() } : {}) }), url => {
      if (version !== prDialogVersion.current) return;
      setModal(null); setPrTitle(''); setPrBody(''); setPrBase('');
      setNotice({ key: 'ui.notice.prCreated' }); setGitHubSessionVersion(value => value + 1);
      void api.openExternal(url);
    }, message => { if (version === prDialogVersion.current) setPrError(message); });
  }
  async function generateDraft(kind: AiDraftKind, stepId?: string, automaticStepId?: string) {
    if (!repo || liveArchived.current || aiDraft) return;
    const request = ++draftRequest.current, scope = draftScope.current, fields = { ...draftFields.current };
    setAiDraft(stepId ?? kind); setError(''); setAiDraftError('');
    if (kind === 'pr-description') setPrError('');
    try {
      const result = await api.ai.generate({ kind, workspacePath: repo.path, ...(kind === 'step-summary' ? { stepIds: [stepId!] } : kind === 'commit-message' ? { stepIds: commitSteps.map(step => step.id) } : {}), ...(kind === 'pr-description' && fields.prBase.trim() ? { base: fields.prBase.trim() } : {}) }, automaticStepId);
      if (request !== draftRequest.current || scope !== draftScope.current) return;
      if (kind === 'commit-message' && fields.commitMessage === draftFields.current.commitMessage) setCommitMessage(result.message ?? '');
      if (kind === 'pr-description' && fields.prBase === draftFields.current.prBase) {
        if (fields.prTitle === draftFields.current.prTitle) setPrTitle(result.title ?? '');
        if (fields.prBody === draftFields.current.prBody) setPrBody(result.body ?? '');
      }
      if (kind === 'step-summary') {
        const next = await api.refresh();
        if (request === draftRequest.current && scope === draftScope.current && next.path === activeEditorWorktree.current) acceptRepository(next);
      }
      if (kind === 'conversation-title') await conversations.refreshList();
    } catch (cause) {
      if (request === draftRequest.current && scope === draftScope.current) {
        const message = uiErrorMessage(cause);
        if (kind === 'commit-message' || kind === 'pr-description') setAiDraftError(message);
        else setError(message);
      }
    }
    finally { if (request === draftRequest.current) setAiDraft(''); }
  }
  function triggerAuto(kind: 'commit-message' | 'pr-description') {
    if (!repo || liveArchived.current || aiDraft || !autoSettings.current[kind]) return;
    if (kind === 'commit-message' && (commitMessage.trim() || !commitSteps.length || selectedSteps.some(step => !!step.commitSha))) return;
    if (kind === 'pr-description' && (prTitle.trim() || prBody.trim())) return;
    void generateDraft(kind);
  }
  // Start automatic drafting after the modal has opened. Running it inside the open handler
  // would race the draftScope reset that fires when `modal` changes, invalidating the request.
  useEffect(() => {
    if (modal === 'commit') triggerAuto('commit-message');
    else if (modal === 'pr') triggerAuto('pr-description');
  }, [modal]);
  async function autoStepActions(step: Step) {
    if (!repo || liveArchived.current || aiDraft) return;
    const auto = autoSettings.current;
    if (auto['step-summary'] && !step.summary) await generateDraft('step-summary', step.id, step.id);
    if (auto['conversation-title'] && !conversations.current?.title) await generateDraft('conversation-title', undefined, step.id);
  }
  function openCodeComment(snippet: CodeSnippet, editing = false) {
    if (!repo || liveArchived.current || (!editing && (!fileReady || snippets.length >= 20))) return;
    setSnippetDraft({ workspacePath: repo.path, snippet: structuredClone(snippet), editing });
    setSnippetQuestion(snippet.question ?? '');
  }
  function attachCodeComment() {
    if (liveArchived.current || !snippetDraft || snippetDraft.workspacePath !== activeEditorWorktree.current || !snippetQuestion.trim()) return;
    const attached = { ...snippetDraft.snippet, question: snippetQuestion.trim() };
    if (!snippetDraft.editing && snippets.length >= 20) return;
    setSnippets(items => snippetDraft.editing ? items.map(item => item.id === attached.id ? attached : item) : [...items, { ...attached, id: crypto.randomUUID() }]);
    setSnippetDraft(null); setSnippetQuestion('');
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[data-part="composer"] textarea')?.focus());
  }
  async function closeEditorTabs(target = liveEditor.current.path, mode?: 'all' | 'others'): Promise<boolean> {
    const workspacePath = activeEditorWorktree.current;
    if (!await saveEditor() || workspacePath !== activeEditorWorktree.current) return false;
    const current = openTabs.current;
    if (mode !== 'all' && !current.some(item => item.path === target)) return true;
    const remaining = mode === 'all' ? [] : current.filter(item => mode === 'others' ? item.path === target : item.path !== target);
    if (!remaining.some(item => item.path === liveEditor.current.path)) {
      const index = current.findIndex(item => item.path === target);
      const next = remaining[Math.min(Math.max(0, index), remaining.length - 1)];
      if (!await showFile(next?.path ?? '', next?.mode ?? 'diff', next?.stepIds ?? [], true)) return false;
    }
    updateEditorTabs(remaining);
    return true;
  }
  function selectFile(nextPath: string, mode = editorMode) { return showFile(nextPath, mode); }
  async function viewConversationChanges() {
    const nextPath = conversationFiles[0];
    if (!nextPath || !await showFile(nextPath, 'diff', timelineSteps.map(step => step.id))) return;
    setTab('changes'); setSearch('');
  }
  async function openFileComment(nextPath: string) {
    const comment = fileComments.get(nextPath);
    if (!repo || !comment) return;
    const workspacePath = repo.path, scope = conversations.scopeId;
    const stepIds = selectedSteps.length ? selectedSteps.map(step => step.id) : [comment.stepId];
    if (!await showFile(nextPath, 'diff', stepIds) || workspacePath !== activeEditorWorktree.current || scope !== stepScope.current) return;
    setTab('changes');
    setCommentLocation({ workspacePath, path: nextPath, selectionKey: stepIds.join(',') });
  }
  function selectStep(step: Step, additive: boolean) {
    const next = additive ? selected.includes(step.id) ? selected.filter(id => id !== step.id) : [...selected, step.id] : [step.id];
    const files = conversationSteps.filter(item => next.includes(item.id)).flatMap(item => item.files.map(file => file.path));
    setTab('changes');
    showFile(files.includes(path) ? path : files[0] ?? '', 'diff', next);
  }
  function addQuickFixPrompt(text: string) {
    if (mutationLocked) return;
    setPrompt(current => current.trim() ? `${current}\n\n${text}` : text);
  }

  /** Listed pull requests are independent of the current conversation, so resolving one first moves to its own. */
  async function resolvePullRequest(pr: PullRequest) {
    if (!repo || !pr.headRefOid || pullRequestResolutionDisabled || forkRequest.current || agentActionPending.current || conversationSelectionPending.current) return;
    const workspacePath = repo.path, head = { number: pr.number, headRefName: pr.headRefName, headRefOid: pr.headRefOid, isCrossRepository: pr.isCrossRepository === true };
    const prompt = pullRequestConflictPrompt(pr);
    conversationSelectionPending.current = true; setConversationSelecting(true);
    try {
      if (!await saveEditor() || workspacePath !== activeEditorWorktree.current) return;
      await agentAction(async () => { acceptRepository(await api.resolvePullRequest(head, { prompt, harness, model: models.model, effort: models.effort }, workspacePath)); });
    } finally { conversationSelectionPending.current = false; setConversationSelecting(false); }
  }
  async function startSigningAssistant() {
    if (!repo) { setError(t('ui.signing.askAgentUnavailable')); return; }
    if (dirty) { setError(t('ui.error.saveBeforeAgent')); return; }
    const workspacePath = repo.path;
    const input = { prompt: t('ui.signing.askAgentPrompt'), harness, model: models.model, effort: models.effort };
    if (await agentAction(async () => { acceptRepository(await api.startSigningAssistant(input, workspacePath)); })) {
      setModal(null);
    }
  }
  async function startBranchCleanup() {
    if (!repo || branchCleanupDisabled || forkRequest.current || agentActionPending.current || conversationSelectionPending.current) return;
    const workspacePath = repo.path;
    const selection = { harness, model: models.model, effort: models.effort };
    agentActionPending.current = true; setAgentPending(true);
    conversationSelectionPending.current = true; setConversationSelecting(true); setError('');
    try {
      if (!await saveEditor() || workspacePath !== activeEditorWorktree.current) return;
      setBranchesOpen(false);
      acceptRepository(await api.startBranchCleanup(selection, workspacePath));
    } catch (cause) { if (workspacePath === activeEditorWorktree.current) setError(uiErrorMessage(cause)); }
    finally { conversationSelectionPending.current = false; setConversationSelecting(false); agentActionPending.current = false; setAgentPending(false); }
  }
  function toggleCommit(stepId: string) {
    pendingCommitReveal.current = expandedCommits.includes(stepId) ? null : stepId;
    setExpandedCommits(ids => ids.includes(stepId) ? ids.filter(id => id !== stepId) : [...ids, stepId]);
  }
  useLayoutEffect(() => {
    const id = pendingCommitReveal.current, timeline = stepTimeline.current;
    pendingCommitReveal.current = null;
    if (!id || !timeline) return;
    const group = [...timeline.querySelectorAll<HTMLElement>('[data-commit-id]')].find(item => item.dataset.commitId === id);
    const childCard = [...group?.querySelectorAll<HTMLElement>('[data-step-id]') ?? []].find(card => card.dataset.stepId !== id);
    if (!childCard) return;
    const viewport = timeline.getBoundingClientRect(), child = childCard.getBoundingClientRect();
    const target = child.left < viewport.left + 12 ? timeline.scrollLeft + child.left - viewport.left - 12
      : child.right > viewport.right - 12 ? timeline.scrollLeft + child.right - viewport.right + 12 : timeline.scrollLeft;
    if (target === timeline.scrollLeft) return;
    // Revealing the expanded child only moves the list into view; selection is left untouched.
    timeline.scrollLeft = target;
  }, [expandedCommits]);
  async function agentAction(work: () => Promise<void>): Promise<boolean> {
    if (liveArchived.current || agentActionPending.current) return false;
    const workspacePath = activeEditorWorktree.current;
    agentActionPending.current = true; setAgentPending(true); setError('');
    try { await work(); return workspacePath === activeEditorWorktree.current; }
    catch (cause) { if (workspacePath === activeEditorWorktree.current) setError(uiErrorMessage(cause)); return false; }
    finally { agentActionPending.current = false; setAgentPending(false); }
  }
  function restoreComposerDraft(draft: ComposerDraft) {
    composerDraft.current = draft;
    setPrompt(draft.prompt); setAttachments(draft.attachments); setSnippets(draft.snippets);
  }
  function finishQueuedEdit(edit: QueuedMessageEdit) {
    if (queuedEditRef.current !== edit || edit.workspacePath !== activeEditorWorktree.current) return;
    queuedEditRef.current = null; setQueuedEdit(null); setSnippetDraft(null);
    restoreComposerDraft(edit.draft);
  }
  async function beginQueuedEdit(id: string) {
    if (queuedEditRef.current || attachmentUploadPending.current || !repo || busy || forkRequest.current || conversations.loading || !conversations.ready) return;
    const workspacePath = repo.path;
    await agentAction(async () => {
      setQueueEditPending(true);
      try {
        const entry = await api.holdQueuedAgent(id, true, workspacePath);
        if (workspacePath !== activeEditorWorktree.current) return;
        const edit = { id, workspacePath, draft: composerDraft.current };
        queuedEditRef.current = edit; setQueuedEdit(edit);
        restoreComposerDraft({ prompt: entry.request.prompt, attachments: entry.request.attachments ?? [], snippets: entry.request.snippets ?? [] });
      } finally { setQueueEditPending(false); }
    });
  }
  async function saveQueuedEdit() {
    const edit = queuedEditRef.current;
    if (!edit || attachmentUploadPending.current || queuedEditUnavailable || busy || forkRequest.current || inputSaving || !inputReady || !conversations.ready || conversations.loading) return;
    const content = composerDraft.current;
    if (!content.prompt.trim() && !content.attachments.length && !content.snippets.length) return;
    await agentAction(async () => {
      setQueueEditPending(true);
      try {
        if (!await saveEditor() || edit.workspacePath !== activeEditorWorktree.current) return;
        await api.saveQueuedAgentEdit(edit.id, content, edit.workspacePath);
        finishQueuedEdit(edit);
      } finally { setQueueEditPending(false); }
    });
  }
  async function cancelQueuedEdit() {
    const edit = queuedEditRef.current;
    if (!edit || attachmentUploadPending.current || edit.workspacePath !== activeEditorWorktree.current) return;
    await agentAction(async () => {
      setQueueEditPending(true);
      try {
        if (agentState.queue.some(entry => entry.id === edit.id && entry.editing)) await api.holdQueuedAgent(edit.id, false, edit.workspacePath);
        finishQueuedEdit(edit);
      } finally { setQueueEditPending(false); }
    });
  }
  async function removeQueuedMessage(id: string) {
    await agentAction(async () => {
      const edit = queuedEditRef.current;
      await api.removeQueuedAgent(id, activeEditorWorktree.current);
      if (edit?.id === id) finishQueuedEdit(edit);
    });
  }
  async function sendPrompt(action: PromptAction = running ? 'queue' : 'start', allowMain = false) {
    if (liveArchived.current || flushInProgress.current || attachmentUploadPending.current || branchStartRef.current || branchCreationPending.current || branchNamePending.current || branchSendRef.current) return;
    if (queuedEditRef.current) { await saveQueuedEdit(); return; }
    const text = prompt.trim(); if ((!text && !attachments.length && !snippets.length) || !repo || busy || forkRequest.current || inputSaving || !inputReady || !conversations.ready || conversations.loading || agentActionPending.current || conversationSelectionPending.current || (action !== 'steer' && models.loading)) return;
    const workspacePath = repo.path;
    if (!await saveEditor() || workspacePath !== activeEditorWorktree.current) return;
    if ((action === 'start' && running) || (action === 'steer' && !agentState.canSteer)) return;
    if (action === 'start' && onMainBranch && !allowMain) {
      const source: BranchStart = { workspacePath, conversationId: liveLocalConversationId.current, draft: structuredClone({ prompt, attachments, snippets }), selection: { harness, model: models.model, effort: models.effort } };
      branchStartRef.current = source; setBranchStart(source); setBranchError(''); setModal('start-branch'); return;
    }
    const input = { prompt: text, harness, model: models.model, effort: models.effort, attachments, ...(snippets.length ? { snippets } : {}) };
    if (action === 'start' && !pendingPull) {
      // Usually answered from the check made while typing. A stale or missing result (text pasted and sent at
      // once) is checked now while the turn already shows "connecting", so it reads as ordinary model latency.
      runtimes.receive({ type: 'activity', workspacePath, text: t('ui.chat.connecting', { agent: actorLabel(harness) }) });
      const pending = baseCheck.resolve(workspacePath);
      // The composer clears at once, like any sent message; it is only restored if the sync prompt appears.
      const settled = await Promise.race([pending.then(() => true), new Promise<false>(done => setTimeout(() => done(false), 60))]);
      if (!settled) { setPrompt(current => current.trim() === text ? '' : current); setAttachments(items => items.filter(item => !attachments.some(sent => sent.id === item.id))); setSnippets(items => items.filter(item => !snippets.includes(item))); }
      const status = await pending;
      if (workspacePath !== activeEditorWorktree.current) return;
      if (status) {
        runtimes.receive({ type: 'activity', workspacePath, text: '' });
        if (!settled) { setPrompt(current => current || text); setAttachments(items => items.length ? items : attachments); setSnippets(items => items.length ? items : snippets); }
        setBaseSync({ workspacePath, status, input, text, attachments, snippets }); setModal('sync-base'); return;
      }
    }
    await startPrompt(action, workspacePath, input, text, attachments, snippets);
  }
  useEffect(() => {
    const pending = branchSendRef.current;
    if (!pending || pending !== branchSend || branchCreating || busy || windowFlushing || !conversations.ready || conversations.loading) return;
    if (pending.workspacePath !== activeEditorWorktree.current || pending.conversationId !== liveLocalConversationId.current) {
      branchSendRef.current = null; setBranchSend(null); return;
    }
    // Consume before dispatch so rerenders and duplicate activation events cannot send twice.
    branchSendRef.current = null; setBranchSend(null);
    void startPrompt('start', pending.workspacePath, pending.input, pending.draft.prompt.trim(), pending.draft.attachments, pending.draft.snippets, pending.conversationId);
  }, [branchSend, branchCreating, busy, windowFlushing, conversations.ready, conversations.loading, repo?.path, repo?.localConversationId]);
  async function startPrompt(action: PromptAction, workspacePath: string, input: AgentRequest, text: string, attachments: ConversationAttachment[], snippets: CodeSnippet[], expectedConversationId?: string) {
    if (flushInProgress.current || workspacePath !== activeEditorWorktree.current || (expectedConversationId !== undefined && expectedConversationId !== liveLocalConversationId.current)) return;
    if (action === 'start') runtimes.receive({ type: 'activity', workspacePath, text: t('ui.chat.connecting', { agent: actorLabel(harness) }) });
    if (await agentAction(() => action === 'queue' ? api.queueAgent(input) : action === 'steer' ? api.steerAgent(text, undefined, workspacePath, { ...(attachments.length ? { attachments } : {}), ...(snippets.length ? { snippets } : {}) }) : api.startAgent(input, workspacePath, expectedConversationId)) && workspacePath === activeEditorWorktree.current) {
      setPrompt(current => current.trim() === text ? '' : current);
      setAttachments(items => items.filter(item => !attachments.some(sent => sent.id === item.id)));
      setSnippets(items => items.filter(item => !snippets.includes(item)));
    }
  }
  async function selectConversation(id: string | null) {
    if (flushInProgress.current || busy || forkRequest.current || agentActionPending.current || queuedEditRef.current || conversations.loading || conversationSelectionPending.current) return;
    conversationSelectionPending.current = true; setConversationSelecting(true);
    try {
      if (!await saveEditor()) return;
      if (await conversations.select(id)) { setDeferredApproval(null); syncEditorRuntime(activeEditorWorktree.current); }
    } finally { conversationSelectionPending.current = false; setConversationSelecting(false); }
  }
  async function requestBranchSwitch(branch: Branch) {
    if (workspaceLocked || isCurrentBranch(branch) || !await saveEditor()) return;
    setBranchesOpen(false);
    if (archived || branch.remote) { void perform('ui.branch.hide', () => api.checkoutBranch(branch.name, 'hide', branch.ref, repo?.path), acceptRepository); return; }
    if (pendingSteps.length || repo?.files.length) { setBranchTarget(branch); setModal('switch'); return; }
    void perform('ui.branch.checkout', () => api.checkoutBranch(branch.name, undefined, branch.ref, repo?.path), acceptRepository);
  }
  function branchStartCurrent(source: BranchStart) {
    return branchStartRef.current === source && source.workspacePath === activeEditorWorktree.current && source.conversationId === liveLocalConversationId.current;
  }
  function stopBranchName() {
    ++branchNameRequest.current;
    if (branchNamePending.current) void api.ai.cancel().catch(() => {});
    branchNamePending.current = false; setBranchNaming(false);
  }
  function closeBranchDialog() {
    if (branchCreationPending.current) return;
    stopBranchName(); branchStartRef.current = null; setBranchStart(null); setModal(null);
  }
  async function continueOnMain() {
    const source = branchStartRef.current;
    if (!source || !branchStartCurrent(source)) return;
    branchStartRef.current = null; setBranchStart(null); setModal(null);
    await sendPrompt('start', true);
  }
  async function createDraftBranch(source: BranchStart, name: string) {
    if (flushInProgress.current || branchCreationPending.current || !branchStartCurrent(source) || !isValidBranchName(name)) return;
    branchCreationPending.current = true; setBranchCreating(true); setBranchError('');
    conversationSelectionPending.current = true; setConversationSelecting(true);
    try {
      if (!await saveEditor()) { setBranchError(t('ui.branch.saveFailed')); return; }
      if (!branchStartCurrent(source) || liveEditor.current.running) { setBranchError(t('system.conversationChanged')); return; }
      await perform('ui.branch.create', () => api.createBranchFromDraft(name, source.draft, source.workspacePath), result => {
        // Main may publish the activation event before this IPC result arrives.
        if (branchStartRef.current !== source || ![source.workspacePath, result.repository.path].includes(activeEditorWorktree.current)) return;
        acceptRepository(result.repository);
        const draft = { prompt: result.draft.prompt, attachments: result.draft.attachments ?? [], snippets: result.draft.snippets ?? [] };
        restoreComposerDraft(draft);
        const pending: BranchSend = { workspacePath: result.repository.path, conversationId: result.repository.localConversationId ?? result.repository.conversationId ?? '', draft, input: { ...source.selection, ...draft } };
        branchSendRef.current = pending; setBranchSend(pending);
        branchStartRef.current = null; setBranchStart(null); setModal(null); setBranchName('');
      }, setBranchError);
    } finally {
      branchCreationPending.current = false; setBranchCreating(false);
      conversationSelectionPending.current = false; setConversationSelecting(false);
    }
  }
  async function generateBranchName(source: BranchStart, createAfter = false) {
    if (!branchStartCurrent(source) || branchNamePending.current || branchCreationPending.current || !source.draft.prompt.trim()) return;
    const request = ++branchNameRequest.current;
    branchNamePending.current = true; setBranchNaming(true); setBranchError('');
    try {
      const result = await api.ai.generate({ kind: 'branch-name', workspacePath: source.workspacePath, utterance: source.draft.prompt.slice(0, 12_000) });
      if (request !== branchNameRequest.current || !branchStartCurrent(source)) return;
      if (!result.branchName || !isValidBranchName(result.branchName)) throw new Error(t('repo.invalidBranch'));
      setBranchName(result.branchName);
      if (createAfter) await createDraftBranch(source, result.branchName);
    } catch (cause) {
      if (request === branchNameRequest.current && branchStartCurrent(source)) setBranchError(uiErrorMessage(cause));
    } finally {
      if (request === branchNameRequest.current) { branchNamePending.current = false; setBranchNaming(false); }
    }
  }
  function confirmBranchStart() {
    const source = branchStartRef.current;
    if (!source || !branchStartCurrent(source) || workspaceLocked) return;
    setBranchWorkspace(source.workspacePath); setBranchName(''); setBranchBase('main'); setBranchCarry('leave'); setBranchError(''); setModal('branch');
    if (autoSettings.current['branch-name'] !== false) void generateBranchName(source, true);
  }
  function requestBranchCreation(initialName = '') {
    if (workspaceMutationLocked || !repo) return;
    setBranchesOpen(false); branchStartRef.current = null; setBranchStart(null); setBranchName(initialName); setBranchBase(mainBranchAvailable ? 'main' : 'current'); setBranchCarry('leave'); setBranchError('');
    setBranchWorkspace(repo.path); setModal('branch');
  }
  async function createBranch() {
    if (branchStartRef.current) {
      if (!workspaceLocked && !branchNamePending.current) await createDraftBranch(branchStartRef.current, branchName.trim());
      return;
    }
    if (workspaceMutationLocked || branchCreationPending.current || !isValidBranchName(branchName.trim()) || !branchBase || !branchCarry || (branchBase === 'main' && !mainBranchAvailable)) return;
    branchCreationPending.current = true; setBranchCreating(true); setBranchError('');
    try {
      if (branchWorkspace !== activeEditorWorktree.current) { setBranchError(t('system.conversationChanged')); return; }
      if (!await saveEditor()) { setBranchError(t('ui.branch.saveFailed')); return; }
      if (branchWorkspace !== activeEditorWorktree.current || liveEditor.current.running) { setBranchError(t('system.conversationChanged')); return; }
      await perform('ui.branch.create', async () => {
        try { return await api.createBranch(branchName.trim(), { base: branchBase, carry: branchCarry === 'carry' }, branchWorkspace); }
        catch (cause) { setBranchError(uiErrorMessage(cause)); throw cause; }
      }, next => { acceptRepository(next); setModal(null); setBranchName(''); });
    } finally { branchCreationPending.current = false; setBranchCreating(false); }
  }
  function switchBranch(mode: 'carry' | 'hide') {
    if (!branchTarget || workspaceLocked || (archived && mode === 'carry')) return;
    void perform(mode === 'carry' ? 'ui.branch.carry' : 'ui.branch.hide', () => api.checkoutBranch(branchTarget.name, mode, branchTarget.ref, repo?.path), next => { acceptRepository(next); setModal(null); setBranchTarget(null); });
  }
  function requestBranchDeletion(branch: Branch) {
    if (workspaceMutationLocked || branch.remote || branch.current || isCurrentBranch(branch)) return;
    setBranchesOpen(false); setBranchDelete(branch); setDeleteRemote(false); setModal('delete-branch');
  }
  function removeBranch() {
    if (!branchDelete || workspaceMutationLocked) return;
    const name = branchDelete.name, deleteRemoteBranch = deleteRemote && !!branchDelete.upstream;
    void perform('ui.branch.delete', () => api.deleteBranch(name, { deleteRemote: deleteRemoteBranch }), next => { acceptRepository(next); setModal(null); setBranchDelete(null); });
  }
  async function resolveConflict(step: Step) {
    if (!repo || !step.conflict || step.commitSha || conflictResolutionDisabled || agentActionPending.current) return;
    const workspacePath = repo.path, conversationId = conversations.scopeId;
    await agentAction(async () => {
      if (!await saveEditor()) return;
      if (workspacePath !== activeEditorWorktree.current || conversationId !== stepScope.current || liveEditor.current.running) throw new Error(t('system.conversationChanged'));
      const conflictPath = step.conflictFiles?.[0] ?? step.files[0]?.path ?? '';
      if (!await showFile(conflictPath, 'diff', [step.id])) throw new Error(t('ui.error.saveBeforeAgent'));
      if (workspacePath !== activeEditorWorktree.current || conversationId !== stepScope.current) throw new Error(t('system.conversationChanged'));
      setTab('changes');
      const prompt = t('ui.steps.resolveConflictPrompt', { title: step.title, id: step.id });
      await api.startAgent({ prompt, harness, model: models.model, effort: models.effort, resolveStepId: step.id });
    });
  }
  async function continueAfterBaseCheck(sync: boolean) {
    const pending = baseSync;
    if (liveArchived.current || !pending || pending.workspacePath !== repo?.path || agentActionPending.current) return;
    setModal(null); setBaseSync(null); baseCheck.invalidate();
    const { status } = pending;
    const input = sync ? { ...pending.input, syncBase: { remote: status.remote, branch: status.branch, head: status.head } } : pending.input;
    await startPrompt('start', pending.workspacePath, input, pending.text, pending.attachments, pending.snippets);
  }
  async function rebaseWithAgent() {
    if (!rebaseTarget || rebaseTarget.workspacePath !== repo?.path || mutationLocked || dirty || !conversations.ready || models.loading) return;
    const prompt = t('system.rebasePrompt', rebaseTarget);
    if (await agentAction(() => api.startAgent({ prompt, harness, model: models.model, effort: models.effort, rebase: true }))) { setModal(null); setError(''); }
  }
  async function attachFiles(files: File[]) {
    if (liveArchived.current || agentActionPending.current || attachmentUploadPending.current || !files.length) return;
    const workspace = activeEditorWorktree.current;
    attachmentUploadPending.current = true; setAttachmentsPending(true);
    try {
      for (const file of files.slice(0, 12 - attachments.length)) {
        const dataUrl = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error); reader.readAsDataURL(file); });
        const attached = await api.addAttachment({ name: file.name, dataUrl });
        if (workspace === activeEditorWorktree.current) setAttachments(items => [...items, attached]);
      }
    } catch (cause) { setError(uiErrorMessage(cause)); }
    finally { attachmentUploadPending.current = false; setAttachmentsPending(false); }
  }
  async function forkStep(step: Step) {
    if (workspaceMutationLocked || forkRequest.current || !repo || !conversations.ready) return;
    const request: PendingFork = { stepId: step.id, workspacePath: repo.path, title: step.title, phase: dirty ? 'saving' : 'history' };
    forkRequest.current = request; setPendingFork(request); setError(''); setNotice(null);
    try {
      if (!await saveEditor()) { setError(current => current || t('ui.error.saveBeforeAgent')); return; }
      if (request.workspacePath !== activeEditorWorktree.current) throw new Error(t('system.conversationChanged'));
      setPendingFork(current => current ? { ...current, phase: 'history' } : current);
      await perform('ui.steps.forking', () => api.forkConversation(step.id), () => setNotice({ key: 'ui.steps.forked', params: { step: step.title } }));
    } catch (cause) { setError(uiErrorMessage(cause)); }
    finally { forkRequest.current = null; setPendingFork(null); }
  }
  async function undoStep(step: Step, action: 'revert' | 'discard') {
    if (workspaceMutationLocked || conversationSelecting || dirty || liveEditor.current.busy || !repo || !conversations.ready) return;
    const workspacePath = repo.path;
    await perform(action === 'revert' ? 'ui.steps.revert' : 'ui.steps.discard', () => api.undoStep({ stepId: step.id, action, beforeTree: step.beforeTree, afterTree: step.afterTree }, workspacePath), next => {
      if (activeEditorWorktree.current !== workspacePath) return;
      acceptRepository(next);
      if (action === 'revert') {
        const reversal = next.steps.at(-1);
        if (reversal) void showFile(reversal.files[0]?.path ?? '', 'diff', [reversal.id]);
      }
      setNotice({ key: action === 'revert' ? 'ui.steps.reverted' : 'ui.steps.discarded' });
    });
  }
  const deletingRuntime = runtimes.statuses.find(runtime => runtime.conversationId === deleteTarget || conversations.threads.some(thread => thread.id === deleteTarget && thread.cwd === runtime.workspacePath));
  const deletingCurrent = deleteTarget === (repo?.localConversationId ?? repo?.conversationId);
  const deletionLocked = deletingConversation === deleteTarget || (deletingCurrent && conversationLocked) || !!deletingRuntime && (deletingRuntime.deleting || deletingRuntime.state.phase !== 'idle' || !!deletingRuntime.state.queue.length || !!deletingRuntime.approval);
  async function deleteConversation(removeWorktree: boolean) {
    if (!deleteTarget || deletionLocked) return;
    if (deletingCurrent) {
      if (!await saveEditor()) return;
      await perform('ui.chat.deleteConversation', () => api.deleteConversation(deleteTarget, removeWorktree), next => { if (next) acceptRepository(next); setModal(null); setDeleteTarget(null); });
      return;
    }
    const workspacePath = activeEditorWorktree.current;
    const target = deleteTarget;
    setDeletingConversation(deleteTarget); setError('');
    try {
      await api.deleteConversation(deleteTarget, removeWorktree);
      if (workspacePath === activeEditorWorktree.current && deleteTarget === target) { setModal(null); setDeleteTarget(null); }
    } catch (cause) { if (workspacePath === activeEditorWorktree.current) setError(uiErrorMessage(cause)); }
    finally { setDeletingConversation(current => current === deleteTarget ? null : current); }
  }
  async function migrateStorage() {
    if (migratePending || migrationLocked || !storageInfo?.eligible || !await saveEditor()) return;
    setMigratePending(true);
    try {
      const resumable = storageInfo.resumableThread;
      const result = await conversations.migrateStorage();
      if (result && result.outcome === 'migrated') { setModal(null); setStorageInfo(null); setNotice({ key: resumable ? 'ui.chat.migrateStorageDoneResumable' : 'ui.chat.migrateStorageDoneFresh' }); }
    } finally { setMigratePending(false); }
  }
  const conversationFiles = unique(conversationSteps.flatMap(step => step.files.map(file => file.path)));
  const displayPaths = (selectedSteps.length ? selectedFiles : tab === 'files' ? repo?.filePaths ?? [] : conversationFiles).filter(item => item.toLowerCase().includes(search.toLowerCase()));
  const workingCount = conversationFiles.length;
  const pendingSteps = conversationSteps.filter(step => !step.commitSha);
  const commitChildren = new Set(conversationSteps.filter(step => step.kind === 'commit').flatMap(step => step.childStepIds ?? []));
  const timelineSteps = conversationSteps.filter(step => !commitChildren.has(step.id));
  const tourSteps: TourStep[] = [
    { id: 'chat', targets: ['[data-part="harness-bar"]', '[data-part="composer"]'], title: 'ui.tour.chat.title', body: 'ui.tour.chat.body' },
    { id: 'steps', targets: ['[data-part="steps"]'], title: 'ui.tour.steps.title', body: 'ui.tour.steps.body' },
    { id: 'review', targets: ['[data-part="editor"]', '[data-part="editor-mode"]'], title: 'ui.tour.review.title', body: 'ui.tour.review.body' },
    { id: 'comment', targets: ['[data-part="comment-selection"]'], title: 'ui.tour.comment.title', body: 'ui.tour.comment.body' },
    { id: 'fork', targets: ['[data-part="step-fork"]'], title: 'ui.tour.fork.title', body: 'ui.tour.fork.body' },
    { id: 'conversations', targets: ['[data-part="conversation-picker"]'], title: 'ui.tour.conversations.title', body: 'ui.tour.conversations.body' },
    { id: 'commit', targets: ['[data-part="commit-open"]'], title: 'ui.tour.commit.title', body: 'ui.tour.commit.body' },
    { id: 'resolve', targets: ['[data-part="nav-prs"]'], title: 'ui.tour.resolve.title', body: 'ui.tour.resolve.body' },
  ];
  const tourStepId = tourIndex === null ? null : tourSteps[tourIndex]?.id ?? null;
  const tourStepIds = conversationSteps.filter(step => !step.commitSha && step.kind !== 'commit').map(step => step.id);
  const tourFile = conversationSteps.flatMap(step => step.files.map(file => file.path)).find(item => item === 'src/App.tsx') ?? conversationSteps[0]?.files[0]?.path ?? '';
  useEffect(() => {
    if (!tourStepId || !repo || !conversations.ready || !tourStepIds.length || !tourFile) return;
    if (tourStepId !== 'chat' && tourStepId !== 'conversations' && tourStepId !== 'resolve') void showFile(tourFile, 'diff', tourStepIds);
    setTourSelection(tourStepId === 'comment' ? { path: tourFile } : null);
  }, [tourStepId, conversations.ready, tourStepIds.join(','), tourFile]);
  const closeTour = () => { setTourIndex(null); setTourSelection(null); };
  const childrenForCommit = (step: Step) => unique(step.childStepIds ?? []).map(id => conversationSteps.find(child => child.id === id && child.id !== step.id && child.kind !== 'commit')).filter((child): child is Step => !!child);
  const conversation = collapseCompletedActivity(buildConversationTimeline(messages, notifications), running);
  const fileMetadataPanel = repo && preview && preview.kind !== 'text' ? <FileMetadataPreview
    metadata={preview.metadata}
    description={preview.kind === 'image' ? t('ui.files.imageFailed') : preview.kind === 'binary' ? t('ui.files.noTextPreview') : preview.reason === 'too-large' ? t('ui.files.previewSizeLimit') : undefined}
    revealLabel={modifierLabel === '⌘' ? navigation.revealInFinder : navigation.revealInFileManager}
    onReveal={archived ? undefined : () => void api.revealFile(path, repo.path).catch(cause => setError(uiErrorMessage(cause)))}
  /> : null;

  return <div className="app-shell" data-part="app" inert={windowFlushing}>
    <header className="titlebar" data-part="toolbar">
      <div className="titlebar-leading"><span className="brand-mark"><AppIcon size={26} /></span><span className="app-name">Agent Git</span><span className="titlebar-divider" /><div className="repository-control" ref={repositoryControl}><button className="repository-switcher" onClick={toggleRepositories} disabled={projectOpeningLocked}><FolderGit2 size={15} /><span>{repo?.name ?? t('ui.repo.select')}</span><ChevronDown size={12} /></button>{repositoriesOpen && <div className="repository-popover"><div className="repository-popover-heading"><IconButton title={t('ui.repo.add')} onClick={addRepository}><Plus size={15} /></IconButton><strong>{t('ui.repo.added')}</strong></div>{info?.recentPaths.map(item => <button key={item} className={item === repositoryRoot ? 'selected' : ''} onClick={() => chooseRepository(item)}><FolderGit2 size={14} /><span><strong>{basename(item)}</strong><small>{item}</small></span>{item === repositoryRoot && <Check size={13} />}</button>)}{!info?.recentPaths.length && <div className="repository-popover-empty">{t('ui.repo.noAdded')}</div>}</div>}</div></div>
      {repo && <div className="branch-control" ref={branchControl}>
        <button className="branch-button" onClick={() => { setBranchesOpen(opened => !opened); setBranchSearch(''); }} disabled={workspaceLocked}><GitBranch size={14} /><span className="branch-name">{currentBranch || t('ui.repo.detached')}</span><ChevronDown size={11} /></button>
        {branchesOpen && <div className="branch-popover">
          <div className="popover-heading">{t('ui.branch.local')}<span className="branch-heading-actions"><HelpIconButton part="branch-cleanup" label={t('ui.branch.cleanup')} help={t('ui.branch.cleanupHelp')} disabled={branchCleanupDisabled} onClick={() => void startBranchCleanup()}><Sparkles size={14} /></HelpIconButton><IconButton title={t('ui.branch.new')} disabled={workspaceMutationLocked} onClick={() => requestBranchCreation()}><Plus size={14} /></IconButton></span></div>
          <label className="navigation-search"><Search size={12} /><input autoFocus aria-label={navigation.branchSearch} placeholder={navigation.branchPlaceholder} value={branchSearch} onChange={event => setBranchSearch(event.target.value)} /></label>
          {repo.branches.filter(branch => !branch.remote && branch.name.toLowerCase().includes(branchSearch.trim().toLowerCase())).map(branch => <div key={branch.ref} className="branch-row"><button className="branch-row-switch" aria-current={isCurrentBranch(branch) ? 'true' : undefined} onClick={() => requestBranchSwitch(branch)}><GitBranch size={13} /><span>{branch.name}</span><span className="branch-remote-mark" title={branch.upstream ? t('ui.branch.tracks', { remote: branch.upstream }) : t('ui.branch.localOnly')}>{branch.upstream ? <Cloud size={12} /> : <CloudOff size={12} className="dim" />}</span>{isCurrentBranch(branch) && <Check size={13} />}</button>{!isCurrentBranch(branch) && <IconButton className="branch-row-delete" title={t('ui.branch.delete')} disabled={workspaceMutationLocked} onClick={() => requestBranchDeletion(branch)}><Trash2 size={13} /></IconButton>}</div>)}
          {repo.branches.some(branch => branch.remote && branch.name.toLowerCase().includes(branchSearch.trim().toLowerCase())) && <div className="popover-heading">{t('ui.branch.remote')}</div>}
          {repo.branches.filter(branch => branch.remote && branch.name.toLowerCase().includes(branchSearch.trim().toLowerCase())).map(branch => <div key={branch.ref} className="branch-row"><button className="branch-row-switch" aria-current={isCurrentBranch(branch) ? 'true' : undefined} onClick={() => requestBranchSwitch(branch)}><Cloud size={13} /><span>{branch.name}</span><small>{t('ui.branch.remoteHideOnly')}</small>{isCurrentBranch(branch) && <Check size={13} />}</button></div>)}
          {!repo.branches.some(branch => branch.name.toLowerCase().includes(branchSearch.trim().toLowerCase())) && <div className="navigation-empty branch-search-empty"><span>{navigation.noBranches}</span><IconButton title={t('ui.branch.new')} disabled={workspaceMutationLocked} onClick={() => requestBranchCreation(branchSearch.trim())}><Plus size={13} /></IconButton></div>}
        </div>}
      </div>}
      {repo && <BranchPullRequest api={api.github} source={pullRequests} branch={currentBranch ?? ''} />}

      <div className="titlebar-actions">
        {api?.newWindow && <HelpIconButton part="new-window" label={navigation.newWindow} help={`${navigation.newWindowHelp} (${modifierLabel}⇧N)`} disabled={!windowCacheReady} onClick={() => void reportWindowCache().then(() => api.newWindow()).catch(cause => setError(uiErrorMessage(cause)))}><AppWindow size={16} /></HelpIconButton>}
        <HelpIconButton label={t('ui.integrations.github')} help={t('ui.integrations.githubHelp')} aria-haspopup="dialog" onClick={() => setModal('github')}><Github size={16} /></HelpIconButton>
        <HelpIconButton label={t('ui.integrations.bridges')} help={t('ui.integrations.bridgesHelp')} aria-haspopup="dialog" onClick={() => { setBridgeFocus(undefined); setModal('bridges'); }}><MessageSquare size={16} /></HelpIconButton>
        {repo && <>
          <HelpIconButton variant="toolbar" label={t('ui.git.fetch')} help={t('ui.git.fetchHelp')} onClick={() => void perform('ui.git.fetch', () => api.gitOperation('fetch'), acceptRepository)} disabled={mutationLocked || !gitAvailability.fetch}><RefreshCw size={14} /><span>{t('ui.git.fetch')}</span></HelpIconButton>
          <HelpIconButton variant="toolbar" label={t(pendingPull ? pendingPull.conflict ? 'ui.git.pullNeedsResolution' : 'ui.git.pullPending' : 'ui.git.pull')} help={pendingPull ? t('ui.git.pullPendingHelp') : !gitAvailability.pull ? t('repo.pullUnavailable') : t('ui.git.pullHelp')} onClick={() => void perform('ui.git.pull', () => api.gitOperation('pull'), acceptRepository)} disabled={mutationLocked || dirty || !gitAvailability.pull || !!pendingPull}><ArrowDown size={14} /><span>{t(pendingPull ? pendingPull.conflict ? 'ui.git.pullNeedsResolution' : 'ui.git.pullPending' : 'ui.git.pull')}</span>{gitAvailability.pull && repo.behind > 0 && <small>{formatNumber(repo.behind)}</small>}</HelpIconButton>
          <HelpIconButton variant="toolbar" label={t('ui.git.push')} help={t('ui.git.pushHelp')} onClick={() => void perform('ui.git.push', () => api.gitOperation('push'), acceptRepository)} disabled={mutationLocked || !gitAvailability.push}><ArrowUp size={14} /><span>{t('ui.git.push')}</span>{gitAvailability.push && repo.ahead > 0 && <small>{formatNumber(repo.ahead)}</small>}</HelpIconButton>
          <span className="titlebar-divider" />
        </>}
        <HelpIconButton part="caffeine-toggle" className="caffeine-toggle" label={t('ui.chat.caffeine')} help={t(caffeine ? 'ui.chat.caffeineEnabledHelp' : 'ui.chat.caffeineDisabledHelp')} aria-pressed={caffeine} onClick={() => void api.setCaffeine(!caffeine).then(setCaffeine).catch(cause => setError(uiErrorMessage(cause)))}><Coffee size={16} /></HelpIconButton>
      </div>
    </header>
    {error && <div className="error-banner" role="alert"><CircleDot size={15} /><span>{error}</span><IconButton title={t('ui.error.dismiss')} onClick={() => setError('')}><X size={14} /></IconButton></div>}
    {archived && <div className="conversation-archive-banner" data-part="archive-banner" role="status"><History size={16} /><div><strong>{archiveLabels.readOnly}</strong><p>{archiveLabels.help}</p></div><button className="button compact" disabled={conversationLocked} onClick={() => void selectConversation(null)}>{archiveLabels.newConversation}</button></div>}
    {pendingFork && <ForkProgress pending={pendingFork} />}
    {!pendingFork && notice?.key === 'ui.steps.forked' && <div className="fork-success" data-part="fork-success" role="status"><Check size={16} /><span>{t(notice.key, notice.params)}</span><IconButton title={t('ui.common.close')} onClick={() => setNotice(null)}><X size={14} /></IconButton></div>}
    {!repo ? <Welcome info={info} loading={infoLoading} error={infoError} busy={busy ? t(busy) : ''} onOpen={() => void open()} onDemo={() => void perform('ui.demo.create', () => api.openDemo(), next => { switchRepository(next); if (next) setTourIndex(0); })} onRecent={folder => void open(folder)} /> : <div className="workspace" data-part="workspace">
      <aside className="sidebar" data-part="sidebar">
        <div className="sidebar-group-label">{t('ui.workspace')} <IconButton title={t('ui.repo.refresh')} onClick={() => void refresh()} disabled={locked}><RefreshCw size={13} className={busy === 'ui.repo.refresh' ? 'spin' : ''} /></IconButton></div>
        <nav className="sidebar-nav" aria-label={t('ui.repo.navigation')}>
          <button className={tab === 'changes' ? 'nav-item selected' : 'nav-item'} onClick={() => setTab('changes')}><GitCommitHorizontal size={17} /><span>{t('ui.nav.changes')}</span><span className="count">{formatNumber(workingCount)}</span></button>
          <button className={tab === 'files' ? 'nav-item selected' : 'nav-item'} onClick={() => setTab('files')}><Files size={16} /><span>{t('ui.nav.files')}</span></button>
          <button className={tab === 'history' ? 'nav-item selected' : 'nav-item'} onClick={() => setTab('history')}><History size={16} /><span>{t('ui.nav.history')}</span></button>
          <button className={tab === 'pipelines' ? 'nav-item selected' : 'nav-item'} onClick={() => setTab('pipelines')}><Workflow size={16} /><span>{t('ui.nav.pipelines')}</span></button>
          <button className={tab === 'prs' ? 'nav-item selected' : 'nav-item'} data-part="nav-prs" onClick={() => setTab('prs')}><GitPullRequest size={16} /><span>{t('ui.nav.prs')}</span></button>
        </nav>
        {tab !== 'pipelines' && tab !== 'prs' && <div className="sidebar-section-title"><span>{tab === 'history' ? t('ui.history.recent') : selectedSteps.length ? t('ui.selection.steps', { count: selectedSteps.length }) : tab === 'files' ? t('ui.files.repository') : t('ui.steps.conversationChanges')}</span></div>}
        {(tab === 'changes' || tab === 'files') && <><label className="file-search"><Search size={13} /><input aria-label={t('ui.files.search')} placeholder={t('ui.files.filter')} value={search} onChange={event => setSearch(event.target.value)} /><kbd>⌕</kbd></label><div className="file-list" data-part="file-list">{displayPaths.map(item => {
          const change = selectedSteps.length ? selectedSteps.flatMap(step => step.files).find(file => file.path === item) : repo.files.find(file => file.path === item);
          const hasComment = fileComments.has(item);
          return <div key={item} className={`file-entry${hasComment ? ' has-comment' : ''}`} data-path={item}>
            <button type="button" className={`file-row ${item === path ? 'active' : ''}`} data-part="file-open" onClick={() => void selectFile(item, selectedSteps.length ? 'diff' : tab === 'files' ? 'edit' : 'diff')} title={item}><FileCode2 size={14} /><span className="file-label"><span>{basename(item)}</span>{item.includes('/') && <small>{item.slice(0, item.lastIndexOf('/'))}</small>}</span>{change && <span className={`file-status status-${change.status.slice(-1)}`}>{change.status.trim() === '??' ? 'U' : change.status.trim().slice(-1) || 'M'}</span>}</button>
            {hasComment && <button type="button" className="icon-button file-comment-button" data-part="file-comment" title={t('ui.diff.openComment', { path: item })} aria-label={t('ui.diff.openComment', { path: item })} onClick={() => void openFileComment(item)}><MessageSquare size={13} /></button>}
          </div>;
        })}{!displayPaths.length && <div className="sidebar-empty">{search ? t('ui.files.noMatches') : tab === 'files' ? t('ui.files.empty') : <><CheckCheck size={24} /><span>{t('ui.changes.clean')}</span><small>{t('ui.changes.next')}</small></>}</div>}</div></>}
        {tab === 'history' && <div className="history-list">{repo.commits.map((commit, index) => <div className="history-row" key={commit.sha}><div className="commit-track"><span className={index === 0 ? 'commit-dot current' : 'commit-dot'} />{index < repo.commits.length - 1 && <span className="commit-line" />}</div><div><strong title={commit.subject}>{commit.subject}</strong><small>{commit.author} · {commit.shortSha}</small>{commit.parents.length > 1 && <span className="mini-tag">{t('ui.history.merge', { count: commit.parents.length })}</span>}</div></div>)}{!repo.commits.length && <div className="sidebar-empty">{t('ui.history.empty')}</div>}</div>}
        {(tab === 'pipelines' || tab === 'prs') && <GitHubPanel key={JSON.stringify([githubSessionVersion, repo.remote])} api={api.github} source={pullRequests} view={tab === 'pipelines' ? 'runs' : 'prs'} repositoryPath={repo.path} branch={currentBranch} hasRemote={!!repo.remote} disabled={mutationLocked || !repo.remote} onCreatePr={() => { setModal('pr'); }} onAccounts={() => setModal('github')} resolveDisabled={pullRequestResolutionDisabled} onResolvePr={pr => void resolvePullRequest(pr)} />}
        <div className="sidebar-bottom"><div className="remote-row"><Github size={14} /><span>{repo.remote ? repo.remote.replace(/^.*[/:]([^/]+\/[^/]+?)(?:\.git)?$/, '$1') : t('ui.repo.local')}</span><span className={`status-dot ${repo.remote && info?.github.authenticated ? 'online' : ''}`} /></div><button className="sidebar-settings" data-part="settings-open" aria-label={t('ui.settings.title')} title={t('ui.settings.open', { shortcut: settingsShortcut })} onClick={openSettings}><Settings2 size={14} /><span>{t('ui.settings.title')}</span><kbd>{settingsShortcut}</kbd></button></div>
      </aside>
      <ResizeHandle side="sidebar" />
      <main className="center-pane" data-part="editor-pane">
        <div className="editor-header">{editorTabs.length ? <EditorTabs tabs={editorTabs} activePath={path} dirty={dirty} select={item => void showFile(item.path, item.mode, item.stepIds)} close={(target, mode) => void closeEditorTabs(target, mode)} reveal={target => void api.revealFile(target, repo.path).catch(cause => setError(uiErrorMessage(cause)))} revealLabel={modifierLabel === '⌘' ? navigation.revealInFinder : navigation.revealInFileManager} revealDisabled={archived} /> : <div className="editor-file-tab"><FileCode2 size={14} /><span>{t('ui.workspace.overview')}</span></div>}<div className="editor-actions"><IconButton title={`${navigation.quickOpen} · ${modifierLabel}P`} onClick={() => { setQuickOpenQuery(''); setQuickOpen(true); }}><Search size={13} /></IconButton>{path && <><div className="segmented small" role="group" data-part="editor-mode" aria-label={t('ui.editor.mode')}><button className={editorMode === 'diff' ? 'chosen' : ''} onClick={() => showFile(path, 'diff')}>{t('ui.editor.diff')}</button><button className={editorMode === 'edit' ? 'chosen' : ''} onClick={() => showFile(path, 'edit')}>{t(archived || (preview && preview.kind !== 'text') || diff?.binary ? 'ui.editor.preview' : 'ui.editor.edit')}</button></div></>}{path && editorMode === 'diff' && !diff?.binary && <div className="segmented small" role="group" aria-label={t('ui.editor.diffLayout')}><button className={diffLayout === 'split' ? 'chosen' : ''} onClick={() => setDiffLayout('split')}>{t('ui.editor.split')}</button><button className={diffLayout === 'unified' ? 'chosen' : ''} onClick={() => setDiffLayout('unified')}>{t('ui.editor.unified')}</button></div>}</div></div>
        {path ? <>
          <div className="breadcrumbs"><span>{repo.name}</span><ChevronRight size={11} /><span>{path}</span>{editorMode === 'diff' && <span className="diff-scope">{selected.length ? t('ui.diff.combined', { count: selected.length }) : t('ui.diff.working')}</span>}</div>
          <div className="code-area" data-part="editor">{
            (fileLoading || !fileReady) && !(editorMode === 'diff' && diff?.path) ? <div className="editor-loading"><LoaderCircle size={18} className="spin" />{t('ui.files.loading')}</div>
            : fileError ? <div className="editor-empty"><FileCode2 size={28} /><h3>{t('ui.files.unavailable')}</h3><p>{fileError}</p></div>
            : editorMode === 'edit' && preview?.kind === 'image' ? <ImagePreview key={fileKey + preview.dataUrl} path={path} dataUrl={preview.dataUrl} fallback={fileMetadataPanel} />
            : editorMode === 'edit' && fileMetadataPanel ? fileMetadataPanel
            : editorMode === 'diff' && diff?.binary ? <div className="editor-empty"><FileCode2 size={32} /><h3>{t('ui.files.binary')}</h3><p>{t('ui.files.noTextDiff')}</p></div>
            : <CodeEditor path={editorMode === 'diff' && !fileReady && diff?.path ? diff.path : path} content={content} diff={diff} mode={editorMode} readOnly={archived || (!!busy || !!pendingFork) && !running} onChange={changeEditor} onQuickFix={addQuickFixPrompt} themeKey={theme.customCss + resolvedTheme} location={fileReady ? editorLocation : null} selection={fileReady ? tourSelection : null} commentDisabled={archived || !fileReady || snippets.length >= 20} diffLayout={diffLayout} stepIds={selected} onCommentSelection={snippet => openCodeComment(snippet)} />
          }</div>
          {editorMode === 'diff' && fileReady && !fileLoading && !fileError && selectedComment && <section ref={diffComment} className="diff-comment" data-part="diff-comment" data-path={path} tabIndex={-1} aria-label={t('ui.diff.modelComment')}>
            <MessageSquare size={14} aria-hidden="true" /><div><span className="comment-label">{t('ui.diff.modelComment')}</span><MarkdownMessage text={selectedComment} onOpenLink={href => void openMessageLink(href)} /></div>
          </section>}
        </> : <div className="editor-empty workspace-intro"><div className="workspace-icon"><AppIcon size={64} /></div><span className="eyebrow">{t('ui.intro.eyebrow')}</span><h2>{t('ui.intro.title')}</h2><p>{t('ui.intro.edit')}<br />{t('ui.intro.stepHelp')}</p><div className="intro-flow"><span><UserRound size={14} />{t('ui.editor.edit')}</span><ChevronRight size={12} /><span><CircleDot size={14} />{t('ui.steps.single')}</span><ChevronRight size={12} /><span><GitCommitHorizontal size={14} />{t('ui.git.commitNoun')}</span></div>{workingCount > 0 && <button className="button" onClick={() => void viewConversationChanges()}>{t('ui.intro.viewChanges', { count: workingCount })}<ArrowRight size={14} /></button>}</div>}
        <section className="step-section" data-part="steps"><div className="step-toolbar"><div><CircleDot size={15} /><strong>{t('ui.steps.title')}</strong><span className="subtle">{formatNumber(conversationSteps.length)}</span><span className="step-help">{t('ui.steps.help')}</span></div></div>
          <div className="step-timeline" ref={stepTimeline} onWheel={event => { const timeline = event.currentTarget; if (timeline.scrollWidth <= timeline.clientWidth) return; const delta = event.deltaX || event.deltaY; if (!delta) return; event.preventDefault(); timeline.scrollLeft += delta; }}>{timelineSteps.map(step => {
            const children = step.kind === 'commit' ? childrenForCommit(step) : [];
            return <div key={step.id} data-commit-id={step.kind === 'commit' ? step.id : undefined} className={step.kind === 'commit' ? `commit-step-group ${expandedCommits.includes(step.id) ? 'expanded' : children.length ? 'stacked' : ''}` : 'timeline-step'}>
              {expandedCommits.includes(step.id) && children.map(child => <StepCard readOnly={archived} onUndo={(target, action) => void undoStep(target, action)} undoDisabled={workspaceLocked || conversationSelecting || dirty || !conversations.ready} onGenerate={() => void generateDraft('step-summary', child.id)} generating={aiDraft === child.id} aiDisabled={!!aiDraft || !!pendingFork} key={child.id} step={child} index={conversationSteps.indexOf(child)} selected={selected.includes(child.id)} onSelect={additive => selectStep(child, additive)} onRename={title => void perform('ui.steps.rename', () => api.renameStep(child.id, title), acceptRepository)} resolveDisabled={conflictResolutionDisabled} onResolve={() => void resolveConflict(child)} forking={pendingFork?.stepId === child.id} forkDisabled={workspaceLocked || !conversations.ready} onFork={() => void forkStep(child)} explanations={explanationsForStep(child)} onOpenExplanation={thread => void showFile(thread.target.path, 'diff', thread.target.stepIds)} />)}
              <StepCard readOnly={archived} onUndo={(target, action) => void undoStep(target, action)} undoDisabled={workspaceLocked || conversationSelecting || dirty || !conversations.ready} onGenerate={() => void generateDraft('step-summary', step.id)} generating={aiDraft === step.id} aiDisabled={!!aiDraft || !!pendingFork} step={step} index={conversationSteps.indexOf(step)} selected={selected.includes(step.id)} onSelect={additive => selectStep(step, additive)} onRename={title => void perform('ui.steps.rename', () => api.renameStep(step.id, title), acceptRepository)} resolveDisabled={conflictResolutionDisabled} onResolve={() => void resolveConflict(step)} forking={pendingFork?.stepId === step.id} forkDisabled={workspaceLocked || !conversations.ready} onFork={() => void forkStep(step)} onExpand={children.length ? () => toggleCommit(step.id) : undefined} childCount={children.length} expanded={expandedCommits.includes(step.id)} explanations={explanationsForStep(step)} onOpenExplanation={thread => void showFile(thread.target.path, 'diff', thread.target.stepIds)} />
            </div>;
          })}{!conversationSteps.length && <div className="steps-empty"><CircleDot size={20} /><p>{t('ui.steps.empty')}</p><button className="text-button" onClick={() => void perform('ui.steps.record', () => api.checkpoint(undefined, 'human'), acceptRepository)} disabled={mutationLocked || dirty || !conversations.ready}>{t('ui.steps.recordChanges')}</button></div>}</div>
          <div className="step-footer"><span>{selectedSteps.length ? t('ui.selection.summary', { steps: selectedSteps.length, files: selectedFiles.length }) : t('ui.selection.help')}</span><div><button className="button primary compact" data-part="commit-open" onClick={() => { setCommitMessage(''); setModal('commit'); }} disabled={mutationLocked || dirty || !selectedSteps.length || selectedSteps.some(step => !!step.commitSha)}><GitCommitHorizontal size={14} />{t('ui.git.commit')}{commitSteps.length > 0 && <span>{formatNumber(commitSteps.length)}</span>}</button></div></div>
        </section>
      </main>
      <ResizeHandle side="chat" />
      <aside className="chat-pane" data-part="chat"><div className="chat-header"><span className="local-badge"><span />{t('ui.workspace.local')}</span></div>{canChooseHarness && <div className="harness-bar" data-part="harness-bar"><select aria-label={t('ui.chat.harness')} title={archived ? archiveLabels.readOnly : locked ? 'Finish the active conversation work before changing the harness.' : agentState.queue.length ? 'Send, edit, or remove queued messages before changing the harness.' : undefined} value={harness} onChange={event => { const next = event.target.value as 'codex' | 'claude'; void perform('ui.chat.chooseHarness', () => api.setConversationHarness(next), acceptRepository); }} disabled={mutationLocked || !!agentState.queue.length}><option value="codex">Codex</option><option value="claude">Claude Code</option></select><span className={`harness-status ${currentHarness?.installed ? 'available' : ''}`}><span className="status-dot" />{infoLoading ? t('ui.status.loading') : infoError ? t('ui.status.unavailable') : currentHarness?.installed ? currentHarness.authenticated === false ? t('ui.status.loginRequired') : t('ui.status.installed') : t('ui.status.notDetected')}</span></div>}
        <ConversationPicker readOnly={archived} generateTitle={() => void generateDraft('conversation-title')} generatingTitle={!!aiDraft} repositoryPath={repositoryRoot} threads={conversations.threads} currentId={conversations.currentId} current={conversations.current} loading={conversations.loading} listLoading={conversations.listLoading} historyError={conversations.historyError} listError={conversations.listError} locked={conversationLocked} runtimes={runtimes.statuses} onReviewApproval={() => setDeferredApproval(null)} select={id => void selectConversation(id)} refresh={() => void conversations.refreshList()} retry={() => void conversations.restore()} rename={async (id, title) => { await api.renameConversation(id, title); await conversations.refreshList(); }} remove={id => { setDeleteTarget(id); setModal('delete-conversation'); }} />
        {storageInfo?.eligible && <div className="conversation-load-error" role="status"><span>{t('ui.chat.migrateStorageBanner')}</span><button className="text-button" disabled={migrationLocked || migratePending} onClick={() => setModal('migrate-storage')}>{t('ui.chat.migrateStorage')}</button></div>}
        {storageInfo?.npmCommand ? <div className="conversation-load-error" role="status"><span>{t('ui.chat.npmCompatibleCommand')} <code>{storageInfo.npmCommand} &lt;script&gt;</code></span></div> : storageInfo?.reason === 'provider-bound' && <div className="conversation-load-error" role="status">{t('ui.chat.migrateStorageProviderBound')}</div>}
        <div className="conversation" data-part="conversation" onScroll={event => { const element = event.currentTarget; followConversation.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48; }}>
          {!conversation.length && conversations.ready && !archived && <div className="conversation-welcome"><div className="assistant-avatar"><AppIcon size={40} variant="mark" /></div><h3>{t('ui.chat.welcomeTitle')}</h3><p>{t('ui.chat.welcomeHelp')}</p><div className="prompt-suggestions">{[t('ui.chat.suggestStructure'), t('ui.chat.suggestReview'), t('ui.chat.suggestTests')].map(text => <button key={text} onClick={() => setPrompt(text)} disabled={mutationLocked}><span>{text}</span><ArrowUpRight size={13} /></button>)}</div><div className="chat-note"><CircleDot size={13} /><span>{t('ui.chat.stepHelp')}</span></div></div>}
          {conversation.map(entry => entry.kind === 'turn-activity' ? <AgentTurnActivity key={entry.id} entries={entry.entries} /> : entry.kind === 'activity-group' ? <AgentActivityGroup key={entry.id} notifications={entry.notifications} groupType={entry.groupType} /> : entry.kind === 'notification' ? <AgentNotificationCard key={entry.id} notification={entry.notification} /> : <div className={`message message-${entry.message.role}`} key={entry.id} data-part="message"><div className="message-meta">{entry.message.role === 'user' ? <UserRound size={13} /> : entry.message.role === 'tool' ? <Command size={13} /> : <Sparkles size={13} />}<strong>{entry.message.role === 'user' ? t('ui.actor.you') : entry.message.role === 'tool' ? t('ui.actor.tool') : entry.message.role === 'system' ? t('ui.workspace') : actorLabel(entry.message.harness ?? harness)}</strong><time>{formatTime(entry.message.createdAt)}</time></div><MarkdownMessage text={entry.message.text} onOpenLink={href => void openMessageLink(href)} /><CodeSnippetAttachments snippets={entry.message.snippets ?? []} />{entry.message.attachments?.map(file => <div className="message-attachment" key={file.id}>{file.dataUrl && <img src={file.dataUrl} alt={file.name} />}<span>{file.name}</span></div>)}</div>)}
          {running && <div className="agent-activity" role="status"><LoaderCircle size={13} className="spin" /><span>{agentState.phase === 'saving' ? t('ui.chat.savingTurn') : agentState.phase === 'stopping' ? t('ui.chat.stopping') : activity || t('ui.chat.working')}</span></div>}
          <div ref={chatEnd} />
        </div>
        <BackgroundTasks notifications={notifications} running={running} />
        <ChatComposer readOnly={archived} channels={{ api: api.bridges, onStatuses: setBridgeStatuses, onSettings: () => { setBridgeFocus(undefined); setModal('bridges'); }, statuses: bridgeStatuses, workspacePath: repo?.path, conversationId: repo?.localConversationId, onOpen: id => { setBridgeFocus(id); setModal('bridges'); }, onListen: async (id, listening) => { setBridgeStatuses(await api.bridges.setListening(id, listening)); }, openExternal: url => api.openExternal(url) }} sendShortcut={inputSettings.sendShortcut} inputPending={inputSaving || !inputReady || !conversations.ready || conversations.loading} platform={info?.platform} agent={actorLabel(harness)} state={agentState} prompt={prompt} setPrompt={setPrompt} busy={idleWorkspaceBusy || !!busy || !!pendingFork || conversations.loading || !conversations.ready} pending={agentPending || attachmentsPending} installed={!!currentHarness?.installed}
          editingId={queuedEdit?.id} editPending={queueEditPending} editUnavailable={queuedEditUnavailable} cancelEdit={() => void cancelQueuedEdit()}
          queuedMessages={<QueuedMessages state={agentState} disabled={archived || agentPending || attachmentsPending || idleWorkspaceBusy || !!busy || !!pendingFork || conversations.loading || !conversations.ready} editingId={queuedEdit?.id} onEdit={id => void beginQueuedEdit(id)}
            onSend={id => void agentAction(() => api.steerAgent('', id, repo.path))} onRemove={id => void removeQueuedMessage(id)}
            onMove={(id, beforeId) => void agentAction(() => api.moveQueuedAgent(id, beforeId, repo.path))} />}
          approvalSettings={approvals.settings} approvalLoading={approvals.loading} approvalError={approvals.error} onApprovalMode={mode => void approvals.setMode(mode).catch(() => {})} onManageApprovals={() => { openSettings(); setSettingsTab('approvals'); }}
          models={models.models} model={models.model} effort={models.effort} modelsLoading={models.loading} modelsError={models.error} reloadModels={() => void models.reload()} selectModel={models.selectModel} selectEffort={models.selectEffort}
          send={action => void sendPrompt(action)} stop={() => void api.cancelAgent().catch(cause => setError(uiErrorMessage(cause)))}
          attachments={attachments} attach={files => void attachFiles(files)} removeAttachment={id => setAttachments(items => items.filter(item => item.id !== id))} snippets={snippets} editSnippet={snippet => openCodeComment(snippet, true)} removeSnippet={id => setSnippets(items => items.filter(item => item.id !== id))} />
      </aside>
    </div>}
    {snippetDraft && <Sheet title={t('ui.editor.commentSelection')} onClose={() => setSnippetDraft(null)}>
      <form onSubmit={event => { event.preventDefault(); attachCodeComment(); }} onKeyDown={event => event.stopPropagation()}>
        <div className="sheet-body">
          <CodeSnippetAttachments snippets={[{ ...snippetDraft.snippet, question: undefined }]} defaultExpanded />
          <label className="field-label" htmlFor="code-comment">{t('ui.editor.commentLabel')}</label>
          <textarea id="code-comment" className="form-textarea" rows={4} autoFocus value={snippetQuestion} placeholder={t('ui.editor.commentPlaceholder')} onChange={event => setSnippetQuestion(event.target.value)} />
          <p className="form-note">{t('ui.editor.commentHelp')}</p>
          {!snippetDraft.editing && snippets.length >= 20 && <p className="form-note" role="alert">{t('ui.editor.snippetLimit')}</p>}
        </div>
        <div className="sheet-footer"><span /><div><button type="button" className="button" onClick={() => setSnippetDraft(null)}>{t('ui.common.cancel')}</button><button type="submit" className="button primary" disabled={!snippetQuestion.trim() || (!snippetDraft.editing && snippets.length >= 20)}>{t(snippetDraft.editing ? 'ui.chat.saveEdit' : 'ui.editor.attachComment')}</button></div></div>
      </form>
    </Sheet>}
    {repo && tourIndex !== null && <GuidedTour steps={tourSteps} index={tourIndex} onIndex={setTourIndex} onClose={closeTour} />}
    {!archived && approval && deferredApproval !== approval.id && <ApprovalPanel key={approval.id} request={approval} onLater={() => setDeferredApproval(approval.id)} onAnswer={async (choice, remember) => { await api.approveAgent(approval.id, choice, remember); runtimes.receive({ type: 'approval-resolved', id: approval.id, workspacePath: runtime?.workspacePath }); }} />}
    {quickOpen && repo && <QuickOpen initialQuery={quickOpenQuery} files={repo.filePaths} recent={editorTabs.map(item => item.path)} choose={nextPath => showFile(nextPath, 'edit', [])} close={() => setQuickOpen(false)} />}
    {modal === 'github' && <Sheet title={t('ui.integrations.github')} onClose={() => setModal(null)}><GitHubPanel api={api.github} view="accounts" repositoryPath={repo?.path} branch={currentBranch} onCreatePr={() => { setModal('pr'); }} onConnected={() => { setGitHubSessionVersion(version => version + 1); void refreshInfo().catch(cause => setError(uiErrorMessage(cause))); }} /></Sheet>}
    {modal === 'bridges' && <Sheet title={t('ui.integrations.bridges')} onClose={() => { setModal(null); setBridgeFocus(undefined); }} wide><BridgePanel api={api.bridges} initialEndpoint={bridgeFocus} workspacePath={archived ? undefined : repo?.path} conversationId={archived ? undefined : repo?.localConversationId} openExternal={url => void api.openExternal(url).catch(() => {})} /></Sheet>}
    <footer className="statusbar" data-part="statusbar"><span>{repo ? <><span title={t('ui.branch.worktree', { branch: repo.branch })}><GitBranch size={12} />{currentBranch || t('ui.repo.detached')}</span><span className="statusbar-separator">·</span>{repo.path}</> : <button className="welcome-settings" data-part="settings-open" aria-label={t('ui.settings.title')} title={t('ui.settings.open', { shortcut: settingsShortcut })} onClick={openSettings}><Settings2 size={13} />{t('ui.settings.title')}<kbd>{settingsShortcut}</kbd></button>}</span><span>{busy ? <><LoaderCircle size={12} className="spin" />{t(busy)}</> : running ? t('ui.status.agentWorking') : runtimeBusy ? t('ui.status.workspaceBusy') : notice ? <><Check size={12} />{t(notice.key, notice.params)}</> : t('ui.status.ready')}<span className="statusbar-separator">·</span>{info?.version ? `Agent Git ${info.version}` : infoLoading ? t('ui.status.loading') : t('ui.status.unavailable')}</span></footer>
    {modal === 'delete-conversation' && <Sheet title={t('ui.chat.deleteConversation')} subtitle={deleteTarget ?? ''} onClose={() => setModal(null)}><div className="sheet-body"><p>{t('ui.chat.deleteQuestion')}</p></div><div className="sheet-footer"><button className="button" onClick={() => setModal(null)}>{t('ui.common.cancel')}</button><div><button className="button" disabled={deletionLocked} onClick={() => void deleteConversation(false)}>{t('ui.chat.keepWorktree')}</button><button className="button danger" disabled={deletionLocked} onClick={() => void deleteConversation(true)}>{t('ui.chat.removeWorktree')}</button></div></div></Sheet>}
    {modal === 'migrate-storage' && <Sheet title={t('ui.chat.migrateStorageTitle')} onClose={() => setModal(null)}><div className="sheet-body"><p>{t('ui.chat.migrateStorageQuestion')}</p>{storageInfo && !storageInfo.resumableThread && <p className="form-note branch-delete-warning" role="alert">{t('ui.chat.migrateStorageClaudeWarning')}</p>}{conversations.historyError && <p className="approval-error" role="alert">{conversations.historyError}</p>}</div><div className="sheet-footer"><button className="button" onClick={() => setModal(null)} disabled={migratePending}>{t('ui.common.cancel')}</button>{!conversations.ready && conversations.historyError ? <button className="button primary" disabled={migratePending} onClick={() => void conversations.recoverStorageMigration().then(result => { if (result) { setModal(null); setStorageInfo(null); setNotice({ key: 'ui.chat.migrateStorageRecovered' }); } })}>{t('ui.chat.migrateStorageRecover')}</button> : <button className="button primary" disabled={migrationLocked || migratePending || !storageInfo?.eligible} onClick={() => void migrateStorage()}>{t('ui.chat.migrateStorageConfirm')}</button>}</div></Sheet>}
    {modal === 'delete-branch' && branchDelete && <Sheet title={t('ui.branch.deleteTitle', { branch: branchDelete.name })} onClose={() => setModal(null)}><div className="sheet-body"><p>{t('ui.branch.deleteQuestion')}</p>{branchDelete.merged === false && <p className="form-note branch-delete-warning" role="alert">{t('ui.branch.deleteUnmerged')}</p>}{branchDelete.upstream && <label className="checkbox-label"><input type="checkbox" checked={deleteRemote} onChange={event => setDeleteRemote(event.target.checked)} />{t('ui.branch.deleteRemote', { remote: branchDelete.upstream })}</label>}</div><div className="sheet-footer"><span /><div><button className="button" onClick={() => setModal(null)}>{t('ui.common.cancel')}</button><button className="button danger" disabled={mutationLocked} onClick={() => removeBranch()}><Trash2 size={14} />{t('ui.branch.confirmDelete')}</button></div></div></Sheet>}
    {modal === 'settings' && <Sheet title={t('ui.settings.title')} subtitle={t('ui.settings.subtitle')} onClose={() => setModal(null)} wide>
      <div className="settings-tabs" role="tablist" aria-label={t('ui.settings.categories')} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const tabs = ['general', 'approvals', 'appearance', 'sidecar', 'secrets', 'profile'] as const;
        const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1)! : tabs[(tabs.indexOf(settingsTab) + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
        setSettingsTab(next); document.getElementById(`settings-${next}-tab`)?.focus();
      }}>
        <button id="settings-general-tab" role="tab" aria-selected={settingsTab === 'general'} aria-controls="settings-general" tabIndex={settingsTab === 'general' ? 0 : -1} onClick={() => setSettingsTab('general')}>{t('ui.settings.general')}</button>
        <button id="settings-approvals-tab" role="tab" aria-selected={settingsTab === 'approvals'} aria-controls="settings-approvals" tabIndex={settingsTab === 'approvals' ? 0 : -1} onClick={() => setSettingsTab('approvals')}>{t('ui.approval.settings')}</button>
        <button id="settings-appearance-tab" role="tab" aria-selected={settingsTab === 'appearance'} aria-controls="settings-appearance" tabIndex={settingsTab === 'appearance' ? 0 : -1} onClick={() => setSettingsTab('appearance')}>{t('ui.appearance.label')}</button>
        <button id="settings-sidecar-tab" role="tab" aria-selected={settingsTab === 'sidecar'} aria-controls="settings-sidecar" tabIndex={settingsTab === 'sidecar' ? 0 : -1} onClick={() => setSettingsTab('sidecar')}>{sidecarLabels.tab}</button>
        <button id="settings-secrets-tab" role="tab" aria-selected={settingsTab === 'secrets'} aria-controls="settings-secrets" tabIndex={settingsTab === 'secrets' ? 0 : -1} onClick={() => setSettingsTab('secrets')}>{t('ui.secrets.tab')}</button>
        <button id="settings-profile-tab" role="tab" aria-selected={settingsTab === 'profile'} aria-controls="settings-profile" tabIndex={settingsTab === 'profile' ? 0 : -1} onClick={() => setSettingsTab('profile')}>{t('ui.profile.tab')}</button>
      </div>
      {settingsTab === 'secrets' && <><div id="settings-secrets" className="settings-content" role="tabpanel" aria-labelledby="settings-secrets-tab"><SecretsSettings /></div><div className="sheet-footer settings-general-footer"><span /><button className="button" onClick={() => setModal(null)}>{t('ui.settings.done')}</button></div></>}
      {settingsTab === 'profile' && <><div id="settings-profile" className="settings-content" role="tabpanel" aria-labelledby="settings-profile-tab">{info ? <ProfileSettings api={api} profile={info.profile} /> : <p className="subtle">{t('ui.profile.loading')}</p>}</div><div className="sheet-footer settings-general-footer"><span /><button className="button" onClick={() => setModal(null)}>{t('ui.settings.done')}</button></div></>}
      <div id="settings-approvals" className="settings-content" role="tabpanel" aria-labelledby="settings-approvals-tab" data-part="settings-approvals" hidden={settingsTab !== 'approvals'}>
        <DefaultApprovalMode />
        <SidecarSettingsPanel currentHarness={harness} section="guardrail" />
        {approvals.settings ? <><ApprovalSettingsPanel settings={approvals.settings} onRemove={approvals.remove} onUpdateRule={approvals.updateRule} onInstructions={approvals.instructions} onSaveHistoryRule={approvals.saveHistoryRule} />{approvals.error && <p className="approval-error" role="alert">{approvals.error}</p>}</> : approvals.error ? <p className="approval-error" role="alert">{approvals.error}</p> : approvals.loading ? <p className="approval-settings-empty" role="status">{t('ui.approval.loading')}</p> : <p className="approval-settings-empty">{t('ui.approval.noRepository')}</p>}
      </div>
      {settingsTab === 'approvals' && <div className="sheet-footer settings-general-footer"><span /><button className="button" onClick={() => setModal(null)}>{t('ui.settings.done')}</button></div>}
      {settingsTab === 'general' ? <>
        <div id="settings-general" className="settings-content" role="tabpanel" aria-labelledby="settings-general-tab" data-part="settings-general">
          <div className="language-settings" data-part="language-settings"><label className="field-label" htmlFor="interface-language">{t('ui.language.label')}</label><select id="interface-language" className="form-input" data-part="language-select" value={preference} disabled={languageSaving} onChange={event => { const next = event.target.value as LanguagePreference; setLanguageSaving(true); void setLanguage(next).catch(cause => setError(uiErrorMessage(cause))).finally(() => setLanguageSaving(false)); }}><option value="system">{t('ui.language.system')}</option>{locales.map(locale => <option key={locale} value={locale}>{localeNames[locale]}</option>)}</select><p className="subtle">{t(languageSaving ? 'ui.language.saving' : 'ui.language.help')}</p></div>
          <div className="input-settings" data-part="input-settings">
            <label className="field-label" htmlFor="send-shortcut">{t('ui.settings.sendShortcut')}</label>
            <select id="send-shortcut" className="form-input" data-part="send-shortcut-select" value={inputSettings.sendShortcut} disabled={inputSaving} onChange={event => void changeInputSettings(event.target.value as InputSettings['sendShortcut'])}>
              <option value="mod-enter">{t('ui.settings.sendWithShortcut', { shortcut: modifierEnter })}</option>
              <option value="enter">{t('ui.settings.sendWithEnter')}</option>
            </select>
            <p className="subtle">{t(inputSaving ? 'ui.settings.inputSaving' : 'ui.settings.inputHelp')}</p>
          </div>
          {repo && !archived && <CommitSigningSettings key={repo.path} api={api} workspacePath={repo.path} askingAgent={agentPending || conversations.loading || conversationSelecting} onAskAgent={() => void startSigningAssistant()} />}
        </div>
        <div className="sheet-footer settings-general-footer"><span className="subtle">{t('ui.settings.savedAutomatically')}</span><button className="button" onClick={() => setModal(null)}>{t('ui.settings.done')}</button></div>
      </> : settingsTab === 'sidecar' ? <>
        <div id="settings-sidecar" role="tabpanel" aria-labelledby="settings-sidecar-tab"><SidecarSettingsPanel currentHarness={harness} repositoryPath={repositoryRoot} /></div>
        <div className="sheet-footer settings-general-footer"><span className="subtle">{sidecarLabels.saved}</span><button className="button" onClick={() => setModal(null)}>{t('ui.settings.done')}</button></div>
      </> : settingsTab === 'appearance' ? <>
        <div id="settings-appearance" className="appearance-content" role="tabpanel" aria-labelledby="settings-appearance-tab" data-part="settings-appearance"><label className="field-label">{t('ui.appearance.label')}</label><div className="appearance-modes">{([{ mode: 'system', label: t('ui.appearance.system'), icon: Monitor }, { mode: 'light', label: t('ui.appearance.light'), icon: Sun }, { mode: 'dark', label: t('ui.appearance.dark'), icon: Moon }] as const).map(({ mode, label, icon: Icon }) => <button key={mode} className={themeDraft.mode === mode ? 'appearance-option active' : 'appearance-option'} onClick={() => setThemeDraft({ ...themeDraft, mode })}><Icon size={22} /><span>{label}</span>{themeDraft.mode === mode && <Check size={13} className="appearance-check" />}</button>)}</div><div className="css-heading"><div><label htmlFor="custom-css" className="field-label">{t('ui.appearance.css')}</label><p>{t('ui.appearance.cssHelp')}</p></div><button className="button compact" onClick={() => void changeTheme(() => api.loadCustomCss(), 'ui.appearance.loadCss')}><FolderOpen size={13} />{t('ui.appearance.loadCssFile')}</button></div><textarea id="custom-css" className="css-editor" spellCheck={false} value={themeDraft.customCss} placeholder={exampleCss} onChange={event => setThemeDraft({ ...themeDraft, customCss: event.target.value, customCssPath: undefined })} />{themeDraft.customCssPath && <p className="subtle css-path">{themeDraft.customCssPath}</p>}<div className="css-reference"><code>--color-accent</code><code>--font-size-code</code><code>--sidebar-width</code><code>[data-part="chat"]</code><code>[data-part="step-card"]</code></div></div>
        <div className="sheet-footer"><button className="text-button" onClick={() => { setThemeDraft(DEFAULT_THEME); document.getElementById('layout-user-css')?.remove(); localStorage.removeItem('agent-git-sidebar'); localStorage.removeItem('agent-git-chat'); }}>{t('ui.appearance.reset')}</button><div><button className="button" onClick={() => setModal(null)}>{t('ui.common.cancel')}</button><button className="button primary" onClick={() => void changeTheme(() => api.setTheme(themeDraft), 'ui.appearance.save', true)} disabled={!!busy}>{t('ui.appearance.apply')}</button></div></div>
      </> : null}
    </Sheet>}
    {modal === 'commit' && <Sheet title={t('ui.commit.title')} subtitle={t('ui.commit.summary', { steps: commitSteps.length, files: commitFiles.length })} onClose={() => setModal(null)}>
      <div className="sheet-body">{aiDraftError && <p className="form-note ai-draft-error" role="alert">{aiDraftError}</p>}<div className="field-with-ai"><label className="field-label" htmlFor="commit-message">{t('ui.commit.message')}</label><div className="field-ai-action"><AiDraftButton label={aiLabels.generateCommit} help={aiLabels.generateCommitHelp} generating={aiDraft === 'commit-message'} disabled={!!aiDraft} onGenerate={() => void generateDraft('commit-message')} onStop={() => void api.ai.cancel()} /></div><textarea id="commit-message" className="form-textarea" value={commitMessage} onChange={event => setCommitMessage(event.target.value)} placeholder={t('ui.commit.messagePlaceholder')} rows={3} autoFocus /></div>
        <div className="commit-signing"><label className="signing-toggle" title={commitSigningReady && !commitSigning?.configured ? t('ui.signing.keyRequired') : undefined}><input type="checkbox" checked={commitSigningReady && !!commitSigning?.sign} disabled={mutationLocked || !commitSigningReady || !commitSigning?.configured} onChange={event => setCommitSigning(current => current && { ...current, sign: event.target.checked })} />{t('ui.signing.signCommit')}</label></div>
        <div className="commit-step-list">{commitSteps.map(step => <div key={step.id}><CircleDot size={13} /><span>{step.title}</span><small>{actorLabel(step.actor)}</small></div>)}</div><p className="form-note">{t('ui.commit.help')}</p>
      </div>
      <div className="sheet-footer"><span className="subtle" title={t('ui.branch.worktree', { branch: repo?.branch ?? '' })}><GitBranch size={13} />{currentBranch}</span><div><button className="button" onClick={() => setModal(null)}>{t('ui.common.cancel')}</button><button className="button primary" disabled={mutationLocked || !commitMessage.trim() || !commitSigningReady} onClick={() => void commitSelectedSteps()}><GitCommitHorizontal size={14} />{t('ui.git.commit')}</button></div></div>
    </Sheet>}
    {modal === 'switch' && branchTarget && <Sheet title={t('ui.branch.switchChanges')} subtitle={t('ui.branch.switchChangesHelp', { branch: branchTarget.name })} onClose={() => setModal(null)}><div className="sheet-body branch-switch-body"><button className="branch-switch-option" disabled={workspaceMutationLocked} onClick={() => switchBranch('carry')}><span><GitBranch size={16} /><strong>{t('ui.branch.carry')}</strong></span><small>{t('ui.branch.carryHelp')}</small></button><button className="branch-switch-option" disabled={workspaceLocked} onClick={() => switchBranch('hide')}><span><Files size={16} /><strong>{t('ui.branch.hide')}</strong></span><small>{t('ui.branch.hideHelp')}</small></button></div></Sheet>}
    {modal === 'sync-base' && baseSync && <Sheet title={t('ui.git.syncBaseTitle', { branch: baseSync.status.branch })} subtitle={`${baseSync.status.remote}/${baseSync.status.branch}`} onClose={() => { setModal(null); setBaseSync(null); }}><div className="sheet-body"><p className="form-note">{t('ui.git.syncBaseHelp', { count: baseSync.status.behind, remote: baseSync.status.remote, branch: baseSync.status.branch })}</p></div><div className="sheet-footer"><span /><div><button className="button" disabled={agentPending} onClick={() => void continueAfterBaseCheck(false)}>{t('ui.git.syncBaseSkip')}</button><button className="button primary" disabled={agentPending || mutationLocked} onClick={() => void continueAfterBaseCheck(true)}>{t('ui.git.syncBaseAction')}</button></div></div></Sheet>}
    {modal === 'rebase' && rebaseTarget && <Sheet title={t('ui.git.rebaseTitle')} subtitle={`${rebaseTarget.remote}/${rebaseTarget.branch}`} onClose={() => setModal(null)}><div className="sheet-body"><p className="form-note">{t('ui.git.rebaseHelp', rebaseTarget)}</p></div><div className="sheet-footer"><span /><div><button className="button" onClick={() => setModal(null)}>{t('ui.common.cancel')}</button><button className="button primary" disabled={mutationLocked || dirty || pendingSteps.length > 0 || !!repo?.files.length || !conversations.ready || models.loading} onClick={() => void rebaseWithAgent()}>{t('ui.git.rebaseAction')}</button></div></div></Sheet>}
    {modal === 'clone' && <Sheet title={t('ui.repo.add')} subtitle={t('ui.repo.addHelp')} onClose={() => setModal(null)}><div className="sheet-body repository-add-options"><button className="repository-add-option" onClick={() => { setModal(null); void open(); }}><FolderOpen size={17} /><span><strong>{t('ui.repo.openLocal')}</strong><small>{t('ui.repo.openLocalHelp')}</small></span></button><div className="repository-clone-option"><label className="field-label" htmlFor="clone-url">{t('ui.repo.clone')}</label><div><input id="clone-url" className="form-input" autoFocus value={cloneUrl} placeholder={t('ui.repo.clonePlaceholder')} onChange={event => setCloneUrl(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') void cloneRepository(); }} /><button className="button primary" disabled={!cloneUrl.trim() || !!busy} onClick={() => void cloneRepository()}>{t('ui.repo.clone')}</button></div><small>{t('ui.repo.cloneHelp')}</small></div></div></Sheet>}
    {modal === 'start-branch' && branchStart && <Sheet title={navigation.mainBranchTitle} subtitle={currentBranch} onClose={closeBranchDialog}>
      <div className="sheet-body"><p className="form-note">{navigation.mainBranchHelp}</p></div>
      <div className="sheet-footer"><button className="button" onClick={closeBranchDialog}>{t('ui.common.cancel')}</button><div><button className="button" disabled={workspaceLocked} onClick={() => void continueOnMain()}>{navigation.continueOnMain}</button><button className="button primary" disabled={workspaceLocked} onClick={confirmBranchStart}><GitBranch size={14} />{t('ui.branch.create')}</button></div></div>
    </Sheet>}
    {modal === 'branch' && <Sheet title={t('ui.branch.new')} subtitle={branchStart ? navigation.branchStartHelp : t('ui.branch.createHelp')} onClose={closeBranchDialog}>
      <div className="sheet-body branch-create-body">
        <div className="field-with-ai"><label className="field-label" htmlFor="branch-name">{t('ui.branch.name')}</label>{branchStart && <div className="field-ai-action"><AiDraftButton label={navigation.generateBranchName} help={navigation.generateBranchNameHelp} generating={branchNaming} disabled={branchCreating || !!aiDraft || !branchStart.draft.prompt.trim()} onGenerate={() => void generateBranchName(branchStart)} onStop={stopBranchName} /></div>}<input id="branch-name" className="form-input" autoFocus disabled={branchCreating || branchNaming} placeholder={t('ui.branch.placeholder')} value={branchName} aria-invalid={!!branchName.trim() && !isValidBranchName(branchName.trim())} aria-describedby="branch-name-help" onChange={event => setBranchName(event.target.value)} /><p id="branch-name-help" className="subtle">{t(!!branchName.trim() && !isValidBranchName(branchName.trim()) ? 'repo.invalidBranch' : 'ui.branch.nameHelp')}</p></div>
        {!branchStart && <><div><label className="field-label" htmlFor="branch-base">{t('ui.branch.base')}</label><select id="branch-base" className="form-input" value={branchBase} disabled={branchCreating} aria-describedby="branch-base-help" onChange={event => setBranchBase(event.target.value as typeof branchBase)}>
          <option value="" disabled>{t('ui.branch.chooseBase')}</option>
          <option value="current">{t('ui.branch.fromCurrent', { branch: currentBranch ?? '' })}</option>
          <option value="main" disabled={!mainBranchAvailable}>{t('ui.branch.fromMain')}</option>
        </select><p id="branch-base-help" className="subtle">{t(mainBranchAvailable ? 'ui.branch.baseHelp' : 'system.branchMainMissing')}</p></div>
        <div><label className="field-label" htmlFor="branch-carry">{t('ui.branch.changes')}</label><select id="branch-carry" className="form-input" value={branchCarry} disabled={branchCreating} aria-describedby="branch-carry-help" onChange={event => setBranchCarry(event.target.value as typeof branchCarry)}>
          <option value="" disabled>{t('ui.branch.chooseCarry')}</option>
          <option value="carry">{t('ui.branch.carry')}</option><option value="leave">{t('ui.branch.leave')}</option>
        </select><p id="branch-carry-help" className="subtle">{t(branchCarry === 'leave' ? 'ui.branch.leaveHelp' : branchBase === 'main' ? 'ui.branch.carryMainHelp' : 'ui.branch.carryCurrentHelp')}</p></div></>}
        {branchError && <p className="branch-create-error" role="alert">{branchError}</p>}
      </div>
      <div className="sheet-footer"><span /><div><button className="button" disabled={branchCreating} onClick={closeBranchDialog}>{t('ui.common.cancel')}</button><button className="button primary" disabled={workspaceMutationLocked || branchCreating || branchNaming || !isValidBranchName(branchName.trim()) || !branchBase || !branchCarry || (!branchStart && branchBase === 'main' && !mainBranchAvailable)} onClick={() => void createBranch()}>{t('ui.branch.create')}</button></div></div>
    </Sheet>}
    {modal === 'pr' && <Sheet title={t('ui.pr.create')} subtitle={t('ui.pr.subtitle', { branch: currentBranch ?? '' })} onClose={() => setModal(null)}>
      <div className="sheet-body">
        {(prError || aiDraftError) && <p className="pr-form-error" role="alert">{prError || aiDraftError}</p>}
        <div className="field-with-ai">
          <label className="field-label" htmlFor="pr-title">{t('ui.pr.title')}</label>
          <div className="field-ai-action"><AiDraftButton label={aiLabels.generatePr} help={aiLabels.generatePrHelp} generating={aiDraft === 'pr-description'} disabled={!!aiDraft || !!busy} onGenerate={() => void generateDraft('pr-description')} onStop={() => void api.ai.cancel()} /></div>
          <input id="pr-title" className="form-input" autoFocus placeholder={t('ui.pr.titlePlaceholder')} value={prTitle} onChange={event => setPrTitle(event.target.value)} />
        </div>
        <label className="field-label" htmlFor="pr-base">{t('ui.pr.base')}</label>
        <input id="pr-base" className="form-input" value={prBase} onChange={event => setPrBase(event.target.value)} placeholder="main" />
        <label className="field-label" htmlFor="pr-body">{t('ui.pr.body')}</label>
        <textarea id="pr-body" className="form-textarea" rows={5} placeholder={t('ui.pr.bodyPlaceholder')} value={prBody} onChange={event => setPrBody(event.target.value)} />
        <label className="checkbox-label"><input type="checkbox" checked={draft} onChange={event => setDraft(event.target.checked)} />{t('ui.pr.draft')}</label>
        <p className="form-note">{t('ui.pr.help')}</p>
      </div>
      <div className="sheet-footer"><span /><div><button className="button" onClick={() => setModal(null)}>{t('ui.common.cancel')}</button><button className="button primary" disabled={mutationLocked || !!aiDraft || !prTitle.trim()} onClick={() => void createPullRequest()}><GitPullRequest size={14} />{t(draft ? 'ui.pr.createDraft' : 'ui.pr.createReady')}</button></div></div>
    </Sheet>}
  </div>;
}

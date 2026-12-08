import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, CircleAlert, Clock3, History, LoaderCircle, Pencil, Plus, RefreshCw, Search, Sparkles, Trash2, X } from 'lucide-react';
import type { CodexThreadSummary, ConversationRuntimeStatus } from '../shared/types';
import { sortConversationRows } from '../shared/conversation-order';
import { useI18n } from './i18n';
import { useNavigationLabels } from './navigation-i18n';
import { useAiLabels } from './ai-labels';
import { HelpIconButton, HelpTooltip } from './HelpIconButton';
import './navigation.css';
import { useArchiveLabels } from './archive-labels';

interface Props {
  repositoryPath?: string;
  threads: CodexThreadSummary[];
  currentId: string | null;
  current: CodexThreadSummary | null;
  loading: boolean;
  listLoading: boolean;
  historyError: string;
  listError: string;
  locked: boolean;
  readOnly?: boolean;
  runtimes?: ConversationRuntimeStatus[];
  onReviewApproval?: () => void;
  select: (id: string | null) => void;
  refresh: () => void;
  retry: () => void;
  remove?: (id: string) => void;
  rename?: (id: string, title: string) => Promise<void>;
  generateTitle?: () => void;
  generatingTitle?: boolean;
}

function ConversationStatus({ runtime }: { runtime?: ConversationRuntimeStatus }) {
  const { t } = useI18n();
  const labels = useNavigationLabels();
  const pending = runtime?.approval && !runtime.approval.reviewing;
  const running = !!runtime?.busy || !!runtime?.approval?.reviewing || runtime?.state.phase !== undefined && runtime.state.phase !== 'idle';
  const queued = !!runtime?.state.queue.length;
  if (!pending && !running && !queued) return null;
  const title = pending ? runtime?.approval?.kind === 'question' ? labels.inputNeeded : labels.approvalNeeded : runtime?.busy && runtime.state.phase === 'idle' ? t('ui.status.workspaceBusy') : running ? labels.running : labels.queued;
  const help = t(pending ? runtime?.approval?.kind === 'question' ? 'ui.chat.runtimeQuestionHelp' : 'ui.chat.runtimeApprovalHelp' : runtime?.busy && runtime.state.phase === 'idle' ? 'ui.chat.runtimeBusyHelp' : running ? 'ui.chat.runtimeRunningHelp' : 'ui.chat.runtimeQueuedHelp');
  return <HelpTooltip label={title} help={help} className="conversation-status-help">
    {({ describedBy }) => <span className={`conversation-runtime-status ${pending ? 'needs-approval' : running ? 'is-running' : 'is-queued'}`} role="img" aria-label={title} aria-describedby={describedBy} data-part="conversation-runtime-status" data-status={pending ? 'approval' : running ? 'running' : 'queued'}>
      {pending ? <CircleAlert size={14} aria-hidden="true" /> : running ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Clock3 size={14} aria-hidden="true" />}
    </span>}
  </HelpTooltip>;
}

export function ConversationPicker(props: Props) {
  const { t, formatDate } = useI18n();
  const labels = useNavigationLabels();
  const ai = useAiLabels();
  const archive = useArchiveLabels();
  const [expanded, setExpanded] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [renamePending, setRenamePending] = useState(false);
  const [renameError, setRenameError] = useState('');
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<{ thread: CodexThreadSummary; snippet: string; messageId?: string }[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [searchRevision, setSearchRevision] = useState(0);
  const removedConversationIds = useRef(new Set<string>());
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => { removedConversationIds.current.clear(); setQuery(''); setMatches([]); setExpanded(false); }, [props.repositoryPath]);
  useEffect(() => {
    const unsubscribe = window.desktop.onAgentEvent(event => {
      if (event.type !== 'conversation-removed' || event.repositoryPath !== props.repositoryPath) return;
      removedConversationIds.current.add(event.conversationId);
      setMatches(items => items.filter(item => item.thread.id !== event.conversationId && item.thread.localId !== event.conversationId && item.thread.cwd !== event.workspacePath));
      setSearchRevision(value => value + 1);
    });
    return () => unsubscribe();
  }, [props.repositoryPath]);
  useEffect(() => {
    if (!expanded) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setExpanded(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { setExpanded(false); toggle.current?.focus(); } };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [expanded]);
  useEffect(() => {
    setMatches([]); setSearchError(false);
    if (!expanded || !query.trim() || !window.desktop.searchConversations) { setSearching(false); return; }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void window.desktop.searchConversations(query.trim()).then(results => {
        if (!cancelled) setMatches(results.filter(result => (!props.repositoryPath || (result.thread.repositoryPath ?? result.thread.cwd) === props.repositoryPath) && !removedConversationIds.current.has(result.thread.id) && !removedConversationIds.current.has(result.thread.localId ?? '')));
      }).catch(() => { if (!cancelled) setSearchError(true); }).finally(() => { if (!cancelled) setSearching(false); });
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, expanded, props.repositoryPath, searchRevision]);
  const normalized = query.trim().toLowerCase();
  const local = props.threads.filter(thread => !normalized || [thread.title, thread.preview, thread.id, thread.localId, thread.threadId, thread.branch].some(value => value?.toLowerCase().includes(normalized)));
  const results = new Map(matches.map(match => [match.thread.id, match]));
  for (const thread of local) results.set(thread.id, { ...results.get(thread.id), thread, snippet: results.get(thread.id)?.snippet ?? thread.preview });
  const selected = props.threads.find(item => item.id === props.currentId) ?? (props.current?.id === props.currentId ? props.current : null);
  const readOnly = props.readOnly || !!selected?.archived;
  const title = selected?.title || t(props.currentId ? 'ui.chat.currentConversation' : 'ui.chat.newConversation');
  const runtimeFor = (thread: CodexThreadSummary | null | undefined) => props.runtimes?.find(runtime => runtime.workspacePath === thread?.cwd);
  const currentRuntime = runtimeFor(selected);
  const deletionLocked = (thread: CodexThreadSummary) => { const runtime = runtimeFor(thread); return !!runtime && (runtime.state.phase !== 'idle' || !!runtime.state.queue.length || !!runtime.approval); };
  return <div className="conversation-picker" data-part="conversation-picker" ref={root}>
    <div className="conversation-picker-heading">
      <HelpTooltip label={t('ui.chat.conversations')} help={t('ui.chat.conversationsHelp')} className="conversation-picker-toggle-help">
        {({ describedBy, close }) => <button type="button" ref={toggle} className="conversation-picker-toggle" aria-label={t('ui.chat.conversations')} aria-describedby={describedBy} aria-expanded={expanded} onClick={() => { close(); setExpanded(value => !value); }}><History size={13} /><span><strong>{title}</strong>{readOnly && <small className="conversation-archive-badge" data-part="conversation-archived">{archive.readOnly}</small>}{selected && <small>{selected.branch && `${selected.branch} · `}{formatDate(selected.updatedAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</small>}</span>{!readOnly && !currentRuntime?.approval && <ConversationStatus runtime={currentRuntime} />}<ChevronDown size={12} /></button>}
      </HelpTooltip>
      {!readOnly && currentRuntime?.approval && <HelpIconButton className="conversation-review-approval" label={labels.reviewApproval} help={t('ui.chat.reviewRequestHelp')} onClick={() => props.onReviewApproval?.()}><ConversationStatus runtime={currentRuntime} /></HelpIconButton>}
      {selected && props.rename && <HelpIconButton label={t('ui.chat.renameConversation')} help={t('ui.chat.renameConversationHelp')} disabled={readOnly || props.locked || props.loading} onClick={() => { setNewTitle(title); setRenameError(''); setRenaming(true); }}><Pencil size={12} /></HelpIconButton>}
      {props.generateTitle && <HelpIconButton label={ai.generateConversation} help={t(props.generatingTitle ? 'ui.chat.conversationAiBusyHelp' : 'ui.chat.generateConversationTitleHelp')} disabled={readOnly || props.loading} busy={props.generatingTitle} onClick={props.generateTitle}>{props.generatingTitle ? <LoaderCircle className="spin" size={12} /> : <Sparkles size={12} />}</HelpIconButton>}
      <HelpIconButton label={t('ui.chat.newConversation')} help={t('ui.chat.newConversationHelp')} onClick={() => { props.select(null); setExpanded(false); }} disabled={props.locked || props.loading}><Plus size={14} /></HelpIconButton>
    </div>
    {renaming && selected && !readOnly && <form className="conversation-rename" onSubmit={event => { event.preventDefault(); if (!newTitle.trim() || renamePending) return; setRenamePending(true); void props.rename?.(selected.localId ?? selected.id, newTitle.trim()).then(() => setRenaming(false)).catch(cause => setRenameError(String(cause))).finally(() => setRenamePending(false)); }}><input aria-label={t('ui.chat.renameConversation')} autoFocus maxLength={240} value={newTitle} disabled={renamePending} onChange={event => setNewTitle(event.target.value)} /><button type="submit" className="icon-button" aria-label={t('ui.chat.saveEdit')} disabled={!newTitle.trim() || renamePending}><Check size={13} /></button><button type="button" className="icon-button" aria-label={t('ui.common.cancel')} onClick={() => setRenaming(false)}><X size={13} /></button></form>}
    {renameError && <p className="conversation-load-error" role="alert">{renameError}</p>}
    {props.loading && <div className="conversation-loading" role="status"><LoaderCircle size={12} className="spin" />{t('ui.chat.restoringConversation')}</div>}
    {props.historyError && <div className="conversation-load-error" role="alert"><span>{props.historyError}</span><button className="text-button" disabled={props.locked || props.loading} onClick={props.retry}>{t('ui.chat.retryConversation')}</button></div>}
    {expanded && <div className="conversation-options" data-part="conversation-list">
      <div className="conversation-list-heading"><strong>{t('ui.chat.conversations')}</strong><button className="icon-button" aria-label={t('ui.chat.refreshConversations')} title={t('ui.chat.refreshConversations')} onClick={() => { props.refresh(); setSearchRevision(value => value + 1); }} disabled={props.listLoading}><RefreshCw size={12} className={props.listLoading ? 'spin' : ''} /></button></div>
      <label className="navigation-search"><Search size={12} /><input autoFocus aria-label={labels.conversationSearch} placeholder={labels.conversationPlaceholder} value={query} onChange={event => setQuery(event.target.value)} /></label>
      {searching && <div className="conversation-search-status" role="status"><LoaderCircle size={11} className="spin" />{labels.searching}</div>}
      {searchError && <div className="conversation-search-error" role="status">{labels.searchFailed}</div>}
      {props.listError && <div className="conversation-load-error" role="alert"><span>{props.listError}</span><button className="text-button" onClick={props.refresh} disabled={props.listLoading}>{t('ui.chat.retryConversation')}</button></div>}
      {sortConversationRows([...results.values()], row => runtimeFor(row.thread), row => row.thread.updatedAt).map(({ thread, snippet }) => <div className="conversation-option-row" key={thread.id}><button className={`conversation-option ${thread.id === props.currentId ? 'selected' : ''}`} aria-current={thread.id === props.currentId ? 'true' : undefined} disabled={props.locked || props.loading} onClick={() => { props.select(thread.id); setExpanded(false); }}>
        <span><strong>{thread.title || t('ui.chat.untitledConversation')}</strong>{thread.archived && <small className="conversation-archive-badge" data-part="conversation-archived">{archive.archived}</small>}<small>{thread.branch && `${thread.branch} · `}{formatDate(thread.updatedAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</small><code>{thread.localId ?? thread.id}</code>{snippet && <p className={normalized ? 'conversation-match' : ''}>{snippet}</p>}</span>{!thread.archived && <ConversationStatus runtime={runtimeFor(thread)} />}{thread.id === props.currentId && <Check size={13} />}
      </button>{props.remove && <button className="icon-button conversation-delete" aria-label={t('ui.chat.deleteConversation')} title={t('ui.chat.deleteConversation')} disabled={props.loading || deletionLocked(thread)} onClick={() => props.remove?.(thread.localId ?? thread.id)}><Trash2 size={12} /></button>}</div>)}
      {!results.size && !props.listError && !searching && <p className="conversation-list-empty">{normalized ? labels.noConversations : t(props.listLoading ? 'ui.chat.loadingConversations' : 'ui.chat.noConversations')}</p>}
      {props.locked && <p className="conversation-list-empty">{t('ui.chat.conversationLocked')}</p>}
    </div>}
  </div>;
}

import { useState } from 'react';
import { Check, ChevronRight, FolderOpen, GitCommitHorizontal, GitFork, LoaderCircle, MessageSquare, Pencil, RotateCcw, Sparkles, Trash2, UserRound } from 'lucide-react';
import type { Actor, Step } from '../shared/types';
import type { ExplanationThread } from '../shared/ai-types';
import { AiSummaryButton } from './AiSummaryButton';
import { HelpIconButton } from './HelpIconButton';
import { MarkdownMessage } from './MarkdownMessage';
import { Sheet } from './Sheet';
import { useAiLabels } from './ai-labels';
import { useI18n } from './i18n';

export function StepCard({ step, index, selected, onSelect, onRename, onResolve, onFork, forking, forkDisabled, onExpand, expanded, childCount, onGenerate, generating, aiDisabled, resolveDisabled, explanations = [], onOpenExplanation, onUndo, undoDisabled, readOnly = false }: {
  readOnly?: boolean;
  onUndo?: (step: Step, action: 'revert' | 'discard') => void; undoDisabled?: boolean;
  onGenerate?: () => void; generating?: boolean; aiDisabled?: boolean; step: Step; index: number; selected: boolean; onSelect: (additive: boolean) => void; onRename: (title: string) => void; onResolve: () => void; resolveDisabled?: boolean; onFork?: () => void; forking?: boolean; forkDisabled?: boolean; onExpand?: () => void; expanded?: boolean; childCount?: number; explanations?: ExplanationThread[]; onOpenExplanation?: (thread: ExplanationThread) => void;
}) {
  const { t, formatDate, formatNumber } = useI18n();
  const aiLabels = useAiLabels();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [discardTarget, setDiscardTarget] = useState<Step | null>(null);
  const [title, setTitle] = useState(step.title);
  const formatTime = (date: string) => formatDate(date, { hour: '2-digit', minute: '2-digit' });
  const actorLabel = (actor: Actor) => actor === 'human' ? t('ui.actor.you') : actor === 'claude' ? 'Claude Code' : 'Codex';
  const additions = step.files.reduce((sum, file) => sum + file.additions, 0), deletions = step.files.reduce((sum, file) => sum + file.deletions, 0);
  const canDiscard = step.actor === 'human' && step.source !== 'agent' && !step.commitSha && step.kind !== 'commit';
  return <div className={`step-card ${selected ? 'selected' : ''} ${step.commitSha ? 'committed' : ''}`} data-part="step-card" data-step-id={step.id}>
    <div className="step-card-top"><span className={`step-actor actor-${step.actor}`}>{step.kind === 'commit' ? <GitCommitHorizontal size={12} /> : step.source === 'external' ? <FolderOpen size={12} /> : step.actor === 'human' ? <UserRound size={12} /> : <Sparkles size={12} />}{step.kind === 'commit' ? t('ui.git.commitNoun') : step.source === 'external' ? t('ui.steps.external') : actorLabel(step.actor)}</span><span className="step-number">{formatNumber(index + 1, { minimumIntegerDigits: 2, useGrouping: false })}</span>
      <div className="step-extra-actions">{onGenerate && <AiSummaryButton commit={step.kind === 'commit'} generating={generating} disabled={readOnly || aiDisabled} onGenerate={onGenerate} />}{step.summary && <HelpIconButton label={aiLabels.discussion} help={aiLabels.discussionHelp} aria-haspopup="dialog" onClick={() => setDetailsOpen(true)}><MessageSquare size={12} /></HelpIconButton>}{onExpand && <button className="text-button step-expand-button" onClick={onExpand} title={t(expanded ? 'ui.steps.collapseCommit' : 'ui.steps.expandCommit')} aria-label={t(expanded ? 'ui.steps.collapseCommit' : 'ui.steps.expandCommit')} aria-expanded={!!expanded}><ChevronRight size={12} /><span>{formatNumber(childCount ?? 0)}</span></button>}{onFork && <HelpIconButton part="step-fork" label={t(forking ? 'ui.steps.forking' : 'ui.steps.fork')} help={t('ui.steps.forkHelp')} disabled={readOnly || forkDisabled} busy={forking} onClick={onFork}>{forking ? <LoaderCircle size={12} className="spin" /> : <GitFork size={12} />}</HelpIconButton>}</div>
    </div>
    <div className="step-select" role="button" tabIndex={0} aria-pressed={selected} onClick={event => onSelect(event.metaKey || event.ctrlKey || event.shiftKey)} onKeyDown={event => { if (event.target !== event.currentTarget) return; if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(event.metaKey || event.ctrlKey || event.shiftKey); } }}>
      {step.actor === 'human' && editingTitle && !readOnly ? <input className="step-title-input" autoFocus value={title} maxLength={240} aria-label={t('ui.steps.renameTitle')} onClick={event => event.stopPropagation()} onChange={event => setTitle(event.target.value)} onKeyDown={event => { event.stopPropagation(); if (event.key === 'Escape') { event.preventDefault(); setTitle(step.title); setEditingTitle(false); } if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }} onBlur={() => { setEditingTitle(false); if (!readOnly && title.trim() && title.trim() !== step.title) onRename(title.trim()); else setTitle(step.title); }} /> : <button className="step-title-button" aria-label={t('ui.steps.viewDetails')} aria-haspopup="dialog" onClick={event => { event.stopPropagation(); setDetailsOpen(true); }} title={step.title}>{step.title}</button>}
      {step.conflict && !step.commitSha && <span className="step-conflict-label">{t(step.pull ? 'ui.steps.pullConflict' : 'ui.steps.conflict', { remote: step.pull?.remote ?? '', branch: step.pull?.branch ?? '' })}</span>}
      <div className="step-card-meta"><span>{t('ui.files.count', { count: step.files.length })}</span><span className="additions">+{formatNumber(additions)}</span><span className="deletions">−{formatNumber(deletions)}</span></div>
      <div className="step-card-bottom"><time>{formatTime(step.createdAt)}</time>{step.conflict && !step.commitSha ? <button className="step-resolve-button" disabled={readOnly || resolveDisabled} onClick={event => { event.stopPropagation(); onResolve(); }}><Sparkles size={11} />{t('ui.steps.resolveConflict')}</button> : step.commitSha ? <span className="committed-badge"><Check size={11} />{step.commitSha.slice(0, 7)}</span> : step.outcome && step.outcome !== 'completed' ? <span className="interrupted-badge">{step.outcome === 'failed' ? t('ui.steps.failed') : t('ui.steps.stopped')}</span> : null}</div>
    </div>
    {onUndo && <div className="step-undo-actions">
      <button className="text-button" data-part="step-revert" title={t('ui.steps.revertHelp')} disabled={readOnly || undoDisabled || !step.files.length} onClick={() => onUndo(step, 'revert')}><RotateCcw size={11} />{t('ui.steps.revert')}</button>
      {canDiscard && <button className="text-button" data-part="step-discard" title={t('ui.steps.discardHelp')} disabled={readOnly || undoDisabled} onClick={() => setDiscardTarget(step)}><Trash2 size={11} />{t('ui.steps.discard')}</button>}
    </div>}
    {discardTarget && <Sheet title={t('ui.steps.discardTitle')} onClose={() => setDiscardTarget(null)}>
      <div className="sheet-body"><p>{t('ui.steps.discardConfirm', { title: discardTarget.title })}</p></div>
      <div className="sheet-footer"><span /><div><button className="button" onClick={() => setDiscardTarget(null)}>{t('ui.common.cancel')}</button><button className="button danger" disabled={readOnly || undoDisabled || !canDiscard} onClick={() => { setDiscardTarget(null); onUndo?.(discardTarget, 'discard'); }}><Trash2 size={13} />{t('ui.steps.discard')}</button></div></div>
    </Sheet>}
    {detailsOpen && <Sheet title={t(step.kind === 'commit' ? 'ui.steps.commitDetails' : 'ui.steps.details')} onClose={() => setDetailsOpen(false)} wide>
      <div className="sheet-body step-details" data-part="step-details"><h3 className="step-details-title">{step.title}</h3><div className="step-details-meta"><time>{formatDate(step.createdAt, { dateStyle: 'medium', timeStyle: 'short' })}</time>{step.commitSha && <code>{step.commitSha}</code>}</div>
        {step.conflict && !step.commitSha && <div className="step-conflict-details"><strong>{t(step.pull ? 'ui.steps.pullConflict' : 'ui.steps.conflict', { remote: step.pull?.remote ?? '', branch: step.pull?.branch ?? '' })}</strong><p>{t('ui.steps.conflictHelp')}</p><ul>{(step.conflictFiles ?? step.files.map(file => file.path)).map(file => <li key={file}>{file}</li>)}</ul></div>}
        {step.summary && <div className="step-ai-summary"><MarkdownMessage text={step.summary} onOpenLink={() => {}} /></div>}
        {explanations.length > 0 && <div className="step-ai-summary"><h4>{aiLabels.discussion}</h4>{explanations.map(thread => <div key={thread.id}><strong>{thread.target.path}</strong>{thread.messages.filter(message => message.role === 'assistant').map(message => <MarkdownMessage key={message.id} text={message.text} onOpenLink={() => {}} />)}{onOpenExplanation && <button className="text-button" onClick={() => { setDetailsOpen(false); onOpenExplanation(thread); }}>{t('ui.steps.viewExplanationDiff')}</button>}</div>)}</div>}
        <div className="step-details-files-heading"><strong>{t('ui.files.count', { count: step.files.length })}</strong><span className="additions">+{formatNumber(additions)}</span><span className="deletions">−{formatNumber(deletions)}</span></div>
        <ul className="step-details-files">{step.files.map(file => <li key={file.path}><span>{file.path}</span><span className="additions">+{formatNumber(file.additions)}</span><span className="deletions">−{formatNumber(file.deletions)}</span></li>)}</ul>
      </div><div className="sheet-footer"><span /> <div>{step.conflict && !step.commitSha && <button className="button" disabled={readOnly || resolveDisabled} onClick={() => { setDetailsOpen(false); onResolve(); }}><Sparkles size={13} />{t('ui.steps.resolveConflict')}</button>}{step.actor === 'human' && <button className="button" disabled={readOnly} onClick={() => { setDetailsOpen(false); setTitle(step.title); setEditingTitle(true); }}><Pencil size={13} />{t('ui.steps.renameTitle')}</button>}<button className="button" onClick={() => setDetailsOpen(false)}>{t('ui.common.close')}</button></div></div>
    </Sheet>}
  </div>;
}

import { useId, useState } from 'react';
import { AlertCircle, BookOpen, Check, ChevronRight, FilePenLine, FolderOpen, ListChecks, LoaderCircle, Search, Sparkles, Terminal, Users, Wrench } from 'lucide-react';
import type { AgentFilePatch, AgentNotification } from '../shared/types';
import { getNotificationCategory } from './conversationTimeline';
import { useI18n } from './i18n';

export function NotificationStatus({ status }: { status: AgentNotification['status'] }) {
  const { t } = useI18n();
  return <span className={`notification-status status-${status}`} aria-label={t(`ui.chat.event.${status}`)} title={t(`ui.chat.event.${status}`)}>
    {status === 'running' ? <LoaderCircle size={12} className="spin" /> : status === 'failed' ? <AlertCircle size={12} /> : <Check size={12} />}
  </span>;
}

function patchRows(patch: AgentFilePatch) {
  let before: number | undefined, after: number | undefined;
  return patch.diff.split('\n').map((text, index) => {
    const hunk = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
    if (hunk) { before = Number(hunk[1]); after = Number(hunk[2]); return { kind: 'hunk', text, before: '', after: '' }; }
    if (text.startsWith('+')) { const line = after == null ? '' : String(after++); return { kind: 'add', text, before: '', after: line }; }
    if (text.startsWith('-')) { const line = before == null ? '' : String(before++); return { kind: 'delete', text, before: line, after: '' }; }
    const row = { kind: 'context', text, before: before == null ? '' : String(before++), after: after == null ? '' : String(after++) };
    return { ...row, key: index };
  });
}

function FilePatchPreview({ patch }: { patch: AgentFilePatch }) {
  const { formatNumber } = useI18n();
  return <div className="file-patch-preview" data-part="file-patch-preview">
    <div className="file-patch-heading"><strong title={patch.path}>{patch.path}</strong><span className="patch-additions">+{formatNumber(patch.additions)}</span><span className="patch-deletions">-{formatNumber(patch.deletions)}</span></div>
    <div className="file-patch-code">{patchRows(patch).map((row, index) => <div className={`file-patch-row patch-${row.kind}`} key={index}><span>{row.before}</span><span>{row.after}</span><code>{row.text}</code></div>)}</div>
  </div>;
}

export function AgentNotificationCard({ notification, onExpand }: { notification: AgentNotification; onExpand?: () => void }) {
  const { t, formatDate } = useI18n();
  const [open, setOpen] = useState<boolean | null>(null);
  const detailsId = useId();
  const category = getNotificationCategory(notification);
  const Icon = category === 'read' ? BookOpen : category === 'search' ? Search : category === 'list' ? FolderOpen
    : category === 'command' ? Terminal : category === 'edit' ? FilePenLine : category === 'agent' ? Users
    : category === 'tool' ? Wrench : notification.kind === 'plan' ? ListChecks : notification.kind === 'warning' ? AlertCircle : Sparkles;
  const command = notification.command || (notification.kind === 'command' ? notification.title : '');
  const hasDetails = !!(notification.text || command || notification.input || notification.cwd || notification.backgroundTask || notification.files?.length || notification.changes?.length || notification.exitCode != null);
  const expanded = hasDetails && (open ?? (notification.kind === 'plan' || notification.status === 'failed'));
  const title = notification.backgroundTask ? t('ui.chat.background.taskTitle', { title: notification.title })
    : notification.kind === 'reasoning' ? t(notification.status === 'running' ? 'ui.chat.event.thinking' : 'ui.chat.event.reasoning') : notification.title;
  const heading = <>
    {hasDetails ? <ChevronRight size={12} className={`notification-chevron ${expanded ? 'expanded' : ''}`} /> : <span className="notification-chevron-placeholder" />}
    <Icon size={14} className="notification-icon" />
    <span className="notification-label" title={title}>{title}</span>
    <NotificationStatus status={notification.status} />
  </>;

  return <div className={`agent-notification notification-kind-${notification.kind} notification-${notification.status}`} data-part="agent-notification" data-notification-id={notification.id}>
    {hasDetails ? <button type="button" className="notification-heading" onClick={() => { setOpen(!expanded); if (!expanded) onExpand?.(); }} aria-expanded={expanded} aria-controls={detailsId}>{heading}</button>
      : <div className="notification-heading">{heading}</div>}
    {expanded && <div className="notification-details" id={detailsId}>
      {notification.backgroundTask && <section><h5>{t('ui.chat.background.taskId')}</h5><pre>{notification.backgroundTask.id}</pre></section>}
      {notification.backgroundTask?.outputFile && <section><h5>{t('ui.chat.background.outputFile')}</h5><pre>{notification.backgroundTask.outputFile}</pre></section>}
      {command && <section><h5>{t('ui.chat.event.command')}</h5><pre>{command}</pre></section>}
      {notification.cwd && <section><h5>{t('ui.chat.event.cwd')}</h5><pre>{notification.cwd}</pre></section>}
      {notification.input && <section><h5>{t('ui.chat.event.input')}</h5><pre>{notification.input}</pre></section>}
      {category === 'edit' && !!notification.changes?.length ? <section><h5>{t('ui.chat.event.changedFiles')}</h5><div className="file-patch-list">{notification.changes.map(patch => <FilePatchPreview key={`${patch.path}:${patch.diff}`} patch={patch} />)}</div></section>
        : !!notification.files?.length && <section><h5>{t('ui.chat.event.files')}</h5><pre>{notification.files.join('\n')}</pre></section>}
      {notification.text && category !== 'edit' ? <section>
        {category && <h5>{t('ui.chat.event.output')}</h5>}
        <pre>{notification.text}</pre>
      </section> : notification.status === 'running' && <p className="notification-empty">{t('ui.chat.event.waiting')}</p>}
      <div className="notification-footer">
        <span>{t(`ui.chat.event.${notification.status}`)}</span>
        {notification.exitCode != null && <span>{t('ui.chat.event.exitCode', { code: notification.exitCode })}</span>}
        <time dateTime={notification.createdAt}>{formatDate(notification.createdAt, { hour: '2-digit', minute: '2-digit' })}</time>
      </div>
    </div>}
  </div>;
}

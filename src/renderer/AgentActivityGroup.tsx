import { useId, useState } from 'react';
import { ChevronRight, FolderOpen, Users } from 'lucide-react';
import type { AgentNotification } from '../shared/types';
import { AgentNotificationCard, NotificationStatus } from './AgentNotificationCard';
import { getNotificationCategory } from './conversationTimeline';
import { useI18n } from './i18n';

export function AgentActivityGroup({ notifications, groupType }: { notifications: AgentNotification[]; groupType: 'tools' | 'agents' }) {
  const { t, formatNumber } = useI18n();
  const [open, setOpen] = useState<boolean | null>(null);
  const itemsId = useId();
  const running = notifications.filter(item => item.status === 'running').length;
  const failed = notifications.filter(item => item.status === 'failed').length;
  const status = running ? 'running' : failed ? 'failed' : 'completed';
  const expanded = open ?? status !== 'completed';
  const categories = [...new Set(notifications.map(item => getNotificationCategory(item) ?? 'tool'))];
  const label = categories.map(category => t(`ui.chat.group.${category}`)).join(' · ');
  const Icon = groupType === 'agents' ? Users : FolderOpen;

  return <div className={`agent-activity-group group-${status}`} data-part="agent-activity-group">
    <button type="button" className="activity-group-heading" aria-expanded={expanded} aria-controls={itemsId} onClick={() => setOpen(!expanded)}>
      <ChevronRight size={12} className={`notification-chevron ${expanded ? 'expanded' : ''}`} />
      <Icon size={14} />
      <span className="activity-group-label" title={label}>{label}</span>
      <span className="activity-group-count" title={t('ui.chat.group.count', { count: notifications.length })}>{formatNumber(notifications.length)}</span>
      {!!failed && <span className="activity-group-failed">{t('ui.chat.group.failed', { count: failed })}</span>}
      <NotificationStatus status={status} />
    </button>
    <div className="activity-group-items" id={itemsId} hidden={!expanded}>
      {notifications.map(notification => <AgentNotificationCard key={notification.id} notification={notification} onExpand={() => setOpen(true)} />)}
    </div>
  </div>;
}

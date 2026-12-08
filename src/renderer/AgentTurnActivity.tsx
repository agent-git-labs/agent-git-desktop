import { useId, useState } from 'react';
import { ChevronRight, FolderOpen } from 'lucide-react';
import { AgentActivityGroup } from './AgentActivityGroup';
import { AgentNotificationCard, NotificationStatus } from './AgentNotificationCard';
import type { ActivityTimelineEntry } from './conversationTimeline';
import { useI18n } from './i18n';

export function AgentTurnActivity({ entries }: { entries: ActivityTimelineEntry[] }) {
  const { t, formatNumber } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const itemsId = useId();
  const notifications = entries.flatMap(entry => entry.kind === 'notification' ? [entry.notification] : entry.notifications);
  const failed = notifications.filter(item => item.status === 'failed').length;
  return <div className="agent-turn-activity" data-part="turn-activity">
    <button type="button" className="activity-group-heading turn-activity-heading" aria-expanded={expanded} aria-controls={itemsId} onClick={() => setExpanded(!expanded)}>
      <ChevronRight size={12} className={`notification-chevron ${expanded ? 'expanded' : ''}`} />
      <FolderOpen size={14} />
      <span className="activity-group-label">{t('ui.chat.turnActivity')}</span>
      <span className="activity-group-count" title={t('ui.chat.group.count', { count: notifications.length })}>{formatNumber(notifications.length)}</span>
      {!!failed && <span className="activity-group-failed">{t('ui.chat.group.failed', { count: failed })}</span>}
      <NotificationStatus status={failed ? 'failed' : 'completed'} />
    </button>
    <div id={itemsId} className="turn-activity-items" hidden={!expanded}>
      {entries.map(entry => entry.kind === 'activity-group'
        ? <AgentActivityGroup key={entry.id} notifications={entry.notifications} groupType={entry.groupType} />
        : <AgentNotificationCard key={entry.id} notification={entry.notification} />)}
    </div>
  </div>;
}

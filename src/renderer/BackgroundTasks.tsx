import { useId } from 'react';
import type { AgentNotification } from '../shared/types';
import { AgentNotificationCard } from './AgentNotificationCard';
import { useI18n } from './i18n';
import './BackgroundTasks.css';

/** Keeps active background tasks visible while the conversation scrolls. */
export function BackgroundTasks({ notifications, running }: { notifications: AgentNotification[]; running: boolean }) {
  const { t } = useI18n();
  const headingId = useId();
  const active = running ? notifications.filter(item => item.status === 'running' && item.backgroundTask) : [];
  if (!active.length) return null;

  return <section className="background-tasks" data-part="background-tasks" aria-labelledby={headingId}>
    <div className="background-tasks-heading">
      <strong id={headingId}>{t('ui.chat.background.heading')}</strong>
      <span role="status">{t('ui.chat.background.count', { count: active.length })}</span>
    </div>
    {active.map(notification => <AgentNotificationCard key={notification.id} notification={notification} />)}
  </section>;
}

import type { AgentNotification, ChatMessage } from '../shared/types';

export type ConversationTimelineEntry =
  | { kind: 'message'; id: string; createdAt: string; message: ChatMessage }
  | { kind: 'notification'; id: string; createdAt: string; notification: AgentNotification }
  | { kind: 'activity-group'; id: string; createdAt: string; notifications: AgentNotification[]; groupType: 'tools' | 'agents' };

export type ActivityTimelineEntry = Exclude<ConversationTimelineEntry, { kind: 'message' }>;
export type ConversationDisplayEntry = ConversationTimelineEntry
  | { kind: 'turn-activity'; id: string; createdAt: string; entries: ActivityTimelineEntry[] };

/** Fold completed exchanges without hiding replies or changing message order. */
export function collapseCompletedActivity(timeline: ConversationTimelineEntry[], running: boolean): ConversationDisplayEntry[] {
  const result: ConversationDisplayEntry[] = [];
  let exchange: ConversationTimelineEntry[] = [];
  const flush = (completed: boolean) => {
    const activities = exchange.filter((entry): entry is ActivityTimelineEntry => entry.kind !== 'message');
    const backgroundRunning = running && activities.some(entry => (entry.kind === 'notification' ? [entry.notification] : entry.notifications)
      .some(notification => notification.status === 'running' && notification.backgroundTask));
    if (!completed || !activities.length || backgroundRunning) result.push(...exchange);
    else {
      let inserted = false;
      for (const entry of exchange) {
        if (entry.kind === 'message') result.push(entry);
        else if (!inserted) {
          result.push({ kind: 'turn-activity', id: `turn-${activities[0].id}`, createdAt: activities[0].createdAt, entries: activities });
          inserted = true;
        }
      }
    }
    exchange = [];
  };
  for (const entry of timeline) {
    if (entry.kind === 'message' && entry.message.role === 'user') flush(true);
    exchange.push(entry);
  }
  flush(!running);
  return result;
}

export function getNotificationCategory(notification: AgentNotification): AgentNotification['category'] {
  return notification.category ?? (notification.kind === 'command' || notification.kind === 'tool' ? notification.kind : undefined);
}

export function buildConversationTimeline(messages: ChatMessage[], notifications: AgentNotification[]): ConversationTimelineEntry[] {
  const entries: ConversationTimelineEntry[] = [
    ...messages.map(message => ({ kind: 'message' as const, id: `message-${message.id}`, createdAt: message.createdAt, message })),
    ...notifications.map(notification => ({ kind: 'notification' as const, id: `notification-${notification.id}`, createdAt: notification.createdAt, notification })),
  ];
  entries.sort((left, right) => left.createdAt.localeCompare(right.createdAt));

  const timeline: ConversationTimelineEntry[] = [];
  for (const entry of entries) {
    const category = entry.kind === 'notification' ? getNotificationCategory(entry.notification) : undefined;
    if (entry.kind !== 'notification' || !category) {
      timeline.push(entry);
      continue;
    }

    const groupType = category === 'agent' ? 'agents' : 'tools';
    const previous = timeline.at(-1);
    if (previous?.kind === 'activity-group' && previous.groupType === groupType) {
      previous.notifications.push(entry.notification);
    } else {
      timeline.push({ kind: 'activity-group', id: `activity-group-${entry.notification.id}`, createdAt: entry.createdAt, notifications: [entry.notification], groupType });
    }
  }
  return timeline;
}

import type { CodexThreadHistory, Step } from '../shared/types';
import { buildAgentPrompt } from '../shared/codeSnippets';
import { t } from './i18n';

type HistoryPoint = Pick<Step, 'createdAt' | 'turnContext' | 'historyBoundary'>;

/** Restore only the discussion represented by a Step, never a native session's later turns. */
export function historyThroughStep(history: CodexThreadHistory, point: HistoryPoint): CodexThreadHistory {
  const messages = [...new Map(history.messages.filter(message => !message.id.startsWith('conversation:')).map(message => [message.id, message])).values()];
  const notifications = [...new Map(history.notifications.map(notification => [notification.id, notification])).values()];
  const unavailable = () => new Error(t('system.stepHistoryUnavailable'));
  if (point.historyBoundary) {
    const messageIds = new Set(point.historyBoundary.messageIds), notificationIds = new Set(point.historyBoundary.notificationIds);
    const availableMessages = new Set(messages.map(message => message.id)), availableNotifications = new Set(notifications.map(notification => notification.id));
    if ([...messageIds].some(id => !availableMessages.has(id)) || [...notificationIds].some(id => !availableNotifications.has(id))) throw unavailable();
    const pending = new Map(point.historyBoundary.pendingNotifications?.map(notification => [notification.id, notification]));
    return { ...history, messages: messages.filter(message => messageIds.has(message.id)).map(message => ({ ...message, text: message.text.slice(0, point.historyBoundary?.messageTextLengths?.[message.id]) })), notifications: notifications.filter(notification => notificationIds.has(notification.id)).map(notification => pending.get(notification.id) ?? notification) };
  }
  const cutoff = Date.parse(point.createdAt);
  if (!Number.isFinite(cutoff)) throw unavailable();
  const priorNotifications = notifications.filter(notification => !notification.createdAtEstimated && Date.parse(notification.createdAt) <= cutoff);
  const context = point.turnContext;
  if (context?.finalAnswer) {
    const candidates = messages.flatMap((message, index) => {
      if (message.role !== 'assistant' || message.text.slice(0, 24_000) !== context.finalAnswer) return [];
      const user = messages.slice(0, index).reverse().find(item => item.role === 'user');
      const prompt = buildAgentPrompt(context.userRequest, context.snippets);
      return user && (user.text.slice(0, 24_000) === context.userRequest || user.text === prompt || user.text.endsWith(prompt)) ? [index] : [];
    });
    if (candidates.length !== 1) throw unavailable();
    return { ...history, messages: messages.slice(0, candidates[0] + 1), notifications: priorNotifications };
  }
  if (messages.some(message => message.createdAtEstimated || !Number.isFinite(Date.parse(message.createdAt)))) throw unavailable();
  return { ...history, messages: messages.filter(message => Date.parse(message.createdAt) <= cutoff), notifications: priorNotifications };
}

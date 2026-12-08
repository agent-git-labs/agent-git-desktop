import type { AgentNotification, ChatMessage } from '../shared/types';
import type { DiscordTranscriptEntry } from '../shared/bridge-types';
import { getLocale } from './i18n';

const serviceStatus = (notification: AgentNotification) => notification.serviceStatus || notification.kind === 'tool' && /:mcp-[^:]+$/.test(notification.id) && !notification.command && !notification.input && !notification.changes?.length;

/** Render visible tool activity without exporting hidden reasoning or attachment files. */
export function discordToolEntry(notification: AgentNotification): DiscordTranscriptEntry | undefined {
  if (notification.kind === 'reasoning' || serviceStatus(notification)) return;
  if (notification.kind !== 'command' && notification.kind !== 'tool' && !notification.changes?.length) return;
  const details = [notification.title, `Status: ${notification.status}`, notification.command,
    notification.input, notification.text,
    ...(notification.changes ?? []).map(change => `${change.path}\n${change.diff}`),
    notification.exitCode === undefined ? undefined : `Exit code: ${notification.exitCode}`];
  return { id: `tool:${notification.id}`, role: 'tool', style: notification.status === 'failed' ? 'error' : 'tool', title: notification.title, status: notification.status, text: [...new Set(details.filter((value): value is string => !!value))].join('\n\n'), createdAt: notification.createdAt };
}

/** Export visible progress and outcomes while keeping reasoning out of the public transcript. */
export function discordActivityEntry(notification: AgentNotification): DiscordTranscriptEntry | undefined {
  if (notification.kind === 'reasoning') return;
  // Ready/starting notices are connection bookkeeping, not tool calls; only failures need attention.
  if (serviceStatus(notification)) return notification.status === 'failed'
    ? { id: `activity:${notification.id}`, role: 'status', style: 'error', title: notification.title, status: 'failed', text: notification.text || notification.title, createdAt: notification.createdAt }
    : undefined;
  if (notification.request) {
    const pending = notification.request.state === 'pending';
    const hint = notification.request.kind === 'approval'
      ? { en: 'Respond in Agent Git or use the Discord approval buttons when available.', 'zh-CN': '可在 Agent Git 中处理，也可使用下方可用的 Discord 确认按钮。', de: 'Bitte in Agent Git antworten oder die verfügbaren Discord-Freigabeschaltflächen verwenden.' }[getLocale()]
      : { en: 'Respond in Agent Git. This card shows the local request status.', 'zh-CN': '请在 Agent Git 中处理。此卡片同步显示本地请求的状态。', de: 'Bitte in Agent Git antworten. Diese Karte zeigt den Status der lokalen Anfrage.' }[getLocale()];
    return { id: `request:${notification.id}`, role: 'status', style: notification.request.kind, title: notification.title, status: notification.request.state, text: `${notification.text}${pending ? `\n\n${hint}` : ''}`, createdAt: notification.createdAt,
      ...(notification.request.kind === 'approval' && notification.id.startsWith('request:') ? { requestId: notification.id.slice('request:'.length) } : {}) };
  }
  const tool = discordToolEntry(notification);
  if (tool) return tool;
  return { id: `activity:${notification.id}`, role: 'status', style: notification.status === 'failed' ? 'error' : notification.kind === 'warning' ? 'notice' : notification.kind === 'plan' ? 'progress' : 'status', title: notification.title, status: notification.status,
    text: notification.text || notification.title, createdAt: notification.createdAt };
}

/** Visible chat messages, plus tool calls from the same conversation time window. */
export function discordTranscript(messages: ChatMessage[], notifications: AgentNotification[], limit?: number): DiscordTranscriptEntry[] {
  const visible = messages.filter(message => (message.role === 'user' || message.role === 'assistant') && !!message.text.trim());
  const selected = limit === undefined ? visible : visible.slice(-limit);
  const first = selected.length ? Date.parse(selected[0].createdAt) : Number.NEGATIVE_INFINITY;
  // An assistant reply can be preceded by its tool calls; include those after its preceding user input.
  const startIndex = visible.length - selected.length;
  const precedingUser = selected[0]?.role === 'assistant' ? visible.slice(0, startIndex).reverse().find(message => message.role === 'user') : undefined;
  const since = precedingUser ? Date.parse(precedingUser.createdAt) : first;
  const chat: DiscordTranscriptEntry[] = selected.filter(message => message.source?.provider !== 'discord').map(message => ({ id: message.id, role: message.role as 'user' | 'assistant', style: message.role === 'user' ? 'user' : message.phase === 'commentary' ? 'progress' : 'reply', text: message.text, createdAt: message.createdAt }));
  const activity = notifications.filter(notification => Date.parse(notification.createdAt) >= since).flatMap(notification => {
    const entry = discordActivityEntry(notification);
    return entry ? [entry] : [];
  });
  return [...chat, ...activity].sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
}

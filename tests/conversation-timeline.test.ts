import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentNotification, ChatMessage } from '../src/shared/types';
import { buildConversationTimeline, collapseCompletedActivity, getNotificationCategory, type ConversationTimelineEntry } from '../src/renderer/conversationTimeline';

const at = (second: number) => new Date(Date.UTC(2026, 11, 3, 12, 0, second)).toISOString();
const message = (id: string, second: number): ChatMessage => ({ id, role: 'assistant', text: id, createdAt: at(second) });
const notification = (id: string, second: number, changes: Partial<AgentNotification> = {}): AgentNotification => ({
  id, kind: 'command', title: id, text: '', status: 'completed', createdAt: at(second), ...changes,
});
const contents = (timeline: ConversationTimelineEntry[]) => timeline.map(entry => entry.kind === 'activity-group'
  ? { group: entry.groupType, ids: entry.notifications.map(item => item.id) }
  : entry.kind === 'message' ? { message: entry.message.id } : { notification: entry.notification.id });

test('activities follow chronological order and never merge across messages or ordinary notifications', () => {
  const messages = [message('explanation', 3), message('request', 0)];
  const notifications = [
    notification('after-warning', 10),
    notification('first-command', 1),
    notification('first-tool', 2, { kind: 'tool' }),
    notification('after-message', 4),
    notification('reasoning', 5, { kind: 'reasoning' }),
    notification('after-reasoning', 6),
    notification('plan', 7, { kind: 'plan' }),
    notification('after-plan', 8),
    notification('warning', 9, { kind: 'warning' }),
    notification('status', 11, { kind: 'status' }),
    notification('after-status', 12),
  ];
  assert.deepEqual(contents(buildConversationTimeline(messages, notifications)), [
    { message: 'request' },
    { group: 'tools', ids: ['first-command', 'first-tool'] },
    { message: 'explanation' },
    { group: 'tools', ids: ['after-message'] },
    { notification: 'reasoning' },
    { group: 'tools', ids: ['after-reasoning'] },
    { notification: 'plan' },
    { group: 'tools', ids: ['after-plan'] },
    { notification: 'warning' },
    { group: 'tools', ids: ['after-warning'] },
    { notification: 'status' },
    { group: 'tools', ids: ['after-status'] },
  ]);
});

test('equal timestamps retain input order with messages before notifications', () => {
  assert.deepEqual(contents(buildConversationTimeline(
    [message('message-b', 0), message('message-a', 0)],
    [notification('command-b', 0), notification('command-a', 0), notification('plan', 0, { kind: 'plan' }), notification('command-c', 0)],
  )), [
    { message: 'message-b' },
    { message: 'message-a' },
    { group: 'tools', ids: ['command-b', 'command-a'] },
    { notification: 'plan' },
    { group: 'tools', ids: ['command-c'] },
  ]);
});

test('agent activity forms separate contiguous groups without reordering tools', () => {
  assert.deepEqual(contents(buildConversationTimeline([], [
    notification('read', 0, { category: 'read' }),
    notification('search', 1, { category: 'search' }),
    notification('spawn', 2, { kind: 'tool', category: 'agent' }),
    notification('send', 3, { kind: 'tool', category: 'agent' }),
    notification('edit', 4, { kind: 'status', category: 'edit' }),
    notification('wait', 5, { kind: 'tool', category: 'agent' }),
    notification('list', 6, { category: 'list' }),
  ])), [
    { group: 'tools', ids: ['read', 'search'] },
    { group: 'agents', ids: ['spawn', 'send'] },
    { group: 'tools', ids: ['edit'] },
    { group: 'agents', ids: ['wait'] },
    { group: 'tools', ids: ['list'] },
  ]);
});

test('completion and appended activity preserve the group identity and use the latest event content', () => {
  const running = notification('command', 1, { status: 'running', text: 'Starting' });
  const before = buildConversationTimeline([], [running]);
  const completed = { ...running, status: 'completed' as const, text: 'Type checking passed.' };
  const after = buildConversationTimeline([], [completed, notification('next-command', 2)]);
  assert.equal(before[0].kind, 'activity-group');
  assert.equal(after[0].kind, 'activity-group');
  assert.equal(before[0].id, after[0].id);
  assert.equal(before[0].createdAt, after[0].createdAt);
  if (before[0].kind !== 'activity-group' || after[0].kind !== 'activity-group') return;
  assert.equal(before[0].notifications.length, 1);
  assert.equal(after[0].notifications.length, 2);
  assert.equal(after[0].notifications[0], completed);
  assert.equal(before[0].notifications[0].status, 'running');
});

test('legacy commands and tools remain groupable while generic status titles are not guessed', () => {
  assert.equal(getNotificationCategory(notification('command', 0)), 'command');
  assert.equal(getNotificationCategory(notification('tool', 0, { kind: 'tool' })), 'tool');
  assert.equal(getNotificationCategory(notification('read', 0, { category: 'read' })), 'read');
  assert.equal(getNotificationCategory(notification('status', 0, { kind: 'status', title: 'Editing workspace files…' })), undefined);
  assert.equal(getNotificationCategory(notification('warning', 0, { kind: 'warning' })), undefined);
  assert.deepEqual(buildConversationTimeline([], []), []);
});

test('building a timeline does not mutate caller-owned arrays or event objects', () => {
  const messages = [message('later', 6), message('earlier', 0)];
  const notifications = [notification('later-command', 4), notification('earlier-command', 2)];
  const snapshot = structuredClone({ messages, notifications });
  messages.forEach(Object.freeze);
  notifications.forEach(Object.freeze);
  Object.freeze(messages);
  Object.freeze(notifications);
  const timeline = buildConversationTimeline(messages, notifications);
  assert.deepEqual({ messages, notifications }, snapshot);
  assert.deepEqual(contents(timeline), [
    { message: 'earlier' },
    { group: 'tools', ids: ['earlier-command', 'later-command'] },
    { message: 'later' },
  ]);
});

test('completed exchanges collapse all activity across reasoning and replies without hiding messages', () => {
  const messages = [{ ...message('request', 0), role: 'user' as const }, message('progress', 3), message('answer', 7)];
  const notifications = [notification('command', 1), notification('reasoning', 2, { kind: 'reasoning' }), notification('edit', 4, { category: 'edit' }), notification('failure', 5, { status: 'failed' }), notification('agent', 6, { category: 'agent' })];
  const timeline = buildConversationTimeline(messages, notifications);
  const snapshot = structuredClone(timeline);
  const folded = collapseCompletedActivity(timeline, false);
  assert.deepEqual(folded.map(entry => entry.kind), ['message', 'turn-activity', 'message', 'message']);
  assert.deepEqual(folded.filter(entry => entry.kind === 'message').map(entry => entry.message.id), ['request', 'progress', 'answer']);
  const group = folded[1]; assert.equal(group.kind, 'turn-activity');
  if (group.kind !== 'turn-activity') return;
  assert.deepEqual(group.entries.flatMap(entry => entry.kind === 'notification' ? [entry.notification.id] : entry.notifications.map(item => item.id)), ['command', 'reasoning', 'edit', 'failure', 'agent']);
  assert.deepEqual(timeline, snapshot);
  assert.deepEqual(collapseCompletedActivity(timeline, true), timeline);
});

test('only the active exchange stays ungrouped while older exchanges remain independently expandable', () => {
  const messages = [{ ...message('first', 0), role: 'user' as const }, message('first-answer', 2), { ...message('second', 3), role: 'user' as const }, message('second-answer', 5)];
  const timeline = buildConversationTimeline(messages, [notification('one', 1), notification('two', 4)]);
  const running = collapseCompletedActivity(timeline, true), done = collapseCompletedActivity(timeline, false);
  assert.equal(running.filter(entry => entry.kind === 'turn-activity').length, 1);
  assert.equal(done.filter(entry => entry.kind === 'turn-activity').length, 2);
  assert.equal(running[1].id, done[1].id);
  assert.deepEqual(collapseCompletedActivity(buildConversationTimeline(messages, []), false).map(entry => entry.kind), ['message', 'message', 'message', 'message']);
  assert.deepEqual(collapseCompletedActivity([], false), []);
});

test('restored interrupted activity folds even if a saved event still has a running status', () => {
  const timeline = buildConversationTimeline([], [notification('interrupted', 0, { status: 'running' })]);
  const folded = collapseCompletedActivity(timeline, false);
  assert.equal(folded.length, 1); assert.equal(folded[0].kind, 'turn-activity');
  assert.equal(collapseCompletedActivity(timeline, true)[0].kind, 'activity-group');
});

test('background tasks remain visible across follow-up messages until completion or an idle restore', () => {
  const messages = [{ ...message('request', 0), role: 'user' as const }, message('started', 3), { ...message('guidance', 4), role: 'user' as const }];
  const notifications = [notification('command', 1, { status: 'running', backgroundTask: { id: 'background-command' } }),
    notification('status', 2, { kind: 'status', status: 'running', backgroundTask: { id: 'background-status' } })];
  const timeline = buildConversationTimeline(messages, notifications);
  assert.deepEqual(collapseCompletedActivity(timeline, true), timeline);
  assert.equal(collapseCompletedActivity(timeline, false).filter(entry => entry.kind === 'turn-activity').length, 1);

  const completed = buildConversationTimeline(messages, notifications.map(item => ({ ...item, status: 'completed' as const })));
  assert.equal(collapseCompletedActivity(completed, true).filter(entry => entry.kind === 'turn-activity').length, 1);
  assert.deepEqual(timeline, buildConversationTimeline(messages, notifications));
});

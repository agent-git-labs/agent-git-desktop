import assert from 'node:assert/strict';
import test from 'node:test';
import { historyThroughStep } from '../src/main/step-history';
import type { CodexThreadHistory } from '../src/shared/types';

const at = (seconds: number) => new Date(seconds * 1000).toISOString();
const history = (): CodexThreadHistory => ({
  thread: { id: 'source', cwd: '/repo', title: 'Source', preview: '', source: 'local', createdAt: at(0), updatedAt: at(6) },
  messages: [
    { id: 'u1', role: 'user', text: 'First request', createdAt: at(1) },
    { id: 'a1', role: 'assistant', text: 'First answer', createdAt: at(2) },
    { id: 'u2', role: 'user', text: 'Later request', createdAt: at(4) },
    { id: 'a2', role: 'assistant', text: 'Later answer', createdAt: at(5) },
  ], notifications: [
    { id: 'n1', kind: 'tool', title: 'First operation', text: 'First result', status: 'completed', createdAt: at(2) },
    { id: 'n2', kind: 'tool', title: 'Later operation', text: 'Later result', status: 'completed', createdAt: at(5) },
  ],
});

test('explicit Step boundaries preserve only recorded messages and activities despite misleading timestamps', () => {
  const source = history();
  source.messages[2].createdAt = at(0);
  source.messages[0].snippets = [{ id: 's1', path: 'first.ts', side: 'file', startLine: 1, endLine: 1, startColumn: 1, endColumn: 3, text: 'ok', stepIds: [] }];
  const result = historyThroughStep(source, { createdAt: at(3), historyBoundary: { messageIds: ['u1', 'a1'], notificationIds: ['n1'] } });
  assert.deepEqual(result.messages.map(message => message.id), ['u1', 'a1']);
  assert.deepEqual(result.notifications.map(notification => notification.id), ['n1']);
  assert.deepEqual(result.messages[0].snippets, source.messages[0].snippets);
  assert.equal(source.messages.length, 4);
});

test('a boundary recorded during streaming excludes text appended after the Step', () => {
  const result = historyThroughStep(history(), { createdAt: at(3), historyBoundary: { messageIds: ['u1', 'a1'], notificationIds: [], messageTextLengths: { a1: 5 } } });
  assert.equal(result.messages[1].text, 'First');
});

test('an activity still running at the checkpoint does not acquire its later output or status', () => {
  const source = history(), pending = { ...source.notifications[0], status: 'running' as const, text: 'Partial output' };
  const result = historyThroughStep(source, { createdAt: at(3), historyBoundary: { messageIds: ['u1'], notificationIds: ['n1'], pendingNotifications: [pending] } });
  assert.deepEqual(result.notifications, [pending]);
  assert.equal(source.notifications[0].status, 'completed');
});

test('legacy Step timestamps exclude later conversation and notification entries', () => {
  const result = historyThroughStep(history(), { createdAt: at(3) });
  assert.deepEqual(result.messages.map(message => message.id), ['u1', 'a1']);
  assert.deepEqual(result.notifications.map(notification => notification.id), ['n1']);
});

test('legacy agent Steps use unique request and answer context when native times are estimates', () => {
  const source = history();
  source.messages.forEach(message => { message.createdAt = at(0); message.createdAtEstimated = true; });
  source.notifications.forEach(notification => { notification.createdAt = at(0); notification.createdAtEstimated = true; });
  const result = historyThroughStep(source, { createdAt: at(3), turnContext: { userRequest: 'First request', finalAnswer: 'First answer' } });
  assert.deepEqual(result.messages.map(message => message.id), ['u1', 'a1']);
  assert.deepEqual(result.notifications, []);
  assert.throws(() => historyThroughStep(source, { createdAt: at(3) }), /reliable conversation checkpoint/);
});

test('missing boundary IDs and ambiguous older turn context cannot silently copy later history', () => {
  assert.throws(() => historyThroughStep(history(), { createdAt: at(3), historyBoundary: { messageIds: ['missing'], notificationIds: [] } }), /reliable conversation checkpoint/);
  const source = history();
  source.messages[2].text = source.messages[0].text; source.messages[3].text = source.messages[1].text;
  assert.throws(() => historyThroughStep(source, { createdAt: at(3), turnContext: { userRequest: 'First request', finalAnswer: 'First answer' } }), /reliable conversation checkpoint/);
});

test('recorded empty history stays empty even when the Step timestamp would include later turns', () => {
  const result = historyThroughStep(history(), { createdAt: at(99), historyBoundary: { messageIds: [], notificationIds: [] } });
  assert.deepEqual(result.messages, []); assert.deepEqual(result.notifications, []);
});

test('streaming boundaries can retain an empty assistant message and use the final duplicate only as a text source', () => {
  const source = history();
  source.messages.push({ ...source.messages[1], text: 'First answer with later streamed text' });
  const result = historyThroughStep(source, { createdAt: at(3), historyBoundary: { messageIds: ['u1', 'a1'], notificationIds: [], messageTextLengths: { a1: 0 } } });
  assert.deepEqual(result.messages.map(message => [message.id, message.text]), [['u1', 'First request'], ['a1', '']]);
  assert.equal(source.messages.at(-1)?.text, 'First answer with later streamed text');
});

test('missing recorded activities reject the rewind instead of silently changing its boundary', () => {
  assert.throws(() => historyThroughStep(history(), { createdAt: at(3), historyBoundary: { messageIds: ['u1', 'a1'], notificationIds: ['missing-tool'] } }), /reliable conversation checkpoint/);
});

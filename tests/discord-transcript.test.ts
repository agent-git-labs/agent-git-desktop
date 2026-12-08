import assert from 'node:assert/strict';
import test from 'node:test';
import { discordActivityEntry, discordToolEntry, discordTranscript } from '../src/main/discord-transcript';
import type { AgentNotification, ChatMessage } from '../src/shared/types';

const at = (second: number) => new Date(Date.UTC(2026, 11, 6, 12, 0, second)).toISOString();
test('exports the latest ten chat messages with their tool calls, without hidden reasoning', () => {
  const messages: ChatMessage[] = Array.from({ length: 13 }, (_, index) => ({ id: String(index), role: index % 2 ? 'assistant' : 'user', text: `Message ${index}`, createdAt: at(index * 2) }));
  const notifications: AgentNotification[] = [
    { id: 'older', kind: 'command', title: 'Old command', text: 'old', status: 'completed', createdAt: at(1) },
    { id: 'related', kind: 'command', title: 'Run tests', command: 'npm test', text: 'Passed', exitCode: 0, status: 'completed', createdAt: at(5) },
    { id: 'thoughts', kind: 'reasoning', title: 'Thinking', text: 'Hidden reasoning', status: 'completed', createdAt: at(7) },
  ];
  const entries = discordTranscript(messages, notifications, 10);
  assert.equal(entries.filter(entry => entry.role !== 'tool').length, 10);
  assert.deepEqual(entries.filter(entry => entry.role === 'tool').map(entry => entry.id), ['tool:related']);
  assert.match(entries[0].text, /npm test[\s\S]*Passed[\s\S]*Exit code: 0/);
  assert.equal(entries.some(entry => entry.text.includes('Hidden reasoning')), false);
});

test('tool entries preserve inputs and file changes but do not include attachment data', () => {
  const entry = discordToolEntry({ id: 'patch', kind: 'tool', title: 'Apply patch', input: 'Update the handler', text: 'Done', status: 'completed', createdAt: at(1), changes: [{ path: 'app.ts', diff: '+ fixed', additions: 1, deletions: 0 }] });
  assert.match(entry!.text, /Update the handler[\s\S]*app.ts\n\+ fixed/);
  assert.equal(entry!.style, 'tool');
  assert.equal(entry!.status, 'completed');
  assert.deepEqual(discordTranscript([], []), []);
});

test('progress, replies, failed tools and request lifecycles retain distinct public styles', () => {
  const entries = discordTranscript([
    { id: 'u', role: 'user', text: 'Run the tests', createdAt: at(0) },
    { id: 'p', role: 'assistant', phase: 'commentary', text: 'Running tests', createdAt: at(1) },
    { id: 'a', role: 'assistant', phase: 'final_answer', text: 'Tests failed', createdAt: at(5) },
  ], [
    { id: 'failed', kind: 'command', title: 'npm test', text: 'Assertion failed', status: 'failed', exitCode: 1, createdAt: at(2) },
    { id: 'approve', kind: 'status', title: 'Run command', text: 'npm test', status: 'running', request: { kind: 'approval', state: 'pending' }, createdAt: at(3) },
    { id: 'question', kind: 'status', title: 'Choose scope', text: 'Current project', status: 'completed', request: { kind: 'question', state: 'resolved' }, createdAt: at(4) },
  ]);
  assert.deepEqual(entries.map(entry => entry.style), ['user', 'progress', 'error', 'approval', 'question', 'reply']);
  assert.equal(entries[3].status, 'pending');
  assert.equal(entries[4].status, 'resolved');
  assert.equal(discordActivityEntry({ id: 'private', kind: 'reasoning', title: 'Hidden', text: 'Never export', status: 'completed', createdAt: at(1) }), undefined);
});

test('public approvals retain their request ID before the first chat message without making questions actionable', () => {
  const entries = discordTranscript([], [
    { id: 'request:settings-1', kind: 'status', title: 'Change theme', text: 'Use the dark theme', status: 'running', request: { kind: 'approval', state: 'pending' }, createdAt: at(1) },
    { id: 'request:question-1', kind: 'status', title: 'Choose scope', text: 'Current project', status: 'running', request: { kind: 'question', state: 'pending' }, createdAt: at(2) },
  ]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].requestId, 'settings-1');
  assert.equal(entries[1].requestId, undefined);
  assert.equal(entries[0].id, 'request:request:settings-1');
});

test('Discord inputs are not echoed back while replies and associated tools still upload', () => {
  const entries = discordTranscript([
    { id: 'remote-1', role: 'user', text: '[Discord · Alice]\nRun tests', createdAt: at(0), source: { provider: 'discord', id: 'remote-1', channelId: '123', sender: 'Alice' } },
    { id: 'reply-1', role: 'assistant', text: 'Tests passed', createdAt: at(2) },
  ], [{ id: 'cmd-1', kind: 'command', title: 'npm test', text: 'Passed', status: 'completed', createdAt: at(1) }]);
  assert.deepEqual(entries.map(entry => entry.id), ['tool:cmd-1', 'reply-1']);
});

test('MCP connection startup does not flood Discord as tool calls while failures remain visible', () => {
  const notification: AgentNotification = { id: 'turn:mcp-discord', kind: 'tool', title: 'discord', text: 'ready', status: 'completed', createdAt: at(1) };
  assert.equal(discordActivityEntry(notification), undefined, 'Older saved startup notices are filtered too.');
  assert.equal(discordActivityEntry({ ...notification, id: 'new-status', serviceStatus: true }), undefined);
  const failure = discordActivityEntry({ ...notification, status: 'failed', text: 'Authentication expired.' });
  assert.equal(failure?.style, 'error');
  assert.equal(failure?.role, 'status');
  assert.equal(discordToolEntry({ ...notification, id: 'thread:session:item:actual-tool', input: '{}' })?.role, 'tool');
});

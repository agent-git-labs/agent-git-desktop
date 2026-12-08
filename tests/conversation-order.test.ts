import assert from 'node:assert/strict';
import test from 'node:test';
import type { ConversationRuntimeStatus } from '../src/shared/types';
import { needsUserInput, sortConversationRows } from '../src/shared/conversation-order';

interface Row { id: string; updatedAt?: string; cwd: string }

const idleState = { phase: 'idle' as const, canSteer: true, queue: [] };
const runningState = { phase: 'running' as const, canSteer: true, queue: [] };

// Build a runtime with an outstanding human approval (needs user input) or an
// auto-reviewing approval (agent work, does not need user input).
function runtime(cwd: string, kind: 'approval' | 'question' | 'reviewing' | 'none', phase: 'idle' | 'running' = 'idle'): ConversationRuntimeStatus {
  const base = { conversationId: cwd, workspacePath: cwd, state: phase === 'running' ? runningState : idleState };
  if (kind === 'none') return { ...base, approval: null };
  if (kind === 'reviewing') return { ...base, approval: { id: 'a', title: '', detail: '', choices: [], kind: 'approval', reviewing: true } };
  return { ...base, approval: { id: 'a', title: '', detail: '', choices: [], kind, reviewing: false } };
}

function order(rows: Row[], runtimes: Record<string, ConversationRuntimeStatus>): string[] {
  return sortConversationRows(rows, row => runtimes[row.cwd], row => row.updatedAt).map(row => row.id);
}

test('needsUserInput only flags outstanding human approvals, not auto-review', () => {
  assert.equal(needsUserInput(runtime('a', 'approval')), true);
  assert.equal(needsUserInput(runtime('a', 'question')), true);
  assert.equal(needsUserInput(runtime('a', 'reviewing')), false);
  assert.equal(needsUserInput(runtime('a', 'none')), false);
  assert.equal(needsUserInput(runtime('a', 'none', 'running')), false);
  assert.equal(needsUserInput(undefined), false);
});

test('rows awaiting user input come first, rest sorted by updatedAt descending', () => {
  const rows: Row[] = [
    { id: 'old-idle', updatedAt: '2026-01-01T00:00:00Z', cwd: 'a' },
    { id: 'waiting-old', updatedAt: '2026-01-02T00:00:00Z', cwd: 'b' },
    { id: 'new-idle', updatedAt: '2026-06-01T00:00:00Z', cwd: 'c' },
    { id: 'waiting-new', updatedAt: '2026-05-01T00:00:00Z', cwd: 'd' },
  ];
  const runtimes = {
    a: runtime('a', 'none'),
    b: runtime('b', 'approval'),
    c: runtime('c', 'none', 'running'),
    d: runtime('d', 'question'),
  };
  // Waiting group first (newest waiting first), then the rest newest first.
  assert.deepEqual(order(rows, runtimes), ['waiting-new', 'waiting-old', 'new-idle', 'old-idle']);
});

test('auto-reviewing approval stays in the time-ordered group, not pinned to top', () => {
  const rows: Row[] = [
    { id: 'reviewing-old', updatedAt: '2026-01-01T00:00:00Z', cwd: 'a' },
    { id: 'idle-new', updatedAt: '2026-06-01T00:00:00Z', cwd: 'b' },
  ];
  const runtimes = { a: runtime('a', 'reviewing'), b: runtime('b', 'none') };
  assert.deepEqual(order(rows, runtimes), ['idle-new', 'reviewing-old']);
});

test('resolving an approval returns a conversation to plain time ordering', () => {
  const rows: Row[] = [
    { id: 'was-waiting', updatedAt: '2026-01-01T00:00:00Z', cwd: 'a' },
    { id: 'newer', updatedAt: '2026-06-01T00:00:00Z', cwd: 'b' },
  ];
  const waiting = { a: runtime('a', 'approval'), b: runtime('b', 'none') };
  assert.deepEqual(order(rows, waiting), ['was-waiting', 'newer']);
  // Same rows, approval resolved: the old conversation drops below the newer one.
  const resolved = { a: runtime('a', 'none'), b: runtime('b', 'none') };
  assert.deepEqual(order(rows, resolved), ['newer', 'was-waiting']);
});

test('missing and invalid updatedAt sort last within their group, order stable', () => {
  const rows: Row[] = [
    { id: 'no-time', cwd: 'a' },
    { id: 'invalid', updatedAt: 'not-a-date', cwd: 'b' },
    { id: 'dated', updatedAt: '2026-03-01T00:00:00Z', cwd: 'c' },
  ];
  const runtimes = { a: runtime('a', 'none'), b: runtime('b', 'none'), c: runtime('c', 'none') };
  // Dated first; the two invalid-time rows keep their incoming order.
  assert.deepEqual(order(rows, runtimes), ['dated', 'no-time', 'invalid']);
});

test('equal timestamps keep incoming order (stable sort)', () => {
  const ts = '2026-04-01T00:00:00Z';
  const rows: Row[] = [
    { id: 'first', updatedAt: ts, cwd: 'a' },
    { id: 'second', updatedAt: ts, cwd: 'b' },
    { id: 'third', updatedAt: ts, cwd: 'c' },
  ];
  const runtimes = { a: runtime('a', 'none'), b: runtime('b', 'none'), c: runtime('c', 'none') };
  assert.deepEqual(order(rows, runtimes), ['first', 'second', 'third']);
});

test('does not mutate the input array', () => {
  const rows: Row[] = [
    { id: 'idle', updatedAt: '2026-01-01T00:00:00Z', cwd: 'a' },
    { id: 'waiting', updatedAt: '2026-02-01T00:00:00Z', cwd: 'b' },
  ];
  const runtimes: Record<string, ConversationRuntimeStatus> = { a: runtime('a', 'none'), b: runtime('b', 'approval') };
  const snapshot = rows.map(row => row.id);
  const sorted = sortConversationRows(rows, row => runtimes[row.cwd], row => row.updatedAt);
  assert.deepEqual(rows.map(row => row.id), snapshot);
  assert.notEqual(sorted, rows);
});

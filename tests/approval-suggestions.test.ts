import assert from 'node:assert/strict';
import test from 'node:test';
import { AiQueue } from '../src/main/ai-queue';
import { ApprovalSuggestions } from '../src/main/approval-suggestions';
import type { ConversationRuntime } from '../src/main/conversation-runtime';
import type { ApprovalSuggestion } from '../src/shared/approval-types';
import type { AgentEvent, AgentState, ApprovalRequest } from '../src/shared/types';

const advice: ApprovalSuggestion = { category: 'Read', risk: 'low', decision: 'allow', match: 'exact', scope: 'conversation', reason: 'Inspect the requested file.' };
function gate() {
  let release!: () => void;
  return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
}
function fixture() {
  const context = { repositoryPath: '/repo', workspacePath: '/repo/worktree', conversationId: 'conversation-1', directory: '/data/conversation-1', harness: 'codex' as const };
  const request: ApprovalRequest = { id: 'approval-1', kind: 'approval', title: 'Read source', detail: 'cat src/main.ts', choices: ['accept', 'decline'], target: { kind: 'command', command: 'cat src/main.ts' } };
  const state: AgentState = { phase: 'running', canSteer: true, queue: [] };
  const owner = { conversations: { context: () => context }, agentSession: { state }, busy: true, deleting: false, harnessSwitching: false, stopRequested: false, providerApproval: request, userQuestions: { has: () => false } } as unknown as ConversationRuntime;
  const queue = new AiQueue();
  let live = true, closing = false;
  const suggestions = new ApprovalSuggestions({ queue, contains: candidate => live && candidate === owner, closing: () => closing });
  const event = (event: AgentEvent) => suggestions.observe({ ...event, workspacePath: context.workspacePath, conversationId: context.conversationId });
  return { context, request, state, owner, queue, suggestions, event, retire: () => { live = false; }, close: () => { closing = true; } };
}

test('approval advice may run during its busy main turn without answering the request', async () => {
  const f = fixture();
  const result = await f.suggestions.run(f.owner, f.request.id, async (request, context) => {
    assert.notEqual(request, f.request);
    assert.deepEqual(request, f.request);
    assert.deepEqual(context, f.context);
    assert.equal(f.queue.hasOwner(f.context.workspacePath), true);
    return advice;
  });
  assert.deepEqual(result, advice);
  assert.equal(f.owner.providerApproval, f.request);
  assert.equal(f.owner.busy, true);
  assert.equal(f.queue.pending, false);
});

test('advice rejects unrelated workspace work, deletion, switching, stale requests and shutdown', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.state.phase = 'idle'; },
    (f: ReturnType<typeof fixture>) => { f.owner.deleting = true; },
    (f: ReturnType<typeof fixture>) => { f.owner.harnessSwitching = true; },
    (f: ReturnType<typeof fixture>) => { f.owner.stopRequested = true; },
    (f: ReturnType<typeof fixture>) => { f.owner.providerApproval = null; },
    (f: ReturnType<typeof fixture>) => { f.retire(); },
    (f: ReturnType<typeof fixture>) => { f.close(); },
  ]) {
    const f = fixture(); change(f);
    let called = false;
    assert.throws(() => f.suggestions.run(f.owner, f.request.id, async () => { called = true; return advice; }));
    assert.equal(called, false); assert.equal(f.queue.pending, false);
  }
});

test('queued advice rechecks ownership and approval identity before starting a provider', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.owner.providerApproval = { ...f.request, id: 'replacement' }; },
    (f: ReturnType<typeof fixture>) => { f.context.workspacePath = '/moved'; },
    (f: ReturnType<typeof fixture>) => { f.retire(); },
    (f: ReturnType<typeof fixture>) => { f.owner.busy = true; f.state.phase = 'idle'; },
  ]) {
    const f = fixture(), hold = gate();
    const blocker = f.queue.run('other-owner', async () => hold.promise, '/other');
    let called = false;
    const pending = f.suggestions.run(f.owner, f.request.id, async () => { called = true; return advice; });
    const rejected = assert.rejects(pending);
    change(f); hold.release(); await blocker; await rejected;
    assert.equal(called, false); assert.equal(f.queue.pending, false);
  }
});

test('approval resolution cancels advice, retains its owner until cleanup and discards a late result', async () => {
  const f = fixture(), started = gate(), cleanup = gate(), aborted = gate();
  const pending = f.suggestions.run(f.owner, f.request.id, async (_request, _context, signal) => {
    signal.addEventListener('abort', aborted.release, { once: true }); started.release();
    await cleanup.promise; return advice;
  });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await started.promise;
  f.event({ type: 'approval-resolved', id: f.request.id }); await aborted.promise;
  assert.equal(f.queue.hasOwner(f.context.workspacePath), true);
  cleanup.release(); await rejected;
  assert.equal(f.queue.hasOwner(f.context.workspacePath), false);
});

test('other conversations cannot cancel advice; stopping, replacement and removal cancel the owner', async () => {
  for (const cancel of [
    (f: ReturnType<typeof fixture>) => f.event({ type: 'state', state: { ...f.state, phase: 'stopping' } }),
    (f: ReturnType<typeof fixture>) => f.event({ type: 'approval', request: { ...f.request, id: 'next' } }),
    (f: ReturnType<typeof fixture>) => f.event({ type: 'finished', outcome: 'completed' }),
    (f: ReturnType<typeof fixture>) => f.suggestions.remove(f.owner),
  ]) {
    const f = fixture(), started = gate(), cleanup = gate(); let signal!: AbortSignal;
    const pending = f.suggestions.run(f.owner, f.request.id, async (_request, _context, abort) => { signal = abort; started.release(); await cleanup.promise; return advice; });
    const rejected = assert.rejects(pending, { name: 'AbortError' }); await started.promise;
    f.suggestions.observe({ type: 'approval-resolved', id: f.request.id, workspacePath: '/other', conversationId: 'other' });
    assert.equal(signal.aborted, false);
    cancel(f); assert.equal(signal.aborted, true); cleanup.release(); await rejected;
  }
});

test('late advice is rejected when a request resolves without a lifecycle notification', async () => {
  const f = fixture(), started = gate(), hold = gate();
  const pending = f.suggestions.run(f.owner, f.request.id, async () => { started.release(); await hold.promise; return advice; });
  const rejected = assert.rejects(pending, /no longer pending/); await started.promise;
  f.owner.providerApproval = null; hold.release(); await rejected;
  assert.equal(f.queue.pending, false);
});

test('external approval advice can run while idle and advice errors release the queue', async () => {
  const f = fixture(); f.owner.busy = false; f.state.phase = 'idle';
  await assert.rejects(f.suggestions.run(f.owner, f.request.id, async () => { throw new Error('Provider unavailable'); }), /Provider unavailable/);
  assert.deepEqual(await f.suggestions.run(f.owner, f.request.id, async () => advice), advice);
  assert.equal(f.queue.pending, false);
});

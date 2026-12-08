import assert from 'node:assert/strict';
import test from 'node:test';
import { AiQueue } from '../src/main/ai-queue';
import type { ConversationRuntime } from '../src/main/conversation-runtime';
import { runTemporaryAi, type TemporaryAiScope } from '../src/main/temporary-ai';
import type { AgentState } from '../src/shared/types';

function gate() {
  let release!: () => void;
  return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
}
function fixture(phase: AgentState['phase'], busy: boolean) {
  const state: AgentState = { phase, canSteer: phase === 'running', queue: [] };
  const owner = { view: { workspacePath: '/repo/worktree' }, agentSession: { state }, busy } as unknown as ConversationRuntime;
  const queue = new AiQueue();
  let live = true, closing = false;
  const scope: TemporaryAiScope = {
    queue, closing: () => closing, current: () => owner,
    contains: candidate => live && candidate === owner, get: path => path === '/repo/worktree' && live ? owner : undefined,
  };
  return { state, owner, queue, scope, retire: () => { live = false; }, close: () => { closing = true; } };
}

test('a step summary may run while the main turn holds busy', async () => {
  for (const phase of ['starting', 'running', 'saving', 'stopping'] as const) {
    const f = fixture(phase, true);
    const result = await runTemporaryAi(f.scope, 'ai-1', async signal => {
      assert.equal(signal.aborted, false);
      assert.equal(f.queue.hasOwner('/repo/worktree'), true);
      return 'summary';
    });
    assert.equal(result, 'summary', phase);
    assert.equal(f.queue.pending, false);
  }
});

test('a sidecar request is rejected while a mutation, storage move or harness switch holds the runtime', async () => {
  const f = fixture('idle', true);
  let called = false;
  await assert.rejects(runTemporaryAi(f.scope, 'ai-1', async () => { called = true; return 'summary'; }), /agent is working/i);
  assert.equal(called, false); assert.equal(f.queue.pending, false);
});

test('a sidecar request is rejected during shutdown or for a retired runtime', async () => {
  for (const change of [(f: ReturnType<typeof fixture>) => f.close(), (f: ReturnType<typeof fixture>) => f.retire()]) {
    const f = fixture('running', true); change(f);
    let called = false;
    await assert.rejects(runTemporaryAi(f.scope, 'ai-1', async () => { called = true; return 'summary'; }));
    assert.equal(called, false); assert.equal(f.queue.pending, false);
  }
});

test('a request queued during a turn rechecks and refuses to cross a storage move that started meanwhile', async () => {
  const f = fixture('running', true), hold = gate();
  const blocker = f.queue.run('earlier', async () => hold.promise, '/repo/worktree');
  let called = false;
  const pending = runTemporaryAi(f.scope, 'ai-1', async () => { called = true; return 'summary'; });
  const rejected = assert.rejects(pending, /agent is working/i);
  // The turn finished and a migration now owns the runtime through mutate().
  f.state.phase = 'idle';
  hold.release(); await blocker; await rejected;
  assert.equal(called, false); assert.equal(f.queue.pending, false);
});

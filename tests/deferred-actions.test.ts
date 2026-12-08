import assert from 'node:assert/strict';
import test from 'node:test';
import { DeferredActions } from '../src/main/deferred-actions';

test('large operation results remain inspectable without exhausting the aggregate MCP response', async () => {
  const actions = new DeferredActions();
  actions.enqueue('large', async () => ({ files: 'x'.repeat(100_000) }));
  actions.enqueue('error', async () => { throw new Error('x'.repeat(10_000)); });
  await actions.drain(() => true);
  const entries = actions.list();
  assert.equal(entries[0].status, 'completed');
  assert.equal((entries[0].result as { truncated: boolean }).truncated, true);
  assert.equal(entries[1].error?.length, 2000);
  assert.ok(JSON.stringify(entries).length < 3000);
});

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('desktop operations remain queued until idle and run once in enqueue order', async () => {
  const actions = new DeferredActions(), calls: string[] = [];
  const first = actions.enqueue('branch_create', async () => { calls.push('branch'); return { branch: 'feature' }; });
  const second = actions.enqueue('conversation_new', async () => { calls.push('conversation'); return { id: 'thread' }; });
  assert.notEqual(first.id, second.id);
  assert.ok(Number.isFinite(Date.parse(first.createdAt)));
  await actions.drain(() => false);
  assert.deepEqual(calls, []);
  assert.deepEqual(actions.list().map(entry => entry.status), ['queued', 'queued']);
  await actions.drain(() => true);
  await actions.drain(() => true);
  assert.deepEqual(calls, ['branch', 'conversation']);
  assert.deepEqual(actions.list().map(({ status, result }) => ({ status, result })), [
    { status: 'completed', result: { branch: 'feature' } },
    { status: 'completed', result: { id: 'thread' } },
  ]);
});

test('busy state is checked between mutations and the remaining operation resumes later', async () => {
  const actions = new DeferredActions(), pending = gate<void>(), started = gate<void>();
  let idle = true, secondCalls = 0;
  actions.enqueue('first', async () => { started.resolve(); await pending.promise; });
  actions.enqueue('second', async () => { secondCalls++; });
  const drain = actions.drain(() => idle);
  await started.promise;
  assert.deepEqual(actions.list().map(entry => entry.status), ['running', 'queued']);
  idle = false; pending.resolve(); await drain;
  assert.deepEqual(actions.list().map(entry => entry.status), ['completed', 'queued']);
  assert.equal(secondCalls, 0);
  idle = true; await actions.drain(() => idle);
  assert.equal(secondCalls, 1);
});

test('failed mutations retain their errors and do not block subsequent operations', async () => {
  const actions = new DeferredActions();
  actions.enqueue('failed-error', async () => { throw new Error('The workspace changed.'); });
  actions.enqueue('failed-value', async () => { throw 'Cancelled externally.'; });
  actions.enqueue('success', async () => ({ recorded: true }));
  await actions.drain(() => true);
  assert.deepEqual(actions.list().map(({ status, error, result }) => ({ status, error, result })), [
    { status: 'failed', error: 'The workspace changed.', result: undefined },
    { status: 'failed', error: 'Cancelled externally.', result: undefined },
    { status: 'completed', error: undefined, result: { recorded: true } },
  ]);
});

test('only pending mutations can be cancelled and cancelled work never starts', async () => {
  const actions = new DeferredActions(), pending = gate<void>(), started = gate<void>();
  let cancelledCalls = 0;
  const running = actions.enqueue('running', async () => { started.resolve(); await pending.promise; });
  const cancelled = actions.enqueue('cancelled', async () => { cancelledCalls++; });
  const cancelledState = actions.cancel(cancelled.id);
  assert.equal(cancelledState.status, 'cancelled');
  cancelledState.status = 'queued';
  assert.equal(actions.list()[1].status, 'cancelled');
  assert.throws(() => actions.cancel(cancelled.id), /Only queued/);
  assert.throws(() => actions.cancel('missing'), /Only queued/);
  const drain = actions.drain(() => true); await started.promise;
  assert.throws(() => actions.cancel(running.id), /Only queued/);
  pending.resolve(); await drain;
  assert.throws(() => actions.cancel(running.id), /Only queued/);
  assert.equal(cancelledCalls, 0);
});

test('concurrent drain calls never overlap work or run a queued action twice', async () => {
  const actions = new DeferredActions(), pending = gate<void>(), started = gate<void>();
  const calls: string[] = [];
  let active = 0, maximum = 0;
  actions.enqueue('first', async () => {
    maximum = Math.max(maximum, ++active); calls.push('first'); started.resolve();
    await pending.promise; active--;
  });
  actions.enqueue('second', async () => { maximum = Math.max(maximum, ++active); calls.push('second'); active--; });
  const firstDrain = actions.drain(() => true); await started.promise;
  await Promise.all([actions.drain(() => true), actions.drain(() => true)]);
  actions.enqueue('third', async () => { maximum = Math.max(maximum, ++active); calls.push('third'); active--; });
  assert.deepEqual(calls, ['first']);
  pending.resolve(); await firstDrain;
  assert.deepEqual(calls, ['first', 'second', 'third']);
  assert.equal(maximum, 1);
  assert.equal(actions.list().every(entry => entry.status === 'completed'), true);
});

test('a failed idle check releases the drain lock without losing pending work', async () => {
  const actions = new DeferredActions();
  let calls = 0;
  actions.enqueue('mutation', async () => { calls++; });
  await assert.rejects(actions.drain(() => { throw new Error('State unavailable.'); }), /State unavailable/);
  assert.equal(actions.list()[0].status, 'queued');
  await actions.drain(() => true);
  assert.equal(calls, 1);
});

test('pending queue capacity is bounded and cancellation releases capacity', async () => {
  const actions = new DeferredActions();
  const entries = Array.from({ length: 32 }, (_, index) => actions.enqueue(`operation-${index}`, async () => index));
  assert.throws(() => actions.enqueue('overflow', async () => undefined), /Too many pending/);
  assert.equal(actions.list().length, 32);
  actions.cancel(entries[0].id);
  const replacement = actions.enqueue('replacement', async () => 'replacement');
  await actions.drain(() => true);
  assert.equal(actions.list().find(entry => entry.id === replacement.id)?.result, 'replacement');
  assert.equal(actions.list().filter(entry => entry.status === 'completed').length, 32);
});

test('history retention evicts old terminal results while preserving a queued action', async () => {
  const actions = new DeferredActions();
  const pending = actions.enqueue('pending', async () => ({ kept: true }));
  const removed = actions.enqueue('old-result', async () => undefined); actions.cancel(removed.id);
  for (let index = 0; index < 140; index++) {
    const entry = actions.enqueue(`cancelled-${index}`, async () => undefined);
    actions.cancel(entry.id);
  }
  assert.equal(actions.list().length, 128);
  assert.equal(actions.list()[0].id, pending.id);
  assert.equal(actions.list().some(entry => entry.id === removed.id), false);
  await actions.drain(() => true);
  assert.deepEqual(actions.list()[0].result, { kept: true });
});

test('history retention preserves an active operation when the queue changes during execution', async () => {
  const actions = new DeferredActions(), pending = gate<void>(), started = gate<void>();
  const running = actions.enqueue('running', async () => { started.resolve(); await pending.promise; return 'done'; });
  const drain = actions.drain(() => true); await started.promise;
  for (let index = 0; index < 140; index++) {
    const entry = actions.enqueue(`cancelled-${index}`, async () => undefined);
    actions.cancel(entry.id);
  }
  assert.equal(actions.list().length, 128);
  assert.equal(actions.list()[0].id, running.id);
  assert.equal(actions.list()[0].status, 'running');
  pending.resolve(); await drain;
  assert.equal(actions.list()[0].status, 'completed');
  assert.equal(actions.list()[0].result, 'done');
});

test('enqueue and list return detached snapshots of status and nested results', async () => {
  const actions = new DeferredActions();
  const queued = actions.enqueue('snapshot', async () => ({ files: ['source.ts'] }));
  queued.name = 'changed'; queued.status = 'cancelled';
  assert.equal(actions.list()[0].name, 'snapshot');
  assert.equal(actions.list()[0].status, 'queued');
  await actions.drain(() => true);
  const snapshot = actions.list();
  (snapshot[0].result as { files: string[] }).files.push('injected.ts');
  snapshot[0].status = 'failed'; snapshot.push(queued);
  assert.equal(actions.list().length, 1);
  assert.equal(actions.list()[0].status, 'completed');
  assert.deepEqual(actions.list()[0].result, { files: ['source.ts'] });
});

test('closing a conversation cancels pending mutations before a scheduled drain can start them', async () => {
  const actions = new DeferredActions();
  let calls = 0;
  actions.enqueue('mutation', async () => { calls++; });
  actions.close();
  await actions.drain(() => true);
  assert.equal(calls, 0);
  assert.equal(actions.list()[0].status, 'cancelled');
  assert.throws(() => actions.enqueue('late mutation', async () => {}), /closed/);
});

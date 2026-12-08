import assert from 'node:assert/strict';
import test from 'node:test';
import { AiQueue } from '../src/main/ai-queue';

function gate() {
  let release!: () => void;
  return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
}

test('AI requests wait in order and a failed action releases the next request', async () => {
  const queue = new AiQueue(), hold = gate(), order: string[] = [];
  const first = queue.run('first', async () => { order.push('first'); await hold.promise; throw new Error('Failed'); });
  const failed = assert.rejects(first, /Failed/);
  const second = queue.run('second', async () => { order.push('second'); return 'draft'; });
  await Promise.resolve();
  assert.deepEqual(order, ['first']);
  hold.release(); await failed;
  assert.equal(await second, 'draft');
  assert.deepEqual(order, ['first', 'second']);
  assert.equal(queue.pending, false);
});

test('cancelling a queued request does not cancel the active action', async () => {
  const queue = new AiQueue(), hold = gate(); let activeAborted = false, queuedRan = false;
  const first = queue.run('first', async signal => { await hold.promise; activeAborted = signal.aborted; return 1; });
  const second = queue.run('second', async () => { queuedRan = true; });
  const cancelled = assert.rejects(second, { name: 'AbortError' });
  queue.cancel('second'); hold.release();
  assert.equal(await first, 1); await cancelled;
  assert.equal(activeAborted, false); assert.equal(queuedRan, false);
});

test('active cancellation retains the slot until cleanup finishes and discards a late result', async () => {
  const queue = new AiQueue(), cleanup = gate(); let nextRan = false;
  const first = queue.run('first', async signal => { await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })); await cleanup.promise; return 'stale'; });
  const cancelled = assert.rejects(first, { name: 'AbortError' });
  const second = queue.run('second', async () => { nextRan = true; });
  await Promise.resolve(); queue.cancel('first'); await Promise.resolve();
  assert.equal(nextRan, false); assert.equal(queue.pending, true);
  cleanup.release(); await cancelled; await second;
  assert.equal(nextRan, true); assert.equal(queue.pending, false);
});

test('cancelling one conversation removes its queued work without stopping another conversation', async () => {
  const queue = new AiQueue(), hold = gate();
  let firstAborted = false, secondRan = false;
  const first = queue.run('first', async signal => { await hold.promise; firstAborted = signal.aborted; return 'first result'; }, '/first');
  const second = queue.run('second', async () => { secondRan = true; }, '/second');
  const cancelled = assert.rejects(second, { name: 'AbortError' });
  await Promise.resolve();
  queue.cancelOwner('/second');
  hold.release();
  assert.equal(await first, 'first result');
  await cancelled;
  assert.equal(firstAborted, false);
  assert.equal(secondRan, false);
});

test('closing cancels active and queued requests and waits for resource cleanup', async () => {
  const queue = new AiQueue(), cleanup = gate();
  let queuedRan = false, closed = false;
  const first = queue.run('first', async signal => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    await cleanup.promise;
  }, '/first');
  const second = queue.run('second', async () => { queuedRan = true; }, '/second');
  const rejected = Promise.all([assert.rejects(first, { name: 'AbortError' }), assert.rejects(second, { name: 'AbortError' })]);
  await Promise.resolve();
  const closing = queue.close().then(() => { closed = true; });
  await assert.rejects(queue.run('third', async () => {}), /closed/);
  assert.equal(closed, false);
  cleanup.release();
  await Promise.all([closing, rejected]);
  assert.equal(queuedRan, false);
  assert.equal(queue.pending, false);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentSession } from '../src/main/agent-session';
import type { AgentRequest, AgentState } from '../src/shared/types';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const input = (prompt: string): AgentRequest => ({ prompt, harness: 'codex', model: 'test-model', effort: 'high' });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
test('the scheduler skips editing entries and saved edits keep their place among remaining messages', async () => {
  const { session, runs } = fixture();
  session.start(input('Active'));
  for (const prompt of ['Editing A', 'Next B', 'Editing C', 'Last D']) session.enqueue(input(prompt));
  const [a, b, c, d] = session.state.queue.map(entry => entry.id);
  const original = session.hold(a, true);
  session.hold(c, true);
  original.request.prompt = 'Changed outside the session';
  session.setTurn(null);
  assert.equal(runs.length, 1, 'Queued work waits until the current Step has saved.');
  runs[0].completion.resolve('completed'); await tick();
  assert.equal(runs[1].input.prompt, 'Next B');
  assert.deepEqual(session.state.queue.map(entry => entry.id), [a, c, d]);
  assert.equal(session.state.queue[0].request.prompt, 'Editing A');
  session.saveEdit(c, { prompt: 'Saved C' });
  assert.deepEqual(session.state.queue.map(entry => entry.id), [a, c, d]);
  assert.equal(session.state.queue[1].editing, false);
  runs[1].completion.resolve('completed'); await tick();
  assert.equal(runs[2].input.prompt, 'Saved C');
  session.saveEdit(a, { prompt: 'Saved A' });
  assert.deepEqual(session.state.queue.map(entry => entry.id), [a, d]);
  assert.equal(session.state.queue[0].createdAt, original.createdAt);
  assert.ok(!session.state.queue.some(entry => entry.id === b));
  runs[2].completion.resolve('completed'); await tick();
  assert.equal(runs[3].input.prompt, 'Saved A');
  runs[3].completion.resolve('completed'); await tick();
  assert.equal(runs[4].input.prompt, 'Last D');
  runs[4].completion.resolve('completed'); await tick();
  assert.equal(session.state.phase, 'idle');
});

test('saving an edit releases the complete content atomically after all remaining messages were held', async () => {
  const { session, runs, states } = fixture();
  session.start(input('Active'));
  const options = { model: 'original-model', effort: 'high', resolveStepId: 'step-1' };
  session.enqueue({ ...input('Original'), ...options });
  session.enqueue(input('Still editing'));
  const [id, held] = session.state.queue.map(entry => entry.id);
  session.hold(id, true); session.hold(held, true);
  runs[0].completion.resolve('completed'); await tick();
  assert.equal(session.state.phase, 'idle'); assert.equal(runs.length, 1);
  const attachments = [{ id: 'image', name: 'updated.png', path: '/conversation/updated.png', kind: 'image' as const, size: 20 }];
  const snippets = [{ id: 'review', path: 'queue.ts', side: 'file' as const, startLine: 1, startColumn: 1, endLine: 1, endColumn: 18, text: 'const queue = [];', question: 'Is the order preserved?', stepIds: [] }];
  const observedFrom = states.length;
  session.saveEdit(id, { prompt: '', attachments, snippets });
  assert.deepEqual(runs[1].input, { ...input(''), ...options, attachments, snippets });
  assert.ok(states.slice(observedFrom).every(state => !state.queue.some(entry => entry.id === id && !entry.editing && entry.request.prompt === 'Original')));
  attachments[0].name = 'Mutated'; snippets[0].question = 'Mutated';
  assert.equal(runs[1].input.attachments?.[0].name, 'updated.png');
  assert.equal(runs[1].input.snippets?.[0].question, 'Is the order preserved?');
  runs[1].completion.resolve('completed'); await tick();
  assert.equal(session.state.phase, 'idle');
  assert.deepEqual(session.state.queue.map(entry => entry.id), [held]);
  session.remove(held);
});

test('invalid or stale edit saves preserve the held content and never recreate a removed message', async () => {
  const { session, runs } = fixture();
  session.start(input('Active')); session.enqueue(input('Original'));
  const id = session.state.queue[0].id;
  assert.throws(() => session.saveEdit(id, { prompt: 'Not held' }));
  session.hold(id, true);
  assert.throws(() => session.saveEdit(id, { prompt: '' }));
  assert.throws(() => session.saveEdit(id, { prompt: 'x'.repeat(2_000_001) }));
  assert.equal(session.state.queue[0].request.prompt, 'Original');
  assert.equal(session.state.queue[0].editing, true);
  session.remove(id);
  assert.throws(() => session.saveEdit(id, { prompt: 'Stale text' }));
  assert.equal(session.state.queue.length, 0);
  runs[0].completion.resolve('completed'); await tick();
  assert.equal(runs.length, 1);
});

test('saving after a failed, interrupted, or stopped turn does not resume queued work', async () => {
  for (const outcome of ['failed', 'interrupted', 'stopped'] as const) {
    const { session, runs } = fixture();
    session.start(input('Active')); session.enqueue(input('Original')); session.enqueue(input('Next'));
    const id = session.state.queue[0].id;
    session.hold(id, true);
    if (outcome === 'stopped') await session.cancel();
    runs[0].completion.resolve(outcome === 'stopped' ? 'completed' : outcome); await tick();
    session.saveEdit(id, { prompt: 'Saved while paused' }); await tick();
    assert.equal(session.state.phase, 'idle'); assert.equal(runs.length, 1);
    assert.equal(session.state.queue[0].request.prompt, 'Saved while paused');
    await session.steer('', id);
    assert.equal(runs[1].input.prompt, 'Saved while paused');
    runs[1].completion.resolve('completed'); await tick();
    runs[2].completion.resolve('completed'); await tick();
  }
});

test('new messages bypass held edits while an ordinary idle queue still waits for an explicit send', async () => {
  const { session, runs } = fixture();
  session.start(input('Active')); session.enqueue(input('Editing'));
  const id = session.state.queue[0].id; session.hold(id, true);
  runs[0].completion.resolve('completed'); await tick();
  session.enqueue(input('New work'));
  assert.equal(runs[1].input.prompt, 'New work');
  assert.equal(session.state.queue[0].id, id);
  runs[1].completion.resolve('completed'); await tick();
  session.remove(id);
  session.enqueue(input('Explicitly queued while idle'));
  assert.equal(runs.length, 2); assert.equal(session.state.phase, 'idle');
});

test('completing one workspace does not authorize automatic execution in another workspace', async () => {
  const { session, runs } = fixture();
  const other = fixture();
  session.start(input('Active')); session.enqueue(input('Held in first'));
  session.hold(session.state.queue[0].id, true);
  runs[0].completion.resolve('completed'); await tick();
  other.session.enqueue(input('Other work'));
  const id = other.session.state.queue[0].id; other.session.hold(id, true); other.session.saveEdit(id, { prompt: 'Edited other work' });
  assert.equal(other.runs.length, 0); assert.equal(other.session.state.phase, 'idle');
  assert.equal(runs.length, 1); assert.equal(session.state.phase, 'idle');
});

test('editing a queued message holds it across turn completion and sends the saved text when released', async () => {
  const { session, runs } = fixture();
  session.start(input('First')); session.enqueue(input('Old queued text'));
  const id = session.state.queue[0].id; session.hold(id, true);
  runs[0].completion.resolve('completed'); await tick();
  assert.equal(session.state.phase, 'idle'); assert.equal(runs.length, 1);
  session.edit(id, 'Updated queued text'); session.hold(id, false); await tick();
  assert.equal(runs[1].input.prompt, 'Updated queued text');
  runs[1].completion.resolve('completed'); await tick();
});

test('queued code comments can keep an empty prompt while text-only requests cannot', async () => {
  const { session, runs } = fixture();
  const snippets = [{ id: 'review', path: 'queue.ts', side: 'file' as const, startLine: 1, startColumn: 1, endLine: 1, endColumn: 18, text: 'const queue = [];', question: 'Should this be bounded?', stepIds: [] }];
  session.enqueue({ ...input(''), snippets });
  const id = session.state.queue[0].id;
  session.hold(id, true); session.edit(id, ''); session.hold(id, false);
  await session.steer('', id);
  assert.deepEqual(runs[0].input.snippets, snippets);
  assert.equal(runs[0].input.prompt, '');
  runs[0].completion.resolve('completed'); await tick();
  session.enqueue(input('Text-only request'));
  assert.throws(() => session.edit(session.state.queue[0].id, ''));
});
function fixture() {
  const runs: { input: AgentRequest; completion: ReturnType<typeof deferred<'completed' | 'interrupted' | 'failed'>> }[] = [];
  const steers: { prompt: string; input: Pick<AgentRequest, 'prompt' | 'attachments' | 'snippets'>; completion: ReturnType<typeof deferred<void>> }[] = [];
  const states: AgentState[] = [];
  let cancelled = 0;
  const session = new AgentSession({
    run: async input => { const completion = deferred<'completed' | 'interrupted' | 'failed'>(); runs.push({ input, completion }); return completion.promise; },
    steer: async input => { const completion = deferred<void>(); steers.push({ prompt: input.prompt, input, completion }); await completion.promise; },
    cancel: async () => { cancelled++; },
    changed: state => states.push(state),
  });
  return { session, runs, steers, states, cancelled: () => cancelled };
}

test('queued prompts run in order only after the preceding turn has saved', async () => {
  const { session, runs, states } = fixture();
  session.start(input('first'));
  session.enqueue(input('second')); session.enqueue(input('third'));
  session.setTurn('turn-1'); session.setTurn(null);
  assert.equal(session.state.phase, 'saving');
  assert.equal(runs.length, 1);
  runs[0].completion.resolve('completed'); await tick();
  assert.equal(runs[1].input.prompt, 'second');
  assert.equal(runs[1].input.effort, 'high');
  assert.equal(session.state.queue[0].request.prompt, 'third');
  assert.ok(states.slice(0, -1).every(state => state.phase !== 'idle'));
  runs[1].completion.resolve('completed'); await tick();
  runs[2].completion.resolve('completed'); await tick();
  assert.equal(session.state.phase, 'idle');
});

test('steering removes a queued message only after acknowledgement and prevents duplicate sends', async () => {
  const { session, runs, steers } = fixture();
  session.start(input('first')); session.setTurn('turn-1'); session.enqueue(input('correction'));
  const id = session.state.queue[0].id;
  const sent = session.steer('', id); await tick();
  assert.equal(steers[0].prompt, 'correction');
  assert.equal(session.state.queue[0].sending, true);
  assert.equal(session.state.canSteer, false);
  assert.throws(() => session.remove(id));
  await assert.rejects(session.steer('', id));
  runs[0].completion.resolve('completed'); await tick();
  assert.equal(runs.length, 1);
  steers[0].completion.resolve(); await sent; await tick();
  assert.equal(session.state.queue.length, 0);
  assert.equal(session.state.phase, 'idle');
  assert.equal(runs.length, 1);
});

test('rejected steering retains the queued prompt and permits deletion', async () => {
  const { session, runs, steers } = fixture();
  session.start(input('first')); session.setTurn('turn-1'); session.enqueue(input('correction'));
  const id = session.state.queue[0].id;
  const sent = session.steer('', id); await tick();
  steers[0].completion.reject(new Error('The turn has already ended.'));
  await assert.rejects(sent, /already ended/);
  assert.equal(session.state.queue[0].request.prompt, 'correction');
  assert.equal(session.state.queue[0].sending, false);
  assert.equal(session.state.queue[0].deliveryUnconfirmed, true);
  session.remove(id);
  assert.equal(session.state.queue.length, 0);
  runs[0].completion.resolve('completed'); await tick();
});

for (const completionFirst of [false, true]) {
  test(`unconfirmed guidance is not sent again when the turn completes ${completionFirst ? 'before' : 'after'} its rejection`, async () => {
    const { session, runs, steers } = fixture();
    session.start(input('first')); session.setTurn('turn-1');
    session.enqueue(input('possibly delivered guidance')); session.enqueue(input('later task'));
    const [guidance, later] = session.state.queue;
    const sent = session.steer('', guidance.id); await tick();
    if (completionFirst) { runs[0].completion.resolve('completed'); await tick(); }
    const rejected = assert.rejects(sent, /acknowledgement timed out/);
    steers[0].completion.reject(new Error('The acknowledgement timed out.'));
    await rejected;
    if (!completionFirst) runs[0].completion.resolve('completed');
    await tick();
    assert.equal(runs.length, 1);
    assert.equal(session.state.phase, 'idle');
    assert.equal(session.state.canSteer, false);
    assert.deepEqual(session.state.queue.map(entry => entry.id), [guidance.id, later.id]);
    assert.equal(session.state.queue[0].deliveryUnconfirmed, true);
    assert.equal(session.state.queue[0].sending, false);

    // Editing or removing another item must not implicitly resend uncertain guidance.
    session.hold(guidance.id, true); session.edit(guidance.id, 'reviewed guidance'); session.hold(guidance.id, false);
    session.remove(later.id); await tick();
    assert.equal(runs.length, 1);
    await session.steer('', guidance.id);
    assert.equal(runs.length, 2);
    assert.equal(runs[1].input.prompt, 'reviewed guidance');
    assert.equal(session.state.queue.length, 0);
    runs[1].completion.resolve('completed'); await tick();
  });
}

test('an explicit successful steer retries uncertain guidance without sending it in a later turn', async () => {
  const { session, runs, steers } = fixture();
  session.start(input('first')); session.setTurn('turn-1'); session.enqueue(input('guidance'));
  const id = session.state.queue[0].id;
  const first = session.steer('', id); await tick();
  const rejected = assert.rejects(first, /Missing acknowledgement/);
  steers[0].completion.reject(new Error('Missing acknowledgement.'));
  await rejected;
  const retry = session.steer('', id); await tick();
  assert.equal(steers.length, 2);
  steers[1].completion.resolve(); await retry;
  assert.equal(session.state.queue.length, 0);
  runs[0].completion.resolve('completed'); await tick();
  assert.equal(runs.length, 1);
});

test('an uncertain queued entry remains a barrier after preceding queued work finishes', async () => {
  const { session, runs, steers } = fixture();
  session.start(input('first')); session.setTurn('turn-1');
  session.enqueue(input('ordinary queued work')); session.enqueue(input('uncertain guidance'));
  const id = session.state.queue[1].id;
  const sent = session.steer('', id); await tick();
  const rejected = assert.rejects(sent, /Missing acknowledgement/);
  steers[0].completion.reject(new Error('Missing acknowledgement.'));
  await rejected;
  runs[0].completion.resolve('completed'); await tick();
  assert.equal(runs[1].input.prompt, 'ordinary queued work');
  runs[1].completion.resolve('completed'); await tick();
  assert.equal(runs.length, 2);
  assert.equal(session.state.phase, 'idle');
  assert.equal(session.state.queue[0].id, id);
  assert.equal(session.state.queue[0].deliveryUnconfirmed, true);
});

test('editing queued text cannot be steered until the edit is released', async () => {
  const { session, runs, steers } = fixture();
  session.start(input('first')); session.setTurn('turn-1'); session.enqueue(input('old guidance'));
  const id = session.state.queue[0].id;
  session.hold(id, true); session.edit(id, 'saved guidance');
  await assert.rejects(session.steer('', id));
  assert.equal(steers.length, 0);
  assert.equal(session.state.queue[0].request.prompt, 'saved guidance');
  assert.equal(session.state.queue[0].deliveryUnconfirmed, undefined);
  session.hold(id, false);
  const sent = session.steer('', id); await tick();
  assert.equal(steers[0].prompt, 'saved guidance');
  steers[0].completion.resolve(); await sent;
  runs[0].completion.resolve('completed'); await tick();
  assert.equal(runs.length, 1);
});

for (const request of [
  { ...input('image review'), attachments: [{ id: 'image', name: 'image.png', path: '/image.png', kind: 'image' as const, size: 1 }] },
  { ...input('code review'), snippets: [{ id: 'snippet', path: 'queue.ts', side: 'file' as const, startLine: 1, startColumn: 1, endLine: 1, endColumn: 18, text: 'const queue = [];', stepIds: [] }] },
]) {
  test(`${request.prompt} remains intact when active steering forwards its context`, async () => {
    const { session, runs, steers } = fixture();
    session.start(input('first')); session.setTurn('turn-1'); session.enqueue(request);
    const id = session.state.queue[0].id;
    const sent = session.steer('', id); await tick();
    assert.equal(steers.length, 1);
    assert.deepEqual(steers[0].input, { prompt: request.prompt, attachments: 'attachments' in request ? request.attachments : undefined, snippets: 'snippets' in request ? request.snippets : undefined });
    assert.deepEqual(session.state.queue[0].request, request);
    assert.equal(session.state.queue[0].deliveryUnconfirmed, undefined);
    steers[0].completion.resolve(); await sent;
    assert.equal(session.state.queue.length, 0);
    runs[0].completion.resolve('completed'); await tick();
    assert.equal(runs.length, 1);
  });
}

test('composer steering forwards pasted images and snippets, but never empty extras', async () => {
  const { session, runs, steers } = fixture();
  session.start(input('first')); session.setTurn('turn-1');
  const attachments = [{ id: 'paste', name: 'pasted.png', path: '/conversation/tmp/paste.png', kind: 'image' as const, size: 3 }];
  const pasted = session.steer('Look at this', undefined, { attachments, snippets: [] }); await tick();
  assert.deepEqual(steers[0].input, { prompt: 'Look at this', attachments });
  steers[0].completion.resolve(); await pasted;
  const plain = session.steer('Plain guidance'); await tick();
  assert.deepEqual(steers[1].input, { prompt: 'Plain guidance' });
  steers[1].completion.resolve(); await plain;
  runs[0].completion.resolve('completed'); await tick();
});

test('a conflict-resolution turn runs before the paused user message, which only follows a completed resolution', async () => {
  for (const [outcome, sends] of [['completed', 2], ['failed', 1]] as const) {
    const { session, runs } = fixture();
    session.start({ ...input('resolve sync conflict'), resolveStepId: 'pull-step' }); session.enqueue(input('original request'));
    assert.equal(runs[0].input.resolveStepId, 'pull-step');
    runs[0].completion.resolve(outcome); await tick();
    assert.equal(runs.length, sends);
    if (sends === 2) { assert.equal(runs[1].input.prompt, 'original request'); runs[1].completion.resolve('completed'); await tick(); }
    else assert.equal(session.state.queue[0].request.prompt, 'original request', 'A failed resolution keeps the message queued.');
  }
});

test('stopping pauses queued work and an explicit send resumes it with the selected options', async () => {
  const { session, runs, cancelled } = fixture();
  session.start(input('first')); session.setTurn('turn-1'); session.enqueue(input('second'));
  await session.cancel();
  assert.equal(cancelled(), 1);
  assert.equal(session.state.phase, 'stopping');
  runs[0].completion.resolve('completed'); await tick();
  assert.equal(session.state.phase, 'idle');
  assert.equal(runs.length, 1);
  await session.steer('', session.state.queue[0].id);
  assert.deepEqual(runs[1].input, input('second'));
  runs[1].completion.resolve('completed'); await tick();
});

test('failed turns preserve queued prompts while another conversation runs independently', async () => {
  const { session, runs } = fixture();
  const other = fixture();
  session.start(input('first')); session.enqueue(input('second'));
  other.session.start(input('other turn')); other.session.enqueue(input('other work'));
  const otherId = other.session.state.queue[0].id;
  runs[0].completion.resolve('failed'); await tick();
  assert.equal(session.state.phase, 'idle');
  const originalId = session.state.queue[0].id;
  assert.equal(other.session.state.phase, 'starting');
  assert.equal(other.session.state.queue[0].id, otherId);
  await assert.rejects(other.session.steer('', originalId));
  assert.equal(session.state.queue[0].id, originalId);
  const snapshot = session.state;
  snapshot.queue[0].request.prompt = 'tampered';
  assert.equal(session.state.queue[0].request.prompt, 'second');
  other.runs[0].completion.resolve('completed'); await tick();
  assert.equal(other.runs[1].input.prompt, 'other work');
  assert.equal(session.state.queue[0].id, originalId);
  other.runs[1].completion.resolve('completed'); await tick();
  await session.steer('', originalId);
  assert.equal(runs[1].input.prompt, 'second');
  runs[1].completion.resolve('completed'); await tick();
});

test('steering is rejected during startup, saving, and idle', async () => {
  const { session, runs } = fixture();
  await assert.rejects(session.steer('correction'));
  session.start(input('first'));
  await assert.rejects(session.steer('correction'));
  session.setTurn('turn-1'); session.setTurn(null);
  await assert.rejects(session.steer('correction'));
  runs[0].completion.resolve('completed'); await tick();
});

test('moving queued messages changes the execution order while preserving complete requests', async () => {
  const { session, runs } = fixture();
  session.start(input('Active turn'));
  const second = { ...input('Second'), model: 'second-model', attachments: [{ id: 'image', name: 'screen.png', path: '/conversation/screen.png', kind: 'image' as const, size: 12 }] };
  session.enqueue(second); session.enqueue(input('Third')); session.enqueue(input('Fourth'));
  const [a, b, c] = session.state.queue.map(entry => entry.id);
  session.move(c, a);
  assert.deepEqual(session.state.queue.map(entry => entry.id), [c, a, b]);
  session.move(a, null);
  assert.deepEqual(session.state.queue.map(entry => entry.id), [c, b, a]);
  session.setTurn(null);
  assert.equal(runs.length, 1);
  runs[0].completion.resolve('completed'); await tick();
  assert.equal(runs[1].input.prompt, 'Fourth');
  runs[1].completion.resolve('completed'); await tick();
  assert.equal(runs[2].input.prompt, 'Third');
  runs[2].completion.resolve('completed'); await tick();
  assert.deepEqual(runs[3].input, second);
  runs[3].completion.resolve('completed'); await tick();
  assert.equal(session.state.phase, 'idle');
});

test('a stale move cannot lose or restore a message that has already started or been deleted', async () => {
  const { session, runs } = fixture();
  session.start(input('Active turn'));
  session.enqueue(input('Next')); session.enqueue(input('Last'));
  const [next, last] = session.state.queue.map(entry => entry.id);
  runs[0].completion.resolve('completed'); await tick();
  const remaining = session.state.queue;
  assert.throws(() => session.move(next, last));
  assert.throws(() => session.move(last, next));
  assert.throws(() => session.move(last, undefined as never));
  assert.deepEqual(session.state.queue, remaining);
  session.move(last, last);
  assert.deepEqual(session.state.queue, remaining);
  session.remove(last);
  assert.throws(() => session.move(last, null));
  runs[1].completion.resolve('completed'); await tick();
  assert.equal(runs.length, 2);
});

test('moving paused work does not start it and remains isolated by workspace', async () => {
  const { session, runs } = fixture();
  const other = fixture();
  session.start(input('Active turn'));
  session.enqueue(input('A')); session.enqueue(input('B'));
  const [a, b] = session.state.queue.map(entry => entry.id);
  await session.cancel(); runs[0].completion.resolve('interrupted'); await tick();
  session.move(b, a);
  assert.equal(session.state.phase, 'idle'); assert.equal(runs.length, 1);
  other.session.enqueue(input('Other task'));
  assert.throws(() => other.session.move(a, null));
  assert.equal(other.session.state.queue[0].request.prompt, 'Other task');
  assert.equal(other.runs.length, 0);
  assert.deepEqual(session.state.queue.map(entry => entry.id), [b, a]);
  await session.steer('', b);
  assert.equal(runs[1].input.prompt, 'B');
  runs[1].completion.resolve('completed'); await tick();
  assert.equal(runs[2].input.prompt, 'A');
  runs[2].completion.resolve('completed'); await tick();
});

test('queued steering carries attachments and code comments and locks the sending entry', async () => {
  const { session, runs, steers } = fixture();
  session.start(input('Active turn')); session.setTurn('turn-1');
  const attachments = [{ id: 'image', name: 'screen.png', path: '/conversation/screen.png', kind: 'image' as const, size: 12 }];
  const snippets = [{ id: 'review', path: 'queue.ts', side: 'file' as const, startLine: 1, startColumn: 1, endLine: 1, endColumn: 18, text: 'const queue = [];', question: 'Should this be bounded?', stepIds: [] }];
  session.enqueue({ ...input(''), attachments, snippets }); session.enqueue(input('Next'));
  const [id, next] = session.state.queue.map(entry => entry.id);
  session.hold(id, true);
  assert.throws(() => session.move(id, null));
  await assert.rejects(session.steer('', id));
  session.hold(id, false);
  const sending = session.steer('', id); await tick();
  assert.deepEqual(steers[0].input, { prompt: '', attachments, snippets });
  assert.throws(() => session.move(id, null));
  assert.throws(() => session.move(next, id));
  assert.throws(() => session.edit(id, 'Changed while sending'));
  assert.throws(() => session.remove(id));
  steers[0].completion.resolve(); await sending;
  assert.deepEqual(session.state.queue.map(entry => entry.id), [next]);
  runs[0].completion.resolve('completed'); await tick();
  runs[1].completion.resolve('completed'); await tick();
});

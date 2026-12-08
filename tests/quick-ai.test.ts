import assert from 'node:assert/strict';
import test from 'node:test';
import { runQuickAi, type QuickAiDependencies, type QuickAiInput } from '../src/main/quick-ai';
import type { CodexRunOptions } from '../src/main/harness';
import type { AgentEvent } from '../src/shared/types';

const input = (changes: Partial<QuickAiInput> = {}): QuickAiInput => ({ cwd: '/workspace', harness: 'codex', prompt: 'Summarize the selected Step.', locale: 'zh-CN', signal: new AbortController().signal, ...changes });

test('one-shot requests use a new harness and forward model, effort, schema, and locale without a persistent session', async () => {
  const calls: { harness: string; cwd: string; prompt: string; options: CodexRunOptions }[] = [];
  let created = 0, disposed = 0;
  const dependencies: QuickAiDependencies = { createHarness: harness => {
    created++;
    return { run: async (cwd, prompt, options) => { calls.push({ harness, cwd, prompt, options }); return { outcome: 'completed', text: '{"title":"Review Steps"}' }; }, cancel: async () => {}, dispose: async () => { disposed++; } };
  } };
  for (const harness of ['codex', 'claude'] as const) {
    assert.equal(await runQuickAi(input({ harness, selection: { model: 'selected-model', effort: 'high' }, schema: { type: 'object' } }), dependencies), '{"title":"Review Steps"}');
  }
  assert.equal(created, 2); assert.equal(disposed, 2);
  for (const call of calls) assert.deepEqual(call.options, { model: 'selected-model', effort: 'high', locale: 'zh-CN', readOnly: true, freshThread: true, schema: { type: 'object' } });
  assert.deepEqual(calls.map(call => call.harness), ['codex', 'claude']);
});

test('only an explicitly provided scoped MCP is forwarded, and MCP-only responses may omit final text', async () => {
  const mcp = { command: '/app/mcp', args: ['--connection', '/tmp/one-shot.json'] };
  let options: CodexRunOptions | undefined;
  const dependencies: QuickAiDependencies = { createHarness: () => ({ run: async (_cwd, _prompt, next) => { options = next; return { outcome: 'completed', text: '' }; }, cancel: async () => {}, dispose: async () => {} }) };
  assert.equal(await runQuickAi(input({ mcp }), dependencies), '');
  assert.deepEqual(options?.readOnlyMcp, mcp);
  await assert.rejects(runQuickAi(input(), dependencies), /empty result/);
  assert.equal(options?.readOnlyMcp, undefined);
});

test('a signal cancelled before invocation does not create or start a harness', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runQuickAi(input({ signal: controller.signal }), { createHarness: () => { throw new Error('Must not create a harness.'); } }), /cancelled/);
});

test('cancellation disposes an in-flight startup and waits for its shutdown before rejecting', async () => {
  const controller = new AbortController();
  let finish!: (result: { outcome: 'interrupted'; text: string }) => void;
  let cancelled = 0, disposed = 0, release!: () => void;
  const shutdown = new Promise<void>(resolve => { release = resolve; });
  const running = runQuickAi(input({ signal: controller.signal }), { createHarness: () => ({
    run: () => new Promise(resolve => { finish = resolve; }),
    cancel: async () => { cancelled++; },
    dispose: async () => { disposed++; finish({ outcome: 'interrupted', text: '' }); await shutdown; },
  }) });
  let ended = false; void running.catch(() => { ended = true; });
  controller.abort();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(cancelled, 1); assert.equal(disposed, 1); assert.equal(ended, false);
  release(); await assert.rejects(running, /cancelled/); assert.equal(disposed, 2);
});

test('timeouts terminate a stalled request and report the timeout rather than a partial response', async () => {
  let finish!: (result: { outcome: 'interrupted'; text: string }) => void;
  let disposed = 0;
  await assert.rejects(runQuickAi(input(), { timeoutMs: 5, createHarness: () => ({
    run: () => new Promise(resolve => { finish = resolve; }), cancel: async () => {},
    dispose: async () => { disposed++; finish({ outcome: 'interrupted', text: 'partial' }); },
  }) }), /timed out/);
  assert.ok(disposed >= 1);
});

test('failed or thrown requests always dispose their isolated harness', async () => {
  let disposed = 0;
  for (const throwing of [false, true]) {
    await assert.rejects(runQuickAi(input(), { createHarness: () => ({
      run: async () => { if (throwing) throw new Error('Launch failed'); return { outcome: 'failed', text: 'partial', error: 'Launch failed' }; },
      cancel: async () => {}, dispose: async () => { disposed++; },
    }) }), /Launch failed/);
  }
  assert.equal(disposed, 2);
});

test('isolated streaming replaces completed deltas and preserves distinct message order for both harnesses', async () => {
  for (const harness of ['codex', 'claude'] as const) {
    const snapshots: string[] = [];
    let emit!: (event: AgentEvent) => void;
    let complete!: () => void;
    const running = runQuickAi(input({ harness, onText: text => snapshots.push(text) }), {
      createHarness: (selected, receive) => {
        assert.equal(selected, harness); emit = receive;
        return {
          run: () => new Promise(resolve => { complete = () => resolve({ outcome: 'completed', text: 'Final return value' }); }),
          cancel: async () => {}, dispose: async () => {},
        };
      },
    });
    emit({ type: 'delta', messageId: 'first', text: 'A' });
    emit({ type: 'delta', messageId: 'first', text: ' draft' });
    assert.deepEqual(snapshots, ['A', 'A draft'], 'Text is available before the harness finishes.');
    emit({ type: 'message', message: { id: 'first', role: 'assistant', text: 'A corrected answer', createdAt: '' } });
    emit({ type: 'message', message: { id: 'first', role: 'assistant', text: 'A corrected answer', createdAt: '' } });
    emit({ type: 'delta', messageId: 'second', text: 'Another' });
    emit({ type: 'delta', messageId: 'second', text: ' paragraph' });
    emit({ type: 'message', message: { id: 'second', role: 'assistant', text: 'Another paragraph.', createdAt: '' } });
    assert.deepEqual(snapshots, ['A', 'A draft', 'A corrected answer', 'A corrected answer\n\nAnother', 'A corrected answer\n\nAnother paragraph', 'A corrected answer\n\nAnother paragraph.']);
    complete(); assert.equal(await running, 'Final return value');
    emit({ type: 'delta', messageId: 'late', text: 'late' });
    assert.equal(snapshots.length, 6, 'Completion neither duplicates text nor accepts late events.');
  }
});

test('only assistant content reaches the preview and a nonstreaming completion provides a fallback', async () => {
  const snapshots: string[] = [];
  await runQuickAi(input({ onText: text => snapshots.push(text) }), { createHarness: (_harness, emit) => ({
    run: async () => {
      for (const role of ['user', 'system', 'tool'] as const) emit({ type: 'message', message: { id: role, role, text: 'Private non-assistant content', createdAt: '' } });
      emit({ type: 'activity', text: 'Private activity' });
      emit({ type: 'notification', notification: { id: 'reasoning', kind: 'reasoning', title: 'Reasoning', text: 'Private reasoning', status: 'running', createdAt: '' } });
      emit({ type: 'notification', notification: { id: 'tool', kind: 'tool', title: 'Tool', text: 'Private tool result', status: 'completed', createdAt: '' } });
      emit({ type: 'thread', threadId: 'private-thread' });
      emit({ type: 'delta', messageId: 'empty', text: '' });
      return { outcome: 'completed', text: 'Fallback answer' };
    }, cancel: async () => {}, dispose: async () => {},
  }) });
  assert.deepEqual(snapshots, ['Fallback answer']);
});

test('preview text is bounded without truncating the successful return value', async () => {
  const snapshots: string[] = [];
  const full = 'a'.repeat(24_000);
  const result = await runQuickAi(input({ onText: text => snapshots.push(text) }), { createHarness: (_harness, emit) => ({
    run: async () => {
      emit({ type: 'delta', messageId: 'first', text: full });
      emit({ type: 'delta', messageId: 'first', text: 'more' });
      emit({ type: 'delta', messageId: 'second', text: full });
      return { outcome: 'completed', text: full };
    }, cancel: async () => {}, dispose: async () => {},
  }) });
  assert.deepEqual(snapshots, ['a'.repeat(20_000)]); assert.equal(result, full);
  snapshots.length = 0;
  await runQuickAi(input({ onText: text => snapshots.push(text) }), { createHarness: () => ({
    run: async () => ({ outcome: 'completed', text: full }), cancel: async () => {}, dispose: async () => {},
  }) });
  assert.equal(snapshots[0].length, 20_000, 'Completion fallback uses the same preview bound.');
});

test('a completed replacement preserves later message text after a truncated preview', async () => {
  const snapshots: string[] = [];
  await runQuickAi(input({ onText: text => snapshots.push(text) }), { createHarness: (_harness, emit) => ({
    run: async () => {
      emit({ type: 'delta', messageId: 'first', text: 'a'.repeat(20_001) });
      emit({ type: 'delta', messageId: 'second', text: 'Later paragraph' });
      emit({ type: 'message', message: { id: 'first', role: 'assistant', text: 'Corrected paragraph', createdAt: '' } });
      return { outcome: 'completed', text: 'Corrected paragraph\n\nLater paragraph' };
    }, cancel: async () => {}, dispose: async () => {},
  }) });
  assert.deepEqual(snapshots, ['a'.repeat(20_000), 'Corrected paragraph\n\nLater paragraph']);
});

test('a failing preview consumer cannot fail or interrupt the generation', async () => {
  let callbacks = 0;
  const result = await runQuickAi(input({ onText: () => { callbacks++; throw new Error('Renderer is unavailable'); } }), { createHarness: (_harness, emit) => ({
    run: async () => {
      emit({ type: 'delta', messageId: 'answer', text: 'First' });
      emit({ type: 'delta', messageId: 'answer', text: ' second' });
      return { outcome: 'completed', text: 'First second' };
    }, cancel: async () => {}, dispose: async () => {},
  }) });
  assert.equal(result, 'First second'); assert.equal(callbacks, 2);
});

test('cancellation and timeout stop previews before harness cleanup emits late content', async () => {
  for (const timeout of [false, true]) {
    const controller = new AbortController(), snapshots: string[] = [];
    let emit!: (event: AgentEvent) => void;
    let finish!: (result: { outcome: 'interrupted'; text: string }) => void;
    const running = runQuickAi(input({ signal: controller.signal, onText: text => snapshots.push(text) }), {
      timeoutMs: timeout ? 5 : 1000,
      createHarness: (_harness, receive) => {
        emit = receive;
        return {
          run: () => new Promise(resolve => { finish = resolve; }),
          cancel: async () => { emit({ type: 'delta', messageId: 'answer', text: ' cancelled' }); },
          dispose: async () => { emit({ type: 'delta', messageId: 'answer', text: ' disposed' }); finish({ outcome: 'interrupted', text: 'Partial answer' }); },
        };
      },
    });
    emit({ type: 'delta', messageId: 'answer', text: 'Partial' });
    if (!timeout) controller.abort();
    await assert.rejects(running, timeout ? /timed out/ : /cancelled/);
    emit({ type: 'message', message: { id: 'answer', role: 'assistant', text: 'Too late', createdAt: '' } });
    assert.deepEqual(snapshots, ['Partial']);
  }
});

test('failed requests do not publish their return text or cleanup events as successful previews', async () => {
  const snapshots: string[] = [];
  await assert.rejects(runQuickAi(input({ onText: text => snapshots.push(text) }), { createHarness: (_harness, emit) => ({
    run: async () => ({ outcome: 'failed', text: 'Incomplete final result', error: 'Generation failed' }),
    cancel: async () => {}, dispose: async () => { emit({ type: 'delta', messageId: 'late', text: 'Cleanup event' }); },
  }) }), /Generation failed/);
  assert.deepEqual(snapshots, []);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ConversationRegistry } from '../src/main/conversation-registry';
import { assertArchiveMcpAccess, DesktopMcpRouter } from '../src/main/desktop-mcp-router';
import { DeferredActions } from '../src/main/deferred-actions';
import type { ConversationRuntime } from '../src/main/conversation-runtime';
import type { WorkspaceConversations } from '../src/main/workspace-conversations';
import type { AgentState, ApprovalRequest } from '../src/shared/types';

function fixture(options: { gate?: () => Promise<'allow' | 'deny'>; execute?: (name: string, runtime?: ConversationRuntime) => Promise<unknown>; validateDiscordTarget?: (expected: { workspacePath: string; conversationId: string }) => Promise<void> } = {}) {
  let path = '/first';
  const archived = new Set<string>();
  const view = (fixed?: string): WorkspaceConversations => ({
    context: () => ({ workspacePath: fixed ?? path, conversationId: fixed ?? path }),
    root: '/repository',
    worktrees: { get: async (_root: string, id: string) => id === '/second' || id === 'legacy-second' ? { id: '/second' } : id === '/first' ? { id: '/first' } : undefined },
    get repository() { return { currentPath: fixed ?? path, archived: archived.has(fixed ?? path) ? { reason: 'head-changed', archivedAt: '2026-12-08T10:00:00Z', previousHead: 'before', currentHead: 'after' } : undefined }; },
    forkCurrent: () => view(path),
    present: value => value,
  } as WorkspaceConversations);
  const desktop = view();
  const gated: { name: string; tool: string }[] = [];
  const approvals: ApprovalRequest[] = [];
  let gateDecision: 'allow' | 'deny' = 'allow';
  const runtimes = new ConversationRegistry({
    workspace: () => desktop,
    create: conversations => {
      const runtime = {
        conversations, busy: false, liveMcpOperations: 0,
        view: { workspacePath: conversations.context().workspacePath, dirty: false },
        operations: new DeferredActions(),
        agentSession: { state: { phase: 'idle', canSteer: false, queue: [] } as AgentState },
        approvalCoordinator: { gate: async (request: ApprovalRequest & { target?: { tool?: string } }) => { approvals.push(request); gated.push({ name: conversations.context().workspacePath, tool: request.target?.tool ?? '' }); return options.gate ? options.gate() : gateDecision; } },
        get active(): boolean { return runtime.busy || runtime.liveMcpOperations > 0 || runtime.agentSession.state.phase !== 'idle'; },
      };
      return runtime as unknown as ConversationRuntime;
    },
  });
  const calls: { name: string; path: string; options?: { noSaveNavigation?: boolean } }[] = [], idles: string[] = [];
  const router = new DesktopMcpRouter({
    runtimes,
    execute: async (name, _args, executionOptions) => { calls.push({ name, path: runtimes.current?.conversations.context().workspacePath ?? '', ...(executionOptions ? { options: executionOptions } : {}) }); return options.execute ? options.execute(name, runtimes.current) : { ok: true }; },
    emit: () => {},
    idle: runtime => idles.push(runtime.conversations.context().workspacePath),
    trusted: context => context?.workspacePath === '/first' && context?.session === 'trusted-session',
    validateDiscordTarget: options.validateDiscordTarget,
  });
  const select = (next: string) => { path = next; return runtimes.select(); };
  return { runtimes, router, select, calls, idles, gated, approvals, archived, setGate: (decision: 'allow' | 'deny') => { gateDecision = decision; } };
}

test('archived MCP conversations reject writes before approval while remaining readable and navigable', async () => {
  const { router, select, archived, calls, gated } = fixture();
  select('/first'); archived.add('/first');
  for (const [name, args] of [
    ['git_commit', { stepIds: ['step-1'], message: 'Save changes' }],
    ['step_summary_set', { stepId: 'step-1', summary: 'Changed title' }],
    ['agent_send', { prompt: 'Continue working' }],
    ['diff_explanation_add', { workspacePath: '/first', threadId: 'explanation-1', text: 'New text' }],
    ['memory_write', { scope: 'conversation', key: 'decision', content: 'New data' }],
    ['github_cli', { args: ['pr', 'create'], intent: 'write' }],
  ] as Array<[string, Record<string, unknown>]>) {
    await assert.rejects(router.dispatch(name, args), /archived|归档/);
    await assert.rejects(router.dispatch(name, args, { workspacePath: '/first', session: 'trusted-session' }), /archived|归档/);
  }
  assert.deepEqual(gated, []);
  assert.deepEqual(calls, []);
  for (const [name, args] of [['conversation_read', {}], ['step_list', {}], ['diff_read', { stepIds: ['step-1'], path: 'source.ts' }], ['conversation_recover', {}], ['conversation_new', {}]] as Array<[string, Record<string, unknown>]>) await router.dispatch(name, args);
  assert.equal(calls.length, 5);
  assert.doesNotThrow(() => assertArchiveMcpAccess(true, 'memory_write', { scope: 'global' }));
  assert.doesNotThrow(() => assertArchiveMcpAccess(true, 'settings_write', { theme: 'dark' }));
  assert.doesNotThrow(() => assertArchiveMcpAccess(true, 'branch_switch', { mode: 'hide' }));
});

test('MCP archive checks repeat after approval and before deferred work runs', async () => {
  let afterApproval!: () => void;
  const duringApproval = fixture({ gate: async () => { afterApproval(); return 'allow'; } });
  duringApproval.select('/first'); afterApproval = () => duringApproval.archived.add('/first');
  await assert.rejects(duringApproval.router.dispatch('step_summary_set', { stepId: 'step-1', summary: 'Late update' }), /archived|归档/);
  assert.deepEqual(duringApproval.calls, []);

  const deferred = fixture(), current = deferred.select('/first');
  current.agentSession.state.phase = 'running';
  await deferred.router.dispatch('git_commit', { stepIds: ['step-1'], message: 'Deferred commit' }, { workspacePath: '/first', session: 'trusted-session' });
  deferred.archived.add('/first'); current.agentSession.state.phase = 'idle';
  await current.operations.drain(() => true);
  assert.equal(current.operations.list()[0].status, 'failed');
  assert.deepEqual(deferred.calls, []);
});

test('MCP archive recovery follows human and agent navigation scheduling', async () => {
  const { router, select, calls, gated } = fixture();
  const current = select('/first'); current.agentSession.state.phase = 'running';
  await router.dispatch('conversation_recover', { id: '/second' });
  const result = await router.dispatch('conversation_recover', {}, { workspacePath: '/first', session: 'trusted-session' }) as { deferred: boolean };
  assert.equal(result.deferred, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(gated, [], 'The shared desktop recovery flow owns the required human confirmation.');
  current.agentSession.state.phase = 'idle';
  await current.operations.drain(() => true);
  assert.equal(calls.length, 2);
});

test('a background MCP call executes in its bound conversation and releases its live-operation count', async () => {
  const { router, select, calls, idles } = fixture();
  const first = select('/first'); select('/second');
  first.agentSession.state.phase = 'running';
  await router.dispatch('file_read', { path: 'source.ts' }, { workspacePath: '/first' });
  assert.deepEqual(calls, [{ name: 'file_read', path: '/first', options: { noSaveNavigation: false } }]);
  assert.equal(first.liveMcpOperations, 0);
  assert.deepEqual(idles, ['/first']);
});

test('deferred mutations retain their owner even if drained from another conversation context', async () => {
  const { runtimes, router, select, calls } = fixture();
  const first = select('/first');
  first.agentSession.state.phase = 'running';
  const result = await router.dispatch('step_create', { title: 'Save work' }, { workspacePath: '/first', session: 'trusted-session' }) as { deferred: boolean };
  assert.equal(result.deferred, true);
  assert.deepEqual(calls, []);
  const second = select('/second');
  first.agentSession.state.phase = 'idle';
  await runtimes.within(second, () => first.operations.drain(() => true));
  assert.deepEqual(calls, [{ name: 'step_create', path: '/first', options: { noSaveNavigation: false } }]);
  assert.equal(first.operations.list()[0].status, 'completed');
});

test('deferred navigation retains its originating window even when the shared runtime drains elsewhere', async () => {
  const windowScope = new AsyncLocalStorage<number>();
  const windowIds: Array<number | undefined> = [];
  const { router, select } = fixture({ execute: async () => { windowIds.push(windowScope.getStore()); return { ok: true }; } });
  const shared = select('/first');
  shared.agentSession.state.phase = 'running';
  const pending = await windowScope.run(1, () => router.dispatch('conversation_new', { windowId: 1 }, { workspacePath: '/first', session: 'trusted-session' })) as { deferred: boolean };
  assert.equal(pending.deferred, true);
  assert.deepEqual(windowIds, []);
  shared.agentSession.state.phase = 'idle';
  await windowScope.run(2, () => shared.operations.drain(() => true));
  assert.deepEqual(windowIds, [1]);
  assert.equal(shared.operations.list()[0].status, 'completed');
});

test('human conversation navigation remains available during a turn while agent navigation is deferred', async () => {
  const { router, select, calls } = fixture();
  const first = select('/first'); first.agentSession.state.phase = 'running';
  await router.dispatch('conversation_new', {});
  assert.deepEqual(calls, [{ name: 'conversation_new', path: '/first', options: { noSaveNavigation: true } }]);
  const result = await router.dispatch('conversation_new', {}, { workspacePath: '/first' }) as { deferred: boolean };
  assert.equal(result.deferred, true);
  assert.equal(calls.length, 1);
});

test('DF-037: deleting another conversation does not queue behind the caller turn', async () => {
  const { router, select, calls } = fixture();
  const first = select('/first'); first.agentSession.state.phase = 'running';
  await router.dispatch('conversation_delete', { id: '/second', removeWorktree: false }, { workspacePath: '/first', session: 'trusted-session' });
  assert.deepEqual(calls, [{ name: 'conversation_delete', path: '/first', options: { noSaveNavigation: false } }]);
  assert.equal(first.operations.list().length, 0);
});

test('DF-037: deleting a canonical target identified by a legacy alias does not queue behind the caller turn', async () => {
  const { router, select, calls } = fixture();
  const first = select('/first'); first.agentSession.state.phase = 'running';
  await router.dispatch('conversation_delete', { id: 'legacy-second', removeWorktree: false }, { workspacePath: '/first', session: 'trusted-session' });
  assert.equal(calls[0]?.name, 'conversation_delete');
});

test('MCP rejects removed owners, mismatched worktrees, self approval, and dirty deferred mutations', async () => {
  const { router, select, calls } = fixture();
  const first = select('/first');
  await assert.rejects(router.dispatch('file_read', { path: 'source.ts' }, { workspacePath: '/removed' }));
  await assert.rejects(router.dispatch('file_read', { path: 'source.ts', workspacePath: '/second' }, { workspacePath: '/first' }));
  await assert.rejects(router.dispatch('agent_approval_answer', { id: 'approval', answer: 'accept' }, { workspacePath: '/first' }), /cannot approve/);
  await assert.rejects(router.dispatch('agent_approval_answer', { id: 'approval', answer: 'accept' }, { session: 'trusted-session' }), /cannot approve/);
  first.agentSession.state.phase = 'running';
  await router.dispatch('step_create', { title: 'Save work' }, { workspacePath: '/first', session: 'trusted-session' });
  first.agentSession.state.phase = 'idle'; first.view.dirty = true;
  await first.operations.drain(() => true);
  assert.equal(first.operations.list()[0].status, 'failed');
  assert.deepEqual(calls, []);
});

test('MCP cannot discover or dispatch conversation or default permission changes', async () => {
  const { router, select, calls } = fixture();
  select('/first');
  await assert.rejects(router.dispatch('approval_mode_set', { mode: 'approve-for-me' }), /Unknown desktop tool/);
  await assert.rejects(router.dispatch('approval_default_set', { defaultMode: 'approve-for-me' }), /Unknown desktop tool/);
  await assert.rejects(router.dispatch('settings_write', { defaultMode: 'approve-for-me' }), /Unknown argument: arguments.defaultMode/);
  await assert.rejects(router.dispatch('settings_write', { approvalMode: 'approve-for-me' }), /Unknown argument: arguments.approvalMode/);
  assert.deepEqual(calls, [], 'permission requests must be rejected before the desktop handler can run');
});

test('bound agents can inspect and cancel only their own deferred operations', async () => {
  const { router, select, calls } = fixture();
  const first = select('/first'), second = select('/second');
  const own = first.operations.enqueue('step_create', async () => {});
  const other = second.operations.enqueue('step_create', async () => {});
  assert.deepEqual(await router.dispatch('operation_list', {}, { workspacePath: '/first' }), [own]);
  await assert.rejects(router.dispatch('operation_cancel', { id: other.id }, { workspacePath: '/first' }));
  assert.equal(second.operations.list()[0].status, 'queued');
  const state = await router.dispatch('desktop_state', {}, { workspacePath: '/first' }) as { operations: unknown[] };
  assert.deepEqual(state.operations, [own]);
  await router.dispatch('operation_cancel', { id: own.id }, { workspacePath: '/first' });
  assert.equal(first.operations.list()[0].status, 'cancelled');
  assert.deepEqual(calls.map(call => call.name), ['desktop_state']);
  await router.dispatch('operation_list', {});
  assert.equal(calls.at(-1)?.name, 'operation_list', 'Unbound human clients retain the desktop-wide handler.');
});

test('DF-013: an external mutation is confirmed before it executes and a decline blocks it', async () => {
  const { router, select, calls, gated } = fixture();
  const first = select('/first');
  // An untrusted external client binding a live mutation must pass the coordinator first.
  await router.dispatch('diff_comment_set', { stepId: 's', path: 'a.ts', comment: 'x' }, { workspacePath: '/first' });
  assert.deepEqual(gated, [{ name: '/first', tool: 'diff_comment_set' }]);
  assert.deepEqual(calls.map(call => call.name), ['diff_comment_set']);
  first.agentSession.state.phase = 'running';
  // A deferred external mutation is confirmed before it is even enqueued.
  const deferred = await router.dispatch('git_commit', { stepIds: ['s'], message: 'Commit', workspacePath: '/first' }, { workspacePath: '/first' }) as { deferred: boolean };
  assert.equal(deferred.deferred, true);
  assert.deepEqual(gated.at(-1), { name: '/first', tool: 'git_commit' });
});

test('DF-013: a declined external mutation never runs or enqueues', async () => {
  const { router, select, calls, setGate } = fixture();
  const first = select('/first');
  setGate('deny');
  await assert.rejects(router.dispatch('memory_write', { scope: 'repo', key: 'k', content: 'v' }, { workspacePath: '/first' }), /not approved/);
  assert.deepEqual(calls, []);
  first.agentSession.state.phase = 'running';
  await assert.rejects(router.dispatch('git_operation', { operation: 'push', workspacePath: '/first' }, { workspacePath: '/first' }), /not approved/);
  assert.equal(first.operations.list().length, 0);
});

test('DF-013: a trusted bound harness and routine reads and navigation are not re-confirmed', async () => {
  const { router, select, calls, gated } = fixture();
  select('/first');
  // The desktop-launched, already CLI-gated harness carries the session capability.
  await router.dispatch('diff_comment_set', { stepId: 's', path: 'a.ts', comment: 'x' }, { workspacePath: '/first', session: 'trusted-session' });
  // Reads, UI navigation, and agent control never require confirmation even when external.
  await router.dispatch('file_read', { path: 'a.ts' }, { workspacePath: '/first' });
  await router.dispatch('step_select', { stepIds: [] }, { workspacePath: '/first' });
  await router.dispatch('view_show', { panel: 'changes' }, { workspacePath: '/first' });
  assert.deepEqual(gated, []);
  assert.deepEqual(calls.map(call => call.name), ['diff_comment_set', 'file_read', 'step_select', 'view_show']);
});

test('DF-017: read-only observation is allowed while a non-agent initialization holds busy, writes are not', async () => {
  const { router, select, calls } = fixture();
  const first = select('/first');
  first.busy = true; // Workspace initialization or capture, with an idle agent phase.
  const state = await router.dispatch('desktop_state', {}, { workspacePath: '/first' });
  assert.ok(state, 'Read-only state must remain observable during initialization.');
  await router.dispatch('file_read', { path: 'a.ts' }, { workspacePath: '/first' });
  assert.deepEqual(calls.map(call => call.name), ['desktop_state', 'file_read']);
  // A live write still hits the busy guard until initialization releases it.
  await assert.rejects(router.dispatch('diff_comment_set', { stepId: 's', path: 'a.ts', comment: 'x' }, { workspacePath: '/first', session: 'trusted-session' }), /agent is working|busy/i);
});

test('DF-013: a mutation with no context is still confirmed, because context alone is not trust', async () => {
  const { router, select, calls, gated } = fixture();
  select('/first');
  // A plain external client supplies no context; the selected runtime still gates its mutation.
  await router.dispatch('diff_comment_set', { stepId: 's', path: 'a.ts', comment: 'x' });
  assert.deepEqual(gated, [{ name: '/first', tool: 'diff_comment_set' }]);
  assert.deepEqual(calls.map(call => call.name), ['diff_comment_set']);
});

test('DF-033: MCP dispatch rejects permission fields before it can execute or open an approval', async () => {
  const { router, select, calls, gated } = fixture();
  select('/first');
  for (const args of [{ mode: 'approve-for-me' }, { defaultPermission: 'approve-for-me' }]) {
    await assert.rejects(router.dispatch('settings_write', args), /Unknown argument/);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(gated, []);
});

test('DF-013: an untrusted global mutation with no conversation is refused outright', async () => {
  const { router, calls, gated } = fixture();
  // No runtime is selected: there is no approval context, so a global write cannot be confirmed.
  await assert.rejects(router.dispatch('settings_write', { theme: 'dark' }), /conversation/i);
  await assert.rejects(router.dispatch('bridge_send', { id: 'b', text: 'hi' }), /conversation/i);
  assert.deepEqual(calls, []);
  assert.deepEqual(gated, []);
});

test('DF-013: a read or control-plane relay with no conversation still reaches the global handler', async () => {
  const { router, calls } = fixture();
  await router.dispatch('desktop_info', {});
  await router.dispatch('agent_approval_answer', { id: 'x', answer: 'accept' });
  assert.deepEqual(calls.map(call => call.name), ['desktop_info', 'agent_approval_answer']);
});

test('window discovery and creation work without a conversation or external approval', async () => {
  const { router, calls, gated } = fixture();
  await router.dispatch('desktop_windows', {});
  await router.dispatch('desktop_window_new', { windowId: 1 });
  assert.deepEqual(calls.map(call => call.name), ['desktop_windows', 'desktop_window_new']);
  assert.deepEqual(gated, []);
  await assert.rejects(router.dispatch('desktop_window_new', {}, undefined, AbortSignal.abort()), /changed/i);
  assert.equal(calls.length, 2);
});

test('local window tools remain available during a turn or busy initialization without saving dirty text', async () => {
  const { router, select, calls, gated } = fixture();
  const first = select('/first');
  first.busy = true; first.view.dirty = true;
  await router.dispatch('desktop_windows', { windowId: 1 });
  await router.dispatch('desktop_window_new', { windowId: 1 });
  await router.dispatch('repository_open_project', { path: '/other-project', windowId: 1 });
  first.agentSession.state.phase = 'running';
  await router.dispatch('desktop_window_new', { windowId: 1 }, { workspacePath: '/first' });
  await router.dispatch('repository_open_project', { path: '/other-project', windowId: 1 }, { workspacePath: '/first' });
  assert.deepEqual(calls.map(call => call.name), ['desktop_windows', 'desktop_window_new', 'repository_open_project', 'desktop_window_new', 'repository_open_project']);
  assert.deepEqual(gated, []);
  assert.equal(first.operations.list().length, 0);
  assert.equal(first.liveMcpOperations, 0);
  assert.equal(first.view.dirty, true);
});

test('a window ID does not replace a bound conversation context or bypass expected-workspace checks', async () => {
  const { router, select, calls } = fixture();
  select('/first'); select('/second');
  await router.dispatch('desktop_state', { windowId: 42 }, { workspacePath: '/first', session: 'trusted-session' });
  assert.equal(calls[0].path, '/first');
  await assert.rejects(router.dispatch('file_read', { windowId: 42, workspacePath: '/second', path: 'a.ts' }, { workspacePath: '/first', session: 'trusted-session' }), /changed/i);
  assert.equal(calls.length, 1);
});

test('DF-013: a session capability without its workspace is not trusted for mutation bypass', async () => {
  const { router, select, calls, gated } = fixture();
  select('/first');
  await router.dispatch('git_operation', { operation: 'push' }, { session: 'trusted-session' });
  assert.deepEqual(gated, [{ name: '/first', tool: 'git_operation' }]);
  assert.deepEqual(calls.map(call => call.name), ['git_operation']);
});

test('DF-017: control-plane relay and cancellation stay reachable while a non-agent init holds busy', async () => {
  const { router, select, calls } = fixture();
  const first = select('/first');
  first.busy = true;
  // The human relay and cancellation are unbound control-plane calls; busy must not block them.
  await router.dispatch('agent_approval_answer', { id: 'x', answer: 'accept' });
  await router.dispatch('ai_cancel', {}, { workspacePath: '/first' });
  assert.deepEqual(calls.map(call => call.name), ['agent_approval_answer', 'ai_cancel']);
});

test('DF-013: untrusted navigation that would save a dirty editor is refused, trusted is not', async () => {
  const { router, select, calls } = fixture();
  const first = select('/first');
  first.view.dirty = true;
  // step_select/view_show save a dirty editor in the renderer, so an untrusted caller is refused.
  await assert.rejects(router.dispatch('step_select', { stepIds: [] }, { workspacePath: '/first' }), /unsaved|stale|editor/i);
  await assert.rejects(router.dispatch('view_show', { panel: 'changes' }, { workspacePath: '/first' }), /unsaved|stale|editor/i);
  assert.equal(calls.length, 0);
  // The trusted harness's own navigation is already CLI-confirmed and proceeds.
  await router.dispatch('view_show', { panel: 'changes' }, { workspacePath: '/first', session: 'trusted-session' });
  assert.deepEqual(calls.map(call => call.name), ['view_show']);
});

test('DF-013: clean external navigation carries a renderer no-save guard', async () => {
  const { router, select, calls } = fixture();
  select('/first');
  await router.dispatch('file_open', { path: 'a.ts' }, { workspacePath: '/first' });
  assert.equal(calls.at(-1)?.options?.noSaveNavigation, true);
  await router.dispatch('file_open', { path: 'a.ts' }, { workspacePath: '/first', session: 'trusted-session' });
  assert.equal(calls.at(-1)?.options?.noSaveNavigation, false);
});

test('DF-013: execution re-validates the caller signal before running', async () => {
  const { router, select, calls } = fixture();
  select('/first');
  // A call whose client has already disconnected must not execute.
  const aborted = AbortSignal.abort();
  await assert.rejects(router.dispatch('file_read', { path: 'a.ts' }, { workspacePath: '/first' }, aborted), /changed/i);
  assert.deepEqual(calls, []);
});

test('branch deletion and pull request resolution are confirmed for external callers and queued behind an agent turn', async () => {
  const { router, select, calls, gated } = fixture();
  const first = select('/first'); first.agentSession.state.phase = 'running';
  const deleted = await router.dispatch('branch_delete', { name: 'feature/old' }, { workspacePath: '/first' }) as { deferred: boolean };
  const resolved = await router.dispatch('pull_request_resolve', { number: 42 }, { workspacePath: '/first' }) as { deferred: boolean };
  assert.equal(deleted.deferred, true); assert.equal(resolved.deferred, true);
  assert.deepEqual(gated.map(item => item.tool), ['branch_delete', 'pull_request_resolve']);
  assert.deepEqual(calls, []);
});

test('a human client resolves a pull request during a turn, like switching conversations, after confirming it', async () => {
  const { router, select, calls, gated } = fixture();
  const first = select('/first'); first.agentSession.state.phase = 'running';
  await router.dispatch('pull_request_resolve', { number: 42 });
  assert.deepEqual(gated.map(item => item.tool), ['pull_request_resolve']);
  assert.deepEqual(calls, [{ name: 'pull_request_resolve', path: '/first', options: { noSaveNavigation: true } }]);
});

test('queue reordering stays reachable while initialization holds busy, and runtime listing is read-only', async () => {
  const { router, select, calls, gated } = fixture();
  const first = select('/first');
  first.busy = true;
  await router.dispatch('agent_queue_move', { id: 'queued-2' }, { workspacePath: '/first' });
  await router.dispatch('conversation_runtimes', {}, { workspacePath: '/first' });
  assert.deepEqual(calls.map(call => call.name), ['agent_queue_move', 'conversation_runtimes']);
  assert.deepEqual(gated, []);
});

test('an external secret write is confirmed without showing, storing, or matching its value', async () => {
  const { router, select, calls, approvals } = fixture();
  select('/first');
  await router.dispatch('secret_set', { name: 'DISCORD_BOT_TOKEN', value: 'very-secret-token' }, { workspacePath: '/first' });
  assert.equal(approvals.length, 1);
  assert.doesNotMatch(JSON.stringify(approvals[0]), /very-secret-token/);
  assert.match(approvals[0].detail, /DISCORD_BOT_TOKEN.*hidden/);
  assert.equal('target' in approvals[0], false, 'no rule or Smart review can approve a secret write');
  // Writing an environment file materializes secrets, so an external caller confirms it; listing names does not.
  await router.dispatch('secret_env_file', { names: ['DISCORD_BOT_TOKEN'] }, { workspacePath: '/first' });
  await router.dispatch('secret_list', {}, { workspacePath: '/first' });
  assert.equal(approvals.length, 2);
  assert.deepEqual(calls.map(call => call.name), ['secret_set', 'secret_env_file', 'secret_list']);
});

test('the bound agent uses secrets during its turn, and names stay readable while initialization holds busy', async () => {
  const { router, select, calls, approvals } = fixture();
  const first = select('/first');
  first.agentSession.state.phase = 'running';
  await router.dispatch('secret_env_file', { names: ['API_KEY'] }, { workspacePath: '/first', session: 'trusted-session' });
  first.agentSession.state.phase = 'idle'; first.busy = true;
  await router.dispatch('secret_list', {}, { workspacePath: '/first' });
  await assert.rejects(router.dispatch('secret_set', { name: 'API_KEY', value: 'x' }, { workspacePath: '/first', session: 'trusted-session' }), /busy|working/i);
  assert.deepEqual(calls.map(call => call.name), ['secret_env_file', 'secret_list']);
  assert.deepEqual(approvals, []);
});

const discordConversationTools = ['bridge_discord_connect', 'bridge_discord_status', 'bridge_discord_disconnect'] as const;
const discordSettings = { credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '123456789012345678', mode: 'compact', includeHistory: true };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('Discord conversation tools reject mismatched or missing target identities before approval', async () => {
  const { router, select, calls, gated } = fixture();
  select('/first'); select('/second');
  for (const name of discordConversationTools) {
    await assert.rejects(router.dispatch(name, { workspacePath: '/second', conversationId: '/first' }, { workspacePath: '/first' }), /changed/i, name);
    await assert.rejects(router.dispatch(name, { workspacePath: '/first', conversationId: '/second' }, { workspacePath: '/first' }), /changed/i, name);
    await assert.rejects(router.dispatch(name, { workspacePath: '/removed', conversationId: '/removed' }, { workspacePath: '/removed' }), /changed/i, name);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(gated, []);
});

test('Discord tools address another conversation without changing selection or waiting for the caller turn', async () => {
  const { router, select, calls, gated, runtimes } = fixture();
  const first = select('/first'), second = select('/second');
  first.agentSession.state.phase = 'running';
  for (const name of discordConversationTools) {
    await router.dispatch(name, { workspacePath: '/second', conversationId: '/second' }, { workspacePath: '/first', session: 'trusted-session' });
  }
  assert.deepEqual(calls.map(call => call.name), [...discordConversationTools]);
  assert.ok(calls.every(call => call.path === '/first'), 'Execution retains the caller scope and uses explicit target arguments.');
  assert.equal(runtimes.selected, second);
  assert.equal(first.operations.list().length, 0);
  assert.equal(second.liveMcpOperations, 0);
  assert.deepEqual(gated, []);
});

test('Discord tools accept a registered unopened target and revalidate it after caller approval', async () => {
  let registered = true;
  const pending = deferred<'allow' | 'deny'>(), entered = deferred<void>();
  const { router, select, calls, gated, runtimes } = fixture({
    validateDiscordTarget: async expected => { if (!registered || expected.workspacePath !== '/unopened' || expected.conversationId !== 'saved-id') throw new Error('Conversation changed'); },
    gate: () => { entered.resolve(); return pending.promise; },
  });
  const caller = select('/first');
  const args = { workspacePath: '/unopened', conversationId: 'saved-id' };
  await router.dispatch('bridge_discord_status', args);
  const request = router.dispatch('bridge_discord_connect', args);
  const rejected = assert.rejects(request, /changed/i);
  await entered.promise; registered = false; pending.resolve('allow');
  await rejected;
  assert.deepEqual(calls.map(call => call.name), ['bridge_discord_status']);
  assert.deepEqual(gated, [{ name: '/first', tool: 'bridge_discord_connect' }]);
  assert.equal(runtimes.selected, caller);
});

test('trusted callers connect an unopened registered target without queuing navigation', async () => {
  const checked: string[] = [];
  const { router, select, calls, gated, runtimes } = fixture({ validateDiscordTarget: async expected => { checked.push(expected.conversationId); } });
  const caller = select('/first'); caller.agentSession.state.phase = 'running';
  await router.dispatch('bridge_discord_connect', { workspacePath: '/unopened', conversationId: 'saved-id' }, { workspacePath: '/first', session: 'trusted-session' });
  assert.ok(checked.length >= 2);
  assert.deepEqual(calls.map(call => call.name), ['bridge_discord_connect']);
  assert.equal(runtimes.selected, caller);
  assert.equal(caller.operations.list().length, 0);
  assert.deepEqual(gated, []);
});

test('Discord conversation tools require an open runtime even for status reads', async () => {
  const { router, calls, gated } = fixture();
  for (const name of discordConversationTools) {
    await assert.rejects(router.dispatch(name, { workspacePath: '/first', conversationId: '/first' }), /changed/i, name);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(gated, []);
});

test('Discord settings and publication mutations honor the existing external approval decision', async () => {
  const { router, select, calls, gated, setGate } = fixture();
  select('/first');
  setGate('deny');
  const mutations = [
    ['bridge_discord_settings_write', discordSettings],
    ['bridge_discord_connect', { workspacePath: '/first', conversationId: '/first' }],
    ['bridge_discord_disconnect', { workspacePath: '/first', conversationId: '/first' }],
  ] as const;
  for (const [name, args] of mutations) await assert.rejects(router.dispatch(name, args), /not approved/i, name);
  assert.deepEqual(gated.map(item => item.tool), mutations.map(([name]) => name));
  assert.deepEqual(calls, []);
});

test('Discord publication rechecks conversation identity after an approval wait', async () => {
  for (const name of ['bridge_discord_connect', 'bridge_discord_disconnect']) {
    const pending = deferred<'allow' | 'deny'>(), entered = deferred<void>();
    const { router, select, calls } = fixture({ gate: () => { entered.resolve(); return pending.promise; } });
    const first = select('/first');
    const request = router.dispatch(name, { workspacePath: '/first', conversationId: '/first' });
    const rejected = assert.rejects(request, /changed/i, name);
    await entered.promise;
    const original = first.conversations.context;
    first.conversations.context = () => ({ ...original(), conversationId: '/replacement' });
    pending.resolve('allow');
    await rejected;
    assert.deepEqual(calls, [], 'Approval for the old identity cannot authorize its replacement.');
    assert.equal(first.liveMcpOperations, 0);
  }
});

test('changing the selected conversation during Discord approval keeps the requested owner', async () => {
  const pending = deferred<'allow' | 'deny'>(), entered = deferred<void>();
  const { router, select, calls, idles } = fixture({ gate: () => { entered.resolve(); return pending.promise; } });
  const first = select('/first');
  const request = router.dispatch('bridge_discord_connect', { workspacePath: '/first', conversationId: '/first' });
  await entered.promise;
  select('/second');
  pending.resolve('allow');
  await request;
  assert.deepEqual(calls, [{ name: 'bridge_discord_connect', path: '/first', options: { noSaveNavigation: false } }]);
  assert.deepEqual(idles, ['/first']);
  assert.equal(first.liveMcpOperations, 0);
});

test('Discord settings and status remain readable during workspace initialization', async () => {
  const activeCounts: [string, number][] = [];
  const { router, select, gated, idles } = fixture({ execute: async (name, runtime) => { activeCounts.push([name, runtime?.liveMcpOperations ?? 0]); return { ok: true }; } });
  await router.dispatch('bridge_discord_settings_read', {});
  const first = select('/first'); first.busy = true;
  await router.dispatch('bridge_discord_settings_read', {}, { workspacePath: '/first' });
  await router.dispatch('bridge_discord_status', { workspacePath: '/first', conversationId: '/first' }, { workspacePath: '/first' });
  await assert.rejects(router.dispatch('bridge_discord_settings_write', discordSettings, { workspacePath: '/first', session: 'trusted-session' }), /busy|working/i);
  assert.deepEqual(activeCounts, [['bridge_discord_settings_read', 0], ['bridge_discord_settings_read', 0], ['bridge_discord_status', 1]]);
  assert.deepEqual(gated, []);
  assert.deepEqual(idles, ['/first']);
  assert.equal(first.liveMcpOperations, 0);
});

test('trusted Discord tools stay bound to a background conversation and hold its live operation', async () => {
  const activeCounts: [string, number][] = [];
  const { router, select, calls, idles, gated } = fixture({ execute: async (name, runtime) => { activeCounts.push([name, runtime?.liveMcpOperations ?? 0]); return { ok: true }; } });
  const first = select('/first'); select('/second');
  first.agentSession.state.phase = 'running';
  for (const name of discordConversationTools) {
    await router.dispatch(name, { workspacePath: '/first', conversationId: '/first' }, { workspacePath: '/first', session: 'trusted-session' });
  }
  assert.deepEqual(calls.map(({ name, path }) => ({ name, path })), discordConversationTools.map(name => ({ name, path: '/first' })));
  assert.deepEqual(activeCounts, discordConversationTools.map(name => [name, 1]));
  assert.deepEqual(idles, ['/first', '/first', '/first']);
  assert.deepEqual(gated, []);
  assert.equal(first.liveMcpOperations, 0);
});

test('Discord conversation execution releases live tracking on failure and rejects cancelled callers', async () => {
  for (const name of discordConversationTools) {
    const { router, select, calls, idles } = fixture({ execute: async () => { throw new Error('Discord operation failed'); } });
    const first = select('/first');
    const args = { workspacePath: '/first', conversationId: '/first' }, context = { workspacePath: '/first', session: 'trusted-session' };
    await assert.rejects(router.dispatch(name, args, context), /Discord operation failed/);
    assert.equal(first.liveMcpOperations, 0);
    assert.deepEqual(idles, ['/first']);
    await assert.rejects(router.dispatch(name, args, context, AbortSignal.abort()), /changed/i);
    assert.equal(calls.length, 1, 'A cancelled caller cannot start an external operation.');
    assert.equal(first.liveMcpOperations, 0);
  }
});

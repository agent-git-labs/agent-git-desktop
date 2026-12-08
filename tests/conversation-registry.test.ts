import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ConversationRegistry } from '../src/main/conversation-registry';
import type { ConversationRuntime } from '../src/main/conversation-runtime';
import type { WorkspaceConversations } from '../src/main/workspace-conversations';

function gate() {
  let release!: () => void;
  return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
}

function fixture() {
  let path = '/first';
  const disposed: string[] = [];
  const view = (workspacePath?: string): WorkspaceConversations => ({
    context: () => ({ workspacePath: workspacePath ?? path }),
    forkCurrent: () => view(path),
  } as WorkspaceConversations);
  const desktop = view();
  const registry = new ConversationRegistry({
    workspace: () => desktop,
    create: conversations => {
      const created = { conversations, active: false, deleting: false, setDeleting(value: boolean) { created.deleting = value; }, dispose: async () => { disposed.push(conversations.context().workspacePath); } };
      return created as unknown as ConversationRuntime;
    },
  });
  return { registry, desktop, disposed, select: (next: string) => { path = next; return registry.select(); } };
}

test('asynchronous IPC work retains its original runtime while the desktop switches', async () => {
  const { registry, select } = fixture(), hold = gate();
  const first = select('/first');
  const pending = registry.within(first, async () => {
    await hold.promise;
    assert.equal(registry.current, first);
    assert.equal(registry.workspace.context().workspacePath, '/first');
    await new Promise<void>(resolve => queueMicrotask(() => { assert.equal(registry.current, first); resolve(); }));
  });
  const second = select('/second');
  assert.equal(registry.current, second);
  hold.release(); await pending;
  assert.equal(registry.current, second);
  assert.equal(select('/first'), first);
});

test('an entry captured without a conversation cannot acquire a subsequently selected runtime', async () => {
  const { registry, select } = fixture(), hold = gate();
  const pending = registry.within(undefined, async () => {
    await hold.promise;
    assert.equal(registry.current, undefined);
    assert.throws(() => registry.require());
  });
  select('/first'); hold.release(); await pending;
});

test('navigation serializes, uses desktop selection, and rejects a stale caller', async () => {
  const { registry, desktop, select } = fixture(), hold = gate(), started = gate();
  const first = select('/first');
  let staleRan = false;
  const navigation = registry.within(first, () => registry.navigate(async () => {
    assert.equal(registry.workspace, desktop);
    started.release(); await hold.promise;
    select('/second');
  }));
  await started.promise;
  const stale = registry.within(first, () => registry.navigate(() => { staleRan = true; }));
  const rejected = assert.rejects(stale);
  hold.release(); await navigation; await rejected;
  assert.equal(staleRan, false);
  await registry.navigate(() => { assert.equal(registry.current, registry.selected); });
});

test('failed navigation releases the queue and removal disposes only its owner', async () => {
  const { registry, select, disposed } = fixture();
  const first = select('/first');
  const second = select('/second');
  await assert.rejects(registry.navigate(() => { throw new Error('Navigation failed'); }), /Navigation failed/);
  await registry.navigate(() => assert.equal(registry.selected, second));
  await registry.remove('/first');
  assert.deepEqual(disposed, ['/first']);
  assert.equal(registry.get('/first'), undefined);
  assert.equal(registry.selected, second);
  assert.notEqual(select('/first'), first);
  await registry.dispose();
  assert.equal([...registry.values()].length, 0);
  assert.equal(registry.selected, undefined);
  assert.deepEqual(disposed, ['/first', '/second', '/first']);
});

test('asynchronous work cannot reacquire a removed runtime even when its worktree is reopened', async () => {
  const { registry, select } = fixture(), hold = gate();
  const first = select('/first');
  const pending = registry.within(first, async () => {
    await hold.promise;
    assert.throws(() => registry.require());
    assert.throws(() => registry.workspace);
  });
  await registry.remove('/first');
  assert.equal(registry.contains(first), false);
  const replacement = select('/first');
  assert.equal(registry.contains(replacement), true);
  hold.release(); await pending;
  assert.equal(registry.require(), replacement);
});

test('deletion reservation blocks only its target and release restores an unchanged runtime', () => {
  const { registry, select } = fixture();
  const first = select('/first'), second = select('/second');
  assert.equal(registry.reserveDeletion(first), true);
  assert.equal(registry.contains(first), false);
  assert.equal(registry.get('/first'), undefined);
  assert.equal(registry.require(), second, 'another runtime remains usable');
  assert.equal(registry.reserveDeletion(first), false);
  registry.releaseDeletion(first);
  assert.equal(registry.contains(first), true);
  assert.equal(registry.get('/first'), first);
});

test('removing a reserved runtime does not let a stale reservation revive it', async () => {
  const { registry, select } = fixture();
  const first = select('/first'); select('/second');
  assert.equal(registry.reserveDeletion(first), true);
  await registry.remove('/first');
  registry.releaseDeletion(first);
  assert.equal(registry.contains(first), false);
  assert.equal(registry.get('/first'), undefined);
});

function windowsFixture() {
  type View = { path: string; workspace: WorkspaceConversations; selected?: ConversationRuntime };
  const scope = new AsyncLocalStorage<View>();
  const views: View[] = [];
  const disposed: string[] = [];
  const currentView = () => {
    const current = scope.getStore();
    assert.ok(current, 'A window scope is required.');
    return current;
  };
  const registry = new ConversationRegistry({
    workspace: () => currentView().workspace,
    selected: () => currentView().selected,
    setSelected: runtime => { currentView().selected = runtime; },
    create: conversations => ({ conversations, active: false, dispose: async () => { disposed.push(conversations.context().workspacePath); } } as unknown as ConversationRuntime),
    removed: runtime => { for (const view of views) if (view.selected === runtime) view.selected = undefined; },
  });
  function window(path: string) {
    const view = { path } as View;
    const snapshot = (path: string) => ({ context: () => ({ workspacePath: path }) } as WorkspaceConversations);
    view.workspace = {
      context: () => ({ workspacePath: view.path }),
      forkCurrent: () => snapshot(view.path),
    } as WorkspaceConversations;
    views.push(view);
    return {
      view,
      within: <T>(work: () => T) => scope.run(view, work),
      select: (path: string) => scope.run(view, () => { view.path = path; return registry.select(); }),
    };
  }
  return { registry, window, disposed };
}

test('windows select independently and reuse the same conversation runtime', () => {
  const { registry, window } = windowsFixture();
  const first = window('/project/conversation-one'), second = window('/project/conversation-one');
  const shared = first.select('/project/conversation-one');
  assert.equal(second.select('/project/conversation-one'), shared);
  const other = second.select('/project/conversation-two');
  assert.notEqual(other, shared);
  first.within(() => {
    assert.equal(registry.selected, shared);
    assert.equal(registry.current, shared);
  });
  second.within(() => assert.equal(registry.current, other));
  assert.equal([...registry.values()].length, 2);
  assert.equal(second.select('/project/conversation-one'), shared);
});

test('parallel window calls retain their own runtime and window selection across awaits', async () => {
  const { registry, window } = windowsFixture(), hold = gate();
  const first = window('/first'), second = window('/second');
  const firstRuntime = first.select('/first'), secondRuntime = second.select('/second');
  const calls = [first, second].map((view, index) => view.within(() => registry.within(registry.selected, async () => {
    await hold.promise;
    const expected = index === 0 ? firstRuntime : secondRuntime;
    assert.equal(registry.current, expected);
    assert.equal(registry.workspace, expected.conversations);
    assert.equal(registry.selected, index === 0 ? replacement : secondRuntime);
  })));
  const replacement = first.select('/third');
  hold.release();
  await Promise.all(calls);
});

test('queued navigation remains scoped to its window when another window navigates first', async () => {
  const { registry, window } = windowsFixture(), hold = gate(), started = gate();
  const first = window('/shared'), second = window('/shared');
  const original = first.select('/shared'); second.select('/shared');
  const navigation = first.within(() => registry.within(original, () => registry.navigate(async () => {
    assert.equal(registry.workspace, first.view.workspace);
    started.release(); await hold.promise;
    first.select('/first-next');
  })));
  await started.promise;
  const following = second.within(() => registry.within(original, () => registry.navigate(() => {
    assert.equal(registry.workspace, second.view.workspace);
    assert.equal(registry.selected, original);
    second.select('/second-next');
  })));
  hold.release(); await Promise.all([navigation, following]);
  first.within(() => assert.equal(registry.selected?.conversations.context().workspacePath, '/first-next'));
  second.within(() => assert.equal(registry.selected?.conversations.context().workspacePath, '/second-next'));
});

test('a stale navigation from one window cannot change its latest selection', async () => {
  const { registry, window } = windowsFixture(), hold = gate(), started = gate();
  const first = window('/shared'), second = window('/shared');
  const original = first.select('/shared'); second.select('/shared');
  const navigation = first.within(() => registry.within(original, () => registry.navigate(async () => {
    started.release(); await hold.promise;
    first.select('/first-next');
  })));
  await started.promise;
  let staleRan = false;
  const stale = first.within(() => registry.within(original, () => registry.navigate(() => { staleRan = true; })));
  const rejected = assert.rejects(stale);
  hold.release(); await navigation; await rejected;
  assert.equal(staleRan, false);
  second.within(() => assert.equal(registry.selected, original));
});

test('removal retires a shared runtime in every window without disturbing other conversations', async () => {
  const { registry, window, disposed } = windowsFixture();
  const first = window('/shared'), second = window('/shared'), third = window('/other');
  const shared = first.select('/shared'); second.select('/shared');
  const other = third.select('/other');
  await third.within(() => registry.remove('/shared'));
  assert.equal(registry.contains(shared), false);
  first.within(() => assert.equal(registry.selected, undefined));
  second.within(() => assert.equal(registry.selected, undefined));
  third.within(() => assert.equal(registry.selected, other));
  assert.deepEqual(disposed, ['/shared']);
  await first.within(() => registry.dispose());
  third.within(() => assert.equal(registry.selected, undefined));
  assert.deepEqual(disposed, ['/shared', '/other']);
});

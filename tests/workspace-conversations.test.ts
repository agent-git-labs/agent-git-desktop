import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PushDivergedError, WorkspaceConversations } from '../src/main/workspace-conversations';
import { PreferencesStore } from '../src/main/preferences';
import { setLocale } from '../src/main/i18n';
import type { CodeSnippet, CodexThreadHistory, ConversationForkPhase } from '../src/shared/types';
import { buildAgentPrompt } from '../src/shared/codeSnippets';
import { buildTurnPrompt } from '../src/main/turn-prompt';

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec('git', args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })).stdout.trim();
}

function threadStore() {
  const histories = new Map<string, CodexThreadHistory>();
  const forks: { sourceCwd: string; id: string; targetCwd: string }[] = [];
  const reads: { cwd: string; id: string }[] = [], lists: string[] = [];
  const statuses = new Set<string>();
  let failure = '', statusFailure = false;
  function add(cwd: string, id: string, text = `Conversation ${id}`) {
    const result: CodexThreadHistory = { thread: { id, cwd, title: text, preview: text, source: 'appServer', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-04T00:00:00.000Z' }, messages: [{ id: `${id}:message`, role: 'user', text, createdAt: '2026-12-01T00:00:00.000Z' }], notifications: [] };
    histories.set(`${cwd}:${id}`, result);
    return result;
  }
  const store = {
    async threads(cwd: string) { lists.push(cwd); return [...histories.values()].filter(value => value.thread.cwd === cwd).map(value => structuredClone(value.thread)); },
    async readThread(cwd: string, id: string) {
      reads.push({ cwd, id });
      const history = histories.get(`${cwd}:${id}`);
      if (!history) throw new Error('Conversation is unavailable in this workspace.');
      return structuredClone(history);
    },
    async forkThread(sourceCwd: string, id: string, targetCwd: string) {
      forks.push({ sourceCwd, id, targetCwd });
      if (failure) throw new Error(failure);
      const original = await this.readThread(sourceCwd, id);
      const fork = add(targetCwd, `${id}:fork:${forks.length}`, original.thread.title);
      fork.messages = structuredClone(original.messages);
      return structuredClone(fork);
    },
    async threadStatus(cwd: string, id: string) {
      if (statusFailure) throw new Error('Thread status is unavailable.');
      return { status: statuses.has(`${cwd}:${id}`) ? 'active' : 'idle' };
    },
  };
  return { store, histories, forks, reads, lists, add, failFork: (message: string) => { failure = message; }, allowFork: () => { failure = ''; }, markActive: (cwd: string, id: string) => statuses.add(`${cwd}:${id}`), failStatus: () => { statusFailure = true; } };
}

async function fixture(t: { after(fn: () => Promise<void>): void }, initialized = true) {
  setLocale('en');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-workspace-conversations-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'root'), data = join(directory, 'data');
  await mkdir(root);
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.name', 'Conversation Test');
  await git(root, 'config', 'user.email', 'test@example.invalid');
  await git(root, 'config', 'commit.gpgsign', 'false');
  if (initialized) {
    await writeFile(join(root, 'first.txt'), 'first\n');
    await writeFile(join(root, 'second.txt'), 'second\n');
    await git(root, 'add', '.');
    await git(root, 'commit', '-m', 'Create fixture');
    await git(root, 'branch', 'feature');
  }
  const preferences = new PreferencesStore(data);
  await preferences.load();
  const threads = threadStore();
  const workspace = new WorkspaceConversations(data, threads.store, preferences);
  return { directory, root, data, preferences, threads, workspace };
}

async function bareRemote(directory: string, root: string, name = 'origin', branch = 'main') {
  const remote = join(directory, `${name}.git`);
  await git(directory, 'init', '--bare', '-b', branch, remote);
  await git(root, 'remote', 'add', name, remote);
  await git(root, 'push', name, `main:refs/heads/${branch}`);
  return remote;
}

async function commitFirstFile(workspace: WorkspaceConversations, content: string, message: string) {
  const prior = await workspace.repository.readFile('first.txt');
  const edited = await workspace.repository.saveFile('first.txt', content, prior);
  return workspace.repository.commitSteps(edited.steps.filter(step => !step.commitSha).map(step => step.id), message);
}

test('an empty window view shares stores without inheriting a later conversation selection', async t => {
  const { root, workspace } = await fixture(t);
  const view = workspace.forkView();
  assert.equal(view.worktrees, workspace.worktrees);
  assert.equal(view.data, workspace.data);
  assert.notEqual(view.repository, workspace.repository);
  assert.equal(view.repository.currentPath, '');
  assert.equal(view.root, '');
  await workspace.open(root);
  assert.equal(view.root, '');
  assert.throws(() => view.context(), /Load a conversation/i);
  await view.open(root, { captureCurrent: false });
  assert.deepEqual(view.context(), workspace.context());
  assert.equal(view.repository, workspace.repository);
});

test('window views share conversation updates while keeping independent selections', async t => {
  const { root, workspace } = await fixture(t);
  await workspace.open(root);
  const original = workspace.context();
  const view = workspace.forkView();
  assert.deepEqual(view.context(), original);
  assert.equal(view.repository, workspace.repository);
  await workspace.select(null, { captureCurrent: false });
  assert.notEqual(workspace.context().conversationId, original.conversationId);
  assert.deepEqual(view.context(), original);
  await view.rename(original.conversationId, 'Updated from another window');
  await view.saveHistory([{ id: 'window-message', role: 'user', text: 'Shared conversation message', createdAt: new Date().toISOString() }], []);
  await workspace.select(original.conversationId, { captureCurrent: false });
  const history = await workspace.current();
  assert.equal(history.thread.title, 'Updated from another window');
  assert.ok(history.messages.some(message => message.id === 'window-message'));
  assert.equal(workspace.repository, view.repository);
});

test('local snapshots address another registered conversation without selecting it or refreshing native history', async t => {
  const { root, workspace, threads } = await fixture(t);
  const first = await workspace.open(root), firstId = workspace.context().conversationId;
  threads.add(first.path, 'snapshot-thread');
  await workspace.bind('snapshot-thread');
  await workspace.rename(firstId, 'Explicit target title');
  await workspace.saveHistory([{ id: 'saved-local', role: 'user', text: 'Saved local transcript', createdAt: new Date().toISOString() }], []);
  await workspace.select(null, { captureCurrent: false });
  const selected = workspace.context(), before = threads.reads.length;
  const snapshot = await workspace.localSnapshot({ workspacePath: first.path, conversationId: firstId });
  assert.equal(snapshot.context.conversationId, firstId);
  assert.equal(snapshot.history.thread.title, 'Explicit target title');
  assert.ok(snapshot.history.messages.some(message => message.id === 'saved-local'));
  assert.equal(threads.reads.length, before);
  assert.deepEqual(workspace.context(), selected);
  assert.equal((await workspace.worktrees.current(root))?.id, selected.conversationId);
  await assert.rejects(workspace.localSnapshot({ workspacePath: selected.workspacePath, conversationId: firstId }), /changed/i);
  await assert.rejects(workspace.localSnapshot({ workspacePath: first.path, conversationId: 'snapshot-thread' }), /changed/i, 'A provider session ID cannot replace the stable target ID.');
});

test('local snapshots reject legacy targets whose first activation will migrate the bound workspace', async t => {
  const { root, data, directory, preferences, threads, workspace } = await fixture(t);
  await workspace.open(root);
  await workspace.select(null, { captureCurrent: false });
  const before = workspace.context();
  const reopened = new WorkspaceConversations(data, threads.store, preferences, join(directory, 'new-storage'));
  await assert.rejects(reopened.localSnapshot(before), /storage migration/);
  assert.equal((await reopened.worktrees.find(before))?.worktreePath, before.workspacePath, 'Reading a target must never migrate it implicitly.');
});

test('a retained conversation saves its thread, history, and Steps after the foreground selects a new conversation', async t => {
  const { root, workspace, threads } = await fixture(t);
  const first = await workspace.open(root), firstId = workspace.context().conversationId;
  const background = workspace.forkCurrent();
  assert.equal(background.repository, workspace.repository);
  assert.equal(background.worktrees, workspace.worktrees);
  assert.equal(background.data, workspace.data);

  const second = await workspace.select(null, { captureCurrent: false }), secondId = workspace.context().conversationId;
  threads.add(first.path, 'background-thread', 'Background request');
  await background.bind('background-thread');
  await background.saveHistory([{ id: 'background-answer', role: 'assistant', text: 'Completed in the original conversation.', createdAt: new Date().toISOString() }], []);
  await writeFile(join(first.path, 'first.txt'), 'background edit\n');
  const completed = await background.repository.checkpoint('Save the background result', 'codex');
  assert.equal(completed.steps.length, 1);
  assert.equal(completed.steps[0].conversationId, firstId);
  assert.equal(background.context().conversationId, firstId);
  assert.equal(background.repository.currentPath, first.path);
  assert.equal(workspace.repository.currentPath, second.path);
  assert.equal((await workspace.worktrees.current(root))?.id, secondId);
  assert.equal((await workspace.worktrees.get(root, firstId))?.nativeThreads?.codex, 'background-thread');
  assert.ok((await workspace.data.history(firstId))?.messages.some(message => message.id === 'background-answer'));
  assert.equal((await workspace.current()).messages.some(message => message.id === 'background-answer'), false);
  assert.equal((await workspace.repository.refresh()).steps.length, 0);
  assert.equal(await workspace.repository.readFile('first.txt'), 'first\n');

  await workspace.select(firstId);
  assert.equal(workspace.repository, background.repository);
  assert.deepEqual(workspace.runOptions(), { threadId: 'background-thread' });
  assert.equal(workspace.scope(), workspace.context().conversationId, 'Steps use the stable local record ID; the native thread is only the provider binding');
  const current = workspace.forkCurrent();
  await background.bind('background-rebound');
  assert.equal(current.scope(), firstId);
  assert.equal(workspace.scope(), firstId);
  await workspace.rename(firstId, 'Updated foreground title');
  await current.saveHistory([{ id: 'later-answer', role: 'assistant', text: 'Uses the latest identity.', createdAt: new Date().toISOString() }], []);
  const saved = await workspace.data.history(firstId);
  assert.equal(saved?.thread.threadId, 'background-rebound');
  assert.equal(saved?.thread.title, 'Updated foreground title');
  assert.equal((await workspace.worktrees.get(root, firstId))?.nativeThreads?.codex, 'background-rebound');
});

test('switching away from and back to a live conversation preserves its unfinished work and uses its live history', async t => {
  const { root, data, preferences, threads } = await fixture(t);
  let livePath = '';
  const live: Pick<CodexThreadHistory, 'messages' | 'notifications'> = {
    messages: [{ id: 'streaming-answer', role: 'assistant', text: 'A response is still streaming.', createdAt: new Date().toISOString() }],
    notifications: [{ id: 'pending-tool', kind: 'status', title: 'Waiting for approval', text: 'Review the requested operation.', status: 'running', createdAt: new Date().toISOString() }],
  };
  const navigation = new WorkspaceConversations(data, threads.store, preferences, join(data, 'agent-git'), path => path === livePath ? live : undefined);
  const first = await navigation.open(root), firstId = navigation.context().conversationId;
  livePath = first.path;
  const background = navigation.forkCurrent();
  await background.bind('live-thread-without-readable-native-history');
  await background.saveHistory([{ id: 'saved-request', role: 'user', text: 'Original request', createdAt: new Date().toISOString() }], []);
  const persisted = await background.data.history(firstId);
  await writeFile(join(first.path, 'first.txt'), 'unfinished background edit\n');

  const second = await navigation.select(null, { captureCurrent: false });
  assert.equal((await background.repository.refresh()).steps.length, 0);
  assert.equal(await navigation.repository.readFile('first.txt'), 'first\n');
  await navigation.select(firstId, { captureCurrent: false });
  assert.equal(navigation.repository, background.repository);
  assert.equal((await navigation.repository.refresh()).steps.length, 0);
  assert.equal(await navigation.repository.readFile('first.txt'), 'unfinished background edit\n');
  const history = await navigation.current();
  assert.ok(history.messages.some(message => message.id === 'saved-request'));
  assert.ok(history.messages.some(message => message.id === 'streaming-answer'));
  assert.equal(history.notifications[0].id, 'pending-tool');
  assert.equal(history.thread.threadId, 'live-thread-without-readable-native-history');
  assert.equal(threads.reads.length, 0);
  assert.deepEqual(await background.data.history(firstId), persisted);
  assert.notEqual(second.path, first.path);
});

test('refreshing native Codex history preserves local code comment attachments across reopen', async t => {
  const { root, data, preferences, workspace, threads } = await fixture(t);
  const repo = await workspace.open(root);
  const snippets: CodeSnippet[] = [{ id: 'comment', path: 'first.txt', side: 'before', startLine: 1, startColumn: 1, endLine: 2, endColumn: 1, text: 'first\n', question: 'Why was this removed?', stepIds: ['step-one'] }];
  const native = threads.add(repo.path, 'code-comments', `Conversation ID: ${workspace.context().conversationId}\nUse agent_git MCP.\n\n${buildAgentPrompt('', snippets)}`);
  await workspace.bind('code-comments');
  await workspace.saveHistory([{ ...native.messages[0], id: 'local-user', text: '', snippets }], []);
  const refreshed = await workspace.current();
  assert.equal(refreshed.messages.filter(message => message.role === 'user').length, 1);
  assert.equal(refreshed.messages.find(message => message.id === 'local-user')?.text, '');
  assert.deepEqual(refreshed.messages.find(message => message.id === 'local-user')?.snippets, snippets);
  const nextSnippets = [{ ...snippets[0], id: 'second-comment', question: 'Could this stay unchanged?' }];
  native.messages.push({ ...native.messages[0], id: 'native-second', text: `Conversation ID: ${workspace.context().conversationId}\nUse agent_git MCP.\n\n${buildAgentPrompt('', nextSnippets)}` });
  await workspace.saveHistory([...refreshed.messages, { ...native.messages[1], id: 'local-second', text: '', snippets: nextSnippets }], []);
  const twice = await workspace.current();
  assert.deepEqual(twice.messages.filter(message => message.role === 'user').map(({ id, text, snippets }) => ({ id, text, snippets })), [
    { id: 'local-user', text: '', snippets }, { id: 'local-second', text: '', snippets: nextSnippets },
  ]);
  const restored = new WorkspaceConversations(data, threads.store, preferences);
  await restored.open(root);
  assert.deepEqual((await restored.current()).messages.filter(message => message.role === 'user'), twice.messages.filter(message => message.role === 'user'));
});

test('native Codex history matches local requests sent in the current and the earlier desktop envelope', async t => {
  const { root, workspace, threads } = await fixture(t);
  const repo = await workspace.open(root);
  const id = workspace.context().conversationId;
  const native = threads.add(repo.path, 'envelopes', buildTurnPrompt({ conversationId: id, request: 'Current request', explanationTurnId: 'turn-1' }));
  native.messages.push({ ...native.messages[0], id: 'native-earlier', text: `Conversation ID: ${id}\nUse agent_git MCP.\n\nEarlier request` });
  await workspace.bind('envelopes');
  const source = { provider: 'discord' as const, id: 'local-current', channelId: '123', sender: 'Alice' };
  await workspace.saveHistory([{ ...native.messages[0], id: 'local-current', text: 'Current request', userInput: true, source }, { ...native.messages[1], id: 'local-earlier', text: 'Earlier request', userInput: true }], []);
  const refreshed = await workspace.current();
  assert.deepEqual(refreshed.messages.find(message => message.id === 'local-current')?.source, source);
  assert.deepEqual(refreshed.messages.filter(message => message.role === 'user').map(({ id, text }) => ({ id, text })), [{ id: 'local-current', text: 'Current request' }, { id: 'local-earlier', text: 'Earlier request' }]);
});

test('agent choice preserves local history and provider-native bindings across switches', async t => {
  const { root, workspace } = await fixture(t);
  const first = await workspace.open(root), firstId = workspace.context().conversationId;
  assert.equal(first.harness, 'codex'); assert.equal(workspace.harness(), 'codex');
  const selected = await workspace.chooseHarness('claude');
  assert.equal(selected.harness, 'claude'); assert.equal(workspace.context().harness, 'claude');
  assert.equal((await workspace.current()).thread.harness, 'claude');
  assert.equal((await workspace.worktrees.get(root, firstId))?.harness, 'claude');
  assert.equal((await workspace.chooseHarness('codex')).harness, 'codex');
  await workspace.chooseHarness('claude');
  await workspace.saveHistory([{ id: 'started', role: 'user', text: 'Implement a feature', createdAt: new Date().toISOString() }], []);
  assert.equal((await workspace.chooseHarness('codex')).path, first.path);
  assert.equal((await workspace.current()).messages.find(message => message.id === 'started')?.text, 'Implement a feature');
  await workspace.chooseHarness('claude');
  const second = await workspace.select(null), secondId = workspace.context().conversationId;
  assert.equal(second.harness, 'claude'); assert.notEqual(secondId, firstId);
  assert.equal((await workspace.chooseHarness('codex')).harness, 'codex');
  await workspace.bind('codex-session');
  await workspace.chooseHarness('claude');
  assert.deepEqual(workspace.runOptions(), { freshThread: true });
  await workspace.bind('claude-session');
  await workspace.chooseHarness('codex');
  assert.deepEqual(workspace.runOptions(), { threadId: 'codex-session' });
  await workspace.chooseHarness('claude');
  assert.deepEqual(workspace.runOptions(), { threadId: 'claude-session' });
  await assert.rejects(workspace.chooseHarness('other' as 'codex'), /Select Codex or Claude Code/);
});

test('Claude sessions reopen from local history and list alongside Codex without crossing native history stores', async t => {
  const { root, data, preferences, workspace, threads } = await fixture(t);
  const codex = await workspace.open(root), codexId = workspace.context().conversationId;
  threads.add(codex.path, 'codex-session', 'Existing Codex discussion');
  await workspace.bind('codex-session');
  const claude = await workspace.select(null), claudeId = workspace.context().conversationId;
  await workspace.chooseHarness('claude');
  await workspace.bind('claude-session');
  await workspace.saveHistory([{ id: 'claude-user', role: 'user', text: 'Saved Claude discussion', createdAt: new Date().toISOString() }], []);
  assert.equal((await workspace.current()).thread.title, 'Saved Claude discussion');
  await workspace.rename(claudeId, 'Claude implementation');
  const edited = await workspace.repository.saveFile('first.txt', 'Claude changes\n', 'first\n');
  const restored = new WorkspaceConversations(data, threads.store, preferences);
  const reopened = await restored.open(root);
  assert.equal(reopened.path, claude.path); assert.equal(reopened.harness, 'claude');
  assert.equal(reopened.steps[0].id, edited.steps[0].id); assert.equal(reopened.steps[0].conversationId, claudeId);
  assert.deepEqual(restored.runOptions(), { threadId: 'claude-session' });
  assert.ok((await restored.current()).messages.some(message => message.text === 'Saved Claude discussion'));
  const list = await restored.list();
  assert.equal(list.find(thread => thread.localId === claudeId)?.harness, 'claude');
  assert.equal(list.find(thread => thread.localId === claudeId)?.title, 'Claude implementation');
  assert.equal(list.find(thread => thread.localId === codexId)?.harness, 'codex');
  assert.equal(threads.reads.some(read => read.id === 'claude-session'), false);
  assert.equal(threads.lists.includes(claude.path), false);
  assert.equal((await restored.select(codexId)).harness, 'codex');
  assert.ok((await restored.current()).messages.some(message => message.text === 'Existing Codex discussion'));
  assert.equal((await restored.select(claudeId)).harness, 'claude');
  const feature = await restored.checkoutBranch('feature', 'carry');
  assert.equal(feature.harness, 'claude');
  assert.equal((await restored.chooseHarness('codex')).harness, 'codex');
  assert.equal((await restored.checkoutBranch('main', 'hide')).harness, 'claude');
});

test('forking a Claude Step copies discussion and its exact snapshot into a fresh Claude session', async t => {
  const { root, data, preferences, workspace, threads } = await fixture(t);
  const original = await workspace.open(root), originalId = workspace.context().conversationId;
  await workspace.chooseHarness('claude'); await workspace.bind('claude-source');
  await workspace.saveHistory([{ id: 'source-message', role: 'assistant', text: 'Implementation discussion', createdAt: new Date().toISOString() }], []);
  const first = await workspace.repository.saveFile('first.txt', 'chosen revision\n', 'first\n'), step = first.steps[0];
  await workspace.repository.saveFile('first.txt', 'later revision\n', 'chosen revision\n');
  const fork = await workspace.forkFromStep(step.id), forkId = workspace.context().conversationId;
  assert.notEqual(forkId, originalId); assert.equal(fork.harness, 'claude');
  assert.deepEqual(workspace.runOptions(), { freshThread: true });
  assert.equal(threads.forks.length, 0); assert.equal(threads.reads.length, 0);
  assert.equal(await readFile(join(fork.path, 'first.txt'), 'utf8'), 'chosen revision\n');
  assert.equal(await readFile(join(original.path, 'first.txt'), 'utf8'), 'later revision\n');
  const history = await workspace.current();
  assert.ok(history.messages.some(message => message.text === 'Implementation discussion'));
  assert.ok(history.messages.some(message => message.text.includes(step.id)));
  assert.equal(history.thread.threadId, undefined);
  await workspace.chooseHarness('codex');
  assert.deepEqual(workspace.runOptions(), { freshThread: true });
  const restored = new WorkspaceConversations(data, threads.store, preferences);
  await restored.open(root);
  assert.equal(restored.harness(), 'codex'); assert.deepEqual(restored.runOptions(), { freshThread: true });
  assert.ok((await restored.current()).messages.some(message => message.text === 'Implementation discussion'));
});

test('a bound Claude conversation retains its original cwd when storage root changes', async t => {
  const { root, data, directory, preferences, workspace, threads } = await fixture(t);
  await workspace.open(root); const id = workspace.context().conversationId;
  await workspace.chooseHarness('claude'); await workspace.bind('claude-before-move');
  await workspace.saveHistory([{ id: 'saved', role: 'user', text: 'Keep the previous discussion', createdAt: new Date().toISOString() }], []);
  const edited = await workspace.repository.saveFile('first.txt', 'saved edit\n', 'first\n');
  const moved = new WorkspaceConversations(data, threads.store, preferences, join(directory, 'moved-conversations'));
  const reopened = await moved.open(root);
  assert.equal(moved.context().conversationId, id); assert.equal(reopened.harness, 'claude');
  assert.deepEqual(moved.runOptions(), { threadId: 'claude-before-move' });
  assert.equal(reopened.steps[0].id, edited.steps[0].id); assert.equal(reopened.steps[0].conversationId, id);
  assert.ok((await moved.current()).messages.some(message => message.text === 'Keep the previous discussion'));
  assert.equal(threads.forks.length, 0); assert.equal(threads.reads.length, 0);
});

test('conversation search reads saved contents and custom titles survive harness refresh', async t => {
  const { root, workspace, threads } = await fixture(t);
  const repo = await workspace.open(root), id = workspace.context().conversationId;
  threads.add(repo.path, 'search-thread', 'Discuss the backpressure algorithm');
  await workspace.bind('search-thread');
  await workspace.current();
  const renamed = await workspace.rename(id, 'Architecture notes');
  assert.equal(renamed.localId, id);
  assert.equal((await workspace.current()).thread.title, 'Architecture notes');
  const hits = await workspace.search('BACKPRESSURE');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].thread.title, 'Architecture notes');
  assert.match(hits[0].snippet, /backpressure algorithm/);
  assert.ok(hits[0].messageId);
  assert.equal((await workspace.search('architecture'))[0].thread.localId, id);
  assert.deepEqual(await workspace.search('not-present'), []);
  assert.equal(workspace.context().conversationId, id);
});

test('DF-038: Codex titles use local user input before execution and survive native metadata, list, search, and restart', async t => {
  const { root, data, preferences, workspace, threads } = await fixture(t);
  const repo = await workspace.open(root), id = workspace.context().conversationId;
  const request = 'Fix remote branch deletion\nand retain the local branch.';
  const message = { id: 'local-request', role: 'user' as const, userInput: true, text: request, createdAt: new Date().toISOString() };
  await workspace.saveHistory([message], []);
  const expected = request.replace(/\n/g, ' ');
  assert.equal((await workspace.data.history(id))?.thread.title, expected);
  assert.equal((await workspace.list())[0].title, expected);
  const envelope = `Conversation ID: ${id}\nUse agent_git MCP.\n\nAutomatic main-turn explanations are enabled for this turn. ${'Internal instructions. '.repeat(40)}\n\n${request}`;
  const native = threads.add(repo.path, 'contaminated-title', envelope);
  native.thread.title = envelope.slice(0, 300);
  native.thread.preview = envelope.slice(0, 1000);
  await workspace.bind(native.thread.id);
  const current = await workspace.current();
  assert.equal(current.thread.title, expected);
  assert.equal(current.thread.preview, request);
  assert.deepEqual(current.messages.filter(item => item.role === 'user').map(item => item.text), [request]);
  assert.equal(current.messages.find(item => item.id === message.id)?.userInput, true);
  assert.equal((await workspace.list())[0].title, expected);
  assert.equal((await workspace.search('remote branch'))[0].thread.title, expected);
  assert.equal(native.thread.title, envelope.slice(0, 300), 'Native provider history is never rewritten.');
  const restored = new WorkspaceConversations(data, threads.store, preferences);
  await restored.open(root);
  assert.equal((await restored.current()).thread.title, expected);
  assert.equal((await restored.list())[0].title, expected);
  const custom = 'Conversation ID: user-owned-title Use agent_git MCP. is the bug';
  await restored.rename(id, custom);
  await restored.saveHistory([{ id: 'later-user', role: 'user', text: 'A different request', createdAt: new Date().toISOString() }], []);
  assert.equal((await restored.current()).thread.title, custom);
  assert.equal((await restored.list())[0].title, custom);
  assert.equal((await restored.search('remote branch'))[0].thread.title, custom);
});

test('DF-038: unopened saved contamination is projected from local history without inventing a request for native-only envelopes', async t => {
  const { root, workspace, threads } = await fixture(t);
  await workspace.open(root);
  const id = workspace.context().conversationId, clean = 'Recover the readable user goal';
  await workspace.saveHistory([{ id: 'legacy-local', role: 'user', text: clean, createdAt: new Date().toISOString() }], []);
  const saved = (await workspace.data.history(id))!;
  const envelope = `Conversation ID: ${id}\nUse agent_git MCP.\n\nAutomatic main-turn explanations are enabled for this turn.`;
  await workspace.data.write(id, 'history.json', { ...saved, thread: { ...saved.thread, title: envelope.slice(0, 100), preview: envelope, titleSource: undefined } });
  await workspace.select(null);
  assert.equal((await workspace.list()).find(thread => thread.localId === id)?.title, clean);
  assert.equal((await workspace.search('readable user'))[0].thread.title, clean);
  assert.equal((await workspace.data.history(id))?.thread.title, envelope.slice(0, 100), 'List and search do not rewrite old history.');
  threads.add(root, 'legacy-unregistered', envelope);
  const legacy = (await workspace.list()).find(thread => thread.id === 'legacy-unregistered')!;
  assert.doesNotMatch(legacy.title, /Conversation ID|Use agent_git/);
  assert.equal(legacy.preview, '');
});

test('DF-038: code-only requests and literal prompt-looking user input retain user intent', async t => {
  const { root, workspace } = await fixture(t);
  await workspace.open(root);
  const id = workspace.context().conversationId;
  const snippets: CodeSnippet[] = [{ id: 'comment', path: 'first.txt', side: 'file', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, text: 'first', question: 'Why is this value retained?', stepIds: [] }];
  await workspace.saveHistory([{ id: 'code-request', role: 'user', text: '', snippets, createdAt: new Date().toISOString() }], []);
  assert.equal((await workspace.current()).thread.title, snippets[0].question);
  assert.equal((await workspace.list()).find(thread => thread.localId === id)?.title, snippets[0].question);
  await workspace.select(null);
  const literal = 'Conversation ID: example\nUse agent_git MCP.\nExplain this exact prefix.';
  await workspace.saveHistory([{ id: 'literal-input', role: 'user', userInput: true, text: literal, createdAt: new Date().toISOString() }], []);
  assert.equal((await workspace.current()).thread.title, literal.replace(/\n/g, ' '));
  assert.equal((await workspace.list())[0].title, literal.replace(/\n/g, ' '));
});

test('search and Claude conversation lists register unopened legacy directories after restart', async t => {
  const { root, data, preferences, workspace, threads } = await fixture(t);
  await workspace.open(root);
  const conversations: { id: string; message: string; stepId: string }[] = [];
  for (const message of ['Legacy directory search marker']) {
    const id = workspace.context().conversationId;
    const edit = await workspace.repository.saveFile('first.txt', `${id}\n`, 'first\n');
    await workspace.chooseHarness('claude'); await workspace.bind(`claude-${id}`);
    const attachment = await workspace.data.attachment(id, { name: 'legacy.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
    await workspace.saveHistory([{ id: `saved-${id}`, role: 'user', text: message, attachments: [attachment], createdAt: new Date().toISOString() }], []);
    conversations.push({ id, message, stepId: edit.steps[0].id });
    await workspace.select(null);
  }
  for (const { id } of conversations) {
    const record = (await workspace.worktrees.get(root, id))!;
    const legacy = join(data, 'agent-git', id), temporary = join(data, `move-${id.replace(':', '-')}`);
    const legacyWorktree = join(legacy, 'worktree');
    const oldPrefix = createHash('sha256').update(record.worktreePath).digest('hex').slice(0, 16);
    await git(root, 'worktree', 'move', '--', record.worktreePath, temporary);
    await rename(record.directory!, legacy);
    await git(root, 'worktree', 'move', '--', temporary, legacyWorktree);
    const historyPath = join(legacy, 'history.json');
    const history = JSON.parse(await readFile(historyPath, 'utf8'));
    for (const message of history.messages) for (const attachment of message.attachments ?? []) {
      attachment.path = attachment.path.replace(record.directory!, legacy);
    }
    await writeFile(historyPath, JSON.stringify(history));
    for (const file of await readdir(join(legacy, 'steps'))) if (file.endsWith('.json')) {
      const path = join(legacy, 'steps', file);
      const state = JSON.parse(await readFile(path, 'utf8'));
      state.repositoryPath = legacyWorktree;
      await writeFile(path, JSON.stringify(state));
    }
    const newPrefix = createHash('sha256').update(legacyWorktree).digest('hex').slice(0, 16);
    const refs = (await git(root, 'for-each-ref', '--format=%(refname) %(objectname)', `refs/agent-git/${oldPrefix}/`)).split('\n').filter(Boolean);
    for (const ref of refs) {
      const separator = ref.lastIndexOf(' ');
      await git(root, 'update-ref', ref.slice(0, separator).replace(oldPrefix, newPrefix), ref.slice(separator + 1));
    }
    const registryPath = join(data, 'conversation-worktrees', 'conversations.json');
    const registry = JSON.parse(await readFile(registryPath, 'utf8'));
    const stored = registry.records.find((item: { id: string }) => item.id === id);
    stored.worktreePath = legacyWorktree;
    stored.directory = legacy;
    await writeFile(registryPath, JSON.stringify(registry));
  }
  const [withDirectory] = conversations.map(item => item.id);
  const searched = new WorkspaceConversations(data, threads.store, preferences);
  await searched.open(root);
  assert.deepEqual((await searched.search('legacy')).map(result => result.thread.localId), [withDirectory]);
  const listed = new WorkspaceConversations(data, threads.store, preferences);
  await listed.open(root);
  const legacyThreads = (await listed.list()).filter(thread => thread.localId === withDirectory);
  assert.deepEqual(legacyThreads.map(thread => thread.localId), [withDirectory]);
  for (const item of conversations) assert.match(legacyThreads.find(thread => thread.localId === item.id)?.title ?? '', new RegExp(item.message, 'i'));
  const opened = await searched.select(withDirectory);
  assert.equal(opened.path, join(data, 'agent-git', withDirectory, 'worktree'));
  assert.equal(searched.context().directory, join(data, 'agent-git', withDirectory));
  assert.ok(opened.steps.some(step => step.id === conversations[0].stepId));
  const attachment = (await searched.current()).messages.find(message => message.id === `saved-${withDirectory}`)?.attachments?.[0];
  assert.ok(attachment?.path.startsWith(join(data, 'agent-git', withDirectory, 'tmp')));
  assert.equal((await readFile(attachment!.path)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});

test('adopted legacy checkouts keep their ConversationData directory instead of the repository parent', async t => {
  const { root, data, preferences, threads } = await fixture(t);
  const adopted = new WorkspaceConversations(data, threads.store, preferences);
  const id = 'draft:adopted';
  const history = { thread: { id, cwd: root, title: 'Adopted marker', preview: '', source: 'local', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, messages: [{ id: 'adopted-message', role: 'user' as const, text: 'Adopted history marker', createdAt: new Date().toISOString() }], notifications: [] };
  const legacyDirectory = join(data, 'agent-git', id);
  await mkdir(legacyDirectory, { recursive: true });
  await writeFile(join(legacyDirectory, 'history.json'), JSON.stringify(history));
  const record = await adopted.worktrees.adopt(root, root, 'main', id);
  const restored = new WorkspaceConversations(data, threads.store, preferences);
  await restored.open(root);
  assert.equal(restored.context().directory, join(data, 'agent-git', id));
  assert.equal((await restored.current()).messages.find(message => message.id === 'adopted-message')?.text, 'Adopted history marker');
  assert.equal(record.worktreePath, root);
});

test('forking at a Step copies discussion and restores precisely that snapshot in a new ID directory', async t => {
  const { root, workspace, threads } = await fixture(t);
  const original = await workspace.open(root), localId = workspace.context().conversationId;
  threads.add(original.path, 'source-thread', 'How the implementation works'); await workspace.bind('source-thread');
  const first = await workspace.repository.saveFile('first.txt', 'first revision\n', 'first\n');
  const step = first.steps[0];
  await workspace.repository.saveFile('first.txt', 'later revision\n', 'first revision\n');
  const through = await workspace.repository.diffThrough(step.id, 'first.txt');
  assert.equal(through.diff?.after, 'first revision\n');
  const fork = await workspace.forkFromStep(step.id);
  assert.notEqual(workspace.context().conversationId, localId);
  assert.equal(fork.path, join(workspace.context().directory, 'worktree'));
  assert.equal(await readFile(join(fork.path, 'first.txt'), 'utf8'), 'first revision\n');
  assert.equal(await readFile(join(original.path, 'first.txt'), 'utf8'), 'later revision\n');
  const history = await workspace.current();
  assert.match(history.messages[0].text, /Conversation ID/);
  assert.ok(history.messages.some(message => message.text === 'How the implementation works'));
  assert.ok(history.messages.some(message => message.text.includes(step.id)));
  await workspace.remove(workspace.context().conversationId, true);
  assert.equal(workspace.context().conversationId, localId);
  await assert.rejects(readFile(join(fork.path, 'first.txt')));
});

test('fork progress reports each phase before its work and a complete local checkpoint skips native history reads', async t => {
  const { root, workspace, threads } = await fixture(t);
  const original = await workspace.open(root);
  threads.add(original.path, 'local-fork-source', 'Locally saved request'); await workspace.bind('local-fork-source');
  const saved = await workspace.repository.saveFile('first.txt', 'selected code\n', 'first\n'), step = saved.steps.at(-1)!;
  const reads = threads.reads.length, events: { phase: ConversationForkPhase; milliseconds: number }[] = [];
  const started = performance.now();
  const work = workspace.forkFromStep(step.id, phase => events.push({ phase, milliseconds: performance.now() - started }));
  assert.deepEqual(events.map(event => event.phase), ['history']);
  const fork = await work;
  assert.deepEqual(events.map(event => event.phase), ['history', 'workspace', 'restore']);
  assert.equal(threads.reads.length, reads, 'A complete Step checkpoint does not load the native session again.');
  assert.equal(await readFile(join(fork.path, 'first.txt'), 'utf8'), 'selected code\n');
  assert.ok((await workspace.current()).messages.some(message => message.text === 'Locally saved request'));
  t.diagnostic(JSON.stringify({ phases: events, totalMilliseconds: performance.now() - started, nativeHistoryReads: threads.reads.length - reads }));
});

for (const missing of ['message', 'notification'] as const) test(`fork falls back to native history when its saved checkpoint is missing a ${missing}`, async t => {
  const { root, workspace, threads } = await fixture(t);
  const original = await workspace.open(root), sourceId = workspace.context().conversationId;
  const native = threads.add(original.path, 'fallback-fork-source', 'Retained request');
  native.notifications.push({ id: 'retained-notification', kind: 'command', title: 'Retained activity', text: 'Retained result', status: 'completed', createdAt: '2026-12-01T00:00:00.000Z' });
  await workspace.bind('fallback-fork-source');
  const saved = await workspace.repository.saveFile('first.txt', 'selected code\n', 'first\n'), step = saved.steps.at(-1)!;
  const history = (await workspace.data.history(sourceId))!;
  await workspace.data.write(sourceId, 'history.json', { ...history, ...(missing === 'message' ? { messages: [] } : { notifications: [] }) });
  const reads = threads.reads.length;
  await workspace.forkFromStep(step.id);
  assert.equal(threads.reads.length, reads + 1, 'Incomplete local data is completed from the source native history.');
  const fork = await workspace.current();
  assert.ok(fork.messages.some(message => message.text === 'Retained request'));
  assert.ok(fork.notifications.some(notification => notification.id === 'retained-notification'));
});

test('a failed fork history lookup reports no later phase or workspace transition', async t => {
  const { root, workspace, threads } = await fixture(t);
  const original = await workspace.open(root), sourceId = workspace.context().conversationId;
  const native = threads.add(original.path, 'missing-fork-source', 'Retained request');
  await workspace.bind('missing-fork-source');
  const saved = await workspace.repository.saveFile('first.txt', 'selected code\n', 'first\n'), step = saved.steps.at(-1)!;
  await workspace.data.write(sourceId, 'history.json', { ...native, messages: [], notifications: [] });
  threads.histories.delete(`${original.path}:missing-fork-source`);
  const phases: ConversationForkPhase[] = [];
  await assert.rejects(workspace.forkFromStep(step.id, phase => phases.push(phase)), /unavailable/);
  assert.deepEqual(phases, ['history']);
  assert.equal(workspace.context().conversationId, sourceId);
  assert.equal(workspace.repository.currentPath, original.path);
});

for (const harness of ['codex', 'claude'] as const) test(`${harness} Step forks rewind chat and activities without resuming the source session`, async t => {
  const { root, data, preferences, workspace, threads } = await fixture(t);
  const original = await workspace.open(root), originalId = workspace.context().conversationId;
  if (harness === 'claude') await workspace.chooseHarness('claude');
  const source = threads.add(original.path, 'rewind-source', 'First request');
  await workspace.bind('rewind-source');
  const firstMessages: CodexThreadHistory['messages'] = [
    { id: 'local-first', role: 'user', text: 'First request', createdAt: '2026-12-01T00:00:00.000Z' },
    { id: 'first-answer', role: 'assistant', text: 'First answer', createdAt: '2026-12-01T00:00:01.000Z' },
  ];
  source.messages.push(firstMessages[1]);
  const firstNotice: CodexThreadHistory['notifications'][number] = { id: 'first-tool', kind: 'tool', title: 'First operation', text: 'First result', status: 'completed', createdAt: firstMessages[1].createdAt };
  await workspace.saveHistory(firstMessages, [firstNotice]);
  const saved = await workspace.repository.saveFile('first.txt', 'selected code\n', 'first\n'), step = saved.steps.at(-1)!;
  assert.deepEqual(step.historyBoundary?.messageIds, ['local-first', 'first-answer']);
  const laterMessages: CodexThreadHistory['messages'] = [
    { id: 'later-user', role: 'user', text: 'Future request must not leak', createdAt: '2026-12-01T00:00:02.000Z' },
    { id: 'later-answer', role: 'assistant', text: 'Future answer must not leak', createdAt: '2026-12-01T00:00:03.000Z' },
  ];
  source.messages.push(...laterMessages);
  const laterNotice = { ...firstNotice, id: 'later-tool', title: 'Future operation must not leak' };
  source.notifications = [firstNotice, laterNotice];
  await workspace.saveHistory([...firstMessages, ...laterMessages], [firstNotice, laterNotice]);
  await workspace.repository.saveFile('first.txt', 'later code\n', 'selected code\n');
  const fork = await workspace.forkFromStep(step.id), forkId = workspace.context().conversationId;
  assert.notEqual(forkId, originalId);
  assert.deepEqual(workspace.runOptions(), { freshThread: true });
  assert.equal(threads.forks.length, 0);
  assert.equal(await readFile(join(fork.path, 'first.txt'), 'utf8'), 'selected code\n');
  const forkHistory = await workspace.current();
  assert.deepEqual(forkHistory.messages.filter(message => message.role !== 'system').map(message => message.text), ['First request', 'First answer']);
  assert.deepEqual(forkHistory.notifications.map(notification => notification.id), ['first-tool']);
  assert.equal(JSON.stringify(forkHistory).includes('Future'), false);
  assert.match(workspace.forkNotice()!, /Later messages are not included/);
  const restored = new WorkspaceConversations(data, threads.store, preferences);
  await restored.open(root);
  const nested = await restored.forkFromStep(fork.steps.at(-1)!.id);
  assert.equal(await readFile(join(nested.path, 'first.txt'), 'utf8'), 'selected code\n');
  assert.equal(JSON.stringify(await restored.current()).includes('Future'), false);
  await restored.select(forkId);
  assert.equal(JSON.stringify(await restored.current()).includes('Future'), false);
  assert.deepEqual(restored.runOptions(), { freshThread: true });
  await restored.select(originalId);
  assert.ok(JSON.stringify(await restored.current()).includes('Future request'));
  assert.equal(await readFile(join(original.path, 'first.txt'), 'utf8'), 'later code\n');
});

test('bound conversation worktrees retain their registered directory with snapshots and history intact', async t => {
  const { root, data, workspace, threads, preferences, directory } = await fixture(t);
  const repo = await workspace.open(root), id = workspace.context().conversationId;
  await workspace.repository.saveFile('first.txt', 'saved before migration\n', 'first\n');
  const originalTree = (await workspace.repository.refresh()).steps[0].afterTree;
  const originalStep = (await workspace.repository.refresh()).steps[0];
  threads.add(repo.path, 'migration-thread', 'Preserved migration discussion'); await workspace.bind('migration-thread');
  const attachment = await workspace.data.attachment(id, { name: 'migration.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
  await workspace.saveHistory([{ id: 'attachment-message', role: 'user', text: 'Preserve attachment', attachments: [attachment], createdAt: new Date().toISOString() }], []);
  const migrated = new WorkspaceConversations(data, threads.store, preferences, join(directory, 'new-storage'));
  const next = await migrated.open(root);
  assert.equal(migrated.context().conversationId, id);
  assert.equal(next.path, repo.path);
  assert.equal(await readFile(join(next.path, 'first.txt'), 'utf8'), 'saved before migration\n');
  assert.equal(next.steps[0].afterTree, originalTree);
  assert.equal(next.steps[0].id, originalStep.id);
  assert.equal(next.steps[0].title, originalStep.title);
  assert.equal(next.steps[0].conversationId, migrated.scope());
  assert.ok((await migrated.current()).messages.some(message => message.text === 'Preserved migration discussion'));
  const restoredAttachment = (await migrated.current()).messages.find(message => message.id === 'attachment-message')?.attachments?.[0];
  assert.ok(restoredAttachment?.path.startsWith(join(workspace.context().directory, 'tmp')));
  assert.equal((await readFile(restoredAttachment!.path)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});

/**
 * Rebuilds a conversation's on-disk state at a colon-bearing directory so it is a
 * coherent legacy workspace, not just a renamed folder: the worktree is moved, each
 * Step state's repositoryPath is rewritten to the colon worktree so RepositoryService
 * can reopen it, saved attachment paths follow the moved tmp directory, and any fake
 * provider history is re-indexed under the colon cwd so history() still resolves it.
 */
async function relocateToColon(workspace: WorkspaceConversations, root: string, data: string, id: string, folder: string, threads?: ReturnType<typeof threadStore>) {
  const safeDirectory = workspace.context().directory;
  const current = (await workspace.worktrees.list(root)).find(record => record.id === id)!;
  const legacyDirectory = join(data, 'agent-git', folder), legacyWorktree = join(legacyDirectory, 'worktree');
  await mkdir(legacyDirectory, { recursive: true });
  await git(root, 'worktree', 'move', '--', current.worktreePath, legacyWorktree);
  for (const entry of await readdir(safeDirectory)) if (entry !== 'worktree') await rename(join(safeDirectory, entry), join(legacyDirectory, entry));
  const steps = join(legacyDirectory, 'steps');
  for (const file of await readdir(steps).catch(() => [])) if (file.endsWith('.json')) {
    const path = join(steps, file), state = JSON.parse(await readFile(path, 'utf8'));
    state.repositoryPath = legacyWorktree; await writeFile(path, JSON.stringify(state, null, 2));
  }
  const historyPath = join(legacyDirectory, 'history.json');
  const saved = await readFile(historyPath, 'utf8').then(JSON.parse, () => undefined);
  if (saved) {
    for (const message of saved.messages ?? []) for (const attachment of message.attachments ?? []) {
      if (typeof attachment.path === 'string' && attachment.path.startsWith(join(safeDirectory, 'tmp'))) attachment.path = join(legacyDirectory, 'tmp', attachment.path.slice(join(safeDirectory, 'tmp').length + 1));
    }
    await writeFile(historyPath, JSON.stringify(saved));
  }
  const nativeThread = current.nativeThreads?.codex ?? current.threadId;
  if (threads && nativeThread) {
    const existing = threads.histories.get(`${current.worktreePath}:${nativeThread}`);
    if (existing) threads.histories.set(`${legacyWorktree}:${nativeThread}`, { ...existing, thread: { ...existing.thread, cwd: legacyWorktree } });
  }
  await workspace.worktrees.relocate(root, id, legacyDirectory, current.threadId);
  return { legacyDirectory, legacyWorktree, safeDirectory, boundThreadId: current.threadId };
}

test('an unbound legacy colon draft is reported eligible and explicitly migrated to a PATH-safe directory with state intact', async t => {
  const { root, data, workspace, threads, preferences } = await fixture(t);
  await workspace.open(root); const id = workspace.context().conversationId;
  assert.equal(workspace.storageMigration().eligible, false);
  assert.equal(workspace.storageMigration().reason, 'safe');
  await workspace.repository.saveFile('first.txt', 'saved before migration\n', 'first\n');
  const originalStep = (await workspace.repository.refresh()).steps[0];
  const attachment = await workspace.data.attachment(id, { name: 'colon.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
  await workspace.saveHistory([{ id: 'colon-message', role: 'user', text: 'Preserve attachment', attachments: [attachment], createdAt: new Date().toISOString() }], []);

  // Reproduce the pre-fix on-disk layout: a coherent legacy workspace at a colon-bearing
  // directory that breaks `npm` PATH discovery. New conversations never create this.
  const { safeDirectory, legacyWorktree } = await relocateToColon(workspace, root, data, id, 'draft:colon-id', threads);
  assert.ok(legacyWorktree.includes(':'));

  // Reopen fresh, as a real restart would, so the active record is the colon record.
  const reopened = new WorkspaceConversations(data, threads.store, preferences);
  await reopened.open(root);
  assert.equal(reopened.context().conversationId, id);
  const eligibility = reopened.storageMigration();
  assert.equal(eligibility.eligible, true);
  assert.equal(eligibility.resumableThread, true);
  const migration = await reopened.migrateStorage();
  assert.equal(migration.outcome, 'migrated');
  const { repo: moved, threadResumable } = migration;
  assert.equal(threadResumable, true);
  assert.equal(moved.path, join(safeDirectory, 'worktree'));
  assert.doesNotMatch(moved.path, /:/);
  assert.equal(reopened.context().conversationId, id);
  assert.equal(await readFile(join(moved.path, 'first.txt'), 'utf8'), 'saved before migration\n');
  assert.equal(moved.steps[0].id, originalStep.id);
  assert.equal(moved.steps[0].afterTree, originalStep.afterTree);
  assert.equal(moved.steps[0].conversationId, reopened.scope());
  assert.ok((await reopened.current()).messages.some(message => message.text === 'Preserve attachment'));
  const restoredAttachment = (await reopened.current()).messages.find(message => message.id === 'colon-message')?.attachments?.[0];
  assert.ok(restoredAttachment?.path.startsWith(join(safeDirectory, 'tmp')));
  assert.equal((await readFile(restoredAttachment!.path)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  // Once migrated the conversation is no longer eligible, so the control is not offered again.
  assert.equal(reopened.storageMigration().eligible, false);
  assert.equal(reopened.storageMigration().reason, 'safe');
});

test('a provider-bound Claude legacy colon conversation is refused without moving its cwd', async t => {
  const { root, data, workspace, threads, preferences } = await fixture(t);
  await workspace.open(root);
  const id = workspace.context().conversationId;
  await workspace.worktrees.update(root, id, { harness: 'claude' });
  await workspace.worktrees.bind(root, id, 'claude', '00000000-0000-4000-8000-000000000000');
  await workspace.repository.saveFile('first.txt', 'claude work\n', 'first\n');
  await workspace.saveHistory([{ id: 'claude-message', role: 'user', text: 'Claude request', createdAt: new Date().toISOString() }], []);

  const { legacyWorktree } = await relocateToColon(workspace, root, data, id, 'draft:claude-colon');

  // A new WorkspaceConversations instance reads the colon record fresh, as a real restart would.
  const reopened = new WorkspaceConversations(data, threads.store, preferences);
  await reopened.open(root);
  assert.equal(reopened.context().conversationId, id);
  const eligibility = reopened.storageMigration();
  assert.equal(eligibility.eligible, false);
  assert.equal(eligibility.reason, 'provider-bound');
  assert.equal(eligibility.resumableThread, false);
  await assert.rejects(reopened.migrateStorage(), /exclusive writer lease/i);
  assert.equal(await readFile(join(legacyWorktree, 'first.txt'), 'utf8'), 'claude work\n');
  assert.deepEqual(reopened.runOptions(), { threadId: '00000000-0000-4000-8000-000000000000' });
});

async function colonCodexConversation(workspace: WorkspaceConversations, root: string, data: string, threads: ReturnType<typeof threadStore>, threadId: string, folder: string) {
  const repo = await workspace.open(root), id = workspace.context().conversationId;
  threads.add(repo.path, threadId, 'Codex colon discussion'); await workspace.bind(threadId);
  await workspace.repository.saveFile('first.txt', 'codex colon work\n', 'first\n');
  await workspace.saveHistory([{ id: 'codex-message', role: 'user', text: 'Codex request', createdAt: new Date().toISOString() }], []);
  const { legacyWorktree, boundThreadId } = await relocateToColon(workspace, root, data, id, folder, threads);
  return { id, boundThreadId: boundThreadId!, legacyWorktree };
}

test('a provider-bound Codex conversation refuses migration without relying on runtime status', async t => {
  const { root, data, workspace, threads, preferences } = await fixture(t);
  const { legacyWorktree } = await colonCodexConversation(workspace, root, data, threads, 'active-thread', 'draft:active-colon');
  const reopened = new WorkspaceConversations(data, threads.store, preferences);
  await reopened.open(root);
  assert.equal(reopened.storageMigration().reason, 'provider-bound');
  await assert.rejects(reopened.migrateStorage(), /exclusive writer lease/i);
  assert.equal(threads.forks.length, 0);
  assert.equal(await readFile(join(legacyWorktree, 'first.txt'), 'utf8'), 'codex colon work\n');
  assert.equal((await reopened.worktrees.list(root))[0].worktreePath, legacyWorktree);
  assert.equal(await git(legacyWorktree, 'rev-parse', '--show-toplevel'), await realpath(legacyWorktree));
});

test('a conversation already at its default directory inside an unsafe root is reported unsupported, not safe', async t => {
  const { root, data, threads, preferences, directory } = await fixture(t);
  // A storage root that itself contains the PATH delimiter: a freshly created hashed
  // conversation still cannot run npm tools, and no safe destination exists for it.
  const unsafeRoot = join(directory, 'unsafe:root');
  const workspace = new WorkspaceConversations(data, threads.store, preferences, unsafeRoot);
  await workspace.open(root);
  assert.ok(workspace.context().workspacePath.includes(':'));
  const info = workspace.storageMigration();
  assert.equal(info.eligible, false);
  assert.equal(info.reason, 'target-unsafe');
  await assert.rejects(workspace.migrateStorage(), /compatible directory/i);
});

test('an unbound draft migrates from a colon directory', async t => {
  const { root, data, workspace, threads, preferences } = await fixture(t);
  await workspace.open(root); const id = workspace.context().conversationId;
  await workspace.repository.saveFile('first.txt', 'retry work\n', 'first\n');
  await workspace.saveHistory([{ id: 'retry-message', role: 'user', text: 'Retry request', createdAt: new Date().toISOString() }], []);
  await relocateToColon(workspace, root, data, id, 'draft:retry-colon', threads);

  const reopened = new WorkspaceConversations(data, threads.store, preferences);
  await reopened.open(root);
  const migration = await reopened.migrateStorage();
  assert.equal(migration.outcome, 'migrated');
  const { repo: moved, threadResumable } = migration;
  assert.equal(threadResumable, true);
  assert.doesNotMatch(moved.path, /:/);
  assert.equal(await readFile(join(moved.path, 'first.txt'), 'utf8'), 'retry work\n');
  assert.ok((await reopened.current()).messages.some(message => message.text === 'Retry request'));
});

test('new conversations isolate files and Steps and selecting the original restores its draft', async t => {
  const { root, workspace } = await fixture(t);
  const first = await workspace.open(root), firstScope = workspace.scope();
  assert.notEqual(first.path, root);
  assert.equal(first.repositoryPath, root);
  assert.equal(first.logicalBranch, 'main');
  assert.ok(first.branches.every(branch => !branch.name.startsWith('agent-git/conversation-')));
  const edited = await workspace.repository.saveFile('first.txt', 'first conversation\n', 'first\n');
  assert.equal(edited.steps.length, 1);
  const second = await workspace.select(null), secondScope = workspace.scope();
  assert.notEqual(secondScope, firstScope);
  assert.notEqual(second.path, first.path);
  assert.equal(second.steps.length, 0);
  assert.equal(await readFile(join(second.path, 'first.txt'), 'utf8'), 'first\n');
  await workspace.repository.saveFile('first.txt', 'second conversation\n', 'first\n');
  const restored = await workspace.select(firstScope);
  assert.equal(restored.path, first.path);
  assert.equal(restored.steps.length, 1);
  assert.equal(restored.steps[0].id, edited.steps[0].id);
  assert.equal(await readFile(join(first.path, 'first.txt'), 'utf8'), 'first conversation\n');
  assert.equal(await readFile(join(second.path, 'first.txt'), 'utf8'), 'second conversation\n');
  assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'first\n');
});

test('new conversations use the updated logical branch without inheriting private commits, pending work, or discussion', async t => {
  const { directory, root, workspace } = await fixture(t);
  await bareRemote(directory, root);
  const first = await workspace.open(root), firstScope = workspace.scope();
  const committed = await commitFirstFile(workspace, 'private committed work\n', 'Keep this commit in the original conversation');
  assert.equal(committed.ahead, 1);
  await workspace.repository.saveFile('second.txt', 'pending conversation work\n', 'second\n');
  await writeFile(join(first.path, 'external.txt'), 'unrecorded conversation work\n');
  await workspace.saveHistory([
    { id: 'original-user', role: 'user', text: 'Keep this request with its changes.', createdAt: '2026-12-04T10:00:00Z' },
    { id: 'original-assistant', role: 'assistant', text: 'The original work is recorded here.', createdAt: '2026-12-04T10:01:00Z' },
  ], []);
  const original = await workspace.repository.captureExternalChanges();

  await writeFile(join(root, 'first.txt'), 'updated logical branch\n');
  await git(root, 'add', 'first.txt'); await git(root, 'commit', '-m', 'Advance the logical branch independently');
  await git(root, 'push', 'origin', 'main');
  const branchHead = await git(root, 'rev-parse', 'main');
  assert.notEqual(branchHead, committed.head);

  const second = await workspace.select(null);
  assert.notEqual(second.path, first.path);
  assert.notEqual(workspace.scope(), firstScope);
  // With a remote, a new conversation starts from the freshly fetched origin/main.
  assert.equal(second.logicalBranch, 'origin/main');
  assert.equal(second.head, branchHead);
  assert.equal(second.ahead, 0); assert.equal(second.behind, 0);
  assert.deepEqual(second.steps, []); assert.deepEqual(second.files, []);
  assert.equal(await readFile(join(second.path, 'first.txt'), 'utf8'), 'updated logical branch\n');
  assert.equal(await readFile(join(second.path, 'second.txt'), 'utf8'), 'second\n');
  await assert.rejects(readFile(join(second.path, 'external.txt')), { code: 'ENOENT' });
  const history = await workspace.current();
  assert.deepEqual(history.messages.filter(message => message.role === 'user' || message.role === 'assistant'), []);
  assert.deepEqual(history.notifications, []);

  const restored = await workspace.select(firstScope);
  assert.equal(restored.path, first.path); assert.equal(restored.head, committed.head);
  assert.deepEqual(restored.steps, original.steps); assert.deepEqual(restored.files, original.files);
  assert.equal(await readFile(join(first.path, 'first.txt'), 'utf8'), 'private committed work\n');
  assert.equal(await readFile(join(first.path, 'second.txt'), 'utf8'), 'pending conversation work\n');
  assert.equal(await readFile(join(first.path, 'external.txt'), 'utf8'), 'unrecorded conversation work\n');
  assert.deepEqual((await workspace.current()).messages.filter(message => message.role === 'user' || message.role === 'assistant').map(message => message.id), ['original-user', 'original-assistant']);
  assert.equal(await git(root, 'rev-parse', 'main'), branchHead);
});

test('new conversations start from main even while a feature branch is open, and the source checkout stays on main', async t => {
  const { root, workspace } = await fixture(t);
  await git(root, 'switch', 'feature');
  await writeFile(join(root, 'second.txt'), 'feature branch content\n');
  await git(root, 'add', 'second.txt'); await git(root, 'commit', '-m', 'Establish the feature branch');
  const featureHead = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'switch', 'main');
  const mainHead = await git(root, 'rev-parse', 'HEAD');
  await workspace.open(root);
  const source = await workspace.checkoutBranch('feature', 'hide'), scope = workspace.scope();
  const committed = await commitFirstFile(workspace, 'private feature work\n', 'Commit private feature work');
  const next = await workspace.select(null);
  // Without a remote, a new conversation starts from the local default branch, never from the open feature branch.
  assert.equal(next.logicalBranch, 'main'); assert.equal(next.head, mainHead);
  assert.notEqual(next.head, featureHead); assert.notEqual(next.head, committed.head);
  assert.deepEqual(next.steps, []); assert.deepEqual(next.files, []);
  assert.equal(await readFile(join(next.path, 'first.txt'), 'utf8'), 'first\n');
  assert.equal(await readFile(join(next.path, 'second.txt'), 'utf8'), 'second\n', 'Feature-branch commits are not carried into a new conversation.');
  assert.equal(await git(root, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(await git(root, 'rev-parse', 'HEAD'), mainHead);
  const restored = await workspace.select(scope);
  assert.equal(restored.path, source.path); assert.equal(restored.head, committed.head);
});

test('new conversations start from origin/main while a remote-tracking branch is open, and keep working when that branch disappears', async t => {
  const { directory, root, workspace } = await fixture(t);
  await bareRemote(directory, root);
  await git(root, 'push', 'origin', 'main:refs/heads/topic');
  const topicHead = await git(root, 'rev-parse', 'refs/remotes/origin/topic');
  await workspace.open(root);
  const source = await workspace.checkoutBranch('origin/topic', 'hide'), scope = workspace.scope();
  const committed = await commitFirstFile(workspace, 'private topic work\n', 'Commit private topic work');
  const next = await workspace.select(null);
  // A new conversation starts from the fetched origin/main, even while origin/topic is open.
  assert.equal(next.logicalBranch, 'origin/main'); assert.equal(next.head, await git(root, 'rev-parse', 'refs/remotes/origin/main')); assert.notEqual(topicHead, ''); 
  assert.notEqual(next.head, committed.head); assert.equal(next.ahead, 0);
  assert.deepEqual(next.steps, []); assert.deepEqual(next.files, []);
  assert.equal(await readFile(join(next.path, 'first.txt'), 'utf8'), 'first\n');
  await assert.rejects(git(root, 'show-ref', '--verify', 'refs/heads/topic'));

  // The open branch no longer matters for new conversations, so a deleted origin/topic does not block one.
  await workspace.select(scope);
  await git(root, 'update-ref', '-d', 'refs/remotes/origin/topic');
  const another = await workspace.select(null);
  assert.equal(another.logicalBranch, 'origin/main');
  await workspace.select(scope);
  const restored = await workspace.repository.refresh();
  assert.equal(restored.head, committed.head); assert.deepEqual(restored.steps, committed.steps);
  assert.equal(await readFile(join(source.path, 'first.txt'), 'utf8'), 'private topic work\n');
});

test('resolving a pull request switches to the newest conversation on its head branch that already contains the head commit', async t => {
  const { directory, root, workspace } = await fixture(t);
  await bareRemote(directory, root);
  const base = await git(root, 'rev-parse', 'HEAD');
  await writeFile(join(root, 'second.txt'), 'pull request content\n');
  await git(root, 'commit', '-am', 'Publish the pull request head');
  const prHead = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'push', 'origin', 'HEAD:refs/heads/topic');
  await git(root, 'branch', 'topic', base);
  await workspace.open(root);
  const unrelated = workspace.scope();
  await workspace.checkoutBranch('origin/topic', 'hide');
  const containing = workspace.scope();
  const resolved = await commitFirstFile(workspace, 'local resolution\n', 'Start resolving the pull request');
  // A newer conversation on the local head branch that is still behind the pull request must be skipped.
  await workspace.checkoutBranch('topic', 'hide');
  const behind = workspace.scope();
  assert.notEqual(behind, containing);
  await workspace.select(unrelated);

  const opened = await workspace.openPullRequest({ number: 7, headRefName: 'topic', headRefOid: prHead, isCrossRepository: false }, 'origin');
  assert.equal(workspace.scope(), containing);
  assert.equal(opened.head, resolved.head); assert.equal(opened.logicalBranch, 'origin/topic');
  const again = await workspace.openPullRequest({ number: 7, headRefName: 'topic', headRefOid: prHead, isCrossRepository: false }, 'origin');
  assert.equal(workspace.scope(), containing); assert.equal(again.path, opened.path);
  assert.deepEqual((await workspace.worktrees.list(root)).map(record => record.id).sort(), [unrelated, containing, behind].sort());
});

test('resolving a pull request starts a conversation from the fetched head when every conversation on that branch is behind it', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root);
  await git(root, 'push', 'origin', 'main:refs/heads/topic');
  const staleHead = await git(root, 'rev-parse', 'refs/remotes/origin/topic');
  await workspace.open(root);
  const unrelated = workspace.scope();
  const stale = await workspace.checkoutBranch('origin/topic', 'hide'), staleScope = workspace.scope();
  await workspace.select(unrelated);
  const other = join(directory, 'other');
  await git(directory, 'clone', remote, other);
  await git(other, 'config', 'user.name', 'Pull Request Author'); await git(other, 'config', 'user.email', 'author@example.invalid'); await git(other, 'config', 'commit.gpgsign', 'false');
  await git(other, 'switch', 'topic');
  await writeFile(join(other, 'second.txt'), 'pushed after the last fetch\n');
  await git(other, 'commit', '-am', 'Advance the pull request');
  const prHead = await git(other, 'rev-parse', 'HEAD');
  await git(other, 'push', 'origin', 'HEAD:refs/heads/topic');
  await assert.rejects(git(root, 'cat-file', '-e', `${prHead}^{commit}`));

  const opened = await workspace.openPullRequest({ number: 8, headRefName: 'topic', headRefOid: prHead, isCrossRepository: false }, 'origin');
  assert.ok(![unrelated, staleScope].includes(workspace.scope()));
  assert.equal(opened.head, prHead); assert.equal(opened.logicalBranch, 'origin/topic');
  assert.deepEqual(opened.steps, []); assert.deepEqual(opened.files, []);
  assert.equal(await readFile(join(opened.path, 'second.txt'), 'utf8'), 'pushed after the last fetch\n');
  assert.equal(await git(root, 'rev-parse', 'refs/remotes/origin/topic'), prHead);
  assert.equal(await git(stale.path, 'rev-parse', 'HEAD'), staleHead);
  assert.equal((await workspace.publishTarget()).branch, 'topic');
});

test('resolving a pull request rejects unusable head data and an unfetchable head branch without leaving the current conversation', async t => {
  const { directory, root, workspace } = await fixture(t);
  await bareRemote(directory, root);
  await workspace.open(root);
  const scope = workspace.scope(), records = (await workspace.worktrees.list(root)).map(record => record.id);
  await assert.rejects(workspace.openPullRequest({ number: 9, headRefName: 'topic', headRefOid: 'HEAD', isCrossRepository: false }, 'origin'), /unrecognized pull request data/);
  await assert.rejects(workspace.openPullRequest({ number: 9, headRefName: 'topic', headRefOid: 'c'.repeat(40) } as never, 'origin'), /unrecognized pull request data/);
  await assert.rejects(workspace.openPullRequest({ number: 9, headRefName: '-topic', headRefOid: 'c'.repeat(40), isCrossRepository: false }, 'origin'), /unrecognized pull request data/);
  await assert.rejects(workspace.openPullRequest({ number: 9, headRefName: 'topic', headRefOid: 'c'.repeat(40), isCrossRepository: false }, '--upload-pack=touch'), /Invalid branch name/);
  await assert.rejects(workspace.openPullRequest({ number: 9, headRefName: 'missing', headRefOid: 'c'.repeat(40), isCrossRepository: false }, 'origin'), /Could not fetch origin\/missing/);
  assert.equal(workspace.scope(), scope);
  assert.deepEqual((await workspace.worktrees.list(root)).map(record => record.id), records);
});

test('a same-named base branch that lacks the pull request head never becomes a resolution conversation', async t => {
  const { directory, root, workspace } = await fixture(t);
  await bareRemote(directory, root);
  // The pull request head is another repository's main, so origin/main shares only its name.
  await git(root, 'switch', '-c', 'elsewhere');
  await writeFile(join(root, 'second.txt'), 'another repository\n');
  await git(root, 'commit', '-am', 'Commit in another repository');
  const prHead = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'switch', 'main'); await git(root, 'branch', '-D', 'elsewhere');
  await workspace.open(root);
  const scope = workspace.scope(), records = (await workspace.worktrees.list(root)).map(record => record.id);
  await assert.rejects(workspace.openPullRequest({ number: 11, headRefName: 'main', headRefOid: prHead, isCrossRepository: false }, 'origin'), /origin\/main does not contain the latest commit of pull request #11/);
  assert.equal(workspace.scope(), scope);
  assert.deepEqual((await workspace.worktrees.list(root)).map(record => record.id), records);
});

test('a fork pull request resolves from refs/pull/<number>/head in conversations that refuse to pull or push', async t => {
  const { directory, root, workspace } = await fixture(t);
  await bareRemote(directory, root);
  // The base repository's own topic branch is unrelated to the fork's topic branch.
  await git(root, 'push', 'origin', 'main:refs/heads/topic');
  const baseTopic = await git(root, 'rev-parse', 'refs/remotes/origin/topic');
  await git(root, 'switch', '-c', 'fork-topic');
  await writeFile(join(root, 'second.txt'), 'fork contribution\n');
  await git(root, 'commit', '-am', 'Contribute from a fork');
  const prHead = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'push', 'origin', 'HEAD:refs/pull/7/head');
  await git(root, 'switch', 'main'); await git(root, 'branch', '-D', 'fork-topic');
  const remotes = await git(root, 'config', '--get-regexp', '^remote\\.');
  await workspace.open(root);
  const unrelated = workspace.scope(), pr = { number: 7, headRefName: 'topic', headRefOid: prHead, isCrossRepository: true };

  const opened = await workspace.openPullRequest(pr, 'origin'), openedScope = workspace.scope();
  assert.notEqual(openedScope, unrelated);
  assert.equal(opened.head, prHead); assert.equal(opened.logicalBranch, 'topic'); assert.equal(opened.logicalBranchRef, 'refs/agent-git/pull/origin/7');
  assert.equal(await readFile(join(opened.path, 'second.txt'), 'utf8'), 'fork contribution\n');
  assert.ok(opened.remote, 'GitHub views still read the base repository');
  assert.deepEqual(await workspace.githubTarget(), { remote: 'origin', branch: 'pull/7/head' });
  await assert.rejects(workspace.publishTarget(), /pull request #7 from a fork/);
  await assert.rejects(workspace.gitOperation('push'), /git push <fork URL> agent-git\/conversation-[0-9a-f-]+:topic/);
  await assert.rejects(workspace.gitOperation('pull'), /pull request #7 from a fork/);
  await workspace.gitOperation('fetch');
  assert.equal(await git(root, 'rev-parse', 'refs/remotes/origin/topic'), baseTopic);
  assert.equal(await git(root, 'rev-parse', 'refs/agent-git/pull/origin/7'), prHead, 'fetch --prune leaves the private pull request ref alone');

  // A new conversation starts from origin/main rather than the open pull request, so it carries no fork marker.
  const fresh = await workspace.select(null);
  assert.notEqual(workspace.scope(), openedScope);
  assert.equal(fresh.logicalBranch, 'origin/main');
  assert.equal(fresh.head, await git(root, 'rev-parse', 'refs/remotes/origin/main'));
  assert.deepEqual(await workspace.publishTarget(), { remote: 'origin', branch: 'main' });
  // Reopening the pull request resumes its own conversation.
  await workspace.select(unrelated);
  await workspace.openPullRequest(pr, 'origin');
  assert.equal(workspace.scope(), openedScope);
  assert.equal(await git(root, 'for-each-ref', 'refs/heads/topic'), '');
  assert.equal(await git(root, 'config', '--get-regexp', '^remote\\.'), remotes, 'no fork remote is added');
});

test('deleting the last conversation creates a clean replacement without inheriting its private work', async t => {
  const { root, workspace } = await fixture(t);
  const source = await workspace.open(root), id = workspace.context().conversationId;
  const branchHead = await git(root, 'rev-parse', 'main');
  const committed = await commitFirstFile(workspace, 'private committed work\n', 'Preserve the removed conversation commit');
  await workspace.repository.saveFile('second.txt', 'pending private work\n', 'second\n');
  await writeFile(join(source.path, 'external.txt'), 'unrecorded private work\n');
  await workspace.saveHistory([{ id: 'removed-request', role: 'user', text: 'This request belongs to the removed conversation.', createdAt: '2026-12-04T10:00:00Z' }], []);
  assert.equal((await workspace.worktrees.list(root)).length, 1);

  const replacement = await workspace.remove(id, false);
  assert.notEqual(replacement.path, source.path); assert.notEqual(workspace.context().conversationId, id);
  assert.equal(replacement.logicalBranch, 'main'); assert.equal(replacement.head, branchHead);
  assert.notEqual(replacement.head, committed.head);
  assert.deepEqual(replacement.steps, []); assert.deepEqual(replacement.files, []);
  assert.equal(await readFile(join(replacement.path, 'first.txt'), 'utf8'), 'first\n');
  assert.equal(await readFile(join(replacement.path, 'second.txt'), 'utf8'), 'second\n');
  await assert.rejects(readFile(join(replacement.path, 'external.txt')), { code: 'ENOENT' });
  const history = await workspace.current();
  assert.deepEqual(history.messages.filter(message => message.role === 'user' || message.role === 'assistant'), []);
  assert.deepEqual(history.notifications, []);
  assert.deepEqual((await workspace.worktrees.list(root)).map(record => record.id), [workspace.context().conversationId]);

  assert.equal(await git(source.path, 'rev-parse', 'HEAD'), committed.head);
  assert.equal(await readFile(join(source.path, 'first.txt'), 'utf8'), 'private committed work\n');
  assert.equal(await readFile(join(source.path, 'second.txt'), 'utf8'), 'pending private work\n');
  assert.equal(await readFile(join(source.path, 'external.txt'), 'utf8'), 'unrecorded private work\n');
  assert.equal(await git(root, 'rev-parse', 'main'), branchHead);
});

test('DF-037: removing another conversation preserves the foreground workspace', async t => {
  const { root, workspace } = await fixture(t);
  const source = await workspace.open(root), sourceId = workspace.context().conversationId;
  const other = await workspace.select(null), otherId = workspace.context().conversationId;
  await workspace.select(sourceId);

  await workspace.removeInactive(otherId, true);
  assert.equal(workspace.context().conversationId, sourceId);
  assert.equal(workspace.repository.currentPath, source.path);
  assert.equal(await workspace.worktrees.get(root, otherId), undefined);
  await assert.rejects(workspace.removeInactive(sourceId, false), /conversation changed/i);
  assert.notEqual(other.path, source.path);
});

test('creating a branch copies individual Steps, commit groups, comments, and pending files independently', async t => {
  const { root, data, preferences, threads, workspace } = await fixture(t);
  const source = await workspace.open(root), sourceScope = workspace.scope();
  await workspace.saveHistory([{ id: 'source-request', role: 'user', text: 'This discussion belongs to the source conversation.', createdAt: '2026-12-04T10:00:00Z' }], []);
  await workspace.repository.saveFile('first.txt', 'committed edit\n', 'first\n');
  const committed = await workspace.repository.commitSteps((await workspace.repository.refresh()).steps.map(step => step.id), 'Record the first edit');
  await workspace.repository.saveFile('first.txt', 'pending edit\n', 'committed edit\n');
  const edited = await workspace.repository.saveFile('second.txt', 'pending second edit\n', 'second\n');
  await workspace.repository.renameStep(edited.steps.at(-1)!.id, 'Update the second file');
  await workspace.repository.updateStepComments([edited.steps.at(-1)!.id], [{ path: 'second.txt', comment: 'Preserve this explanation.' }]);
  await writeFile(join(source.path, 'external.txt'), 'Uncaptured content\n');
  const target = await workspace.createBranch('new-feature'), targetScope = workspace.scope();
  const targetHistory = await workspace.current();
  assert.deepEqual(targetHistory.messages.filter(message => message.role === 'user' || message.role === 'assistant'), []);
  const original = await workspace.select(sourceScope);
  assert.equal(target.head, committed.head);
  assert.equal(target.logicalBranch, 'new-feature');
  assert.notEqual(target.path, source.path);
  assert.equal(target.steps.length, original.steps.length);
  for (const [index, copied] of target.steps.entries()) {
    const prior = original.steps[index];
    assert.equal(copied.conversationId, targetScope);
    assert.deepEqual({ ...copied, id: prior.id, conversationId: prior.conversationId, childStepIds: prior.childStepIds, historyBoundary: prior.historyBoundary }, { ...prior, childStepIds: prior.childStepIds });
    assert.deepEqual(prior.historyBoundary?.messageIds, ['source-request']);
    assert.deepEqual(copied.historyBoundary, { messageIds: [], notificationIds: [], messageTextLengths: Object.fromEntries(targetHistory.messages.map(message => [message.id, message.text.length])), pendingNotifications: [] });
    if (copied.kind !== 'commit') assert.notEqual(copied.id, prior.id);
  }
  const commit = target.steps.find(step => step.kind === 'commit')!;
  assert.deepEqual(commit.childStepIds, target.steps.filter(step => step.kind !== 'commit' && step.commitSha === commit.commitSha).map(step => step.id));
  assert.equal(await git(target.path, 'diff', '--cached', '--name-only'), '');
  await workspace.select(targetScope);
  const copied = target.steps.find(step => step.title === 'Update the second file')!;
  const diff = await workspace.repository.diff([copied.id], 'second.txt');
  assert.equal(diff.before, 'second\n'); assert.equal(diff.after, 'pending second edit\n');
  assert.equal(diff.comment, 'Preserve this explanation.');
  await workspace.repository.renameStep(copied.id, 'Independent title');
  await workspace.repository.saveFile('second.txt', 'Target revision\n', 'pending second edit\n');
  assert.equal(await readFile(join(source.path, 'second.txt'), 'utf8'), 'pending second edit\n');
  assert.equal(await readFile(join(target.path, 'external.txt'), 'utf8'), 'Uncaptured content\n');
  const restored = new WorkspaceConversations(data, threads.store, preferences);
  const reopened = await restored.open(root);
  assert.equal(reopened.path, target.path);
  assert.equal(reopened.steps.find(step => step.id === copied.id)?.title, 'Independent title');
  assert.equal((await restored.select(sourceScope)).steps.find(step => step.id === original.steps.find(step => step.title === 'Update the second file')!.id)?.title, 'Update the second file');
});

test('creating a branch retains Steps even when edits return the working tree to HEAD', async t => {
  const { root, workspace } = await fixture(t);
  await workspace.open(root);
  await workspace.repository.saveFile('first.txt', 'temporary edit\n', 'first\n');
  await workspace.repository.saveFile('first.txt', 'first\n', 'temporary edit\n');
  const target = await workspace.createBranch('reverted-feature');
  assert.equal(target.steps.length, 2); assert.equal(target.files.length, 0);
  const diff = await workspace.repository.diff([target.steps[0].id], 'first.txt');
  assert.equal(diff.before, 'first\n'); assert.equal(diff.after, 'temporary edit\n');
});

test('creating a branch from an unsent draft copies images and preserves snippets without sending a message', async t => {
  const { root, workspace } = await fixture(t);
  const source = await workspace.open(root), sourceId = workspace.context().conversationId;
  const image = await workspace.data.attachment(sourceId, { name: 'screen.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
  const snippets: CodeSnippet[] = [{ id: 'snippet', path: 'first.txt', text: 'first', side: 'file', startLine: 1, startColumn: 1, endLine: 1, endColumn: 6, stepIds: [] }];
  await workspace.repository.saveFile('first.txt', 'pending source work\n', 'first\n');
  const input = { prompt: '  Improve the attached screen.\n', attachments: [{ ...image, dataUrl: undefined }], snippets };
  const result = await workspace.createBranchFromDraft('feat/screen', input);
  const targetId = workspace.context().conversationId;
  assert.notEqual(targetId, sourceId);
  assert.equal(result.repository.logicalBranch, 'feat/screen');
  assert.equal(result.repository.head, await git(root, 'rev-parse', 'main'));
  assert.equal(result.repository.steps.length, 0);
  assert.equal(result.draft.prompt, input.prompt);
  assert.deepEqual(result.draft.snippets, snippets);
  const copied = result.draft.attachments![0];
  assert.notEqual(copied.path, image.path); assert.notEqual(copied.id, image.id);
  assert.equal(copied.name, image.name);
  assert.deepEqual(await readFile(copied.path), await readFile(image.path));
  await workspace.data.prompt(targetId, { ...result.draft, harness: 'codex' });
  assert.equal((await workspace.current()).messages.filter(message => message.role === 'user').length, 0);
  assert.equal(await readFile(join(source.path, 'first.txt'), 'utf8'), 'pending source work\n');
});

test('invalid draft attachments and failed copies cannot activate a new branch conversation', async t => {
  const { root, workspace } = await fixture(t);
  await workspace.open(root);
  const source = workspace.context();
  const foreign = await workspace.data.attachment('draft:other', { name: 'other.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
  await assert.rejects(workspace.createBranchFromDraft('feat/foreign', { prompt: 'Keep this draft', attachments: [foreign] }), /unavailable in this conversation/);
  await assert.rejects(git(root, 'rev-parse', '--verify', 'refs/heads/feat/foreign'));
  assert.deepEqual(workspace.context(), source);
  const image = await workspace.data.attachment(source.conversationId, { name: 'screen.png', dataUrl: foreign.dataUrl! });
  workspace.data.attachment = async () => { throw new Error('Image copy failed'); };
  await assert.rejects(workspace.createBranchFromDraft('feat/copy-failure', { prompt: 'Keep this draft', attachments: [image] }), /Image copy failed/);
  assert.deepEqual(workspace.context(), source);
  assert.equal(await readFile(image.path, 'base64'), 'iVBORw0KGgo=');
});

for (const base of ['current', 'main'] as const) for (const carry of [true, false]) {
  test(`creating a branch from ${base} with carry=${carry} selects the correct commit and preserves the source`, async t => {
    const { root, data, preferences, threads, workspace } = await fixture(t);
    await workspace.open(root);
    const source = await workspace.checkoutBranch('feature', 'hide'), scope = workspace.scope();
    const mainHead = await git(root, 'rev-parse', 'main');
    const edited = await workspace.repository.saveFile('second.txt', 'feature commit\n', 'second\n');
    const committed = await workspace.repository.commitSteps(edited.steps.map(step => step.id), 'Commit feature content');
    await workspace.repository.saveFile('first.txt', 'pending work\n', 'first\n');
    await writeFile(join(source.path, 'external.txt'), 'external work\n');
    const target = await workspace.createBranch('manual-feature', { base, carry });
    assert.equal(target.head, base === 'main' ? mainHead : committed.head);
    assert.equal(await git(root, 'rev-parse', 'manual-feature'), target.head);
    assert.equal(await git(root, 'rev-parse', 'main'), mainHead);
    assert.equal(await readFile(join(target.path, 'second.txt'), 'utf8'), base === 'main' ? 'second\n' : 'feature commit\n');
    assert.equal(await readFile(join(target.path, 'first.txt'), 'utf8'), carry ? 'pending work\n' : 'first\n');
    if (carry) {
      assert.equal(await readFile(join(target.path, 'external.txt'), 'utf8'), 'external work\n');
      assert.equal(target.steps.length, base === 'main' ? 1 : 4);
      assert.ok(target.steps.every(step => step.conversationId === workspace.scope()));
      if (base === 'main') assert.equal(target.steps[0].title, 'Changes carried from feature');
    } else {
      assert.equal(target.steps.length, 0); assert.equal(target.files.length, 0);
      await assert.rejects(readFile(join(target.path, 'external.txt')), { code: 'ENOENT' });
    }
    assert.equal(await git(target.path, 'diff', '--cached', '--name-only'), '');
    const restored = new WorkspaceConversations(data, threads.store, preferences);
    const reopened = await restored.open(root);
    assert.equal(reopened.path, target.path); assert.deepEqual(reopened.steps, target.steps);
    const original = await restored.select(scope);
    assert.equal(original.head, committed.head); assert.equal(original.steps.length, 4);
    assert.equal(await readFile(join(source.path, 'first.txt'), 'utf8'), 'pending work\n');
    assert.equal(await readFile(join(source.path, 'external.txt'), 'utf8'), 'external work\n');
    assert.equal(await git(root, 'status', '--porcelain'), '');
  });
}

test('creating from main with incompatible uncommitted changes records a conflict Step without modifying the source', async t => {
  const { root, workspace } = await fixture(t);
  await workspace.open(root);
  const source = await workspace.checkoutBranch('feature', 'hide'), scope = workspace.scope();
  await commitFirstFile(workspace, 'feature commit\n', 'Commit feature version');
  await workspace.repository.saveFile('first.txt', 'pending feature work\n', 'feature commit\n');
  const target = await workspace.createBranch('from-main', { base: 'main', carry: true });
  assert.equal(target.head, await git(root, 'rev-parse', 'main'));
  assert.equal(target.steps.length, 1); assert.equal(target.steps[0].conflict, true);
  assert.deepEqual(target.steps[0].conflictFiles, ['first.txt']);
  assert.equal(target.steps[0].carry?.sourceBranch, 'feature');
  assert.match(await readFile(join(target.path, 'first.txt'), 'utf8'), /<<<<<<<[\s\S]*pending feature work/);
  assert.equal(await git(target.path, 'ls-files', '--unmerged'), '');
  const original = await workspace.select(scope);
  assert.equal(original.path, source.path);
  assert.equal(await readFile(join(source.path, 'first.txt'), 'utf8'), 'pending feature work\n');
  assert.ok(original.steps.every(step => !step.conflict));
});

for (const pendingChanges of [false, true]) {
  test(`creating a clean branch from main after pulling with pendingChanges=${pendingChanges} does not request another sync`, async t => {
    const { directory, root, workspace } = await fixture(t);
    const remote = await bareRemote(directory, root);
    const source = await workspace.open(root), scope = workspace.scope();
    if (pendingChanges) {
      await workspace.repository.saveFile('first.txt', 'pending local work\n', 'first\n');
      await writeFile(join(source.path, 'external.txt'), 'untracked local work\n');
    }
    const publisher = join(directory, 'publisher');
    await git(directory, 'clone', '--', remote, publisher);
    await git(publisher, 'config', 'user.name', 'Remote Publisher');
    await git(publisher, 'config', 'user.email', 'publisher@example.invalid');
    await git(publisher, 'config', 'commit.gpgsign', 'false');
    await writeFile(join(publisher, 'second.txt'), 'pulled main content\n');
    await git(publisher, 'commit', '-am', 'Advance main before branch creation');
    await git(publisher, 'push', 'origin', 'main');
    const remoteHead = await git(publisher, 'rev-parse', 'HEAD');

    const pulled = await workspace.gitOperation('pull');
    assert.equal(pulled.head, pendingChanges ? source.head : remoteHead);
    assert.equal(pulled.steps.some(step => step.pull && !step.commitSha), pendingChanges);
    assert.equal(await git(root, 'rev-parse', 'main'), source.head, 'Pull preserves the original checkout branch.');
    assert.equal(await git(root, 'rev-parse', 'origin/main'), remoteHead);

    const target = await workspace.createBranch('after-pull', { base: 'main', carry: false });
    assert.equal(target.head, remoteHead, 'The branch must include the remote commits that were already pulled.');
    assert.equal(await git(root, 'rev-parse', 'after-pull'), remoteHead);
    assert.deepEqual(target.steps, []); assert.deepEqual(target.files, []);
    assert.equal(await git(target.path, 'status', '--porcelain'), '');
    assert.equal(await readFile(join(target.path, 'first.txt'), 'utf8'), 'first\n');
    assert.equal(await readFile(join(target.path, 'second.txt'), 'utf8'), 'pulled main content\n');
    await assert.rejects(readFile(join(target.path, 'external.txt')), { code: 'ENOENT' });
    assert.equal(await workspace.baseStatus(), undefined, 'Sending should not offer to sync commits already in the new branch.');

    await writeFile(join(publisher, 'second.txt'), 'later main content\n');
    await git(publisher, 'commit', '-am', 'Advance main after branch creation');
    await git(publisher, 'push', 'origin', 'main');
    assert.deepEqual(await workspace.baseStatus(), { remote: 'origin', branch: 'main', behind: 1, head: await git(publisher, 'rev-parse', 'HEAD') }, 'A genuinely newer remote commit must still offer a sync.');

    const original = await workspace.select(scope);
    assert.equal(original.path, source.path); assert.equal(original.head, pulled.head);
    assert.deepEqual(original.steps, pulled.steps);
    assert.equal(await readFile(join(source.path, 'first.txt'), 'utf8'), pendingChanges ? 'pending local work\n' : 'first\n');
    assert.equal(await readFile(join(source.path, 'second.txt'), 'utf8'), 'pulled main content\n');
    if (pendingChanges) assert.equal(await readFile(join(source.path, 'external.txt'), 'utf8'), 'untracked local work\n');
    assert.equal(await git(root, 'rev-parse', 'main'), source.head);
    assert.equal(await git(root, 'status', '--porcelain'), '');
  });
}

test('creating from main uses fetched origin/main without local main and fails without creating refs when neither exists', async t => {
  const { root, workspace } = await fixture(t);
  const source = await workspace.open(root), scope = workspace.scope();
  const mainHead = source.head;
  await git(root, 'branch', '-m', 'main', 'trunk');
  await assert.rejects(workspace.createBranch('missing-main', { base: 'main', carry: false }), /Neither local main/);
  assert.equal(workspace.scope(), scope);
  assert.equal(await git(root, 'for-each-ref', '--format=%(refname)', 'refs/heads/missing-main'), '');
  await git(root, 'update-ref', 'refs/remotes/origin/main', mainHead);
  const target = await workspace.createBranch('remote-main', { base: 'main', carry: false });
  assert.equal(target.head, mainHead); assert.equal(target.steps.length, 0);
});

test('invalid branch creation options and duplicate names preserve the active workspace and refs', async t => {
  const { root, workspace } = await fixture(t);
  const source = await workspace.open(root), scope = workspace.scope();
  for (const options of [null, {}, { base: 'other', carry: true }, { base: 'main', carry: 'false' }, { base: 'current' }]) {
    await assert.rejects(workspace.createBranch('invalid-options', options as never), /Choose main/);
  }
  await assert.rejects(workspace.createBranch('feature', { base: 'current', carry: false }), /already exists/);
  assert.equal(workspace.scope(), scope); assert.equal(workspace.repository.currentPath, source.path);
  assert.equal(await git(root, 'for-each-ref', '--format=%(refname)', 'refs/heads/invalid-options'), '');
});

test('carrying changes to an existing branch creates a fresh target conversation containing one combined Step', async t => {
  const { root, workspace } = await fixture(t);
  const source = await workspace.open(root), sourceScope = workspace.scope();
  await workspace.repository.saveFile('first.txt', 'first edited\n', 'first\n');
  await workspace.repository.saveFile('second.txt', 'second edited\n', 'second\n');
  const target = await workspace.checkoutBranch('feature', 'carry'), targetScope = workspace.scope();
  assert.equal(target.logicalBranch, 'feature');
  assert.notEqual(target.path, source.path);
  assert.equal(target.steps.length, 1);
  assert.deepEqual(target.steps[0].files.map(file => file.path).sort(), ['first.txt', 'second.txt']);
  assert.equal(target.steps[0].title, 'Changes carried from main');
  assert.equal(target.steps[0].conversationId, targetScope);
  assert.equal(await git(target.path, 'diff', '--cached', '--name-only'), '');
  assert.equal(await readFile(join(target.path, 'first.txt'), 'utf8'), 'first edited\n');
  await workspace.select(sourceScope);
  assert.equal((await workspace.repository.refresh()).steps.length, 2);
  const repeated = await workspace.checkoutBranch('feature', 'carry');
  assert.notEqual(workspace.scope(), targetScope);
  assert.notEqual(repeated.path, target.path);
  assert.equal(repeated.steps.length, 1);
  assert.equal(await readFile(join(source.path, 'second.txt'), 'utf8'), 'second edited\n');
});

test('hiding changes resumes the target branch latest conversation and preserves every source worktree', async t => {
  const { root, workspace } = await fixture(t);
  const main = await workspace.open(root), mainScope = workspace.scope();
  await workspace.repository.saveFile('first.txt', 'main work\n', 'first\n');
  const oldFeature = await workspace.checkoutBranch('feature', 'hide'), oldFeatureScope = workspace.scope();
  assert.equal(oldFeature.steps.length, 0);
  await workspace.repository.saveFile('second.txt', 'older feature\n', 'second\n');
  // A second, newer feature conversation: carry brings the open feature work along, so it holds two Steps.
  const recentFeature = await workspace.checkoutBranch('feature', 'carry'), recentFeatureScope = workspace.scope();
  await workspace.repository.saveFile('first.txt', 'latest feature\n', 'first\n');
  const mainAgain = await workspace.checkoutBranch('main', 'hide');
  assert.equal(workspace.scope(), mainScope);
  assert.equal(mainAgain.path, main.path);
  const featureAgain = await workspace.checkoutBranch('feature', 'hide');
  assert.equal(workspace.scope(), recentFeatureScope);
  assert.equal(featureAgain.path, recentFeature.path);
  assert.notEqual(workspace.scope(), oldFeatureScope);
  assert.equal(featureAgain.steps.length, 2, 'The carried feature Step and the new edit.');
  assert.equal(await readFile(join(oldFeature.path, 'second.txt'), 'utf8'), 'older feature\n');
  assert.equal(await readFile(join(main.path, 'first.txt'), 'utf8'), 'main work\n');
  assert.equal(await git(root, 'stash', 'list'), '');
});

test('reopening a root restores its last selection while an explicit worktree restores its own conversation', async t => {
  const { root, data, preferences, threads, workspace } = await fixture(t);
  const initial = await workspace.open(root);
  await workspace.repository.saveFile('first.txt', 'persisted\n', 'first\n');
  const selected = await workspace.checkoutBranch('feature', 'carry');
  threads.add(selected.path, 'saved-thread');
  await workspace.bind('saved-thread');
  const selectedId = workspace.context().conversationId;
  assert.equal(workspace.scope(), selectedId);
  const restored = new WorkspaceConversations(data, threads.store, preferences);
  const reopened = await restored.open(root);
  assert.equal(reopened.path, selected.path);
  assert.equal(reopened.logicalBranch, 'feature');
  assert.equal(reopened.steps.length, 1);
  assert.equal(reopened.steps[0].conversationId, selectedId);
  assert.deepEqual(restored.runOptions(), { threadId: 'saved-thread' });
  const thread = (await restored.current()).thread;
  assert.equal(thread.id, selectedId); assert.equal(thread.threadId, 'saved-thread');
  assert.equal((await restored.open(initial.path)).path, initial.path);
  assert.equal((await restored.open(selected.path)).path, selected.path);
  assert.equal((await restored.list()).length, 2);
});

test('legacy threads fork into an isolated cwd while preserving source history and current files', async t => {
  const { root, threads, preferences, workspace } = await fixture(t);
  threads.add(root, 'legacy-thread', 'Preserved legacy discussion');
  await preferences.setConversation(root, 'legacy-thread');
  await writeFile(join(root, 'first.txt'), 'legacy work\n');
  const repo = await workspace.open(root);
  assert.equal(threads.forks.length, 1);
  assert.deepEqual(threads.forks[0], { sourceCwd: root, id: 'legacy-thread', targetCwd: repo.path });
  assert.deepEqual(workspace.runOptions(), { threadId: 'legacy-thread:fork:1' }, 'The conversation resumes the forked thread, never the legacy one.');
  assert.equal(workspace.scope(), workspace.context().conversationId);
  assert.equal((await workspace.current()).messages.find(message => message.role === 'user')?.text, 'Preserved legacy discussion');
  assert.equal(repo.steps.length, 1);
  assert.equal(repo.steps[0].conversationId, workspace.scope());
  assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'legacy work\n');
  await workspace.repository.saveFile('first.txt', 'isolated next edit\n', 'legacy work\n');
  assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'legacy work\n');
  assert.equal((await workspace.select('legacy-thread')).path, repo.path);
  assert.equal(threads.forks.length, 1);
});

test('failed branch selection, history reads, and legacy forks preserve the active workspace and registry selection', async t => {
  const { root, threads, workspace } = await fixture(t);
  const first = await workspace.open(root), firstScope = workspace.scope();
  const second = await workspace.select(null);
  threads.add(second.path, 'missing-later');
  await workspace.bind('missing-later');
  await workspace.select(firstScope);
  threads.histories.delete(`${second.path}:missing-later`);
  await assert.rejects(workspace.select('missing-later'), /unavailable/);
  await assert.rejects(workspace.checkoutBranch('missing-branch', 'carry'), /does not exist/);
  threads.add(root, 'legacy-fails');
  threads.failFork('Fork service unavailable');
  await assert.rejects(workspace.select('legacy-fails'), /Fork service unavailable/);
  assert.equal(workspace.scope(), firstScope);
  assert.equal(workspace.repository.currentPath, first.path);
  assert.equal((await workspace.worktrees.current(root))?.id, firstScope);
  assert.equal((await workspace.current()).thread.id, firstScope);
  assert.equal(await workspace.worktrees.get(root, 'legacy-fails'), undefined);
  threads.failFork('');
  const retried = await workspace.select('legacy-fails');
  assert.notEqual(retried.path, first.path);
  assert.notEqual(workspace.scope(), firstScope);
  assert.equal((await workspace.current()).messages.find(message => message.role === 'user')?.text, 'Conversation legacy-fails');
});

test('an unavailable legacy thread on first open does not become a registered blank conversation on retry', async t => {
  const { root, preferences, threads, workspace } = await fixture(t);
  threads.add(root, 'legacy-first');
  await preferences.setConversation(root, 'legacy-first');
  threads.failFork('Fork temporarily unavailable');
  await assert.rejects(workspace.open(root), /Fork temporarily unavailable/);
  assert.equal(workspace.repository.currentPath, '');
  assert.equal(await workspace.worktrees.current(root), undefined);
  assert.equal(await workspace.worktrees.get(root, 'legacy-first'), undefined);
  threads.failFork('');
  const opened = await workspace.open(root);
  assert.equal(threads.forks.length, 2);
  assert.notEqual(opened.path, root);
  assert.equal((await workspace.current()).messages.find(message => message.role === 'user')?.text, 'Conversation legacy-first');
});

test('an external checkout cannot silently change the branch of a saved conversation', async t => {
  const { root, workspace } = await fixture(t);
  const first = await workspace.open(root), firstScope = workspace.scope();
  const second = await workspace.select(null), secondScope = workspace.scope();
  await workspace.select(firstScope);
  await git(second.path, 'switch', '--detach');
  await assert.rejects(workspace.select(secondScope), /HEAD changed/);
  assert.equal(workspace.scope(), firstScope);
  assert.equal(workspace.repository.currentPath, first.path);
  assert.equal((await workspace.worktrees.current(root))?.id, firstScope);
});

test('new conversations in an empty repository remain isolated and do not create an initial commit', async t => {
  const { root, workspace } = await fixture(t, false);
  const first = await workspace.open(root), scope = workspace.scope();
  await workspace.repository.saveFile('draft.txt', 'first draft\n');
  const second = await workspace.select(null);
  assert.equal(second.head, '');
  assert.equal(second.filePaths.length, 0);
  assert.notEqual(first.path, second.path);
  assert.equal((await workspace.select(scope)).path, first.path);
  assert.equal(await readFile(join(first.path, 'draft.txt'), 'utf8'), 'first draft\n');
  assert.equal(await git(root, 'rev-list', '--all', '--count'), '0');
});

test('new conversations remain unborn when only an earlier conversation has an initial private commit', async t => {
  const { root, workspace } = await fixture(t, false);
  const first = await workspace.open(root), scope = workspace.scope();
  const edited = await workspace.repository.saveFile('draft.txt', 'first commit\n');
  const committed = await workspace.repository.commitSteps(edited.steps.map(step => step.id), 'Create the first commit');
  const second = await workspace.select(null);
  assert.notEqual(second.path, first.path);
  assert.equal(second.head, '');
  assert.deepEqual(second.filePaths, []); assert.deepEqual(second.steps, []); assert.deepEqual(second.files, []);
  await assert.rejects(readFile(join(second.path, 'draft.txt')), { code: 'ENOENT' });
  await assert.rejects(git(root, 'rev-parse', '--verify', 'HEAD'));
  const restored = await workspace.select(scope);
  assert.equal(restored.path, first.path); assert.equal(restored.head, committed.head);
  assert.deepEqual(restored.steps, committed.steps);
  assert.equal(await readFile(join(first.path, 'draft.txt'), 'utf8'), 'first commit\n');
});

test('logical publish commits privately and pushes only the logical branch to a local bare remote', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root);
  const base = await git(root, 'rev-parse', 'main');
  const conversation = await workspace.open(root);
  assert.equal(conversation.remote, remote);
  assert.equal(conversation.ahead, 0);
  assert.equal(conversation.behind, 0);
  assert.deepEqual(await workspace.publishTarget(), { remote: 'origin', branch: 'main' });
  const committed = await commitFirstFile(workspace, 'private commit\n', 'Apply conversation changes');
  assert.notEqual(committed.head, base);
  assert.equal(committed.ahead, 1);
  assert.equal(committed.behind, 0);
  assert.equal(await git(root, 'rev-parse', 'main'), base);
  assert.equal(await git(remote, 'rev-parse', 'main'), base);
  assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'first\n');
  const published = await workspace.gitOperation('push');
  assert.equal(published.logicalBranch, 'main');
  assert.equal(published.path, conversation.path);
  assert.equal(published.ahead, 0);
  assert.equal(published.behind, 0);
  assert.equal(await git(remote, 'rev-parse', 'main'), committed.head);
  assert.equal(await git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/main');
  assert.equal(await git(root, 'rev-parse', 'main'), base);
  assert.equal(await git(conversation.path, 'symbolic-ref', '--short', 'HEAD'), conversation.branch);
});

test('logical publish rejects a second diverging conversation push without replacing the remote commit', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root);
  const first = await workspace.open(root), firstScope = workspace.scope();
  const second = await workspace.select(null), secondScope = workspace.scope();
  assert.equal(first.head, second.head);
  await workspace.select(firstScope);
  const firstCommit = await commitFirstFile(workspace, 'first writer\n', 'Publish first conversation');
  await workspace.gitOperation('push');
  await workspace.select(secondScope);
  const secondCommit = await commitFirstFile(workspace, 'second writer\n', 'Publish second conversation');
  await assert.rejects(workspace.gitOperation('push'), error => {
    assert.ok(error instanceof PushDivergedError);
    assert.deepEqual(error.target, { remote: 'origin', branch: 'main' });
    return true;
  });
  assert.equal(await git(remote, 'rev-parse', 'main'), firstCommit.head);
  assert.equal(await git(second.path, 'rev-parse', 'HEAD'), secondCommit.head);
  assert.equal(await readFile(join(second.path, 'first.txt'), 'utf8'), 'second writer\n');
  assert.equal(await git(root, 'rev-parse', 'main'), first.head);
  assert.equal(await git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/agent-git'), '');
});

test('logical publish pulls fast-forward updates into its private worktree without modifying the source checkout', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root);
  const opened = await workspace.open(root), base = opened.head;
  const publisher = join(directory, 'publisher');
  await git(directory, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Remote Publisher');
  await git(publisher, 'config', 'user.email', 'publisher@example.invalid');
  await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'first.txt'), 'remote update\n');
  await git(publisher, 'add', 'first.txt');
  await git(publisher, 'commit', '-m', 'Advance the remote branch');
  await git(publisher, 'push', 'origin', 'main');
  const remoteHead = await git(remote, 'rev-parse', 'main');
  const fetched = await workspace.gitOperation('fetch');
  assert.equal(fetched.head, base);
  assert.equal(fetched.ahead, 0);
  assert.equal(fetched.behind, 1);
  assert.equal(fetched.steps.length, 0);
  await assert.rejects(git(fetched.path, 'rev-parse', '--verify', '@{upstream}'));
  assert.equal(fetched.upstream, 'refs/remotes/origin/main');
  await writeFile(join(root, 'second.txt'), 'source unsaved draft\n');
  const pulled = await workspace.gitOperation('pull');
  assert.equal(pulled.head, remoteHead);
  assert.equal(pulled.behind, 0);
  assert.equal(pulled.logicalBranch, 'main');
  assert.equal(pulled.steps.length, 1);
  assert.equal(pulled.steps[0].kind, 'commit');
  assert.equal(pulled.steps[0].commitSha, remoteHead);
  assert.equal(await readFile(join(opened.path, 'first.txt'), 'utf8'), 'remote update\n');
  assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'first\n');
  assert.equal(await readFile(join(root, 'second.txt'), 'utf8'), 'source unsaved draft\n');
  assert.equal(await git(root, 'rev-parse', 'main'), base);
});

test('logical Pull availability follows its remote branch when it is created or pruned', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root);
  await workspace.open(root);
  const selected = await workspace.checkoutBranch('feature', 'hide');
  assert.equal(selected.logicalBranch, 'feature');
  assert.equal(selected.steps.length, 0);
  assert.equal(selected.upstream, undefined);
  assert.equal(selected.behind, 0);
  assert.deepEqual(selected.gitAvailability, { fetch: true, pull: false, push: true });
  assert.equal(selected.ahead, 0);

  await git(remote, 'update-ref', 'refs/heads/feature', selected.head);
  const fetched = await workspace.gitOperation('fetch');
  assert.equal(fetched.upstream, 'refs/remotes/origin/feature');
  assert.deepEqual(fetched.gitAvailability, { fetch: true, pull: true, push: true });
  assert.equal(fetched.steps.length, 0);
  await assert.rejects(git(fetched.path, 'rev-parse', '--verify', '@{upstream}'));
  const pulled = await workspace.gitOperation('pull');
  assert.equal(pulled.head, selected.head);
  assert.equal(pulled.upstream, 'refs/remotes/origin/feature');

  await git(remote, 'update-ref', '-d', 'refs/heads/feature');
  const pruned = await workspace.gitOperation('fetch');
  assert.equal(pruned.upstream, undefined);
  assert.equal(pruned.behind, 0);
  assert.deepEqual(pruned.gitAvailability, { fetch: true, pull: false, push: true });
  assert.ok(!pruned.branches.some(branch => branch.name === 'origin/feature'));
  await assert.rejects(workspace.gitOperation('pull'));
  assert.equal((await workspace.repository.refresh()).head, selected.head);
});

test('remote availability and outgoing counts update when publishing a new logical branch', async t => {
  const { directory, root, workspace } = await fixture(t);
  const local = await workspace.open(root);
  assert.deepEqual(local.gitAvailability, { fetch: false, pull: false, push: false });
  assert.equal(local.ahead, 0); assert.equal(local.behind, 0);
  await bareRemote(directory, root);
  await workspace.checkoutBranch('feature', 'hide');
  const committed = await commitFirstFile(workspace, 'new branch work\n', 'Prepare the first branch publication');
  assert.equal(committed.ahead, 1);
  assert.equal(committed.behind, 0);
  assert.deepEqual(committed.gitAvailability, { fetch: true, pull: false, push: true });

  const published = await workspace.gitOperation('push');
  assert.equal(published.ahead, 0); assert.equal(published.behind, 0);
  assert.equal(published.upstream, 'refs/remotes/origin/feature');
  assert.deepEqual(published.gitAvailability, { fetch: true, pull: true, push: true });

  await git(root, 'remote', 'remove', 'origin');
  const removed = await workspace.repository.refresh();
  assert.deepEqual(removed.gitAvailability, { fetch: false, pull: false, push: false });
  assert.equal(removed.ahead, 0); assert.equal(removed.behind, 0);
});

test('a failed Pull prunes a deleted logical upstream and clears stale incoming counts', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root);
  const opened = await workspace.open(root);
  const edited = await workspace.repository.saveFile('first.txt', 'preserved local draft\n', 'first\n');
  const tree = await git(root, 'rev-parse', 'HEAD^{tree}');
  const incoming = await git(root, 'commit-tree', tree, '-p', opened.head, '-m', 'Incoming checkpoint');
  await git(root, 'push', 'origin', `${incoming}:refs/heads/main`);
  const stale = await workspace.repository.refresh();
  assert.equal(stale.behind, 1);
  assert.equal(stale.gitAvailability?.pull, true);

  await git(remote, 'update-ref', '-d', 'refs/heads/main');
  await assert.rejects(workspace.gitOperation('pull'), /no existing upstream branch/);
  const refreshed = await workspace.repository.refresh();
  assert.equal(refreshed.upstream, undefined);
  assert.equal(refreshed.gitAvailability?.pull, false);
  assert.equal(refreshed.behind, 0);
  assert.equal(refreshed.head, opened.head);
  assert.deepEqual(refreshed.steps, edited.steps);
  assert.equal(await readFile(join(opened.path, 'first.txt'), 'utf8'), 'preserved local draft\n');
});

test('Pull and Push availability follow their own configured remotes', async t => {
  const { directory, root, workspace } = await fixture(t);
  await bareRemote(directory, root, 'upstream');
  await git(root, 'config', 'branch.main.remote', 'upstream');
  await git(root, 'config', 'branch.main.merge', 'refs/heads/main');
  await git(root, 'config', 'branch.main.pushRemote', 'fork');
  const opened = await workspace.open(root);
  assert.deepEqual(opened.gitAvailability, { fetch: true, pull: true, push: false });
  assert.equal(opened.ahead, 0);

  const fork = await bareRemote(directory, root, 'fork');
  const configured = await workspace.repository.refresh();
  assert.deepEqual(configured.gitAvailability, { fetch: true, pull: true, push: true });
  await git(root, 'remote', 'remove', 'upstream');
  const removed = await workspace.repository.refresh();
  assert.equal(removed.remote, fork);
  assert.equal(removed.upstream, undefined);
  assert.equal(removed.behind, 0);
  assert.deepEqual(removed.gitAvailability, { fetch: true, pull: false, push: true });
  assert.deepEqual((await workspace.gitOperation('fetch')).gitAvailability, removed.gitAvailability);
});

test('pull merges remote changes into a Step while preserving every earlier local snapshot and file', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root), opened = await workspace.open(root);
  const edited = await workspace.repository.saveFile('first.txt', 'pending conversation change\n', 'first\n');
  await writeFile(join(opened.path, 'untracked.txt'), 'unsaved external file\n');
  const publisher = join(directory, 'publisher');
  await git(directory, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Remote Publisher'); await git(publisher, 'config', 'user.email', 'publisher@example.invalid'); await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'second.txt'), 'remote update\n'); await git(publisher, 'add', '.'); await git(publisher, 'commit', '-m', 'Advance remote while local work is pending'); await git(publisher, 'push', 'origin', 'main');
  const remoteHead = await git(remote, 'rev-parse', 'main');
  await git(opened.path, 'add', 'first.txt');
  const originalIndex = await readFile(await git(opened.path, 'rev-parse', '--git-path', 'index'));
  const pulled = await workspace.gitOperation('pull');
  assert.equal(pulled.head, opened.head); assert.equal(pulled.logicalBranch, 'main');
  // HEAD stays put, but the pending Pull Step already brought the remote commit in, so nothing is left to pull.
  assert.equal(pulled.behind, 0); assert.deepEqual(pulled.steps.slice(0, edited.steps.length), edited.steps);
  const pullStep = pulled.steps.at(-1)!;
  assert.deepEqual(pullStep.pull, { remote: 'origin', branch: 'main', head: remoteHead });
  assert.equal(pullStep.conflict, undefined); assert.equal(pulled.steps.length, edited.steps.length + 2);
  assert.equal(pulled.steps.at(-2)?.source, 'external');
  assert.equal(await readFile(join(opened.path, 'second.txt'), 'utf8'), 'remote update\n');
  assert.deepEqual((await workspace.gitOperation('pull')).steps, pulled.steps);
  assert.equal(await git(opened.path, 'rev-parse', 'origin/main'), remoteHead);
  assert.equal(await git(opened.path, 'rev-parse', 'HEAD'), opened.head);
  assert.equal(await git(root, 'rev-parse', 'main'), opened.head);
  assert.equal(await git(opened.path, 'stash', 'list'), '');
  assert.deepEqual(await readFile(await git(opened.path, 'rev-parse', '--git-path', 'index')), originalIndex);
  assert.equal(await git(opened.path, 'show', ':first.txt'), 'pending conversation change');
  assert.equal(await readFile(join(opened.path, 'first.txt'), 'utf8'), 'pending conversation change\n');
  assert.equal(await readFile(join(opened.path, 'untracked.txt'), 'utf8'), 'unsaved external file\n');
  assert.deepEqual((await workspace.repository.refresh()).steps, pulled.steps);
});

test('pull records diverged history as a Step and includes its remote parent only on explicit commit', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root), opened = await workspace.open(root);
  const local = await commitFirstFile(workspace, 'local committed change\n', 'Keep local history');
  const publisher = join(directory, 'publisher');
  await git(directory, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Remote Publisher'); await git(publisher, 'config', 'user.email', 'publisher@example.invalid'); await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'second.txt'), 'independent remote commit\n'); await git(publisher, 'add', '.'); await git(publisher, 'commit', '-m', 'Advance remote independently'); await git(publisher, 'push', 'origin', 'main');
  const remoteHead = await git(remote, 'rev-parse', 'main');
  const fetched = await workspace.gitOperation('fetch');
  assert.equal(fetched.ahead, 1);
  assert.equal(fetched.behind, 1);
  assert.equal(fetched.steps.filter(step => !step.commitSha).length, 0);
  assert.equal(fetched.upstream, 'refs/remotes/origin/main');
  const pulled = await workspace.gitOperation('pull');
  assert.equal(pulled.head, local.head); assert.deepEqual(pulled.steps.slice(0, local.steps.length), local.steps);
  const pullStep = pulled.steps.at(-1)!;
  assert.deepEqual(pullStep.pull, { remote: 'origin', branch: 'main', head: remoteHead });
  assert.equal(pullStep.conflict, undefined);
  assert.equal(await git(opened.path, 'rev-parse', 'HEAD'), local.head);
  assert.equal(await git(opened.path, 'ls-files', '-u'), '');
  assert.equal(await git(opened.path, 'stash', 'list'), '');
  assert.equal(await readFile(join(opened.path, 'first.txt'), 'utf8'), 'local committed change\n');
  assert.equal(await readFile(join(opened.path, 'second.txt'), 'utf8'), 'independent remote commit\n');
  const merged = await workspace.repository.commitSteps([pullStep.id], 'Merge the remote update');
  assert.equal(await git(opened.path, 'show', '-s', '--format=%P', merged.head), `${local.head} ${remoteHead}`);
  assert.equal((await workspace.gitOperation('pull')).head, merged.head);
  await workspace.gitOperation('push'); assert.equal(await git(remote, 'rev-parse', 'main'), merged.head);

});

test('conflicting pull creates a resolvable Step and preserves remote files and both history parents', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root), opened = await workspace.open(root);
  const edited = await workspace.repository.saveFile('first.txt', 'local draft\n', 'first\n');
  const publisher = join(directory, 'publisher'); await git(directory, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Remote Publisher'); await git(publisher, 'config', 'user.email', 'publisher@example.invalid'); await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'first.txt'), 'remote draft\n'); await writeFile(join(publisher, 'new-remote.txt'), 'new remote file\n');
  await git(publisher, 'add', '.'); await git(publisher, 'commit', '-m', 'Change the same file remotely'); await git(publisher, 'push', 'origin', 'main');
  const remoteHead = await git(remote, 'rev-parse', 'main');
  const pulled = await workspace.gitOperation('pull'), conflict = pulled.steps.at(-1)!;
  assert.equal(pulled.head, opened.head); assert.deepEqual(pulled.steps[0], edited.steps[0]);
  assert.equal(conflict.conflict, true); assert.deepEqual(conflict.conflictFiles, ['first.txt']);
  assert.equal(conflict.carry?.baseTree, await git(opened.path, 'rev-parse', `${opened.head}^{tree}`));
  assert.equal(conflict.carry?.tree, await git(opened.path, 'rev-parse', `${remoteHead}^{tree}`));
  assert.equal(conflict.beforeTree, edited.steps[0].afterTree);
  assert.deepEqual(conflict.pull, { remote: 'origin', branch: 'main', head: remoteHead });
  assert.match(await readFile(join(opened.path, 'first.txt'), 'utf8'), /^<<<<<<< /m);
  assert.equal(await readFile(join(opened.path, 'new-remote.txt'), 'utf8'), 'new remote file\n');
  assert.equal(await git(opened.path, 'ls-files', '-u'), '');
  await assert.rejects(workspace.repository.commitSteps(pulled.steps.filter(step => !step.commitSha).map(step => step.id), 'Do not commit unresolved markers'));
  assert.deepEqual((await workspace.repository.open(opened.path)).steps, pulled.steps);
  assert.deepEqual((await workspace.gitOperation('pull')).steps, pulled.steps);
  const resolved = await workspace.repository.saveFile('first.txt', 'local draft\nremote draft\n');
  const merged = await workspace.repository.commitSteps(resolved.steps.filter(step => !step.commitSha).map(step => step.id), 'Resolve the pulled changes');
  assert.equal(await git(opened.path, 'show', '-s', '--format=%P', merged.head), `${opened.head} ${remoteHead}`);
  assert.equal(await git(opened.path, 'status', '--porcelain'), '');
  assert.equal(await git(opened.path, 'stash', 'list'), '');
  assert.deepEqual((await workspace.gitOperation('pull')).steps, merged.steps);
  await workspace.gitOperation('push'); assert.equal(await git(remote, 'rev-parse', 'main'), merged.head);
  assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'first\n');
});

test('committing a prefix before the Pull Step does not include the remote parent prematurely', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root), opened = await workspace.open(root);
  const edited = await workspace.repository.saveFile('first.txt', 'local draft\n', 'first\n');
  const publisher = join(directory, 'publisher'); await git(directory, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Remote Publisher'); await git(publisher, 'config', 'user.email', 'publisher@example.invalid'); await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'second.txt'), 'remote only\n'); await git(publisher, 'add', '.'); await git(publisher, 'commit', '-m', 'Advance another file'); await git(publisher, 'push', 'origin', 'main');
  const remoteHead = await git(remote, 'rev-parse', 'main');
  const pulled = await workspace.gitOperation('pull'), pullStep = pulled.steps.at(-1)!;
  const prefix = await workspace.repository.commitSteps([edited.steps[0].id], 'Commit the earlier local Step');
  assert.equal(await git(opened.path, 'show', '-s', '--format=%P', prefix.head), opened.head);
  assert.equal(prefix.steps.find(step => step.id === pullStep.id)?.commitSha, undefined);
  const merged = await workspace.repository.commitSteps([pullStep.id], 'Commit the Pull Step');
  assert.equal(await git(opened.path, 'show', '-s', '--format=%P', merged.head), `${prefix.head} ${remoteHead}`);
  assert.equal(await git(opened.path, 'status', '--porcelain'), '');
});

test('add/add Pull text conflicts can be committed only after a recorded marker-free resolution', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root), opened = await workspace.open(root);
  await workspace.repository.saveFile('added.txt', 'local addition\n', null);
  const publisher = join(directory, 'publisher'); await git(directory, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Remote Publisher'); await git(publisher, 'config', 'user.email', 'publisher@example.invalid'); await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'added.txt'), 'remote addition\n'); await git(publisher, 'add', '.'); await git(publisher, 'commit', '-m', 'Add the same path remotely'); await git(publisher, 'push', 'origin', 'main');
  const remoteHead = await git(remote, 'rev-parse', 'main');
  const pulled = await workspace.gitOperation('pull'), conflict = pulled.steps.at(-1)!;
  assert.equal(conflict.conflict, true); assert.deepEqual(conflict.conflictFiles, ['added.txt']);
  assert.equal(await git(opened.path, 'ls-tree', conflict.carry!.baseTree, '--', 'added.txt'), '');
  assert.match(await readFile(join(opened.path, 'added.txt'), 'utf8'), /^<<<<<<< /m);
  await assert.rejects(workspace.repository.commitSteps(pulled.steps.map(step => step.id), 'Do not commit add conflicts'));
  const unrelated = await workspace.repository.saveFile('second.txt', 'unrelated edit\n');
  await assert.rejects(workspace.repository.commitSteps(unrelated.steps.map(step => step.id), 'Do not resolve a different path'));
  const resolved = await workspace.repository.saveFile('added.txt', 'local addition\nremote addition\n');
  const committed = await workspace.repository.commitSteps(resolved.steps.map(step => step.id), 'Resolve the add conflicts');
  assert.equal(await git(opened.path, 'show', '-s', '--format=%P', committed.head), `${opened.head} ${remoteHead}`);
  assert.equal(await git(opened.path, 'status', '--porcelain'), '');
  assert.equal(await readFile(join(opened.path, 'added.txt'), 'utf8'), 'local addition\nremote addition\n');
});

test('a Pull Step with no content changes can still join diverged remote history', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root), opened = await workspace.open(root);
  const local = await commitFirstFile(workspace, 'local committed change\n', 'Preserve the local commit');
  const publisher = join(directory, 'publisher'); await git(directory, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Remote Publisher'); await git(publisher, 'config', 'user.email', 'publisher@example.invalid'); await git(publisher, 'config', 'commit.gpgsign', 'false');
  await git(publisher, 'commit', '--allow-empty', '-m', 'Record a remote-only checkpoint'); await git(publisher, 'push', 'origin', 'main');
  const remoteHead = await git(remote, 'rev-parse', 'main');
  const pulled = await workspace.gitOperation('pull'), pullStep = pulled.steps.at(-1)!;
  assert.deepEqual(pullStep.files, []); assert.equal(pullStep.beforeTree, pullStep.afterTree);
  const merged = await workspace.repository.commitSteps([pullStep.id], 'Join the remote history');
  assert.equal(await git(opened.path, 'show', '-s', '--format=%P', merged.head), `${local.head} ${remoteHead}`);
  assert.equal(await git(opened.path, 'status', '--porcelain'), '');
  assert.deepEqual((await workspace.gitOperation('pull')).steps, merged.steps);
});

test('pull transport and missing-branch failures preserve pending work without creating a Pull Step', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root), opened = await workspace.open(root);
  const edited = await workspace.repository.saveFile('first.txt', 'pending work\n', 'first\n');
  await git(root, 'remote', 'set-url', 'origin', join(directory, 'missing.git'));
  await assert.rejects(workspace.gitOperation('pull'), error => { assert.ok(error instanceof Error); return true; });
  await git(root, 'remote', 'set-url', 'origin', remote);
  await git(root, 'config', 'branch.main.remote', 'origin'); await git(root, 'config', 'branch.main.merge', 'refs/heads/missing');
  await assert.rejects(workspace.gitOperation('pull'), error => { assert.ok(error instanceof Error); return true; });
  assert.equal(await git(opened.path, 'rev-parse', 'HEAD'), opened.head);
  assert.deepEqual((await workspace.repository.refresh()).steps, edited.steps);
  assert.equal(await readFile(join(opened.path, 'first.txt'), 'utf8'), 'pending work\n');
});

test('logical publish follows a local branch upstream remote and merge ref instead of its private branch name', async t => {
  const { directory, root, workspace } = await fixture(t);
  const origin = await bareRemote(directory, root);
  const upstream = await bareRemote(directory, root, 'upstream', 'release');
  const base = await git(root, 'rev-parse', 'main');
  await git(root, 'config', 'branch.main.remote', 'upstream');
  await git(root, 'config', 'branch.main.merge', 'refs/heads/release');
  const opened = await workspace.open(root);
  assert.equal(opened.remote, upstream);
  assert.equal(opened.upstream, 'refs/remotes/upstream/release');
  assert.deepEqual(await workspace.publishTarget(), { remote: 'upstream', branch: 'release' });
  const committed = await commitFirstFile(workspace, 'mapped upstream\n', 'Publish the configured upstream branch');
  assert.equal(committed.ahead, 1);
  await workspace.gitOperation('push');
  assert.equal(await git(upstream, 'rev-parse', 'release'), committed.head);
  assert.equal(await git(origin, 'rev-parse', 'main'), base);
  assert.equal(await git(upstream, 'for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/release');
  assert.equal(await git(root, 'rev-parse', 'main'), base);
});

test('a remote-tracking branch opens as a hide conversation without resetting the original checkout', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root);
  const base = await git(root, 'rev-parse', 'main');
  // Advance the remote main beyond the local checkout so navigating to it must follow the fetched ref.
  const publisher = join(directory, 'remote-publisher');
  await git(directory, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Remote Publisher');
  await git(publisher, 'config', 'user.email', 'publisher@example.invalid');
  await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'third.txt'), 'remote only\n');
  await git(publisher, 'add', 'third.txt');
  await git(publisher, 'commit', '-m', 'Advance origin main');
  await git(publisher, 'push', 'origin', 'main');
  const remoteHead = await git(publisher, 'rev-parse', 'main');
  const opened = await workspace.open(root), originalService = workspace.repository;
  await workspace.gitOperation('fetch');
  const target = await workspace.checkoutBranch('origin/main', 'hide', { ref: 'refs/remotes/origin/main', remote: true });
  assert.equal(target.head, remoteHead);
  assert.equal(target.logicalBranch, 'origin/main');
  // The original checkout stays on its own worktree and commit.
  assert.notEqual(target.path, opened.path);
  assert.equal((await originalService.refresh()).head, base);
  assert.equal(await readFile(join(root, 'third.txt'), 'utf8').catch(() => 'missing'), 'missing');
  // Publishing resolves to the tracked remote branch, never to a nested origin/origin/main ref.
  assert.deepEqual(await workspace.publishTarget(), { remote: 'origin', branch: 'main' });
});

test('a remote-tracking branch refuses carry and only supports hide', async t => {
  const { directory, root, workspace } = await fixture(t);
  await bareRemote(directory, root);
  await workspace.open(root);
  await workspace.gitOperation('fetch');
  await assert.rejects(workspace.checkoutBranch('origin/main', 'carry', { ref: 'refs/remotes/origin/main', remote: true }), /without carrying/);
});

test('a remote-tracking ref stays distinct from a same-named local branch', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root);
  const base = await git(root, 'rev-parse', 'main');
  await git(root, 'branch', 'origin/main', base);
  const publisher = join(directory, 'remote-main-publisher');
  await git(directory, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Remote Publisher');
  await git(publisher, 'config', 'user.email', 'publisher@example.invalid');
  await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'remote.txt'), 'remote main only\n');
  await git(publisher, 'add', 'remote.txt');
  await git(publisher, 'commit', '-m', 'Advance remote main');
  await git(publisher, 'push', 'origin', 'main');
  const remoteHead = await git(publisher, 'rev-parse', 'main');
  await workspace.open(root);
  await workspace.gitOperation('fetch');
  assert.equal(await git(root, 'rev-parse', 'refs/heads/origin/main'), base);
  const target = await workspace.checkoutBranch('origin/main', 'hide', { ref: 'refs/remotes/origin/main', remote: true });
  assert.equal(target.head, remoteHead);
  assert.equal(target.logicalBranch, 'origin/main');
  assert.equal(target.logicalBranchRef, 'refs/remotes/origin/main');
  assert.notEqual(target.head, base);
  assert.deepEqual(await workspace.publishTarget(), { remote: 'origin', branch: 'main' });
  const next = await workspace.select(null);
  assert.equal(next.head, remoteHead);
  assert.equal(next.logicalBranchRef, 'refs/remotes/origin/main');
  assert.deepEqual(await workspace.publishTarget(), { remote: 'origin', branch: 'main' });
  const edited = await workspace.repository.saveFile('remote.txt', 'remote draft\n', 'remote main only\n');
  const forked = await workspace.forkFromStep(edited.steps.at(-1)!.id);
  assert.equal(forked.logicalBranchRef, 'refs/remotes/origin/main');
  assert.deepEqual(await workspace.publishTarget(), { remote: 'origin', branch: 'main' });
});

test('deleting a same-named local branch retains its remote-tracking conversations', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root);
  const base = await git(root, 'rev-parse', 'main');
  await git(root, 'branch', 'origin/main', base);
  const publisher = join(directory, 'remote-delete-publisher');
  await git(directory, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Remote Publisher');
  await git(publisher, 'config', 'user.email', 'publisher@example.invalid');
  await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'remote-delete.txt'), 'remote main only\n');
  await git(publisher, 'add', 'remote-delete.txt');
  await git(publisher, 'commit', '-m', 'Advance remote main');
  await git(publisher, 'push', 'origin', 'main');
  await workspace.open(root);
  await workspace.gitOperation('fetch');
  await workspace.checkoutBranch('origin/main', 'hide', { ref: 'refs/heads/origin/main', remote: false });
  const remoteConversation = await workspace.checkoutBranch('origin/main', 'hide', { ref: 'refs/remotes/origin/main', remote: true });
  const remoteId = workspace.context().conversationId;
  await workspace.deleteBranch('origin/main');
  assert.equal(workspace.context().conversationId, remoteId);
  assert.equal((await workspace.repository.refresh()).head, remoteConversation.head);
  assert.deepEqual(await workspace.publishTarget(), { remote: 'origin', branch: 'main' });
  assert.ok((await workspace.worktrees.list(root)).some(record => record.id === remoteId && record.ref === 'refs/remotes/origin/main'));
  assert.equal(await git(root, 'show-ref', '--verify', 'refs/heads/origin/main').catch(() => ''), '');
});

test('logical publish maps a remote-tracking conversation origin/topic back to the remote topic branch', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = await bareRemote(directory, root);
  const base = await git(root, 'rev-parse', 'main');
  await git(root, 'push', 'origin', 'main:refs/heads/topic');
  await workspace.open(root);
  const target = await workspace.checkoutBranch('origin/topic', 'hide');
  assert.equal(target.logicalBranch, 'origin/topic');
  assert.equal(target.upstream, 'refs/remotes/origin/topic');
  assert.deepEqual(await workspace.publishTarget(), { remote: 'origin', branch: 'topic' });
  const committed = await commitFirstFile(workspace, 'remote topic\n', 'Publish the remote topic branch');
  await workspace.gitOperation('push');
  assert.equal(await git(remote, 'rev-parse', 'topic'), committed.head);
  assert.equal(await git(remote, 'rev-parse', 'main'), base);
  assert.equal(await git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/main\nrefs/heads/topic');
  assert.equal(await git(root, 'show-ref', '--verify', 'refs/heads/topic').catch(() => ''), '');
  assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'first\n');
});

test('logical publish honors branch pushRemote before pushDefault and keeps pull on the upstream branch', async t => {
  const { directory, root, workspace } = await fixture(t);
  const upstream = await bareRemote(directory, root, 'upstream');
  const fork = await bareRemote(directory, root, 'fork');
  const defaultFork = await bareRemote(directory, root, 'default-fork');
  const base = await git(root, 'rev-parse', 'feature');
  await git(root, 'push', 'fork', 'main:refs/heads/feature');
  await git(root, 'config', 'branch.main.remote', 'upstream');
  await git(root, 'config', 'branch.main.merge', 'refs/heads/main');
  await git(root, 'config', 'branch.feature.remote', 'upstream');
  await git(root, 'config', 'branch.feature.merge', 'refs/heads/main');
  await git(root, 'config', 'branch.feature.pushRemote', 'fork');
  await git(root, 'config', 'remote.pushDefault', 'default-fork');
  const opened = await workspace.open(root), originalService = workspace.repository;
  assert.equal(opened.remote, defaultFork);
  const selected = await workspace.checkoutBranch('feature', 'hide');
  assert.equal(selected.remote, fork);
  assert.equal(selected.upstream, 'refs/remotes/upstream/main');
  assert.equal((await originalService.refresh()).remote, defaultFork);
  assert.deepEqual(await workspace.publishTarget('push'), { remote: 'fork', branch: 'feature' });
  assert.deepEqual(await workspace.publishTarget('pull'), { remote: 'upstream', branch: 'main' });

  await git(root, 'config', '--unset', 'branch.feature.pushRemote');
  assert.deepEqual(await workspace.publishTarget('push'), { remote: 'default-fork', branch: 'feature' });
  assert.deepEqual(await workspace.publishTarget('pull'), { remote: 'upstream', branch: 'main' });
  await git(root, 'config', '--unset', 'remote.pushDefault');
  assert.deepEqual(await workspace.publishTarget('push'), { remote: 'upstream', branch: 'main' });

  await git(root, 'config', 'branch.feature.pushRemote', 'fork');
  const committed = await commitFirstFile(workspace, 'publish to the fork\n', 'Publish the feature to its configured fork');
  assert.equal(committed.ahead, 1);
  const published = await workspace.gitOperation('push');
  assert.equal(published.ahead, 0);
  assert.equal(published.behind, 0);
  assert.equal(await git(fork, 'rev-parse', 'feature'), committed.head);
  assert.equal(await git(fork, 'rev-parse', 'main'), base);
  assert.equal(await git(fork, 'for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/feature\nrefs/heads/main');
  assert.equal(await git(upstream, 'rev-parse', 'main'), base);
  assert.equal(await git(defaultFork, 'for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/main');
  assert.equal(await git(root, 'rev-parse', 'feature'), base);
  assert.equal((await originalService.refresh()).remote, upstream);

  const publisher = join(directory, 'upstream-publisher');
  await git(directory, 'clone', '--', upstream, publisher);
  await git(publisher, 'config', 'user.name', 'Upstream Publisher');
  await git(publisher, 'config', 'user.email', 'publisher@example.invalid');
  await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'second.txt'), 'upstream update\n');
  await git(publisher, 'add', 'second.txt');
  await git(publisher, 'commit', '-m', 'Advance the pull upstream independently');
  await git(publisher, 'push', 'origin', 'main');
  const diverged = await workspace.gitOperation('fetch');
  assert.equal(diverged.remote, fork);
  assert.equal(diverged.ahead, 0);
  assert.equal(diverged.behind, 1);
  assert.equal(diverged.upstream, 'refs/remotes/upstream/main');
});

test('the default-permission seed runs after activation for new, branch, and fork conversations but not when adopting existing or legacy conversations', async t => {
  const { root, data, preferences, threads } = await fixture(t);
  const seeds: { conversationId: string; repositoryPath: string; activeId: string; activeRepo: string }[] = [];
  let failNext = false;
  const workspace = new WorkspaceConversations(data, threads.store, preferences);
  workspace.onNewConversation(async context => {
    // Capture the active conversation at seed time to prove the seed runs after the new
    // record has been activated and selected, not against the previous conversation.
    seeds.push({ ...context, activeId: workspace.context().conversationId, activeRepo: workspace.repository.currentPath ?? '' });
    if (failNext) { failNext = false; throw new Error('simulated persistence failure'); }
  });

  // A brand-new empty conversation is seeded with its own, now-active identity.
  const first = await workspace.open(root), firstId = workspace.context().conversationId;
  assert.equal(seeds.length, 1);
  assert.equal(seeds[0].conversationId, firstId);
  assert.equal(seeds[0].activeId, firstId);
  assert.equal(seeds[0].repositoryPath, root);
  assert.equal(seeds[0].activeRepo, first.path);

  // Creating another empty conversation seeds the new identity, not the prior one.
  await workspace.select(null);
  const secondId = workspace.context().conversationId;
  assert.notEqual(secondId, firstId);
  assert.equal(seeds.length, 2);
  assert.equal(seeds[1].conversationId, secondId);
  assert.equal(seeds[1].activeId, secondId);

  // A new branch conversation is seeded.
  const branched = await workspace.createBranch('seed-branch'), branchId = workspace.context().conversationId;
  assert.equal(branched.logicalBranch, 'seed-branch');
  assert.equal(seeds.length, 3);
  assert.equal(seeds[2].conversationId, branchId);
  assert.equal(seeds[2].activeId, branchId);

  // Re-selecting an already-created conversation activates it without reseeding.
  await workspace.select(firstId);
  assert.equal(workspace.context().conversationId, firstId);
  assert.equal(seeds.length, 3);

  // A fork from a Step is a genuinely new conversation and is seeded.
  const edit = await workspace.repository.saveFile('first.txt', 'forkable revision\n', 'first\n');
  await workspace.forkFromStep(edit.steps[0].id);
  const forkId = workspace.context().conversationId;
  assert.notEqual(forkId, firstId);
  assert.equal(seeds.length, 4);
  assert.equal(seeds[3].conversationId, forkId);
  assert.equal(seeds[3].activeId, forkId);

  // Adopting an existing legacy native thread must not seed: its stored mode (if any) is preserved.
  // Register it only after the first fresh open, otherwise open() deliberately adopts it.
  threads.add(root, 'legacy-thread', 'Legacy native conversation');
  const adopted = await workspace.select('legacy-thread');
  assert.equal(seeds.length, 4);
  assert.ok((await workspace.current()).messages.some(message => message.text === 'Legacy native conversation'));
  assert.ok(adopted.path);

  // A seed persistence failure still activates the conversation; the caller is expected to
  // surface a notice and leave the conversation on Default. The failure must not reject create().
  failNext = true;
  const afterFailure = await workspace.select(null), failedId = workspace.context().conversationId;
  assert.equal(workspace.context().conversationId, failedId);
  assert.ok(afterFailure.path);
  assert.equal(seeds.length, 5);
  assert.equal(seeds[4].conversationId, failedId);
  // The conversation remains registered and reselectable despite the failed seed.
  assert.equal((await workspace.select(failedId)).path, afterFailure.path);
});

test('a default-permission seed warning persists on its own conversation, stays visible when idle, and never appears on a sibling', async t => {
  const { root, data, preferences, threads } = await fixture(t);
  // Model the main-process flow: after a new conversation is activated and its seed fails,
  // a persistent warning notification is appended to that conversation's history. The
  // conversation is idle (never ran a turn), so the warning must survive without any turn.
  const warned = new WorkspaceConversations(data, threads.store, preferences);
  const failed: string[] = [];
  warned.onNewConversation(async context => { failed.push(context.conversationId); });

  const first = await warned.open(root), firstId = warned.context().conversationId;
  const base = await warned.current();
  const warning = { id: `default-permission-${firstId}`, kind: 'warning' as const, title: 'Default permission not applied', text: 'This conversation uses Default.', status: 'failed' as const, createdAt: new Date().toISOString() };
  await warned.saveHistory(base.messages, [...base.notifications, warning]);

  // A sibling conversation created afterward must not inherit the warning.
  await warned.select(null);
  const siblingId = warned.context().conversationId;
  assert.notEqual(siblingId, firstId);
  const siblingHistory = await warned.current();
  assert.ok(!siblingHistory.notifications.some(notification => notification.id === warning.id));

  // Reopening the app reloads the warning from the first conversation's persisted history,
  // bound to that conversation and still present while it is idle.
  const restored = new WorkspaceConversations(data, threads.store, preferences);
  await restored.open(root);
  const reopened = await restored.select(firstId);
  assert.equal(reopened.path, first.path);
  const restoredHistory = await restored.current();
  const persisted = restoredHistory.notifications.find(notification => notification.id === warning.id);
  assert.ok(persisted, 'the seed warning should persist on its conversation across restart');
  assert.equal(persisted!.kind, 'warning');
  assert.equal(persisted!.status, 'failed');
  assert.deepEqual(failed, [firstId, siblingId]);
});

test('opening a conversation recovers an interrupted move before reading its history and Steps', async t => {
  const { root, data, workspace, threads, preferences } = await fixture(t);
  await workspace.open(root); const id = workspace.context().conversationId;
  await workspace.repository.saveFile('first.txt', 'retained across termination\n', 'first\n');
  const step = (await workspace.repository.refresh()).steps[0];
  const attachment = await workspace.data.attachment(id, { name: 'retained.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
  await workspace.saveHistory([{ id: 'interrupted-user', role: 'user', text: 'Retain my image.', attachments: [attachment], createdAt: new Date().toISOString() }], []);
  const { safeDirectory, legacyDirectory, legacyWorktree } = await relocateToColon(workspace, root, data, id, 'draft:interrupted-storage', threads);
  const record = (await workspace.worktrees.get(root, id))!;
  const { StorageMigrationJournal } = await import('../src/main/storage-migration');
  await new StorageMigrationJournal(join(data, 'storage-migrations')).begin(record, legacyDirectory, safeDirectory);
  await writeFile(join(safeDirectory, 'partial-copy.txt'), 'retained destination copy');
  await git(root, 'worktree', 'move', '--', legacyWorktree, join(safeDirectory, 'worktree'));
  const restarted = new WorkspaceConversations(data, threads.store, preferences);
  const repo = await restarted.open(root);
  assert.equal(repo.path, legacyWorktree); assert.equal(repo.steps[0].id, step.id); assert.equal(repo.steps[0].afterTree, step.afterTree);
  const message = (await restarted.current()).messages.find(item => item.id === 'interrupted-user')!;
  assert.equal((await readFile(message.attachments![0].path)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(await readFile(join(repo.path, 'first.txt'), 'utf8'), 'retained across termination\n');
  assert.equal((await restarted.migrateStorage()).outcome, 'migrated');
  assert.equal(restarted.context().conversationId, id);
});

test('a new conversation starts from the freshly fetched default branch, not from the open branch', async t => {
  const { root, workspace } = await fixture(t);
  const remote = join(root, '..', 'origin.git'), publisher = join(root, '..', 'publisher');
  await git(root, 'init', '--bare', '-b', 'main', remote);
  await git(root, 'remote', 'add', 'origin', remote); await git(root, 'push', 'origin', 'main');
  await workspace.open(root);
  const feature = await workspace.checkoutBranch('feature', 'carry');
  await git(feature.path, 'commit', '--allow-empty', '-m', 'Feature-only work');
  await git(root, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Publisher'); await git(publisher, 'config', 'user.email', 'publisher@example.invalid'); await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'first.txt'), 'remote main\n'); await git(publisher, 'commit', '-am', 'Advance main'); await git(publisher, 'push', 'origin', 'main');
  const mainHead = await git(publisher, 'rev-parse', 'HEAD');
  const fresh = await workspace.select(null);
  assert.equal(fresh.logicalBranch, 'origin/main', 'The new conversation belongs to the fetched default branch.');
  assert.deepEqual(await workspace.publishTarget(), { remote: 'origin', branch: 'main' });
  assert.equal(await git(fresh.path, 'rev-parse', 'HEAD'), mainHead, 'It starts from the newest origin/main, fetched first.');
  assert.equal(await readFile(join(fresh.path, 'first.txt'), 'utf8'), 'remote main\n');
  assert.doesNotMatch(await git(fresh.path, 'log', '--format=%s'), /Feature-only work/);
  // Offline: the remote is gone, so the locally known origin/main is used.
  await rm(remote, { recursive: true, force: true });
  const offline = await workspace.select(null);
  assert.equal(offline.logicalBranch, 'origin/main', 'Offline, the locally known origin/main is used.');
  assert.equal(await git(offline.path, 'rev-parse', 'HEAD'), mainHead);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceConversations } from '../src/main/workspace-conversations';
import { PreferencesStore } from '../src/main/preferences';
import { RepositoryBranchChangedError, RepositoryService, StepHistoryChangedError } from '../src/main/repository';
import { setLocale } from '../src/main/i18n';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd })).stdout.trim();
const threads = {
  async threads() { return []; },
  async readThread() { throw new Error('No provider history should be requested.'); },
  async forkThread() { throw new Error('Archived history must never be forked.'); },
};
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  setLocale('en');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-head-archive-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'root'), data = join(directory, 'data');
  await mkdir(root);
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.name', 'Archive Test');
  await git(root, 'config', 'user.email', 'archive@example.invalid');
  await git(root, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(root, 'file.txt'), 'original\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Create initial content');
  const preferences = new PreferencesStore(data); await preferences.load();
  const workspace = new WorkspaceConversations(data, threads, preferences);
  return { directory, root, data, preferences, workspace };
}
async function rewrite(path: string) {
  await git(path, 'commit', '--amend', '--allow-empty', '-m', 'Rewrite the current history');
  return git(path, 'rev-parse', 'HEAD');
}

test('confirming a rewritten conversation archives its Steps and discussion and carries current files to a fresh conversation', async t => {
  const { root, data, preferences, workspace } = await fixture(t);
  const opened = await workspace.open(root), id = workspace.context().conversationId;
  await workspace.saveHistory([{ id: 'user-1', role: 'user', text: 'Keep this discussion', createdAt: new Date().toISOString() }], []);
  const edited = await workspace.repository.saveFile('file.txt', 'current work\n');
  const currentHead = await rewrite(opened.path);
  await git(opened.path, 'add', 'file.txt');
  const index = await git(opened.path, 'diff', '--cached', '--binary');
  const reopened = new WorkspaceConversations(data, threads, preferences);
  const prompts: string[] = [], archives: string[] = [];
  reopened.onHeadChange(async change => { prompts.push(change.workspacePath); return true; });
  reopened.onHeadChangeArchived(async repository => { archives.push(repository.localConversationId!); });
  const continued = await reopened.open(opened.path);
  assert.deepEqual(prompts, [opened.path]); assert.deepEqual(archives, [id]);
  assert.notEqual(continued.path, opened.path); assert.equal(continued.head, currentHead);
  assert.equal(await readFile(join(continued.path, 'file.txt'), 'utf8'), 'current work\n');
  assert.equal(await git(opened.path, 'diff', '--cached', '--binary'), index);
  assert.equal(continued.steps.length, 1); assert.equal(continued.steps[0].baseHead, currentHead);
  assert.equal((await reopened.current()).messages.filter(message => message.role === 'user').length, 0);
  const archived = await reopened.select(id);
  assert.equal(archived.archived?.previousHead, opened.head);
  assert.equal(archived.archived?.currentHead, currentHead);
  assert.deepEqual(archived.steps, edited.steps);
  assert.equal((await reopened.current()).messages.find(message => message.id === 'user-1')?.text, 'Keep this discussion');
  assert.throws(() => reopened.runOptions(), /archived/);
  await assert.rejects(reopened.chooseHarness('claude'), /archived/);
  await assert.rejects(reopened.rename(id, 'Changed'), /archived/);
  await assert.rejects(reopened.saveHistory([], []), /archived/);
  await assert.rejects(reopened.forkFromStep(edited.steps[0].id), /archived/);
  await git(opened.path, 'switch', '--detach');
  const restarted = new WorkspaceConversations(data, threads, preferences);
  const frozen = await restarted.open(opened.path);
  assert.ok(frozen.archived); assert.deepEqual(frozen.steps, edited.steps);
  assert.equal((await restarted.list()).find(thread => thread.id === id)?.archived?.currentHead, currentHead);
});

test('declining recovery preserves the selected conversation and all its Steps', async t => {
  const { root, workspace } = await fixture(t);
  const opened = await workspace.open(root), id = workspace.context().conversationId;
  const edited = await workspace.repository.saveFile('file.txt', 'keep work\n');
  await rewrite(opened.path);
  const stepDirectory = join(workspace.context().directory, 'steps');
  const stateFile = join(stepDirectory, (await readdir(stepDirectory)).find(name => name.endsWith('.json'))!);
  const persisted = await readFile(stateFile, 'utf8');
  workspace.onHeadChange(async () => false);
  await assert.rejects(workspace.select(id), /cancel/i);
  assert.equal(workspace.context().conversationId, id);
  assert.equal((await workspace.worktrees.get(root, id))?.archived, undefined);
  assert.equal(await readFile(stateFile, 'utf8'), persisted);
  assert.deepEqual((await workspace.repository.refresh()).steps, edited.steps);
  assert.equal(await readFile(join(opened.path, 'file.txt'), 'utf8'), 'keep work\n');
});

test('a warm conversation can recover after cancellation without replacing its recorded Steps', async t => {
  const { root, workspace } = await fixture(t);
  const opened = await workspace.open(root), id = workspace.context().conversationId;
  const edited = await workspace.repository.saveFile('file.txt', 'warm work\n');
  const head = await rewrite(opened.path);
  let prompted = 0;
  workspace.onHeadChange(async () => { ++prompted; return prompted > 1; });
  await assert.rejects(workspace.open(opened.path), /cancel/i);
  const continued = await workspace.select(id);
  assert.equal(prompted, 2); assert.equal(continued.head, head);
  assert.notEqual(continued.path, opened.path);
  assert.deepEqual((await workspace.select(id)).steps, edited.steps);
});

test('opening completes an archive persisted before its conversation registry update', async t => {
  const { root, data, preferences, workspace } = await fixture(t);
  const opened = await workspace.open(root), id = workspace.context().conversationId;
  const edited = await workspace.repository.saveFile('file.txt', 'retained on restart\n');
  const head = await rewrite(opened.path);
  let changed!: StepHistoryChangedError;
  try { await workspace.repository.captureExternalChanges(); }
  catch (error) { assert.ok(error instanceof StepHistoryChangedError); changed = error; }
  await changed.service.archiveHeadChange(changed.change);
  assert.equal((await workspace.worktrees.get(root, id))?.archived, undefined);
  const reopened = new WorkspaceConversations(data, threads, preferences);
  reopened.onHeadChange(async () => { throw new Error('Persisted confirmation must not prompt again.'); });
  const continued = await reopened.open(opened.path);
  assert.notEqual(continued.path, opened.path); assert.equal(continued.head, head);
  assert.ok((await reopened.worktrees.get(root, id))?.archived);
  assert.equal(await readFile(join(continued.path, 'file.txt'), 'utf8'), 'retained on restart\n');
  assert.deepEqual((await reopened.select(id)).steps, edited.steps);
});

test('a legacy checkout HEAD mismatch is confirmed and retained even when an isolated conversation exists', async t => {
  const { root, data, preferences, workspace } = await fixture(t);
  const legacy = new RepositoryService(join(data, 'repositories'));
  await legacy.open(root); await legacy.setConversation('draft:legacy');
  const old = await legacy.saveFile('file.txt', 'legacy edits\n');
  await preferences.setConversation(root, null); await preferences.setConversationDraft(root, 'draft:legacy');
  const isolated = await workspace.open(root);
  const currentHead = await rewrite(root);
  const reopened = new WorkspaceConversations(data, threads, preferences);
  let prompted = 0; reopened.onHeadChange(async () => { ++prompted; return true; });
  const continued = await reopened.open(root);
  assert.equal(prompted, 1); assert.equal(continued.head, currentHead);
  assert.notEqual(continued.path, isolated.path);
  assert.equal(await readFile(join(continued.path, 'file.txt'), 'utf8'), 'legacy edits\n');
  const restarted = new WorkspaceConversations(data, threads, preferences);
  assert.equal((await restarted.open(root)).path, continued.path, 'Opening the project resumes its new active conversation.');
  assert.equal((await reopened.worktrees.get(root, 'draft:legacy'))?.archived, undefined, 'An independent migrated conversation is still valid.');
  const record = (await reopened.worktrees.list(root)).find(item => item.worktreePath === root)!;
  const archived = await reopened.select(record.id);
  assert.ok(archived.archived); assert.deepEqual(archived.steps, old.steps);
  assert.equal(archived.steps.filter(step => step.conversationId === reopened.scope()).length, old.steps.length);
  assert.equal((await reopened.repository.diff(old.steps.map(step => step.id), 'file.txt')).after, 'legacy edits\n');
});

test('Push after a real rebase confirms archival once and waits for a second explicit Push', async t => {
  const { directory, root, workspace } = await fixture(t);
  const remote = join(directory, 'remote.git');
  await git(directory, 'init', '--bare', '-b', 'main', remote);
  await git(root, 'remote', 'add', 'origin', remote);
  await git(root, 'push', '-u', 'origin', 'main');
  const opened = await workspace.open(root), id = workspace.context().conversationId;
  const edited = await workspace.repository.saveFile('file.txt', 'committed conversation work\n');
  const committed = await workspace.repository.commitSteps(edited.steps.map(step => step.id), 'Change the conversation file');
  await workspace.saveHistory([{ id: 'rebase-request', role: 'user', text: 'Rebase this conversation', createdAt: new Date().toISOString() }], []);
  await writeFile(join(root, 'remote.txt'), 'new remote content\n');
  await git(root, 'add', 'remote.txt'); await git(root, 'commit', '-m', 'Advance the remote base');
  await git(root, 'push', 'origin', 'main');
  const remoteHead = await git(remote, 'rev-parse', 'refs/heads/main');
  await git(opened.path, 'fetch', 'origin'); await git(opened.path, 'rebase', 'origin/main');
  const rebasedHead = await git(opened.path, 'rev-parse', 'HEAD');
  assert.notEqual(rebasedHead, committed.head);
  assert.equal(await git(opened.path, 'symbolic-ref', '--short', 'HEAD'), opened.branch);
  assert.equal(await git(opened.path, 'status', '--porcelain'), '');
  assert.ok(committed.steps.length && committed.steps.every(step => step.commitSha));

  let prompted = 0, confirm = false;
  workspace.onHeadChange(async change => {
    ++prompted; assert.equal(change.previousHead, committed.head); assert.equal(change.currentHead, rebasedHead);
    return confirm;
  });
  assert.equal(await workspace.prepareGitOperation('fetch'), undefined);
  assert.equal(prompted, 0);
  await assert.rejects(workspace.gitOperation('push'), StepHistoryChangedError);
  assert.equal(await git(remote, 'rev-parse', 'refs/heads/main'), remoteHead);
  await assert.rejects(workspace.prepareGitOperation('push'), /cancel/i);
  assert.equal(prompted, 1); assert.equal(workspace.context().conversationId, id);
  assert.equal((await workspace.worktrees.get(root, id))?.archived, undefined);
  assert.deepEqual((await workspace.repository.refresh()).steps, committed.steps);

  confirm = true;
  const recovered = await workspace.prepareGitOperation('push');
  assert.ok(recovered); assert.equal(prompted, 2);
  assert.notEqual(recovered.path, opened.path); assert.equal(recovered.head, rebasedHead);
  assert.deepEqual(recovered.steps, []);
  assert.equal(await git(remote, 'rev-parse', 'refs/heads/main'), remoteHead, 'Archiving must not publish.');
  assert.equal(await workspace.prepareGitOperation('push'), undefined);
  await workspace.gitOperation('push');
  assert.equal(await git(remote, 'rev-parse', 'refs/heads/main'), rebasedHead);
  assert.equal(prompted, 2);

  const archived = await workspace.select(id);
  assert.ok(archived.archived); assert.deepEqual(archived.steps, committed.steps);
  assert.equal((await workspace.current()).messages.find(message => message.id === 'rebase-request')?.text, 'Rebase this conversation');
  await assert.rejects(workspace.forkFromStep(committed.steps[0].id), /archived/i);
  await assert.rejects(workspace.repository.saveFile('file.txt', 'discard history\n'), /archived/i);
});

test('Pull preparation offers rewrite recovery while a changed branch remains a distinct error', async t => {
  const { root, workspace } = await fixture(t);
  const opened = await workspace.open(root), id = workspace.context().conversationId;
  await workspace.repository.saveFile('file.txt', 'pending work\n');
  await rewrite(opened.path);
  let prompted = 0; workspace.onHeadChange(async () => { ++prompted; return false; });
  await assert.rejects(workspace.prepareGitOperation('pull'), /cancel/i);
  assert.equal(prompted, 1);
  await git(opened.path, 'switch', '--detach');
  await assert.rejects(workspace.prepareGitOperation('push'), RepositoryBranchChangedError);
  await assert.rejects(workspace.publishTarget('push'), RepositoryBranchChangedError);
  assert.equal(prompted, 1); assert.equal((await workspace.worktrees.get(root, id))?.archived, undefined);
});

test('a failed replacement creation resumes after restart and publishes its completion without creating duplicates', async t => {
  const { root, data, preferences, workspace } = await fixture(t);
  const opened = await workspace.open(root), id = workspace.context().conversationId;
  const edited = await workspace.repository.saveFile('file.txt', 'work retained after create failure\n');
  const head = await rewrite(opened.path);
  workspace.onHeadChange(async () => true);
  const create = workspace.worktrees.create.bind(workspace.worktrees);
  let fail = true;
  workspace.worktrees.create = async (...args) => {
    if (fail) { fail = false; throw new Error('Replacement creation temporarily unavailable'); }
    return create(...args);
  };
  await assert.rejects(workspace.prepareGitOperation('push'), /temporarily unavailable/);
  const pending = (await workspace.worktrees.get(root, id))!;
  assert.ok(pending.archived); assert.equal(pending.headRecoveryPending?.head, head);
  assert.equal((await workspace.worktrees.list(root)).length, 1);

  const resumed = new WorkspaceConversations(data, threads, preferences);
  resumed.onHeadChange(async () => { throw new Error('The same confirmed HEAD must not prompt again.'); });
  const replacement = await resumed.open(opened.path);
  assert.equal(replacement.localConversationId, pending.headRecoveryPending?.replacementId);
  assert.equal(replacement.head, head);
  assert.equal(await readFile(join(replacement.path, 'file.txt'), 'utf8'), 'work retained after create failure\n');
  assert.equal((await resumed.worktrees.get(root, id))?.headRecoveryPending, undefined);
  assert.equal((await resumed.worktrees.list(root)).length, 2);
  const restarted = new WorkspaceConversations(data, threads, preferences);
  const archive = await restarted.open(opened.path);
  assert.ok(archive.archived); assert.deepEqual(archive.steps, edited.steps);
  assert.equal((await restarted.worktrees.list(root)).length, 2, 'The completed archive must not create another replacement.');
});

test('retrying a pending archive asks again when the confirmed HEAD has changed', async t => {
  const { root, data, preferences, workspace } = await fixture(t);
  const opened = await workspace.open(root), id = workspace.context().conversationId;
  await workspace.repository.saveFile('file.txt', 'preserve pending work\n');
  const confirmedHead = await rewrite(opened.path);
  workspace.onHeadChange(async () => true);
  workspace.worktrees.create = async () => { throw new Error('Replacement creation temporarily unavailable'); };
  await assert.rejects(workspace.prepareGitOperation('push'), /temporarily unavailable/);
  const originalMarker = (await workspace.worktrees.get(root, id))?.headRecoveryPending;
  await git(opened.path, 'commit', '--amend', '--allow-empty', '-m', 'Rewrite after the failed recovery');
  const newHead = await git(opened.path, 'rev-parse', 'HEAD');
  assert.notEqual(newHead, confirmedHead);

  const resumed = new WorkspaceConversations(data, threads, preferences);
  let prompts = 0, accept = false;
  resumed.onHeadChange(async change => { ++prompts; assert.equal(change.currentHead, newHead); return accept; });
  await assert.rejects(resumed.open(opened.path), /cancel/i);
  assert.equal(prompts, 1);
  assert.deepEqual((await resumed.worktrees.get(root, id))?.headRecoveryPending, originalMarker);
  assert.equal((await resumed.worktrees.list(root)).length, 1);
  accept = true;
  const replacement = await resumed.open(opened.path);
  assert.equal(prompts, 2); assert.equal(replacement.head, newHead);
  assert.notEqual(replacement.localConversationId, originalMarker?.replacementId);
  assert.equal((await resumed.worktrees.get(root, id))?.headRecoveryPending, undefined);
  assert.equal(await readFile(join(replacement.path, 'file.txt'), 'utf8'), 'preserve pending work\n');
});

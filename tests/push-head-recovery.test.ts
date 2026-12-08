import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RepositoryBranchChangedError, RepositoryService, StepHistoryChangedError } from '../src/main/repository';
import { setLocale } from '../src/main/i18n';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, {
  cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_EDITOR: 'true' },
})).stdout.trim();
const target = { remote: 'origin', branch: 'main' };

async function configure(root: string) {
  await git(root, 'config', 'user.name', 'Push Recovery Test');
  await git(root, 'config', 'user.email', 'push-recovery@example.invalid');
  await git(root, 'config', 'commit.gpgsign', 'false');
}

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  setLocale('en');
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-push-recovery-')));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = join(temporary, 'root'), data = join(temporary, 'data');
  const remote = join(temporary, 'origin.git'), publisher = join(temporary, 'publisher');
  await mkdir(root); await git(root, 'init', '-b', 'main'); await configure(root);
  await writeFile(join(root, 'first.txt'), 'base\n');
  await writeFile(join(root, 'second.txt'), 'other base\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Create fixture');
  await git(temporary, 'init', '--bare', '-b', 'main', remote);
  await git(root, 'remote', 'add', 'origin', remote); await git(root, 'push', '-u', 'origin', 'main');
  await git(temporary, 'clone', '--', remote, publisher); await configure(publisher);
  const service = new RepositoryService(data, 'main');
  await service.open(root); await service.setConversation('original');
  return { root, data, remote, publisher, service };
}

async function changed(action: Promise<unknown>): Promise<StepHistoryChangedError> {
  try { await action; } catch (error) { assert.ok(error instanceof StepHistoryChangedError); return error; }
  throw new Error('Expected a changed Step history.');
}

async function publish(publisher: string, path: string, contents: string) {
  await writeFile(join(publisher, path), contents);
  await git(publisher, 'add', '.'); await git(publisher, 'commit', '-m', 'Advance the remote branch');
  await git(publisher, 'push', 'origin', 'main');
}

test('a completed conflict rebase requires recovery before Push even when every old Step is committed', async t => {
  const { root, data, remote, publisher, service } = await fixture(t);
  const edited = await service.saveFile('first.txt', 'local change\n');
  const committed = await service.commitSteps(edited.steps.map(step => step.id), 'Commit the local change');
  assert.ok(committed.steps.length > 0 && committed.steps.every(step => step.commitSha));
  await publish(publisher, 'first.txt', 'remote change\n');
  const remoteHead = await git(remote, 'rev-parse', 'main');
  await git(root, 'fetch', 'origin');
  await assert.rejects(git(root, 'rebase', 'origin/main'));
  assert.notEqual(await git(root, 'ls-files', '-u'), '');
  await writeFile(join(root, 'first.txt'), 'local change\nremote change\n');
  await git(root, 'add', 'first.txt'); await git(root, 'rebase', '--continue');
  const rebasedHead = await git(root, 'rev-parse', 'HEAD');
  assert.notEqual(rebasedHead, committed.head);
  assert.equal(await git(root, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(await git(root, 'status', '--porcelain'), '');
  assert.equal(await git(root, 'ls-files', '-u'), '');

  const mismatch = await changed(service.assertCurrentHead());
  assert.deepEqual(mismatch.change, {
    workspacePath: root, branch: 'main', previousHead: committed.head, currentHead: rebasedHead,
    stepCount: committed.steps.length, conversationIds: ['original'],
  });
  assert.equal(mismatch.service, service);
  assert.deepEqual((await service.refresh()).steps, committed.steps);
  const rejectedPush = await changed(service.gitOperation('push', target));
  assert.deepEqual(rejectedPush.change, mismatch.change);
  assert.equal(await git(remote, 'rev-parse', 'main'), remoteHead);
  const reloaded = new RepositoryService(data, 'main');
  assert.deepEqual((await changed(reloaded.open(root))).change, mismatch.change);

  const archived = await service.archiveHeadChange(mismatch.change);
  assert.equal(archived.head, committed.head);
  assert.equal(archived.archived?.currentHead, rebasedHead);
  assert.deepEqual(archived.steps, committed.steps);
  assert.equal(await service.readFile('first.txt'), 'local change\n');
  assert.equal((await service.diff([edited.steps[0].id], 'first.txt')).after, 'local change\n');
  assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'local change\nremote change\n');
  await assert.rejects(service.assertCurrentHead(), /archived/);
  await assert.rejects(service.gitOperation('push', target), /archived/);
  assert.equal(await git(remote, 'rev-parse', 'main'), remoteHead);
});

test('Push distinguishes an unexpected branch from recoverable Step history changes', async t => {
  const { root, remote, service } = await fixture(t);
  const remoteHead = await git(remote, 'rev-parse', 'main');
  await git(root, 'switch', '-c', 'unexpected');
  for (const operation of [() => service.assertCurrentHead(), () => service.gitOperation('push', target)]) {
    await assert.rejects(operation(), error => {
      assert.ok(error instanceof RepositoryBranchChangedError);
      assert.equal(error.expectedBranch, 'main'); assert.equal(error.actualBranch, 'unexpected');
      assert.equal(error instanceof StepHistoryChangedError, false);
      return true;
    });
  }
  assert.equal(service.archived, undefined);
  assert.equal(await git(root, 'symbolic-ref', '--short', 'HEAD'), 'unexpected');
  assert.equal(await git(remote, 'rev-parse', 'main'), remoteHead);
});

test('a normal external descendant commit synchronizes before Push and preserves committed Steps', async t => {
  const { root, remote, service } = await fixture(t);
  const edited = await service.saveFile('first.txt', 'local change\n');
  const committed = await service.commitSteps(edited.steps.map(step => step.id), 'Commit the local change');
  await writeFile(join(root, 'second.txt'), 'external descendant change\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Append an external commit');
  const descendant = await git(root, 'rev-parse', 'HEAD');
  await service.assertCurrentHead();
  const pushed = await service.gitOperation('push', target);
  assert.equal(pushed.head, descendant); assert.equal(pushed.archived, undefined);
  assert.deepEqual(pushed.steps.slice(0, committed.steps.length), committed.steps);
  assert.equal(pushed.steps.at(-1)?.commitSha, descendant);
  assert.equal(await git(remote, 'rev-parse', 'main'), descendant);
});

test('Push publishes the validated commit when an external rewrite races with process startup', async t => {
  const { root, remote, service } = await fixture(t);
  const edited = await service.saveFile('first.txt', 'reviewed work\n');
  const committed = await service.commitSteps(edited.steps.map(step => step.id), 'Commit reviewed work');
  const internals = service as unknown as { git(args: string[], options?: unknown): Promise<string> };
  const original = internals.git.bind(service);
  let racedHead = '';
  internals.git = async (args, options) => {
    if (args[0] === 'push') {
      await git(root, 'commit', '--amend', '--allow-empty', '-m', 'Rewrite after validation');
      racedHead = await git(root, 'rev-parse', 'HEAD');
    }
    return original(args, options);
  };
  await service.gitOperation('push', target);
  assert.notEqual(racedHead, committed.head);
  assert.equal(await git(remote, 'rev-parse', 'main'), committed.head);
  await changed(service.assertCurrentHead());
});

test('resolving and committing a Pull Step can Push without invalidating the existing timeline', async t => {
  const { root, remote, publisher, service } = await fixture(t);
  const edited = await service.saveFile('first.txt', 'local change\n');
  const committed = await service.commitSteps(edited.steps.map(step => step.id), 'Commit the local change');
  await publish(publisher, 'first.txt', 'remote change\n');
  const remoteHead = await git(remote, 'rev-parse', 'main');
  const pulled = await service.gitOperation('pull', target), conflict = pulled.steps.at(-1)!;
  assert.equal(conflict.conflict, true); assert.equal(conflict.pull?.head, remoteHead);
  assert.equal(pulled.head, committed.head);
  const resolved = await service.saveFile('first.txt', 'local change\nremote change\n');
  const merged = await service.commitSteps(resolved.steps.filter(step => !step.commitSha).map(step => step.id), 'Resolve the pulled changes');
  assert.equal(await git(root, 'show', '-s', '--format=%P', merged.head), `${committed.head} ${remoteHead}`);
  assert.equal(await git(root, 'status', '--porcelain'), '');
  await service.assertCurrentHead();
  const pushed = await service.gitOperation('push', target);
  assert.equal(pushed.archived, undefined); assert.deepEqual(pushed.steps, merged.steps);
  assert.equal(await git(remote, 'rev-parse', 'main'), merged.head);
});

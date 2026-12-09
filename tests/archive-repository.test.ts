import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RepositoryService, StepHistoryChangedError } from '../src/main/repository';
import { setLocale } from '../src/main/i18n';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd })).stdout.trim();
async function fixture(t: { after(fn: () => Promise<void>): void }, prepare?: (root: string) => Promise<void>) {
  setLocale('en');
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-archive-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'repo'), data = join(temp, 'data'); await mkdir(root);
  await git(root, 'init', '-b', 'main'); await git(root, 'config', 'user.name', 'Archive Test');
  await git(root, 'config', 'user.email', 'archive@example.invalid'); await git(root, 'config', 'commit.gpgsign', 'false');
  await prepare?.(root);
  await writeFile(join(root, 'file.txt'), 'base\n'); await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Initial commit');
  const service = new RepositoryService(data, 'main'); await service.open(root); await service.setConversation('original');
  const saved = await service.saveFile('file.txt', 'saved Step\n');
  await git(root, 'commit', '--amend', '-m', 'Rewritten commit');
  await writeFile(join(root, 'file.txt'), 'current work\n'); await git(root, 'add', 'file.txt');
  await writeFile(join(root, 'untracked.txt'), 'untracked work\n');
  return { root, data, service, saved };
}
async function changed(action: Promise<unknown>): Promise<StepHistoryChangedError> {
  try { await action; } catch (error) { assert.ok(error instanceof StepHistoryChangedError); return error; }
  throw new Error('Expected a changed Step history.');
}

test('confirmed HEAD recovery preserves files and index while freezing the old Steps and file previews', async t => {
  const { root, data, service, saved } = await fixture(t);
  const mismatch = await changed(service.captureExternalChanges());
  const index = await readFile(join(root, '.git/index')), head = await git(root, 'rev-parse', 'HEAD');
  const archived = await service.archiveHeadChange(mismatch.change);
  assert.equal(archived.archived?.currentHead, head); assert.equal(archived.head, saved.head);
  assert.deepEqual(archived.steps, saved.steps);
  assert.equal(await service.readFile('file.txt'), 'saved Step\n');
  assert.equal((await service.diff([saved.steps[0].id], 'file.txt')).after, 'saved Step\n');
  assert.equal(await readFile(join(root, 'file.txt'), 'utf8'), 'current work\n');
  assert.equal(await readFile(join(root, 'untracked.txt'), 'utf8'), 'untracked work\n');
  assert.deepEqual(await readFile(join(root, '.git/index')), index);
  assert.equal(await git(root, 'rev-parse', 'HEAD'), head);
  const step = archived.steps[0];
  for (const action of [
    () => service.saveFile('file.txt', 'forbidden'), () => service.checkpoint(),
    () => service.renameStep(step.id, 'Forbidden'), () => service.commitSteps([step.id], 'Forbidden'),
    () => service.undoStep({ stepId: step.id, action: 'discard', beforeTree: step.beforeTree, afterTree: step.afterTree }),
    () => service.updateStepComments([step.id], [{ path: 'file.txt', comment: 'Forbidden' }]),
    () => service.gitOperation('fetch'), () => service.createBranch('forbidden'),
  ]) await assert.rejects(action(), /archived/);
  await writeFile(join(root, 'file.txt'), 'later work\n');
  assert.deepEqual((await service.captureExternalChanges()).steps, saved.steps);
  await git(root, 'switch', '--detach');
  const reloaded = new RepositoryService(data, 'main');
  assert.deepEqual((await reloaded.open(root)).steps, JSON.parse(JSON.stringify(saved.steps)));
  assert.equal(await reloaded.readFile('file.txt'), 'saved Step\n');
});

test('failed open can be archived, and a second HEAD change cannot reuse an earlier confirmation', async t => {
  const { root, data } = await fixture(t);
  const service = new RepositoryService(data, 'main');
  const mismatch = await changed(service.open(root));
  assert.equal(service.currentPath, '');
  await git(root, 'commit', '--amend', '-m', 'Another rewrite');
  await assert.rejects(service.archiveHeadChange(mismatch.change), /changed again/);
  const fresh = await changed(service.open(root));
  const archived = await service.archiveHeadChange(fresh.change);
  assert.equal(archived.archived?.currentHead, await git(root, 'rev-parse', 'HEAD'));
  assert.equal(archived.steps.length, 1);
});

test('an external branch switch is not treated as recoverable Step invalidation', async t => {
  const { root, service } = await fixture(t);
  await git(root, 'switch', '-c', 'elsewhere');
  await assert.rejects(service.captureExternalChanges(), error => error instanceof Error && !(error instanceof StepHistoryChangedError));
  assert.equal(service.archived, undefined);
});

test('archived preview metadata comes from the saved tree instead of live files', async t => {
  const { root, service } = await fixture(t, async root => {
    await mkdir(join(root, 'folder'));
    await writeFile(join(root, 'folder/binary.bin'), Buffer.from([0, 255, 1]));
    await writeFile(join(root, 'large.bin'), Buffer.alloc(5 * 1024 * 1024 + 1));
  });
  const mismatch = await changed(service.captureExternalChanges());
  await service.archiveHeadChange(mismatch.change);
  await rm(join(root, 'folder'), { recursive: true });
  await writeFile(join(root, 'large.bin'), 'Live text');
  assert.deepEqual(await service.readFilePreview('folder'), { kind: 'metadata', metadata: { path: 'folder', type: 'directory' }, reason: 'not-file' });
  assert.deepEqual(await service.readFilePreview('folder/binary.bin'), { kind: 'binary', metadata: { path: 'folder/binary.bin', type: 'file', size: 3 } });
  assert.deepEqual(await service.readFilePreview('large.bin'), { kind: 'metadata', metadata: { path: 'large.bin', type: 'file', size: 5 * 1024 * 1024 + 1 }, reason: 'too-large' });
  await assert.rejects(service.readFile('large.bin'), /5 MiB/);
  await assert.rejects(service.filePathForReveal('large.bin'), /archived/);
});

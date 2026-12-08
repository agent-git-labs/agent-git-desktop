import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, lstat, mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RepositoryService } from '../src/main/repository';
import { setLocale } from '../src/main/i18n';
import type { Step, StepUndoRequest } from '../src/shared/types';

const exec = promisify(execFile);
const request = (step: Step, action: StepUndoRequest['action'] = 'revert'): StepUndoRequest => ({ stepId: step.id, beforeTree: step.beforeTree, afterTree: step.afterTree, action });
async function git(root: string, ...args: string[]) {
  return (await exec('git', args, { cwd: root, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })).stdout.trim();
}
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  setLocale('en');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-step-undo-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'repo'), data = join(directory, 'state');
  await mkdir(root);
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.name', 'Step Undo Test');
  await git(root, 'config', 'user.email', 'test@example.invalid');
  await git(root, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(root, 'alpha.txt'), 'alpha\n');
  await writeFile(join(root, 'beta.txt'), 'beta\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Initial files');
  const service = new RepositoryService(data);
  await service.open(root); await service.setConversation('conversation');
  return { root, data, service };
}

test('Revert preserves the AI Step, later edits, HEAD, and the staging area', async t => {
  const { root, data, service } = await fixture(t);
  await writeFile(join(root, 'alpha.txt'), 'AI change\n');
  const original = (await service.checkpoint('Change alpha', 'codex')).steps[0];
  await service.saveFile('beta.txt', 'Later human change\n');
  await git(root, 'add', 'beta.txt');
  const index = await readFile(join(root, '.git/index')), head = await git(root, 'rev-parse', 'HEAD');
  await writeFile(join(root, 'external.txt'), 'Unrecorded external change\n');
  const repo = await service.undoStep(request(original));
  assert.deepEqual(repo.steps[0], original);
  assert.equal(repo.steps.length, 4);
  const reversal = repo.steps.at(-1)!;
  assert.equal(reversal.actor, 'human');
  assert.equal(reversal.beforeTree, repo.steps.at(-2)!.afterTree);
  assert.equal(reversal.title, 'Revert: Change alpha');
  assert.deepEqual(reversal.files.map(file => file.path), ['alpha.txt']);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'alpha\n');
  assert.equal(await readFile(join(root, 'beta.txt'), 'utf8'), 'Later human change\n');
  assert.equal(await readFile(join(root, 'external.txt'), 'utf8'), 'Unrecorded external change\n');
  assert.equal(repo.steps.at(-2)!.source, 'external');
  assert.equal(await git(root, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(await readFile(join(root, '.git/index')), index);
  assert.deepEqual((await new RepositoryService(data).open(root)).steps, repo.steps);
  await service.undoStep(request(reversal));
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'AI change\n');
});

test('Discard rebases later snapshots and subsequent prefix commits cannot resurrect the discarded change', async t => {
  const { root, data, service } = await fixture(t);
  const removed = (await service.saveFile('alpha.txt', 'Discard me\n')).steps[0];
  await writeFile(join(root, 'beta.txt'), 'Keep this AI change\n');
  const later = (await service.checkpoint('Change beta', 'claude')).steps[1];
  await service.saveFile('last.txt', 'Keep this last change\n');
  const repo = await service.undoStep(request(removed, 'discard'));
  assert.equal(repo.steps.length, 2);
  assert.equal(repo.steps[0].id, later.id);
  assert.equal(repo.steps[0].beforeTree, removed.beforeTree);
  assert.equal(repo.steps[1].beforeTree, repo.steps[0].afterTree);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'alpha\n');
  assert.deepEqual((await service.diff([later.id], 'beta.txt')).after, 'Keep this AI change\n');
  assert.deepEqual((await new RepositoryService(data).open(root)).steps, repo.steps);
  const committed = await service.commitSteps([later.id], 'Keep the beta change');
  assert.equal(await git(root, 'show', 'HEAD:alpha.txt'), 'alpha');
  assert.equal(await git(root, 'show', 'HEAD:beta.txt'), 'Keep this AI change');
  assert.equal(committed.steps.at(-1)!.commitSha, undefined);
  assert.equal(await readFile(join(root, 'last.txt'), 'utf8'), 'Keep this last change\n');
});

test('Revert supports committed Steps and commit cards without rewriting history', async t => {
  const { root, service } = await fixture(t);
  const first = (await service.saveFile('alpha.txt', 'Committed alpha\n')).steps[0];
  const second = (await service.saveFile('beta.txt', 'Committed beta\n')).steps[1];
  const committed = await service.commitSteps([second.id], 'Commit both changes');
  const child = committed.steps.find(step => step.id === first.id)!;
  await assert.rejects(service.undoStep(request(child, 'discard')), /Only uncommitted/);
  const revertedChild = await service.undoStep(request(child));
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'alpha\n');
  assert.equal(await readFile(join(root, 'beta.txt'), 'utf8'), 'Committed beta\n');
  await service.undoStep(request(revertedChild.steps.at(-1)!));
  const revertedCommit = await service.undoStep(request(committed.steps.at(-1)!));
  assert.equal(await readFile(join(root, 'beta.txt'), 'utf8'), 'beta\n');
  assert.equal(revertedCommit.head, committed.head);
  assert.deepEqual(revertedCommit.steps.slice(0, 3), committed.steps);
});

test('dependent edits block both actions without modifying files or Step history', async t => {
  const { root, service } = await fixture(t);
  const original = (await service.saveFile('alpha.txt', 'First change\n')).steps[0];
  const repo = await service.saveFile('alpha.txt', 'Dependent change\n');
  for (const action of ['revert', 'discard'] as const) {
    await assert.rejects(service.undoStep(request(original, action)), /Later changes conflict/);
    assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'Dependent change\n');
    assert.deepEqual((await service.refresh()).steps, repo.steps);
  }
});

test('Discard retains independent changes in the same file and an external Step can be discarded', async t => {
  const { root, service } = await fixture(t);
  const base = Array.from({ length: 30 }, (_, i) => `Line ${i}`).join('\n') + '\n';
  const initial = (await service.saveFile('alpha.txt', base)).steps[0];
  await service.commitSteps([initial.id], 'Add multiple lines');
  const original = (await service.saveFile('alpha.txt', base.replace('Line 1\n', 'First edit\n'))).steps.at(-1)!;
  await service.saveFile('alpha.txt', base.replace('Line 1\n', 'First edit\n').replace('Line 28\n', 'Later edit\n'));
  await service.undoStep(request(original, 'discard'));
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), base.replace('Line 28\n', 'Later edit\n'));
  await writeFile(join(root, 'external.txt'), 'External content\n');
  const external = (await service.captureExternalChanges()).steps.at(-1)!;
  assert.equal(external.source, 'external');
  await service.undoStep(request(external, 'discard'));
  await assert.rejects(readFile(join(root, 'external.txt')), { code: 'ENOENT' });
});

test('undo handles binary data, renames, deletions, file modes, and symbolic links', async t => {
  const { root, service } = await fixture(t);
  const binary = Buffer.from([0, 1, 2, 0xff]);
  await writeFile(join(root, 'binary.dat'), binary);
  const initial = (await service.checkpoint('Add binary data')).steps[0];
  await service.commitSteps([initial.id], 'Add binary data');
  await writeFile(join(root, 'binary.dat'), Buffer.from([0, 7, 9, 0xfe]));
  await rename(join(root, 'alpha.txt'), join(root, 'renamed.txt'));
  await chmod(join(root, 'renamed.txt'), 0o755);
  await rm(join(root, 'beta.txt'));
  await symlink('renamed.txt', join(root, 'link'));
  const changed = (await service.checkpoint('Change file types')).steps.at(-1)!;
  await service.undoStep(request(changed, 'discard'));
  assert.deepEqual(await readFile(join(root, 'binary.dat')), binary);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'alpha\n');
  assert.equal((await lstat(join(root, 'alpha.txt'))).mode & 0o111, 0);
  assert.equal(await readFile(join(root, 'beta.txt'), 'utf8'), 'beta\n');
  await assert.rejects(lstat(join(root, 'renamed.txt')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(root, 'link')), { code: 'ENOENT' });
});

test('AI Steps, stale snapshots, missing Steps, and another conversation cannot be discarded', async t => {
  const { root, service } = await fixture(t);
  await writeFile(join(root, 'alpha.txt'), 'AI work\n');
  const ai = (await service.checkpoint('AI change', 'codex')).steps[0];
  await assert.rejects(service.undoStep(request(ai, 'discard')), /Only uncommitted/);
  await assert.rejects(service.undoStep({ ...request(ai), beforeTree: 'stale' }), /Step changed/);
  await assert.rejects(service.undoStep({ ...request(ai), stepId: 'missing' }), /Some Steps/);
  await service.setConversation('another-conversation');
  await assert.rejects(service.undoStep(request(ai)), /Some Steps/);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'AI work\n');
});

test('Revert and Discard recover metadata persistence failures after reopening', async t => {
  for (const action of ['revert', 'discard'] as const) {
    const { root, data, service } = await fixture(t);
    const step = (await service.saveFile('alpha.txt', 'Undo this\n')).steps[0];
    const internal = service as unknown as { persist(): Promise<void>; stateFile: string };
    internal.persist = async () => { throw new Error('Injected metadata failure'); };
    await assert.rejects(service.undoStep(request(step, action)), /Injected metadata failure/);
    assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'alpha\n');
    await readFile(`${internal.stateFile}.undo-pending`);
    const reopened = await new RepositoryService(data).open(root);
    assert.equal(reopened.steps.length, action === 'discard' ? 0 : 2);
    await assert.rejects(readFile(`${internal.stateFile}.undo-pending`), { code: 'ENOENT' });
  }
});

test('recovery never overwrites edits made after an interrupted undo', async t => {
  const { root, data, service } = await fixture(t);
  const step = (await service.saveFile('alpha.txt', 'Undo this\n')).steps[0];
  const internal = service as unknown as { persist(): Promise<void>; stateFile: string };
  internal.persist = async () => { throw new Error('Injected metadata failure'); };
  await assert.rejects(service.undoStep(request(step)), /Injected metadata failure/);
  const pending = await readFile(`${internal.stateFile}.undo-pending`, 'utf8');
  await writeFile(join(root, 'alpha.txt'), 'New external edits\n');
  await assert.rejects(new RepositoryService(data).open(root), /changed during undo recovery/);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'New external edits\n');
  assert.equal(await readFile(`${internal.stateFile}.undo-pending`, 'utf8'), pending);
});

test('failure to save the recovery journal prevents workspace changes', async t => {
  const { root, service } = await fixture(t);
  const repo = await service.saveFile('alpha.txt', 'Keep this on failure\n');
  const internal = service as unknown as { atomicJson(path: string, data: unknown): Promise<void> };
  const save = internal.atomicJson.bind(service);
  internal.atomicJson = async (path, data) => { if (path.endsWith('.undo-pending')) throw new Error('Injected journal failure'); await save(path, data); };
  await assert.rejects(service.undoStep(request(repo.steps[0])), /Injected journal failure/);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'Keep this on failure\n');
  assert.deepEqual((await service.refresh()).steps, repo.steps);
});

test('a workspace application failure leaves history intact and its journal is cleared on refresh', async t => {
  const { root, service } = await fixture(t);
  const repo = await service.saveFile('alpha.txt', 'Keep this on failure\n');
  const internal = service as unknown as { stateFile: string; git(args: string[], options?: unknown): Promise<string> };
  const run = internal.git.bind(service);
  internal.git = async (args, options) => { if (args[0] === 'read-tree' && args.includes('-u')) throw new Error('Injected workspace failure'); return run(args, options); };
  await assert.rejects(service.undoStep(request(repo.steps[0], 'discard')), /Injected workspace failure/);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'Keep this on failure\n');
  await readFile(`${internal.stateFile}.undo-pending`);
  assert.deepEqual((await service.refresh()).steps, repo.steps);
  await assert.rejects(readFile(`${internal.stateFile}.undo-pending`), { code: 'ENOENT' });
});

test('a conflict Step can be discarded without retaining a pending conflict', async t => {
  const { root, service } = await fixture(t);
  const step = (await service.saveFile('alpha.txt', '<<<<<<< local\nLocal\n=======\nRemote\n>>>>>>> remote\n')).steps[0];
  const internal = service as unknown as { state: { steps: Step[] } };
  internal.state.steps[0] = { ...step, conflict: true, conflictFiles: ['alpha.txt'] };
  await assert.rejects(service.undoStep(request(step)), /pending conflict Steps/);
  const repo = await service.undoStep(request(step, 'discard'));
  assert.equal(repo.steps.length, 0);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'alpha\n');
});

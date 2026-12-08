import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConversationWorktrees } from '../src/main/conversation-worktrees';

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec('git', args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })).stdout.trim();
}

async function fixture(t: { after(fn: () => Promise<void>): void }, initialized = true) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-worktrees-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'repository'), data = join(directory, 'data');
  await mkdir(root);
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.name', 'Worktree Test');
  await git(root, 'config', 'user.email', 'test@example.invalid');
  await git(root, 'config', 'commit.gpgsign', 'false');
  if (initialized) {
    await writeFile(join(root, 'file.txt'), 'original\n');
    await git(root, 'add', 'file.txt');
    await git(root, 'commit', '-m', 'Create fixture');
  }
  const registry = new ConversationWorktrees(data);
  return { directory, root, data, registry };
}

test('new conversations use different worktrees and cannot overwrite each other or the source checkout', async t => {
  const { root, registry } = await fixture(t);
  await writeFile(join(root, 'file.txt'), 'source work in progress\n');
  const first = await registry.create(root, 'main');
  const second = await registry.create(root, 'main');
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.worktreePath, second.worktreePath);
  assert.notEqual(first.worktreeBranch, second.worktreeBranch);
  assert.equal(first.branch, 'main');
  assert.equal(second.branch, 'main');
  assert.equal(await git(root, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(await git(first.worktreePath, 'symbolic-ref', '--short', 'HEAD'), first.worktreeBranch);
  await writeFile(join(first.worktreePath, 'file.txt'), 'first conversation\n');
  await writeFile(join(second.worktreePath, 'file.txt'), 'second conversation\n');
  assert.equal(await readFile(join(root, 'file.txt'), 'utf8'), 'source work in progress\n');
  assert.equal(await readFile(join(first.worktreePath, 'file.txt'), 'utf8'), 'first conversation\n');
  assert.equal(await readFile(join(second.worktreePath, 'file.txt'), 'utf8'), 'second conversation\n');
});

test('new draft worktrees use injective PATH-safe storage while registered legacy paths remain unchanged', async t => {
  const { root, data, registry } = await fixture(t);
  const colon = await registry.create(root, 'main', { scopeId: 'draft:one' });
  const dash = await registry.create(root, 'main', { scopeId: 'draft-one' });
  const longest = await registry.create(root, 'main', { scopeId: `draft:${'x'.repeat(250)}` });
  assert.notEqual(colon.directory, dash.directory);
  assert.doesNotMatch(colon.directory!, /draft:one/);
  assert.doesNotMatch(colon.worktreePath, /draft:one/);
  assert.ok(longest.directory!.split('/').at(-1)!.length <= 255);
  const saved = JSON.parse(await readFile(join(data, 'conversations.json'), 'utf8'));
  const oldDirectory = join(data, 'draft:legacy');
  saved.records.push({ ...colon, id: 'draft:legacy', directory: oldDirectory, worktreePath: join(oldDirectory, 'worktree') });
  await writeFile(join(data, 'conversations.json'), JSON.stringify(saved));
  const reopened = new ConversationWorktrees(data);
  assert.equal((await reopened.get(root, 'draft:legacy'))?.directory, oldDirectory);
});

test('harness selection persists while old records default to Codex and invalid choices are rejected', async t => {
  const { root, data, registry } = await fixture(t);
  const claude = await registry.create(root, 'main', { harness: 'claude' });
  const legacy = await registry.create(root, 'main');
  const file = join(data, 'conversations.json'), saved = JSON.parse(await readFile(file, 'utf8'));
  delete saved.records.find((record: { id: string }) => record.id === legacy.id).harness;
  await writeFile(file, JSON.stringify(saved));
  const reopened = new ConversationWorktrees(data);
  assert.equal((await reopened.get(root, claude.id))?.harness, 'claude');
  assert.equal((await reopened.get(root, legacy.id))?.harness, 'codex');
  assert.equal((await reopened.update(root, legacy.id, { harness: 'claude' })).harness, 'claude');
  assert.equal(JSON.parse(await readFile(join(legacy.directory!, 'conversation.json'), 'utf8')).harness, 'claude');
  await assert.rejects(reopened.create(root, 'main', { harness: 'unknown' as 'codex' }), /Invalid conversation harness/);
  await assert.rejects(reopened.update(root, legacy.id, { harness: 'unknown' as 'codex' }), /Invalid conversation harness/);
});

test('an empty repository creates isolated orphan conversation worktrees without inventing an initial commit', async t => {
  const { root, data, registry } = await fixture(t, false);
  await writeFile(join(root, 'first.txt'), 'source draft\n');
  const first = await registry.create(root, 'main');
  const second = await registry.create(root, 'main');
  assert.notEqual(first.worktreePath, second.worktreePath);
  assert.notEqual(first.worktreeBranch, second.worktreeBranch);
  assert.equal(await git(first.worktreePath, 'symbolic-ref', '--short', 'HEAD'), first.worktreeBranch);
  assert.equal(await git(second.worktreePath, 'symbolic-ref', '--short', 'HEAD'), second.worktreeBranch);
  assert.equal(await git(root, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(await git(root, 'rev-list', '--all', '--count'), '0');
  await writeFile(join(first.worktreePath, 'first.txt'), 'first conversation\n');
  await writeFile(join(second.worktreePath, 'first.txt'), 'second conversation\n');
  assert.equal(await readFile(join(first.worktreePath, 'first.txt'), 'utf8'), 'first conversation\n');
  assert.equal(await readFile(join(second.worktreePath, 'first.txt'), 'utf8'), 'second conversation\n');
  assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'source draft\n');
  await assert.rejects(registry.create(root, 'missing'), /does not exist/);
  const reopened = new ConversationWorktrees(data);
  assert.equal((await reopened.current(root))?.id, second.id);
  assert.equal((await reopened.select(root, first.id)).worktreePath, first.worktreePath);
});

test('selection, thread bindings, and latest conversations are persisted per logical branch and repository', async t => {
  const { root, data, registry } = await fixture(t);
  await git(root, 'branch', 'feature');
  assert.equal(await registry.current(root), undefined);
  const older = await registry.create(root, 'main', { scopeId: 'draft:first' });
  const newer = await registry.create(root, 'main', { scopeId: 'draft:second' });
  const feature = await registry.create(root, 'feature');
  assert.equal((await registry.latest(root, 'main'))?.id, newer.id);
  assert.equal((await registry.latest(root, 'feature'))?.id, feature.id);
  await registry.bind(root, older.id, 'codex', 'thread-first');
  await registry.select(root, 'thread-first');
  const reopened = new ConversationWorktrees(data);
  assert.equal((await reopened.current(root))?.id, older.id);
  assert.equal((await reopened.get(root, 'thread-first'))?.worktreePath, older.worktreePath);
  assert.equal((await reopened.latest(root, 'main'))?.id, older.id);
  assert.equal((await reopened.latest(root, 'feature'))?.id, feature.id);
  assert.equal((await reopened.list(root)).length, 3);
  await assert.rejects(reopened.select('/another-repository', older.id), /does not belong/);
  await assert.rejects(reopened.bind(root, newer.id, 'codex', 'thread-first'), /binding/);
  const copy = await reopened.get(root, older.id);
  copy!.branch = 'mutated';
  assert.equal((await reopened.get(root, older.id))?.branch, 'main');
});

test('linked worktrees, subdirectories, and filesystem aliases resolve to the canonical repository root', async t => {
  const { directory, root, registry } = await fixture(t);
  const record = await registry.create(root, 'main');
  const child = join(record.worktreePath, 'folder');
  await mkdir(child);
  const alias = join(directory, 'alias');
  await symlink(child, alias);
  assert.equal(await registry.openRepository(child), root);
  assert.equal(await registry.openRepository(alias), root);
  const createdFromLinked = await registry.create(record.worktreePath, 'main');
  assert.equal(createdFromLinked.repositoryPath, root);
});

test('a locally known remote branch starts an isolated checkout without moving local branch refs', async t => {
  const { root, registry } = await fixture(t);
  const original = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'update-ref', 'refs/remotes/origin/topic', original);
  const record = await registry.create(root, 'origin/topic');
  assert.equal(record.branch, 'origin/topic');
  assert.equal(await git(record.worktreePath, 'rev-parse', 'HEAD'), original);
  assert.equal(await git(root, 'rev-parse', 'main'), original);
  await assert.rejects(registry.create(root, '--detach'), /Invalid branch/);
  await assert.rejects(registry.create(root, 'main~1'), /Invalid branch/);
  await assert.rejects(registry.create(root, 'missing'), /does not exist/);
  assert.equal((await registry.list(root)).length, 1);
});

test('legacy conversation adoption preserves its cwd, branch, and uncommitted files', async t => {
  const { root, registry } = await fixture(t);
  await writeFile(join(root, 'file.txt'), 'legacy draft\n');
  const record = await registry.adopt(root, root, 'main', 'legacy-thread');
  assert.equal(record.worktreePath, root);
  assert.equal(record.threadId, 'legacy-thread');
  assert.equal(record.legacy, true);
  assert.equal((await registry.adopt(root, root, 'main', 'legacy-thread')).id, record.id);
  assert.equal((await registry.list(root)).length, 1);
  assert.equal(await readFile(join(root, 'file.txt'), 'utf8'), 'legacy draft\n');
  assert.equal(await git(root, 'symbolic-ref', '--short', 'HEAD'), 'main');
});

test('relocating a conversation advances its timestamp so a stale record cannot win later', async t => {
  const { root, registry, directory } = await fixture(t);
  const record = await registry.create(root, 'main');
  const relocated = await registry.relocate(root, record.id, join(directory, 'relocated'));
  assert.ok(relocated.updatedAt > record.updatedAt);
});

test('worktree storage inside the source checkout is rejected before creating files, including through symlinks', async t => {
  const { directory, root } = await fixture(t);
  const registry = new ConversationWorktrees(join(root, 'private-state'));
  await assert.rejects(registry.create(root, 'main'), /outside the source/);
  const alias = join(directory, 'storage-alias');
  await symlink(root, alias);
  await assert.rejects(new ConversationWorktrees(join(alias, 'private-state')).create(root, 'main'), /outside the source/);
  assert.equal(await git(root, 'status', '--porcelain'), '');
  assert.equal((await git(root, 'worktree', 'list', '--porcelain', '-z')).split('\0').filter(item => item.startsWith('worktree ')).length, 1);
});

test('a failed registry write leaves the created worktree and recovery manifest intact', async t => {
  const { root, registry } = await fixture(t);
  Object.assign(registry, { persist: async () => { throw new Error('Disk unavailable'); } });
  await assert.rejects(registry.create(root, 'main'), /worktree was created.*files were retained/);
  const list = await git(root, 'worktree', 'list', '--porcelain', '-z');
  const worktrees = list.split('\0').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
  assert.equal(worktrees.length, 2);
  assert.equal(await readFile(join(worktrees[1], 'file.txt'), 'utf8'), 'original\n');
  const manifest = JSON.parse(await readFile(join(dirname(worktrees[1]), 'conversation.json'), 'utf8'));
  assert.equal(manifest.worktreePath, worktrees[1]);
  assert.equal(manifest.repositoryPath, root);
  assert.deepEqual(await registry.list(root), []);
});

test('an interrupted migration retains its files and allows retrying the same legacy conversation', async t => {
  const { root, data, registry } = await fixture(t);
  const active = await registry.create(root, 'main');
  const unfinished = await registry.create(root, 'main', { scopeId: 'legacy-thread', pending: true });
  await writeFile(join(unfinished.worktreePath, 'recovery.txt'), 'Keep these files.\n');
  assert.equal((await registry.current(root))?.id, active.id);
  assert.equal((await registry.list(root)).length, 1);
  const reopened = new ConversationWorktrees(data);
  assert.equal((await reopened.current(root))?.id, active.id);
  const retry = await reopened.create(root, 'main', { scopeId: 'legacy-thread', pending: true });
  const retained = (await git(root, 'worktree', 'list', '--porcelain', '-z')).split('\0').filter(line => line.startsWith('worktree ')).map(line => line.slice(9)).find(path => path.includes('.recovery-'))!;
  assert.ok(retained);
  assert.equal(await readFile(join(retained, 'recovery.txt'), 'utf8'), 'Keep these files.\n');
  await reopened.select(root, retry.id);
  assert.equal((await reopened.current(root))?.worktreePath, retry.worktreePath);
});

test('selecting a worktree rejects an externally switched branch', async t => {
  const { root, registry } = await fixture(t);
  const record = await registry.create(root, 'main');
  await git(record.worktreePath, 'switch', '-c', 'external');
  await assert.rejects(registry.select(root, record.id), /changed outside/);
});

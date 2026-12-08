import assert from 'node:assert/strict';
import test from 'node:test';
import fsPromises, { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, type MemoryContext, type MemoryScope } from '../src/main/memory-store';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'agent-git-memory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'memory');
  return { root, directory, store: new MemoryStore(directory) };
}

test('memories remain isolated across global, repository, and stable conversation scopes', async t => {
  const { directory, store } = await fixture(t);
  const first = { repositoryPath: '/workspace/first', conversationId: 'draft:first' };
  const second = { repositoryPath: '/workspace/first', conversationId: 'draft:second' };
  const otherRepo = { repositoryPath: '/workspace/other', conversationId: 'draft:first' };
  await store.write('global', 'architecture', 'Global preferences', first);
  await store.write('repo', 'architecture', 'First repository conventions', first);
  const saved = await store.write('conversation', 'architecture', 'First conversation decision', first);
  await store.write('conversation', 'architecture', 'Second conversation decision', second);
  await store.write('repo', 'architecture', 'Other repository conventions', otherRepo);
  const reopened = new MemoryStore(directory);
  assert.equal((await reopened.read('global', 'architecture', {}))?.content, 'Global preferences');
  assert.equal((await reopened.read('global', 'architecture', otherRepo))?.content, 'Global preferences');
  assert.equal((await reopened.read('repo', 'architecture', second))?.content, 'First repository conventions');
  assert.equal((await reopened.read('repo', 'architecture', otherRepo))?.content, 'Other repository conventions');
  assert.deepEqual(await reopened.read('conversation', 'architecture', first), saved);
  assert.equal((await reopened.read('conversation', 'architecture', second))?.content, 'Second conversation decision');
  assert.equal(await reopened.read('conversation', 'architecture', otherRepo), null);
  assert.equal((await reopened.list('conversation', first)).length, 1);
});

test('concurrent writes serialize, returned entries are independent, and deletion survives restart', async t => {
  const { directory, store } = await fixture(t);
  const context = { repositoryPath: '/workspace', conversationId: 'draft:thread' };
  const written = await Promise.all(Array.from({ length: 24 }, (_, index) => store.write('conversation', `decision-${index}`, `Value ${index}`, context)));
  assert.equal((await store.list('conversation', context)).length, 24);
  written[0].content = 'Caller changed the returned value';
  const listed = await store.list('conversation', context);
  listed[0].content = 'Caller changed the list';
  assert.equal((await store.read('conversation', 'decision-0', context))?.content, 'Value 0');
  await Promise.all([store.delete('conversation', 'decision-0', context), store.write('conversation', 'decision-24', 'Value 24', context)]);
  await store.delete('conversation', 'missing', context);
  const reopened = new MemoryStore(directory);
  assert.equal(await reopened.read('conversation', 'decision-0', context), null);
  assert.equal((await reopened.list('conversation', context)).length, 24);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  assert.equal((await stat(join(directory, files[0]))).mode & 0o777, 0o600);
});

test('expectedUpdatedAt prevents lost updates and replacement preserves createdAt', async t => {
  const { store } = await fixture(t);
  const original = await store.write('global', 'Coding conventions', 'First', {});
  const outcomes = await Promise.allSettled([
    store.write('global', 'Coding conventions', 'Second', {}, { expectedUpdatedAt: original.updatedAt }),
    store.write('global', 'Coding conventions', 'Stale concurrent edit', {}, { expectedUpdatedAt: original.updatedAt }),
  ]);
  assert.equal(outcomes[0].status, 'fulfilled');
  assert.equal(outcomes[1].status, 'rejected');
  const current = (await store.read('global', 'Coding conventions', {}))!;
  assert.equal(current.content, 'Second');
  assert.equal(current.createdAt, original.createdAt);
  assert.ok(current.updatedAt > original.updatedAt);
  await assert.rejects(store.write('global', 'absent', 'Missing edit', {}, { expectedUpdatedAt: original.updatedAt }), /changed since/);
  assert.equal(await store.read('global', 'absent', {}), null);
});

test('invalid keys, scopes, contexts, options, and oversized content are rejected without creating storage', async t => {
  const { directory, store } = await fixture(t);
  for (const key of ['', '.', '..', '../escape', '/absolute', 'a/b', 'a\\b', 'bad\0key', ' leading', 'trailing ', 'x'.repeat(129)]) {
    await assert.rejects(store.write('global', key, 'Value', {}), /key/);
    await assert.rejects(store.read('global', key, {}), /key/);
    await assert.rejects(store.delete('global', key, {}), /key/);
  }
  await assert.rejects(store.list('unknown' as MemoryScope, {}), /scope/);
  await assert.rejects(store.list('repo', {}), /Repository memory context/);
  await assert.rejects(store.list('conversation', { repositoryPath: '/workspace' }), /Conversation memory context/);
  for (const context of [null, [], { unknown: 'field' }, { repositoryPath: 'relative/path' }, { repositoryPath: '/bad\0path' }, { repositoryPath: '/workspace', conversationId: '../other' }]) {
    await assert.rejects(store.list('repo', context as MemoryContext));
  }
  await assert.rejects(store.write('global', 'valid', '中'.repeat(22000), {}), /64 KiB/);
  await assert.rejects(store.write('global', 'valid', 'bad\0text', {}), /64 KiB/);
  await assert.rejects(store.write('global', 'valid', 'Value', {}, { expectedUpdatedAt: 'yesterday' }), /options/);
  await assert.rejects(readdir(directory), { code: 'ENOENT' });
  await store.write('global', '架构决定-v1.0', 'Valid readable key', {});
  assert.equal((await store.read('global', '架构决定-v1.0', {}))?.content, 'Valid readable key');
});

test('a failed persistence operation preserves previous bytes and the next valid write can proceed', async t => {
  const { directory, store } = await fixture(t);
  await store.write('global', 'retained', 'Keep this value', {});
  const filename = (await readdir(directory))[0], path = join(directory, filename);
  // JSON escaping can exceed the bucket limit even while each content value is valid.
  for (let index = 0; index < 10; index++) await store.write('global', `large-${index}`, '\u0001'.repeat(64 * 1024), {});
  const before = await readFile(path);
  await assert.rejects(store.write('global', 'too-large', '\u0001'.repeat(64 * 1024), {}), /storage exceeds/);
  assert.deepEqual(await readFile(path), before);
  assert.equal(await store.read('global', 'too-large', {}), null);
  assert.equal((await store.read('global', 'retained', {}))?.content, 'Keep this value');
  assert.deepEqual(await readdir(directory), [filename]);
  await store.write('global', 'retained', 'A later successful value', {});
  assert.equal((await new MemoryStore(directory).read('global', 'retained', {}))?.content, 'A later successful value');
});

test('failure during atomic replacement retains the original file and cleans the temporary write', async t => {
  const { directory, store } = await fixture(t);
  const first = await store.write('global', 'important', 'Original value', {});
  const filename = (await readdir(directory))[0], path = join(directory, filename), original = await readFile(path);
  const originalRename = fsPromises.rename;
  fsPromises.rename = async (source, destination) => {
    if (destination === path) throw Object.assign(new Error('Injected atomic replacement failure'), { code: 'EIO' });
    return originalRename(source, destination);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.write('global', 'important', 'Replacement', {}, { expectedUpdatedAt: first.updatedAt }), /atomic replacement failure/);
  } finally { fsPromises.rename = originalRename; syncBuiltinESMExports(); }
  assert.deepEqual(await readFile(path), original);
  assert.deepEqual(await readdir(directory), [filename]);
  assert.equal((await store.read('global', 'important', {}))?.content, 'Original value');
  await store.write('global', 'important', 'Successful retry', {}, { expectedUpdatedAt: first.updatedAt });
  assert.equal((await new MemoryStore(directory).read('global', 'important', {}))?.content, 'Successful retry');
});

test('malformed and mismatched persisted memory is reported rather than overwritten', async t => {
  const { directory, store } = await fixture(t);
  await store.write('global', 'first', 'Value', {});
  const path = join(directory, (await readdir(directory))[0]);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  for (const content of ['{broken', JSON.stringify({ ...saved, version: 2 }), JSON.stringify({ ...saved, repositoryPath: '/injected' }), JSON.stringify({ ...saved, entries: [...saved.entries, saved.entries[0]] }), JSON.stringify({ ...saved, entries: [{ ...saved.entries[0], updatedAt: 'invalid' }] }), JSON.stringify({ ...saved, entries: [{ ...saved.entries[0], extra: true }] })]) {
    await writeFile(path, content);
    const reopened = new MemoryStore(directory);
    await assert.rejects(reopened.list('global', {}));
    await assert.rejects(reopened.write('global', 'second', 'Must not overwrite', {}));
    assert.equal(await readFile(path, 'utf8'), content);
  }
});

test('symlinked storage paths are rejected without altering the linked data', async t => {
  const { root, directory, store } = await fixture(t);
  await store.write('global', 'first', 'Keep the original', {});
  const filename = (await readdir(directory))[0], original = await readFile(join(directory, filename));
  const moved = join(root, 'moved');
  await rename(directory, moved);
  await symlink(moved, directory);
  await assert.rejects(store.read('global', 'first', {}), /storage directory/);
  await assert.rejects(store.write('global', 'first', 'Must not overwrite', {}), /storage directory/);
  assert.deepEqual(await readFile(join(moved, filename)), original);
  await rm(directory);
  await mkdir(directory);
  await symlink(join(moved, filename), join(directory, filename));
  await assert.rejects(store.read('global', 'first', {}), /storage file/);
  await assert.rejects(store.write('global', 'first', 'Must not overwrite', {}), /storage file/);
  assert.deepEqual(await readFile(join(moved, filename)), original);
});

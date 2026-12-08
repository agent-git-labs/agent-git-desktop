import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WindowCacheStore } from '../src/main/window-cache';
import type { WindowCache } from '../src/shared/types';

const cache = (prompt = '', workspacePath = '/project/conversation'): WindowCache => ({ workspacePath, prompt, attachments: [], snippets: [] });
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-window-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new WindowCacheStore(directory);
  await store.load();
  return { directory, path: join(directory, 'window-cache.json'), store };
}

test('updates stay in each window until close and no caller can mutate a stored cache', async t => {
  const { store, path } = await fixture(t);
  assert.equal(store.claim('first'), undefined);
  const first = cache('Keep this draft');
  first.view = { workspacePath: first.workspacePath, path: 'main.ts', stepIds: ['step-a'], mode: 'edit', tab: 'files', dirty: false };
  store.update('first', first);
  first.prompt = 'External mutation'; first.view.stepIds.push('step-b');
  const read = store.read('first')!; read.prompt = 'Another mutation'; read.view!.stepIds.length = 0;
  assert.equal(store.read('first')!.prompt, 'Keep this draft');
  assert.deepEqual(store.read('first')!.view!.stepIds, ['step-a']);
  await store.flush();
  await assert.rejects(access(path), { code: 'ENOENT' });
  await store.close('first');
  assert.equal(store.read('first'), undefined);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(path, '..')), ['window-cache.json']);
});

test('concurrent closes merge different drafts and claim leases each saved cache only once', async t => {
  const { directory, store } = await fixture(t);
  store.update('first', cache('First draft'));
  store.update('second', cache('Second draft'));
  await Promise.all([store.close('first'), store.close('second')]);
  const restored = new WindowCacheStore(directory); await restored.load();
  assert.equal(restored.claim('new-first')!.prompt, 'Second draft');
  assert.equal(restored.claim('new-second')!.prompt, 'First draft');
  assert.equal(restored.claim('new-third'), undefined);
  const first = restored.claim('new-first')!; first.prompt = 'External mutation';
  assert.equal(restored.read('new-first')!.prompt, 'Second draft');
  assert.equal(restored.claim('new-first')!.prompt, 'Second draft');
  await restored.close('new-second');
  assert.equal(restored.claim('new-fourth')!.prompt, 'First draft');
  assert.equal(restored.claim('new-third'), undefined, 'an already opened empty window cannot claim another draft later');
});

test('a stale empty window closing last neither shadows nor evicts an unsent draft', async t => {
  const { directory, store } = await fixture(t);
  store.update('draft', cache('Do not lose this question'));
  await store.close('draft');
  for (let i = 0; i < 25; ++i) { store.update(`empty-${i}`, cache('', `/project/${i}`)); await store.close(`empty-${i}`); }
  const restored = new WindowCacheStore(directory); await restored.load();
  assert.equal(restored.claim('first')!.prompt, 'Do not lose this question');
  let remaining = 0;
  while (restored.claim(`remaining-${remaining}`)) ++remaining;
  assert.equal(remaining, 19);
});

test('closing a cleared restored draft replaces only its leased copy', async t => {
  const { directory, store } = await fixture(t);
  store.update('first', cache('Keep')); store.update('second', cache('Send'));
  await store.close('first'); await store.close('second');
  const restored = new WindowCacheStore(directory); await restored.load();
  assert.equal(restored.claim('sending')!.prompt, 'Send');
  restored.update('sending', cache()); await restored.close('sending');
  const reopened = new WindowCacheStore(directory); await reopened.load();
  assert.equal(reopened.claim('first')!.prompt, 'Keep');
  assert.equal(reopened.claim('second')!.prompt, '');
  assert.equal(reopened.claim('third'), undefined);
});

test('a new window can skip restoration without consuming a saved draft', async t => {
  const { store } = await fixture(t);
  store.update('previous', cache('Restore after restart')); await store.close('previous');
  assert.equal(store.claim('duplicate', false), undefined);
  store.update('duplicate', cache('', '/current/project'));
  assert.equal(store.claim('restore')!.prompt, 'Restore after restart');
  assert.equal(store.claim('duplicate')!.prompt, '', 'an existing window never acquires another saved draft');
});

test('claims during another close remain exclusive and active edits do not leak into disk', async t => {
  const { directory, store } = await fixture(t);
  store.update('saved', cache('Previously committed')); await store.close('saved');
  store.update('closing', cache('Newly closed'));
  const pending = store.close('closing');
  assert.throws(() => store.update('closing', cache('Too late')), /closing/);
  assert.equal(store.claim('active')!.prompt, 'Previously committed');
  store.update('active', cache('Still only in memory'));
  await pending;
  assert.equal(store.claim('next')!.prompt, 'Newly closed');
  assert.equal(store.claim('other'), undefined);
  const recovered = new WindowCacheStore(directory); await recovered.load();
  assert.equal(recovered.claim('crash-one')!.prompt, 'Newly closed');
  assert.equal(recovered.claim('crash-two')!.prompt, 'Previously committed');
});

test('failed writes preserve the last committed file, retain the draft, and allow retry', async t => {
  const { directory, path, store } = await fixture(t);
  store.update('first', cache('Already saved')); await store.close('first');
  const original = await readFile(path, 'utf8');
  await rm(path); await mkdir(path);
  store.update('second', cache('Retry this draft'));
  await assert.rejects(store.close('second'));
  await assert.rejects(store.flush());
  assert.equal(store.read('second')!.prompt, 'Retry this draft');
  assert.deepEqual((await readdir(directory)).sort(), ['window-cache.json']);
  await rm(path, { recursive: true }); await writeFile(path, original);
  await store.close('second'); await store.flush();
  const restored = new WindowCacheStore(directory); await restored.load();
  assert.equal(restored.claim('a')!.prompt, 'Retry this draft');
  assert.equal(restored.claim('b')!.prompt, 'Already saved');
});

test('batch close failure retains every draft and lease until the entire batch can commit', async t => {
  const { directory, path, store } = await fixture(t);
  store.update('seed-one', cache('Saved one')); store.update('seed-two', cache('Saved two'));
  await store.closeMany(['seed-one', 'seed-two']);
  assert.equal(store.claim('first')!.prompt, 'Saved two');
  assert.equal(store.claim('second')!.prompt, 'Saved one');
  store.update('first', cache('Updated first')); store.update('second', cache('Updated second'));
  const original = await readFile(path, 'utf8');
  await rm(path); await mkdir(path);
  const closing = store.closeMany(['first', 'second']);
  assert.equal(store.closeMany(['first', 'second']), closing, 'repeated batch close reuses the pending transaction');
  assert.equal(store.close('first'), closing, 'a member close joins its batch');
  assert.throws(() => store.update('first', cache('Blocked while committing')), /closing/);
  assert.throws(() => store.update('second', cache('Blocked while committing')), /closing/);
  await assert.rejects(closing);
  await assert.rejects(store.flush());
  assert.equal(store.read('first')!.prompt, 'Updated first');
  assert.equal(store.read('second')!.prompt, 'Updated second');
  assert.equal(store.claim('no-duplicate-one'), undefined);
  assert.equal(store.claim('no-duplicate-two'), undefined);
  assert.deepEqual(await readdir(directory), ['window-cache.json']);
  store.update('first', cache('Edited after failure'));
  await rm(path, { recursive: true }); await writeFile(path, original);
  await store.closeMany(['first', 'second']); await store.flush();
  assert.equal(store.read('first'), undefined); assert.equal(store.read('second'), undefined);
  const restored = new WindowCacheStore(directory); await restored.load();
  assert.equal(restored.claim('reopen-one')!.prompt, 'Updated second');
  assert.equal(restored.claim('reopen-two')!.prompt, 'Edited after failure');
  assert.equal(restored.claim('reopen-three'), undefined);
});

test('batch closes serialize with unrelated closes without committing an open window', async t => {
  const { directory, store } = await fixture(t);
  store.update('one', cache('One')); store.update('two', cache('Two')); store.update('three', cache('Three')); store.update('open', cache('Not yet saved'));
  await Promise.all([store.close('three'), store.closeMany(['one', 'two', 'one', 'missing'])]);
  const restored = new WindowCacheStore(directory); await restored.load();
  assert.equal(restored.claim('a')!.prompt, 'Two');
  assert.equal(restored.claim('b')!.prompt, 'One');
  assert.equal(restored.claim('c')!.prompt, 'Three');
  assert.equal(restored.claim('d'), undefined);
  assert.equal(store.read('open')!.prompt, 'Not yet saved');
});

test('overlapping transactions are refused before taking ownership of any other window', async t => {
  const { store } = await fixture(t);
  store.update('first', cache('First')); store.update('second', cache('Second'));
  const pending = store.close('first');
  await assert.rejects(store.closeMany(['first', 'second']), /another transaction/);
  store.update('second', cache('Second is still editable'));
  await pending;
  assert.equal(store.read('second')!.prompt, 'Second is still editable');
  await store.closeMany(['first', 'second']);
  assert.equal(store.read('second'), undefined);
});

test('attachment references survive while image bytes and unrelated state never enter the cache', async t => {
  const { directory, path, store } = await fixture(t);
  const draft = cache();
  draft.attachments = [{ id: 'image', name: 'image.png', path: '/project/conversation/tmp/image.png', kind: 'image', size: 3, dataUrl: 'data:image/png;base64,YWJj' }];
  draft.snippets = [{ id: 'selection', path: 'src/main.ts', side: 'file', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, text: 'let', stepIds: [] }];
  store.update('draft', draft); await store.close('draft');
  assert.equal((await readFile(path, 'utf8')).includes('data:image'), false);
  const restored = new WindowCacheStore(directory); await restored.load();
  const loaded = restored.claim('restored')!;
  assert.equal(loaded.attachments[0].path, draft.attachments[0].path);
  assert.equal(loaded.attachments[0].dataUrl, undefined);
  assert.deepEqual(loaded.snippets, draft.snippets);
  assert.throws(() => store.update('bad', { ...cache(), settings: {} } as WindowCache), /Invalid window cache/);
});

test('invalid or excessive data is rejected without changing the current cache', async t => {
  const { store } = await fixture(t);
  store.update('window', cache('Original'));
  for (const value of [null, {}, { ...cache(), workspacePath: 'relative' }, { ...cache(), prompt: 'x'.repeat(2_000_001) }, { ...cache(), attachments: Array(13).fill({}) }, { ...cache(), snippets: Array(21).fill({}) }, { ...cache(), view: { workspacePath: '/different' } }]) {
    assert.throws(() => store.update('window', value as WindowCache));
    assert.equal(store.read('window')!.prompt, 'Original');
  }
  assert.throws(() => store.claim('bad\0identifier'));
});

test('malformed storage is reported without overwriting the original drafts', async t => {
  const { directory, path } = await fixture(t);
  const malformed = '{"version":1,"caches":[{"id":"entry","order":1,"cache":null}]}';
  await writeFile(path, malformed);
  await assert.rejects(new WindowCacheStore(directory).load());
  assert.equal(await readFile(path, 'utf8'), malformed);
});

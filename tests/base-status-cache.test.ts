import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseStatusCache } from '../src/renderer/useBaseStatus';
import type { BaseStatus, Step } from '../src/shared/types';

const behind: BaseStatus = { remote: 'origin', branch: 'main', head: 'a'.repeat(40), behind: 2 };
function harness(result: () => Promise<BaseStatus | null> = async () => behind) {
  let now = 0;
  const calls: string[] = [];
  const cache = new BaseStatusCache(async path => { calls.push(path); return result(); }, () => now);
  return { cache, calls, advance: (ms: number) => { now += ms; } };
}

test('typing checks at most once per 30 seconds and sending reuses the fresh result', async () => {
  const h = harness();
  h.cache.prefetch('/w'); h.cache.prefetch('/w'); await Promise.resolve();
  h.advance(10_000); h.cache.prefetch('/w');
  assert.equal(h.calls.length, 1, 'Repeated keystrokes within 30 s do not check again.');
  assert.deepEqual(await h.cache.resolve('/w'), behind);
  assert.equal(h.calls.length, 1, 'Sending uses the result fetched while typing.');
  h.advance(30_000); await Promise.resolve(); h.cache.prefetch('/w');
  assert.equal(h.calls.length, 2, 'After 30 s typing refreshes the result.');
});

test('a send joins a check still in flight instead of starting another', async () => {
  let release!: (value: BaseStatus | null) => void;
  const h = harness(() => new Promise(done => { release = done; }));
  h.cache.prefetch('/w');
  const sent = h.cache.resolve('/w');
  assert.equal(h.calls.length, 1);
  release(null);
  assert.equal(await sent, null);
});

test('pasted text sent at once, a stale result, or another workspace checks before sending', async () => {
  const h = harness();
  assert.deepEqual(await h.cache.resolve('/w'), behind, 'No prior check: checks now.');
  h.advance(31_000);
  await h.cache.resolve('/w');
  assert.equal(h.calls.length, 2, 'A stale result is checked again.');
  await h.cache.resolve('/other');
  assert.deepEqual(h.calls, ['/w', '/w', '/other']);
});

test('a failed check never blocks sending, and invalidation forces a new check', async () => {
  const h = harness(async () => { throw new Error('offline'); });
  assert.equal(await h.cache.resolve('/w'), null);
  h.cache.invalidate();
  await h.cache.resolve('/w');
  assert.equal(h.calls.length, 2);
});

const pull: Step = { id: 'pull', title: 'Pull origin/main', actor: 'human', createdAt: '', beforeTree: 'before', afterTree: 'after', baseHead: 'base', files: [], pull: { remote: behind.remote, branch: behind.branch, head: behind.head } };

test('Pull and commit events invalidate the cached result while ordinary repository refreshes reuse it', async () => {
  const h = harness();
  const repository = { path: '/w', head: 'base', steps: [] as Step[] };
  h.cache.observe(repository);
  await h.cache.resolve('/w');
  h.cache.observe({ ...repository, steps: [{ ...pull, pull: undefined }] });
  await h.cache.resolve('/w');
  assert.equal(h.calls.length, 1, 'File-only Steps do not invalidate the branch check.');
  h.cache.observe({ ...repository, steps: [pull] });
  await h.cache.resolve('/w');
  assert.equal(h.calls.length, 2, 'A manual Pull invalidates a cached behind result.');
  h.cache.observe({ ...repository, head: 'merged', steps: [{ ...pull, commitSha: 'merged' }] });
  await h.cache.resolve('/w');
  assert.equal(h.calls.length, 3, 'Committing a Pull allows a fresh branch check.');
});

test('a check that finishes after a Pull cannot restore or return an obsolete sync prompt', async () => {
  const releases: ((value: BaseStatus | null) => void)[] = [];
  const h = harness(() => new Promise(done => releases.push(done)));
  h.cache.observe({ path: '/w', head: 'base', steps: [] });
  const stale = h.cache.resolve('/w');
  h.cache.observe({ path: '/w', head: 'base', steps: [pull] });
  const current = h.cache.resolve('/w');
  releases[1](null);
  assert.equal(await current, null);
  releases[0](behind);
  assert.equal(await stale, null, 'An already waiting send cannot receive the old behind result.');
  assert.equal(await h.cache.resolve('/w'), null);
  assert.equal(h.calls.length, 2);
});

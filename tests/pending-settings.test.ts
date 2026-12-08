import assert from 'node:assert/strict';
import test from 'node:test';
import { flushSettingsWrites, trackSettingsWrite } from '../src/renderer/pendingSettings';

function gate() {
  let resolve!: () => void;
  let reject!: (cause: Error) => void;
  return { promise: new Promise<void>((yes, no) => { resolve = yes; reject = no; }), resolve: () => resolve(), reject: (cause: Error) => reject(cause) };
}

test('close waits for settings writes added while an earlier write is pending', async () => {
  const first = gate(), second = gate();
  trackSettingsWrite(first.promise);
  let closed = false;
  const close = flushSettingsWrites().then(() => { closed = true; });
  trackSettingsWrite(second.promise);
  first.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(closed, false);
  second.resolve();
  await close;
  assert.equal(closed, true);
});

test('a failed pending settings write rejects close and does not poison a later retry', async () => {
  const write = gate();
  trackSettingsWrite(write.promise);
  const close = assert.rejects(flushSettingsWrites(), /Settings could not be saved/);
  write.reject(new Error('Settings could not be saved'));
  await close;
  await flushSettingsWrites();
});

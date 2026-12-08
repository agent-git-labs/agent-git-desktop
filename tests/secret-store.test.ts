import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { redactToolArguments, SecretStore, type SecretCipher } from '../src/main/secret-store';

function cipher(available = true): SecretCipher & { setAvailable(value: boolean): void } {
  let ready = available;
  return {
    available: () => ready,
    setAvailable: value => { ready = value; },
    encrypt: value => Buffer.from(`sealed:${Buffer.from(value).toString('hex')}`),
    decrypt: data => { const text = data.toString(); if (!text.startsWith('sealed:')) throw new Error('bad'); return Buffer.from(text.slice(7), 'hex').toString(); },
  };
}

async function fixture(t: { after(fn: () => Promise<void>): void }, keys = cipher()) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-secrets-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, keys, store: new SecretStore(directory, keys, () => new Date('2026-12-06T08:00:00.000Z')) };
}

test('secrets are listed by name only, encrypted at rest, and reopen after restart', async t => {
  const { directory, keys, store } = await fixture(t);
  await store.load();
  assert.deepEqual(await store.set('DISCORD_BOT_TOKEN', 'token-value-1'), { name: 'DISCORD_BOT_TOKEN', updatedAt: '2026-12-06T08:00:00.000Z' });
  await store.set('API_KEY', 'key value');
  assert.deepEqual(store.list(), [{ name: 'API_KEY', updatedAt: '2026-12-06T08:00:00.000Z' }, { name: 'DISCORD_BOT_TOKEN', updatedAt: '2026-12-06T08:00:00.000Z' }]);
  const saved = await readFile(join(directory, 'secrets.json'), 'utf8');
  assert.doesNotMatch(saved, /token-value-1|key value/);
  assert.equal((await stat(join(directory, 'secrets.json'))).mode & 0o777, 0o600);
  const reopened = new SecretStore(directory, keys);
  await reopened.load();
  assert.equal(reopened.read('DISCORD_BOT_TOKEN'), 'token-value-1');
  assert.equal(reopened.read('MISSING'), undefined);
  assert.equal(await reopened.delete('API_KEY'), true);
  assert.equal(await reopened.delete('API_KEY'), false);
  assert.deepEqual(reopened.list().map(item => item.name), ['DISCORD_BOT_TOKEN']);
});

test('names must be environment variables, values single lines, and storage must be secure', async t => {
  const keys = cipher();
  const { directory, store } = await fixture(t, keys);
  await store.load();
  for (const name of ['', '1TOKEN', 'MY-TOKEN', 'token value', `A${'B'.repeat(128)}`]) await assert.rejects(store.set(name, 'value'), /environment variable name/, name);
  for (const value of ['', '   ', 'line\nbreak', 'nul\0', 'x'.repeat(16_385)]) await assert.rejects(store.set('TOKEN', value), /single line/, JSON.stringify(value.slice(0, 10)));
  keys.setAvailable(false);
  await assert.rejects(store.set('TOKEN', 'value'), /Secure storage is unavailable/);
  await assert.rejects(readFile(join(directory, 'secrets.json')), { code: 'ENOENT' }, 'nothing is written in plain text');
});

test('an environment file holds exactly the requested secrets and survives shell sourcing', async t => {
  const { directory, store } = await fixture(t);
  await store.load();
  await store.set('PLAIN', 'abc123');
  await store.set('QUOTED', `it's "$HOME" \\ \`date\``);
  await store.set('UNUSED', 'not requested');
  const content = store.envFile(['QUOTED', 'PLAIN', 'QUOTED']);
  assert.doesNotMatch(content, /not requested/);
  assert.equal(content.split('\n').filter(Boolean).length, 2);
  const file = join(directory, 'test.env');
  await (await import('node:fs/promises')).writeFile(file, content);
  const shell = await promisify(execFile)('/bin/sh', ['-c', `set -a; . "$1"; set +a; printf '%s\\n%s' "$PLAIN" "$QUOTED"`, 'sh', file]);
  assert.equal(shell.stdout, `abc123\nit's "$HOME" \\ \`date\``);
  assert.throws(() => store.envFile(['PLAIN', 'MISSING', 'ALSO_MISSING']), /not stored: MISSING, ALSO_MISSING/);
  assert.throws(() => store.envFile([]), /at least one/);
});

test('a value that can no longer be decrypted reports which secret to store again', async t => {
  const { directory, store } = await fixture(t);
  await store.load();
  await store.set('TOKEN', 'value');
  const broken = new SecretStore(directory, { available: () => true, encrypt: value => Buffer.from(value), decrypt: () => { throw new Error('keychain changed'); } });
  await broken.load();
  assert.equal(broken.has('TOKEN'), true);
  assert.throws(() => broken.read('TOKEN'), /Secret TOKEN could not be decrypted/);
});

test('saved tool-call notifications hide only the secret_set value', () => {
  assert.deepEqual(redactToolArguments('secret_set', { name: 'TOKEN', value: 'leak' }), { name: 'TOKEN', value: '[hidden]' });
  assert.deepEqual(redactToolArguments('mcp__agent_git__secret_set', { name: 'TOKEN', value: 'leak' }), { name: 'TOKEN', value: '[hidden]' });
  assert.deepEqual(redactToolArguments('memory_write', { content: 'kept' }), { content: 'kept' });
  assert.equal(redactToolArguments('secret_set', 'raw'), 'raw');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCommitSigning, withCommitSigningTransaction, writeCommitSigning } from '../src/main/commit-signing';
import { isCommitSigningConfigured } from '../src/shared/commit-signing';
import { runCommand } from '../src/main/process';

test('signing settings inherit Git configuration and save repository overrides for GPG and SSH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-git-signing-'));
  const global = join(root, 'global');
  const git = (args: string[]) => runCommand('git', args, { cwd: root, env: { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' } });
  try {
    await writeFile(global, '[commit]\n gpgsign = true\n[gpg]\n format = ssh\n[user]\n signingkey = /keys/inherited.pub\n');
    await git(['init']);
    assert.deepEqual(await readCommitSigning(git), { enabled: true, format: 'ssh', key: '/keys/inherited.pub', program: '', hasDefaultKeyCommand: false });
    assert.deepEqual(await writeCommitSigning(git, { enabled: true, format: 'ssh', key: '/keys/signing.pub', program: '/Applications/1Password.app/Contents/MacOS/op-ssh-sign' }), {
      enabled: true, format: 'ssh', key: '/keys/signing.pub', program: '/Applications/1Password.app/Contents/MacOS/op-ssh-sign', hasDefaultKeyCommand: false,
    });
    assert.equal((await git(['config', '--global', '--get', 'user.signingkey'])).trim(), '/keys/inherited.pub');
    await writeCommitSigning(git, { enabled: false, format: 'openpgp', key: '0123456789ABCDEF', program: 'gpg' });
    assert.deepEqual(await readCommitSigning(git), { enabled: false, format: 'openpgp', key: '0123456789ABCDEF', program: 'gpg', hasDefaultKeyCommand: false });
    await assert.rejects(writeCommitSigning(git, { enabled: true, format: 'ssh', key: '', program: '' }), /SSH signing/);
    await assert.rejects(writeCommitSigning(git, { enabled: true, format: 'ssh', key: 'bad\nkey', program: '' }), /Invalid/);
    const before = (await git(['config', '--local', '--list'])).trim().split('\n').sort();
    await assert.rejects(writeCommitSigning(async args => {
      if (args.includes('--replace-all') && args.includes('commit.gpgsign')) throw new Error('Simulated config failure');
      return git(args);
    }, { enabled: true, format: 'ssh', key: '/keys/new.pub', program: '' }), /Simulated config failure/);
    assert.deepEqual((await git(['config', '--local', '--list'])).trim().split('\n').sort(), before);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('SSH signing requires a key or an inherited default key command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-git-signing-'));
  const global = join(root, 'global');
  const git = (args: string[]) => runCommand('git', args, { cwd: root, env: { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' } });
  try {
    await writeFile(global, '[commit]\n gpgsign = true\n[gpg]\n format = ssh\n');
    await git(['init']);
    const settings = await readCommitSigning(git);
    assert.equal(settings.enabled, true);
    assert.equal(isCommitSigningConfigured(settings), false);
    assert.equal(isCommitSigningConfigured({ ...settings, key: '   ' }), false);
    assert.equal(isCommitSigningConfigured({ ...settings, key: '/keys/signing.pub' }), true);
    assert.equal(isCommitSigningConfigured({ ...settings, format: 'openpgp' }), true);
    await assert.rejects(writeCommitSigning(git, { ...settings, hasDefaultKeyCommand: true }), /SSH signing/);
    await git(['config', '--global', 'gpg.ssh.defaultKeyCommand', 'ssh-add -L']);
    const inherited = await readCommitSigning(git);
    assert.equal(inherited.hasDefaultKeyCommand, true);
    assert.equal(inherited.key, '');
    assert.equal(isCommitSigningConfigured(inherited), true);
    assert.equal((await writeCommitSigning(git, inherited)).enabled, true);
    assert.equal((await git(['config', '--global', '--get', 'gpg.ssh.defaultKeyCommand'])).trim(), 'ssh-add -L');
    await git(['config', '--local', 'gpg.ssh.defaultKeyCommand', '']);
    assert.equal(isCommitSigningConfigured(await readCommitSigning(git)), false);
    await assert.rejects(writeCommitSigning(git, inherited), /SSH signing/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('OpenPGP signing reads the format-specific program before the legacy fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-git-openpgp-signing-'));
  const global = join(root, 'global');
  const git = (args: string[]) => runCommand('git', args, { cwd: root, env: { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' } });
  try {
    await writeFile(global, '[gpg]\n format = openpgp\n program = legacy-gpg\n[gpg "openpgp"]\n program = format-gpg\n');
    await git(['init']);
    assert.deepEqual(await readCommitSigning(git), { enabled: false, format: 'openpgp', key: '', program: 'format-gpg', hasDefaultKeyCommand: false });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('signing transactions serialize calls sharing one Git common directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-git-signing-lock-'));
  const git = (args: string[]) => runCommand('git', args, { cwd: root });
  try {
    await git(['init']);
    const order: string[] = [];
    let entered!: () => void, release!: () => void;
    const firstEntered = new Promise<void>(resolve => { entered = resolve; });
    const first = withCommitSigningTransaction(git, async () => {
      order.push('first');
      entered();
      await new Promise<void>(resolve => { release = resolve; });
    });
    await firstEntered;
    const second = withCommitSigningTransaction(git, async () => { order.push('second'); });
    assert.deepEqual(order, ['first']);
    release();
    await Promise.all([first, second]);
    assert.deepEqual(order, ['first', 'second']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectProfile, profileLaunchCommand } from '../src/main/profile-info';

test('profile inspection reads the WorkspaceConversations worktree registry', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-profile-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'conversation-worktrees'));
  await writeFile(join(directory, 'conversation-worktrees', 'conversations.json'), JSON.stringify({ version: 1, selected: {}, records: [
    { repositoryPath: '/repo-a' }, { repositoryPath: '/repo-a' }, { repositoryPath: '/repo-b' }, { repositoryPath: '/incomplete', pending: true }, { repositoryPath: 12 },
  ] }));
  assert.deepEqual(await inspectProfile(directory), { path: await realpath(directory), registry: 'found', repositories: 2, conversations: 3 });
});

test('profile inspection reports a missing registry without treating it as recoverable', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-profile-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.deepEqual(await inspectProfile(directory), { path: await realpath(directory), registry: 'missing', repositories: 0, conversations: 0 });
});

test('profile launch command safely quotes spaces and apostrophes', () => {
  assert.equal(profileLaunchCommand("/Applications/Agent Git's.app/Contents/MacOS/Agent Git", "/tmp/Agent Git's profile"), "'/Applications/Agent Git'\"'\"'s.app/Contents/MacOS/Agent Git' --user-data-dir='/tmp/Agent Git'\"'\"'s profile'");
  assert.throws(() => profileLaunchCommand('/Applications/Agent Git', '/tmp/line\nbreak'));
});

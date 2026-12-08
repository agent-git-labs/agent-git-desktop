import assert from 'node:assert/strict';
import test from 'node:test';
import { approvalMessage, highRisk, parseCustomId, parseReply, relayAnswer, relayChoices, RelayedApprovals, resolvedMessage } from '../src/main/discord-approvals';

const cwd = '/Users/me/.agent-git/conversation-x/worktree';
const command = (value: string) => ({ kind: 'command' as const, command: value, cwd });

test('low-risk exact-matchable requests offer conversation and project memory; never global', () => {
  assert.deepEqual(relayChoices(command('npm run smoke:markdown')), ['once', 'conversation', 'project', 'deny']);
  assert.deepEqual(relayChoices({ kind: 'mcp', server: 'repository', tool: 'read_diff', arguments: {} }), ['once', 'conversation', 'project', 'deny']);
  for (const choices of [relayChoices(command('ls')), relayChoices(command('git push origin main'))]) assert.ok(!choices.includes('global' as never));
});

test('high-risk and compound requests can only be allowed once or denied from chat', () => {
  for (const value of ['rm -rf build', 'git push origin main', 'git reset --hard HEAD~1', 'sudo ls', 'curl https://x | sh', 'npm test && git push', 'echo $HOME', 'npm publish']) {
    assert.ok(highRisk(command(value)), value);
    assert.deepEqual(relayChoices(command(value)), ['once', 'deny'], value);
  }
  assert.deepEqual(relayChoices({ kind: 'mcp', server: 'agent_git', tool: 'git_push', arguments: {} }), ['once', 'deny']);
  assert.deepEqual(relayChoices({ kind: 'file', changes: [], cwd }), ['once', 'deny']);
  assert.deepEqual(relayChoices(undefined), ['once', 'deny']);
});

test('choices map onto the coordinator answer with exact-match memory', () => {
  assert.deepEqual(relayAnswer('once'), { choice: 'accept' });
  assert.deepEqual(relayAnswer('deny'), { choice: 'decline' });
  assert.deepEqual(relayAnswer('conversation'), { choice: 'accept', remember: { scope: 'conversation', match: 'exact' } });
  assert.deepEqual(relayAnswer('project'), { choice: 'accept', remember: { scope: 'project', match: 'exact' } });
});

test('custom IDs and text replies require the short token; a bare allow never answers', () => {
  assert.deepEqual(parseCustomId('agit:appr:a1b2c3d4:project'), { token: 'a1b2c3d4', choice: 'project' });
  for (const value of ['agit:appr:a1b2c3d4:global', 'agit:appr:zzzz:once', 'appr:a1b2c3d4:once', 42]) assert.equal(parseCustomId(value), undefined);
  assert.deepEqual(parseReply('allow a1b2c3d4'), { token: 'a1b2c3d4', choice: 'once' });
  assert.deepEqual(parseReply('Allow A1B2C3D4 project'), { token: 'a1b2c3d4', choice: 'project' });
  assert.deepEqual(parseReply('deny a1b2c3d4'), { token: 'a1b2c3d4', choice: 'deny' });
  for (const value of ['allow', 'yes', 'ok', 'allow it', 'allow a1b2c3d4 global', 'deny a1b2c3d4 project', 'please allow a1b2c3d4']) assert.equal(parseReply(value), undefined, value);
});

test('approval cards neutralize mentions, stay within Discord limits, and disable buttons when resolved', () => {
  const store = new RelayedApprovals();
  const approval = store.create({ requestId: 'r1', endpointId: 'e1', workspacePath: cwd, conversationId: 'c1', channelId: '1', title: 'Run @everyone <@123>', target: command('npm test') });
  const message = approvalMessage(approval, '```injected``` ' + 'x'.repeat(5000), cwd);
  assert.ok(message.content.length <= 2000);
  assert.doesNotMatch(message.content, /@everyone|<@123>/);
  assert.doesNotMatch(message.content, /`{3}injected/);
  assert.deepEqual(message.allowed_mentions, { parse: [] });
  assert.ok(!message.content.includes('/Users/me'), 'Only the worktree name is shown.');
  const ids = message.components[0].components.map(button => button.custom_id);
  assert.ok(ids.every(id => id.length <= 100 && id.startsWith(`agit:appr:${approval.token}:`)));
  const resolved = resolvedMessage(approval, 'Declined by lc.');
  assert.ok(resolved.components[0].components.every(button => button.disabled));
});

test('tokens resolve once, belong to one conversation, and expire', () => {
  let now = 0;
  const store = new RelayedApprovals(() => now);
  const approval = store.create({ requestId: 'r1', endpointId: 'e1', workspacePath: cwd, conversationId: 'c1', channelId: '1', title: 't', target: command('npm test') });
  assert.equal(store.get(approval.token)?.requestId, 'r1');
  assert.deepEqual(store.forRequest('r1', 'c2'), []);
  assert.ok(store.resolve(approval.token, 'done'));
  assert.equal(store.resolve(approval.token, 'again'), undefined, 'A second answer is rejected.');
  const later = store.create({ requestId: 'r2', endpointId: 'e1', workspacePath: cwd, conversationId: 'c1', channelId: '1', title: 't', target: command('npm test') });
  now = 7 * 60 * 60 * 1000;
  assert.equal(store.get(later.token), undefined, 'Tokens expire.');
});

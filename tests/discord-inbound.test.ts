import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { DiscordInbound, DiscordInboundDeferred, type DiscordInboundBinding } from '../src/main/discord-inbound';
import type { BridgeMessage } from '../src/shared/bridge-types';

const binding: DiscordInboundBinding = {
  id: 'discord-conversation-one', credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '1000', channelId: '2000', enabled: true, baselineId: '100',
  context: { repositoryPath: '/project', workspacePath: '/project/conversation-one', conversationId: 'conversation-one', projectName: 'Project', title: 'First conversation' },
};
const row = (id: string, patch: Record<string, unknown> = {}) => ({ id, type: 0, guild_id: binding.guildId, channel_id: binding.channelId, author: { id: '3000', username: 'alice', global_name: 'Alice', bot: false }, content: `Message ${id}`, timestamp: `2026-12-06T20:00:${String(Number(BigInt(id) % 60n)).padStart(2, '0')}.000Z`, ...patch });
const httpError = (status: number, retryAfterMs?: number) => Object.assign(new Error(`Discord returned HTTP ${status}.`), { status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
type RemoteRow = ReturnType<typeof row>;
type Request = { credentialEnv: string; path: string; method: string };

class Remote {
  messages: RemoteRow[] = [];
  requests: Request[] = [];
  failure?: Error;
  beforeRequest?: (request: Request) => Promise<void>;

  request = async (credentialEnv: string, path: string, _body?: unknown, method = 'GET'): Promise<any> => {
    const request = { credentialEnv, path, method };
    this.requests.push(request);
    await this.beforeRequest?.(request);
    if (this.failure) throw this.failure;
    const url = new URL(path, 'https://discord.test');
    const match = /^\/channels\/(\d+)\/messages$/.exec(url.pathname);
    assert.ok(match, `Unexpected request: ${method} ${path}`);
    assert.equal(method, 'GET');
    const limit = Number(url.searchParams.get('limit') ?? 50), after = url.searchParams.get('after'), before = url.searchParams.get('before');
    const messages = this.messages.filter(message => message.channel_id === match[1]).sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
    if (after) return structuredClone(messages.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit).reverse());
    if (before) return structuredClone(messages.filter(message => BigInt(message.id) < BigInt(before)).slice(-limit).reverse());
    return structuredClone(messages.slice(-limit).reverse());
  };
}

async function withDirectory(work: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-discord-inbound-'));
  try { await work(directory); } finally { await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); }
}

function fixture(directory: string, remote = new Remote()) {
  const delivered: { binding: DiscordInboundBinding; message: BridgeMessage }[] = [];
  let handler: ((value: DiscordInboundBinding, message: BridgeMessage) => Promise<void>) | undefined;
  let changes = 0;
  const options = {
    request: remote.request, changed: () => { changes++; },
    deliver: async (value: DiscordInboundBinding, message: BridgeMessage) => {
      if (handler) await handler(value, message);
      delivered.push({ binding: structuredClone(value), message: structuredClone(message) });
    },
  };
  const service = new DiscordInbound(directory, options);
  return { service, remote, options, delivered, get changes() { return changes; }, handler(value: typeof handler) { handler = value; }, status: () => service.statuses().find(item => item.id === binding.id)! };
}

test('the confirmation snowflake excludes older channel history and incoming messages preserve source identity', async () => withDirectory(async directory => {
  const f = fixture(directory);
  try {
    f.remote.messages = [row('99'), row('100', { author: { id: '9000', bot: true } }), row('101')];
    await f.service.reconcile([binding]);
    await f.service.catchUp();
    await f.service.retry();
    assert.deepEqual(f.delivered.map(item => item.message.externalId), ['101']);
    const received = f.delivered[0];
    assert.equal(received.binding.context.conversationId, binding.context.conversationId);
    assert.equal(received.binding.context.workspacePath, binding.context.workspacePath);
    assert.equal(received.message.direction, 'inbound');
    assert.equal(received.message.senderId, '3000');
    assert.equal(received.message.sender, 'Alice');
    assert.equal(received.message.text, 'Message 101');
    assert.equal(received.message.permalink, 'https://discord.com/channels/1000/2000/101');
    assert.equal(f.status().cursor, '101');
    assert.equal(f.status().pending, 0);
    assert.equal((await f.service.inbox(binding.id)).length, 1);
    assert.ok(!f.remote.requests.some(request => new URL(request.path, 'https://discord.test').searchParams.get('limit') === '1'));
  } finally { f.service.stop(); }
}));

test('a missing initial baseline is anchored at the current latest message without importing old history', async () => withDirectory(async directory => {
  const f = fixture(directory);
  try {
    f.remote.messages = [row('98'), row('101')];
    await f.service.reconcile([{ ...binding, baselineId: undefined }]);
    await f.service.catchUp();
    await f.service.retry();
    assert.equal(f.delivered.length, 0);
    assert.ok(f.remote.requests.some(request => new URL(request.path, 'https://discord.test').searchParams.get('limit') === '1'));
    f.remote.messages.push(row('102'));
    await f.service.receive(binding.credentialEnv, row('102'));
    await f.service.catchUp();
    await f.service.retry();
    assert.deepEqual(f.delivered.map(item => item.message.externalId), ['102']);
  } finally { f.service.stop(); }
}));

test('a confirmation baseline arriving after the disabled binding is retained when receiving becomes enabled', async () => withDirectory(async directory => {
  const f = fixture(directory);
  try {
    await f.service.reconcile([{ ...binding, enabled: false, baselineId: undefined }]);
    await f.service.reconcile([{ ...binding, enabled: false }]);
    await f.service.reconcile([binding]);
    f.remote.messages = [row('101')];
    await f.service.catchUp();
    assert.deepEqual(f.delivered.map(item => item.message.externalId), ['101']);
    assert.ok(!f.remote.requests.some(request => request.path.endsWith('limit=1')));
    await f.service.reconcile([{ ...binding, baselineId: '99' }]);
    assert.equal(f.status().cursor, '101', 'A later baseline never rolls back accepted history.');
  } finally { f.service.stop(); }
}));

test('only human normal messages and replies in the exact credential, guild, and channel are accepted', async () => withDirectory(async directory => {
  const f = fixture(directory);
  try {
    await f.service.reconcile([binding]);
    const invalid = [
      row('101', { guild_id: '9999' }), row('102', { channel_id: '9999' }), row('103', { guild_id: undefined }),
      row('104', { author: { id: '3000', bot: true } }), row('105', { webhook_id: '4000' }), row('106', { type: 7 }),
      row('107', { content: '   ' }), row('108', { content: undefined }), row('109', { author: undefined }), row('110', { id: 'invalid' }),
    ];
    for (const message of invalid) await f.service.receive(binding.credentialEnv, message);
    await f.service.receive('OTHER_BOT_TOKEN', row('111'));
    await f.service.retry();
    assert.equal(f.delivered.length, 0);
    assert.equal((await f.service.inbox()).length, 0);
    const normal = row('112'), reply = row('113', { type: 19, message_reference: { message_id: '112' } });
    f.remote.messages = [normal, reply];
    await f.service.receive(binding.credentialEnv, normal);
    await f.service.receive(binding.credentialEnv, reply);
    await f.service.catchUp(); await f.service.retry();
    assert.deepEqual(f.delivered.map(item => item.message.externalId), ['112', '113']);
  } finally { f.service.stop(); }
}));

test('gateway replay and concurrent REST catch-up deliver each message exactly once in snowflake order', async () => withDirectory(async directory => {
  const f = fixture(directory);
  try {
    await f.service.reconcile([binding]);
    f.remote.messages = [row('103'), row('101'), row('102')];
    await Promise.all([f.service.catchUp(), f.service.receive(binding.credentialEnv, row('103')), f.service.receive(binding.credentialEnv, row('103'))]);
    await f.service.retry();
    assert.deepEqual(f.delivered.map(item => item.message.externalId), ['101', '102', '103']);
    await f.service.catchUp(); await f.service.receive(binding.credentialEnv, row('102')); await f.service.retry();
    assert.equal(f.delivered.length, 3);
    assert.equal((await f.service.inbox()).length, 3);
    assert.equal(f.status().cursor, '103');
  } finally { f.service.stop(); }
}));

test('catch-up paginates more than one hundred messages and orders snowflakes without Number precision loss', async () => withDirectory(async directory => {
  const f = fixture(directory), first = 9007199254740993000n;
  try {
    await f.service.reconcile([{ ...binding, baselineId: first.toString() }]);
    f.remote.messages = Array.from({ length: 205 }, (_, index) => row((first + BigInt(index + 1)).toString()));
    await f.service.catchUp(); await f.service.retry();
    assert.deepEqual(f.delivered.map(item => item.message.externalId), f.remote.messages.map(item => item.id));
    assert.equal(f.status().cursor, (first + 205n).toString());
    assert.ok(f.remote.requests.filter(request => request.path.includes('after=')).length >= 3);
  } finally { f.service.stop(); }
}));

test('closed conversations retain pending messages across restart, then retry in order', async () => withDirectory(async directory => {
  const f = fixture(directory);
  let restored: DiscordInbound | undefined;
  try {
    f.handler(async () => { throw new DiscordInboundDeferred('Open the bound conversation first.'); });
    await f.service.reconcile([binding]);
    f.remote.messages = [row('101'), row('102')];
    await f.service.catchUp(); await f.service.retry();
    assert.equal(f.delivered.length, 0);
    assert.equal(f.status().pending, 2);
    assert.equal(f.status().uncertain, 0);
    assert.match(f.status().error ?? '', /Open the bound conversation/);
    f.service.stop(); f.handler(undefined);
    restored = new DiscordInbound(directory, f.options);
    await restored.load(); await restored.reconcile([binding]);
    await restored.retry();
    assert.deepEqual(f.delivered.map(item => item.message.externalId), ['101', '102']);
    assert.equal(restored.statuses()[0].pending, 0);
    restored.stop();
    restored = new DiscordInbound(directory, f.options);
    await restored.load(); await restored.reconcile([binding]); await restored.catchUp(); await restored.retry();
    assert.equal(f.delivered.length, 2, 'Persisted successful delivery prevents requeueing after restart.');
  } finally { f.service.stop(); restored?.stop(); }
}));

test('delivery can reenter the inbox without deadlocking the storage queue', { timeout: 5000 }, async () => withDirectory(async directory => {
  const f = fixture(directory);
  try {
    f.handler(async (_value, message) => {
      const inbox = await f.service.inbox(binding.id);
      assert.ok(inbox.some(item => item.externalId === message.externalId));
    });
    await f.service.reconcile([binding]);
    f.remote.messages = [row('101')];
    await f.service.receive(binding.credentialEnv, row('101')); await f.service.retry();
    assert.equal(f.delivered.length, 1);
  } finally { f.service.stop(); }
}));

test('messages arriving during an active delivery trigger another catch-up without waiting for a timer', { timeout: 5000 }, async () => withDirectory(async directory => {
  const f = fixture(directory);
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  try {
    f.handler(async (_binding, message) => { if (message.externalId === '101') { entered(); await waiting; } });
    await f.service.reconcile([binding]); f.remote.messages = [row('101')];
    const first = f.service.receive(binding.credentialEnv, row('101'));
    await started;
    f.remote.messages.push(row('102'));
    const second = f.service.receive(binding.credentialEnv, row('102'));
    await f.service.inbox(); release();
    await Promise.all([first, second]);
    assert.deepEqual(f.delivered.map(item => item.message.externalId), ['101', '102']);
  } finally { release(); f.service.stop(); }
}));

test('accepted Gateway messages remain deliverable while REST catch-up is unavailable', async () => withDirectory(async directory => {
  const f = fixture(directory);
  try {
    await f.service.reconcile([binding]);
    f.remote.failure = httpError(503);
    await f.service.receive(binding.credentialEnv, row('101'));
    assert.deepEqual(f.delivered.map(item => item.message.externalId), ['101']);
    assert.equal(f.status().cursor, '100', 'Failed REST catch-up must not skip missing earlier channel rows.');
    assert.match(f.status().error ?? '', /503/);
    assert.equal((await f.service.inbox())[0].importStatus, 'auto-queued');
  } finally { f.service.stop(); }
}));

test('ambiguous delivery failures stay uncertain and are never automatically replayed', async () => withDirectory(async directory => {
  const f = fixture(directory);
  let attempts = 0, restored: DiscordInbound | undefined;
  try {
    f.handler(async () => { attempts++; throw new Error('The task may already have been queued.'); });
    await f.service.reconcile([binding]);
    f.remote.messages = [row('101')];
    await f.service.catchUp(); await f.service.retry();
    assert.equal(attempts, 1);
    assert.equal(f.status().uncertain, 1);
    assert.equal((await f.service.inbox())[0].importStatus, 'uncertain');
    f.service.stop();
    restored = new DiscordInbound(directory, f.options);
    await restored.load(); await restored.reconcile([binding]); await restored.retry(); await restored.catchUp();
    assert.equal(attempts, 1);
    assert.equal(restored.statuses()[0].uncertain, 1);
  } finally { f.service.stop(); restored?.stop(); }
}));

test('a restart during delivery marks the durable in-flight message uncertain instead of replaying it', { timeout: 5000 }, async () => withDirectory(async directory => {
  const f = fixture(directory);
  const restartedDirectory = await mkdtemp(join(tmpdir(), 'agent-git-discord-inbound-restart-'));
  let release!: () => void, started!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { started = resolve; });
  let restored: DiscordInbound | undefined, receiving: Promise<void> | undefined;
  try {
    f.handler(async () => { started(); await waiting; });
    await f.service.reconcile([binding]); f.remote.messages = [row('101')];
    receiving = f.service.receive(binding.credentialEnv, row('101'));
    await entered;
    for (const file of await readdir(directory)) if (file.endsWith('.json')) await copyFile(join(directory, file), join(restartedDirectory, file));
    restored = new DiscordInbound(restartedDirectory, f.options);
    await restored.load(); await restored.reconcile([binding]); await restored.retry();
    assert.equal(restored.statuses()[0].uncertain, 1);
    assert.equal(f.delivered.length, 0);
    release(); await receiving; await f.service.retry();
    assert.equal(f.delivered.length, 1);
  } finally { release(); await receiving?.catch(() => {}); f.service.stop(); restored?.stop(); await rm(restartedDirectory, { recursive: true, force: true }); }
}));

test('pausing a binding retains accepted pending messages while preventing delivery and rejecting new events', async () => withDirectory(async directory => {
  const f = fixture(directory);
  try {
    f.handler(async () => { throw new DiscordInboundDeferred('Conversation unavailable.'); });
    await f.service.reconcile([binding]);
    f.remote.messages = [row('101')];
    await f.service.receive(binding.credentialEnv, row('101')); await f.service.retry();
    await f.service.reconcile([{ ...binding, enabled: false }]); f.handler(undefined);
    await f.service.receive(binding.credentialEnv, row('102')); await f.service.retry();
    assert.equal(f.delivered.length, 0);
    assert.equal((await f.service.inbox()).length, 1);
    await f.service.reconcile([binding]); await f.service.retry();
    assert.deepEqual(f.delivered.map(item => item.message.externalId), ['101']);
  } finally { f.service.stop(); }
}));

test('rebinding never sends the old destination pending messages to a different local conversation', async () => withDirectory(async directory => {
  const f = fixture(directory);
  const moved: DiscordInboundBinding = { ...binding, channelId: '2001', context: { ...binding.context, workspacePath: '/project/conversation-two', conversationId: 'conversation-two' } };
  try {
    f.handler(async () => { throw new DiscordInboundDeferred('Conversation unavailable.'); });
    await f.service.reconcile([binding]); f.remote.messages = [row('101')];
    await f.service.catchUp(); await f.service.retry();
    await f.service.reconcile([moved]); f.handler(undefined);
    f.remote.messages.push(row('102', { channel_id: moved.channelId }));
    await f.service.catchUp(); await f.service.retry();
    assert.deepEqual(f.delivered.map(item => [item.binding.context.conversationId, item.message.externalId]), [['conversation-two', '102']]);
    assert.ok((await f.service.inbox()).some(item => item.externalId === '101'), 'The old pending message is preserved for its original destination.');
  } finally { f.service.stop(); }
}));

test('more than five hundred accepted messages remain pending without inbox truncation', async () => withDirectory(async directory => {
  const f = fixture(directory);
  try {
    f.handler(async () => { throw new DiscordInboundDeferred('Conversation unavailable.'); });
    await f.service.reconcile([binding]);
    f.remote.messages = Array.from({ length: 605 }, (_, index) => row(String(101 + index)));
    await f.service.catchUp(); await f.service.retry();
    assert.equal(f.status().pending, 605);
    assert.equal((await f.service.inbox(binding.id)).length, 605);
    assert.equal(f.delivered.length, 0);
  } finally { f.service.stop(); }
}));

test('401, 403, and 404 preserve the cursor and queued data and expose readable errors', async () => withDirectory(async directory => {
  for (const status of [401, 403, 404]) {
    const f = fixture(join(directory, String(status)));
    try {
      await f.service.reconcile([binding]);
      f.remote.failure = httpError(status);
      await f.service.catchUp().catch(() => {});
      assert.ok(f.status().error, `HTTP ${status} must be surfaced.`);
      assert.equal(f.status().cursor, '100');
      assert.equal(f.delivered.length, 0);
      assert.equal(f.remote.requests.length, 1);
      assert.ok(f.remote.requests.every(request => request.method === 'GET'), 'Inbound recovery never creates or mutates Discord channels.');
    } finally { f.service.stop(); }
  }
}));

test('thread messages go only to their exact conversation and REST filtering excludes bot and system traffic', async () => withDirectory(async directory => {
  const f = fixture(directory);
  const second: DiscordInboundBinding = { ...binding, id: 'discord-conversation-two', channelId: '2001', context: { ...binding.context, conversationId: 'conversation-two', workspacePath: '/project/conversation-two' } };
  try {
    await f.service.reconcile([binding, second]);
    f.remote.messages = [
      row('101', { author: { id: '9000', bot: true } }), row('102', { webhook_id: '9001' }), row('103', { type: 6 }),
      row('104', { guild_id: '9999' }), row('105', { content: '' }), row('106'), row('107', { channel_id: second.channelId }),
    ];
    await f.service.catchUp(); await f.service.retry();
    assert.deepEqual(f.delivered.map(item => [item.binding.id, item.message.externalId]).sort(), [[binding.id, '106'], [second.id, '107']]);
    assert.equal((await f.service.inbox(binding.id)).length, 1);
    assert.equal((await f.service.inbox(second.id)).length, 1);
  } finally { f.service.stop(); }
}));

test('pending delivery retries after ten seconds without another gateway event', { timeout: 5000 }, async t => withDirectory(async directory => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(directory);
  try {
    f.handler(async () => { throw new DiscordInboundDeferred('Conversation unavailable.'); });
    await f.service.reconcile([binding]); f.remote.messages = [row('101')];
    await f.service.receive(binding.credentialEnv, row('101')); await f.service.retry();
    assert.equal(f.delivered.length, 0);
    let completed!: () => void;
    const delivered = new Promise<void>(resolve => { completed = resolve; });
    f.handler(async () => { completed(); });
    t.mock.timers.tick(10_000);
    await delivered;
    await f.service.retry();
    assert.equal(f.delivered.length, 1);
  } finally { f.service.stop(); t.mock.timers.reset(); }
}));

test('rate-limit backoff avoids repeated fetches before the retry deadline', async t => withDirectory(async directory => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-12-06T20:00:00Z') });
  const f = fixture(directory);
  try {
    await f.service.reconcile([binding]);
    f.remote.failure = httpError(429, 30_000);
    await f.service.catchUp().catch(() => {});
    const calls = f.remote.requests.length;
    assert.ok(f.status().retryAt);
    await f.service.catchUp().catch(() => {});
    assert.equal(f.remote.requests.length, calls, 'Catch-up respects the active rate-limit deadline.');
    f.remote.failure = undefined; f.remote.messages = [row('101')];
    t.mock.timers.tick(29_999);
    await f.service.inbox();
    assert.equal(f.remote.requests.length, calls);
    t.mock.timers.tick(1);
    await f.service.catchUp(); await f.service.retry();
    assert.deepEqual(f.delivered.map(item => item.message.externalId), ['101']);
  } finally { f.service.stop(); t.mock.timers.reset(); }
}));

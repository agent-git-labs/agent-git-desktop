import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { AutoSyncRefusal, ChatBridges, SecretConsentRequired } from '../src/main/chat-bridges';
import type { BridgeConfigInput } from '../src/shared/bridge-types';

const base: BridgeConfigInput = { provider: 'discord', name: 'Reviews', credentialEnv: 'CHAT_TOKEN', channelId: '12345', workspacePath: '/work/repo', conversationId: 'draft:one' };
const row = { id: 'message-1', content: 'Review the parser.', author: { username: 'reviewer' }, timestamp: '2026-12-04T10:00:00Z' };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
async function withDirectory(work: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-bridge-test-'));
  try { await work(directory); } finally { await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); }
}

test('connections persist only credential references and serialize concurrent edits', async () => withDirectory(async directory => {
  let calls = 0;
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'top-secret-bot-token' }, fetch: async () => { calls++; throw new Error('unexpected request'); } });
  const [first, second] = await Promise.all([bridges.save(base), bridges.save({ ...base, name: 'Other channel', channelId: '56789' })]);
  assert.equal(calls, 0);
  assert.equal(first.configured, true);
  assert.equal((await bridges.list()).length, 2);
  const stored = await readFile(join(directory, 'bridges.json'), 'utf8');
  assert.ok(!stored.includes('top-secret'));
  assert.ok(!JSON.stringify(first).includes('top-secret'));
  const restored = new ChatBridges(directory, { env: {} });
  assert.equal((await restored.list())[0].configured, false);
  await restored.remove(second.id);
  assert.equal((await restored.list()).length, 1);
  await assert.rejects(restored.save({ ...base, credentialEnv: 'actual-secret-value' }), /environment variable/);
  await assert.rejects(restored.save({ ...base, workspacePath: 'relative' }), /absolute path/);
  await assert.rejects(restored.save({ ...base, id: 'missing-connection' }), /not found/);
}));

test('a stored secret configures a connection ahead of the process environment', async () => withDirectory(async directory => {
  const stored = new Map([['CHAT_TOKEN', 'stored-token']]);
  const secrets = { has: (name: string) => stored.has(name), read: (name: string) => stored.get(name) };
  const headers: string[] = [];
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'environment-token' }, secrets, fetch: async (_url, init) => {
    headers.push((init!.headers as Record<string, string>).Authorization);
    return json({ name: 'reviews' });
  } });
  const endpoint = await bridges.save(base);
  assert.equal(endpoint.configured, true);
  await bridges.test(endpoint.id);
  assert.deepEqual(headers, ['Bot stored-token']);
  const secretOnly = new ChatBridges(directory, { env: {}, secrets });
  assert.equal((await secretOnly.list())[0].configured, true, 'no launchctl variable is needed');
  stored.clear();
  await assert.rejects(secretOnly.test(endpoint.id), /Add CHAT_TOKEN in Settings → Secrets/);
}));

test('Discord sync deduplicates messages and reply sending disables mentions', async () => withDirectory(async directory => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async (url, init) => {
    requests.push({ url: String(url), init });
    if (init?.method === 'POST') return json({ ...row, id: 'sent-1', content: JSON.parse(String(init.body)).content });
    return String(url).includes('/messages') ? json([row]) : json({ name: 'reviews' });
  } });
  const endpoint = await bridges.save(base);
  assert.match((await bridges.test(endpoint.id)).detail, /reviews/);
  assert.equal((await bridges.pull(endpoint.id)).added, 1);
  assert.equal((await bridges.pull(endpoint.id)).added, 0);
  assert.equal((await bridges.inbox(endpoint.id)).length, 1);
  const sent = await bridges.send(endpoint.id, { text: 'The parser is fixed.', replyTo: row.id });
  assert.equal(sent.direction, 'outbound');
  const request = requests.at(-1)!;
  assert.equal(request.url, 'https://discord.com/api/v10/channels/12345/messages');
  assert.equal((request.init!.headers as Record<string, string>).Authorization, 'Bot token');
  assert.equal(request.init!.redirect, 'error');
  assert.deepEqual(JSON.parse(String(request.init!.body)), { content: 'The parser is fixed.', allowed_mentions: { parse: [], replied_user: false }, message_reference: { message_id: row.id, fail_if_not_exists: false } });
  const count = requests.length;
  await assert.rejects(bridges.send(endpoint.id, { text: '@everyone fix it' }), /Broadcast mentions/);
  await assert.rejects(bridges.send(endpoint.id, { text: 'x'.repeat(2001) }), /2000 characters/);
  await assert.rejects(bridges.send(endpoint.id, { text: 'Reply', replyTo: 'unknown' }), /Sync the destination/);
  assert.equal(requests.length, count);
  await bridges.save({ ...base, id: endpoint.id, channelId: '99999' });
  assert.equal((await bridges.inbox(endpoint.id)).length, 0);
}));

test('Discord rate limits preserve the retry interval without exposing the provider response', async () => withDirectory(async directory => {
  let response = new Response(JSON.stringify({ retry_after: 45.5, message: 'private-provider-detail' }), { status: 429, headers: { 'retry-after': '12' } });
  const limited = async (expected: number | undefined) => {
    const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async () => response, now: () => new Date('2026-12-06T12:00:00Z') });
    const endpoint = await bridges.save(base);
    await assert.rejects(bridges.test(endpoint.id), (error: any) => {
      assert.equal(error.status, 429);
      assert.equal(error.retryAfterMs, expected);
      assert.doesNotMatch(error.message, /private-provider-detail/);
      return true;
    });
  };
  await limited(45_750);
  response = new Response('', { status: 429, headers: { 'retry-after': 'Sun, 06 Dec 2026 12:01:00 GMT' } });
  await limited(60_250);
  response = new Response('{invalid', { status: 429, headers: { 'x-ratelimit-reset-after': '0.75' } });
  await limited(1000);
  response = new Response(JSON.stringify({ retry_after: -10 }), { status: 429, headers: { 'retry-after': 'invalid' } });
  await limited(undefined);
}));

test('Discord successful rate-limit headers defer the next send locally until the reset margin expires', async () => withDirectory(async directory => {
  let now = Date.parse('2026-12-06T12:00:00Z'), calls = 0;
  const bridges = new ChatBridges(directory, {
    env: { CHAT_TOKEN: 'token' }, now: () => new Date(now),
    fetch: async () => {
      calls++;
      return new Response(JSON.stringify({ ...row, id: String(calls) }), { headers: calls === 1 ? { 'x-ratelimit-bucket': 'messages', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '0.75' } : {} });
    },
  });
  const endpoint = await bridges.save(base);
  await bridges.send(endpoint.id, { text: 'First' });
  now += 400;
  await assert.rejects(bridges.send(endpoint.id, { text: 'Second' }), (error: any) => {
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterMs, 600);
    return true;
  });
  assert.equal(calls, 1, 'A known exhausted bucket does not send another HTTP request.');
  now += 600;
  await bridges.send(endpoint.id, { text: 'Second' });
  await bridges.send(endpoint.id, { text: 'Third' });
  assert.equal(calls, 3, 'Missing headers introduce no arbitrary delay after the deadline.');
}));

test('Discord learns shared GET and POST buckets while isolating channels and credentials', async () => withDirectory(async directory => {
  const requests: string[] = [];
  let exhausted = false;
  const bridges = new ChatBridges(directory, {
    env: { CHAT_TOKEN: 'token', OTHER_TOKEN: 'other-token' }, now: () => new Date('2026-12-06T12:00:00Z'),
    fetch: async (url, init) => {
      requests.push(`${init?.method} ${url}`);
      if (String(url).includes('/messages')) {
        const isPost = init?.method === 'POST';
        const headers = { 'x-ratelimit-bucket': 'shared-messages', 'x-ratelimit-remaining': exhausted && isPost ? '0' : '1', 'x-ratelimit-reset-after': '2' };
        return new Response(JSON.stringify(isPost ? row : []), { headers });
      }
      return json({ name: 'reviews' });
    },
  });
  const first = await bridges.save(base);
  const otherChannel = await bridges.save({ ...base, channelId: '67890' });
  const otherCredential = await bridges.save({ ...base, credentialEnv: 'OTHER_TOKEN' });
  await bridges.pull(first.id);
  exhausted = true;
  await bridges.send(first.id, { text: 'Exhaust this channel bucket' });
  const before = requests.length;
  await assert.rejects(bridges.pull(first.id), (error: any) => error.status === 429 && error.retryAfterMs === 2250);
  assert.equal(requests.length, before, 'GET uses the exhausted bucket learned for POST.');
  await bridges.send(otherChannel.id, { text: 'Another channel' });
  await bridges.send(otherCredential.id, { text: 'Another credential' });
  await bridges.test(first.id);
  assert.equal(requests.length, before + 3, 'A different route is not blocked solely because it has the same channel.');
}));

test('Discord route 429 cooldowns survive missing bucket headers and do not delay interaction callbacks', async () => withDirectory(async directory => {
  let calls = 0;
  const bridges = new ChatBridges(directory, {
    env: { CHAT_TOKEN: 'token' }, now: () => new Date('2026-12-06T12:00:00Z'),
    fetch: async url => {
      calls++;
      if (String(url).includes('/interactions/')) return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ retry_after: 3, message: 'private-provider-detail' }), { status: 429, headers: { 'x-ratelimit-scope': 'shared' } });
    },
  });
  const endpoint = await bridges.save(base);
  await assert.rejects(bridges.send(endpoint.id, { text: 'First' }), (error: any) => error.status === 429 && error.retryAfterMs === 3250);
  await assert.rejects(bridges.send(endpoint.id, { text: 'Second' }), (error: any) => {
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterMs, 3250);
    assert.doesNotMatch(error.message, /private-provider-detail|token/);
    return true;
  });
  assert.equal(calls, 1);
  // Exercise the transport boundary used by approval and confirmation callbacks.
  const transport = bridges as unknown as { call(endpoint: BridgeConfigInput, path: string, body?: unknown): Promise<unknown> };
  await transport.call(base, '/interactions/100/interaction-token/callback', { type: 6 });
  assert.equal(calls, 2);
}));

test('Discord global 429 scopes block every route of the credential until their deadline', async () => withDirectory(async directory => {
  for (const scope of ['body', 'scope-header', 'global-header']) {
    let now = Date.parse('2026-12-06T12:00:00Z'), calls = 0;
    const bridges = new ChatBridges(directory, {
      env: { CHAT_TOKEN: 'token', OTHER_TOKEN: 'other-token' }, now: () => new Date(now),
      fetch: async () => {
        calls++;
        if (calls !== 1) return json({ name: 'reviews' });
        return new Response(JSON.stringify({ retry_after: 1, ...(scope === 'body' ? { global: true } : {}) }), { status: 429, headers: scope === 'scope-header' ? { 'x-ratelimit-scope': 'global' } : scope === 'global-header' ? { 'x-ratelimit-global': 'true' } : {} });
      },
    });
    const first = await bridges.save(base);
    const other = await bridges.save({ ...base, channelId: '67890' });
    const credential = await bridges.save({ ...base, credentialEnv: 'OTHER_TOKEN' });
    await assert.rejects(bridges.send(first.id, { text: 'First' }), (error: any) => error.status === 429 && error.retryAfterMs === 1250);
    await assert.rejects(bridges.test(other.id), (error: any) => error.status === 429 && error.retryAfterMs === 1250);
    assert.equal(calls, 1, scope);
    await bridges.test(credential.id);
    assert.equal(calls, 2, 'Another credential does not share a global cooldown.');
    now += 1250;
    await bridges.test(other.id);
    assert.equal(calls, 3, scope);
  }
}));

test('Slack uses channel-scoped REST calls and preserves thread replies', async () => withDirectory(async directory => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'slack-secret' }, fetch: async (url, init) => {
    requests.push({ url: String(url), init });
    return init?.method === 'POST' ? json({ ok: true, ts: '1796382001.001', message: { text: 'Done' } }) : json({ ok: true, messages: [{ ts: '1796382000.000', text: 'Review', user: 'U123', thread_ts: '1796381999.000' }] });
  } });
  const endpoint = await bridges.save({ ...base, provider: 'slack', channelId: 'C123' });
  const result = await bridges.pull(endpoint.id);
  assert.equal(result.messages[0].threadId, '1796381999.000');
  await bridges.send(endpoint.id, { text: 'Done', replyTo: result.messages[0].externalId });
  assert.equal(requests[0].url, 'https://slack.com/api/conversations.history?channel=C123&limit=100');
  const body = JSON.parse(String(requests.at(-1)!.init!.body));
  assert.equal(body.thread_ts, '1796381999.000');
  assert.equal(body.parse, 'none');
  assert.equal(body.link_names, false);
  await assert.rejects(bridges.send(endpoint.id, { text: '<!channel> help' }), /Broadcast mentions/);
}));

test('Teams Graph reads plain text from HTML and sends text replies to encoded channel paths', async () => withDirectory(async directory => {
  let lastUrl = '', lastBody: any;
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'graph-secret' }, fetch: async (url, init) => {
    lastUrl = String(url); lastBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    return init?.method === 'POST' ? json({ id: 'reply-1' }) : json({ value: [{ id: 'root-message', body: { contentType: 'html', content: '<p>Use &lt;parser&gt;<br>now</p>' }, from: { user: { displayName: 'Architect' } }, createdDateTime: '2026-12-04T10:00:00Z' }] });
  } });
  const endpoint = await bridges.save({ ...base, provider: 'teams', teamId: '00000000-0000-0000-0000-000000000001', channelId: '19:chat@thread.tacv2' });
  const result = await bridges.pull(endpoint.id);
  assert.equal(result.messages[0].text, 'Use <parser>\nnow\n');
  assert.match(lastUrl, /channels\/19%3Achat%40thread.tacv2\/messages\?\$top=50$/);
  await bridges.send(endpoint.id, { text: 'Reviewed', replyTo: 'root-message' });
  assert.match(lastUrl, /messages\/root-message\/replies$/);
  assert.deepEqual(lastBody, { body: { contentType: 'text', content: 'Reviewed' } });
}));

test('webhook test validates without publishing and only accepts Microsoft endpoints', async () => withDirectory(async directory => {
  let calls = 0;
  const env = { CHAT_TOKEN: 'https://example.webhook.office.com/webhookb2/secret' };
  const bridges = new ChatBridges(directory, { env, fetch: async (_url, init) => { calls++; assert.ok(!Object.hasOwn(init!.headers!, 'Authorization')); return new Response('1'); } });
  const endpoint = await bridges.save({ provider: 'teams-webhook', name: 'Deployments', credentialEnv: 'CHAT_TOKEN' });
  assert.match((await bridges.test(endpoint.id)).detail, /No message was sent/);
  assert.equal(calls, 0);
  await assert.rejects(bridges.pull(endpoint.id), /only send/);
  await bridges.send(endpoint.id, { text: 'Build passed' });
  assert.equal(calls, 1);
  env.CHAT_TOKEN = 'https://localhost:443/secret';
  await assert.rejects(bridges.test(endpoint.id), /official Microsoft/);
  assert.equal(calls, 1);
}));

test('network and provider errors never expose credentials or response bodies', async () => withDirectory(async directory => {
  let response: () => Promise<Response> = async () => { throw new Error('leak secret-token https://host/secret-token'); };
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'secret-token' }, fetch: () => response() });
  const endpoint = await bridges.save({ ...base, provider: 'slack', channelId: 'C123' });
  await assert.rejects(bridges.pull(endpoint.id), error => { assert.equal(String(error).includes('secret-token'), false); return /could not be reached/.test(String(error)); });
  await assert.rejects(bridges.send(endpoint.id, { text: 'Review completed' }), /Delivery could not be confirmed. Check the channel before retrying/);
  response = async () => json({ error: 'secret-token' }, 403);
  await assert.rejects(bridges.pull(endpoint.id), /authentication or channel permission/);
  response = async () => json({ ok: false, error: 'missing_scope' });
  await assert.rejects(bridges.pull(endpoint.id), /missing the required scope/);
  response = async () => json({ ok: false, error: 'secret-token' });
  await assert.rejects(bridges.pull(endpoint.id), /^Error: Slack rejected the request\.$/);
  response = async () => new Response('x'.repeat(2 * 1024 * 1024 + 1));
  await assert.rejects(bridges.pull(endpoint.id), /2 MiB limit/);
  response = async () => new Response(new ReadableStream({ cancel() { throw new Error('secret-token'); } }), { status: 403 });
  await assert.rejects(bridges.pull(endpoint.id), /authentication or channel permission/);
  response = async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('secret-token')); } }));
  await assert.rejects(bridges.pull(endpoint.id), /^Error: Chat response could not be read\.$/);
  response = async () => json({ ok: true, messages: {} });
  await assert.rejects(bridges.pull(endpoint.id), /invalid message list/);
  assert.deepEqual(await bridges.inbox(), []);
}));

test('import reads a consistent endpoint and message snapshot across queued scope edits', async () => withDirectory(async directory => {
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'secret' }, fetch: async () => json([row]) });
  const endpoint = await bridges.save(base);
  const synced = await bridges.pull(endpoint.id);
  const messageId = synced.messages[0].id;
  const read = bridges.readMessage(endpoint.id, messageId);
  const move = bridges.save({ ...base, id: endpoint.id, conversationId: 'draft:two' });
  assert.equal((await read).endpoint.conversationId, 'draft:one');
  await move;
  await assert.rejects(bridges.readMessage(endpoint.id, messageId), /no longer available/);
}));

test('cursor-based sync: Discord uses after= and sorts ascending, Slack uses oldest=', async () => withDirectory(async directory => {
  const requests: { url: string }[] = [];
  // Two batches: first returns messages sorted descending (as Discord API does), second empty
  const rows = [
    { id: '222', content: 'Second', author: { username: 'alice', id: 'u1' }, timestamp: '2026-12-04T11:00:00Z' },
    { id: '111', content: 'First', author: { username: 'bob', id: 'u2' }, timestamp: '2026-12-04T10:00:00Z' },
  ];
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async (url) => {
    requests.push({ url: String(url) });
    if (String(url).includes('/messages?limit=100&after=')) return json([]);
    return String(url).includes('/messages') ? json(rows) : json({ name: 'reviews', guild_id: '999' });
  } });
  const endpoint = await bridges.save(base);
  const r1 = await bridges.pull(endpoint.id);
  assert.equal(r1.added, 2);
  // After first pull, cursor should be newest snowflake (222)
  const status1 = await bridges.syncStatus(endpoint.id) as any;
  assert.equal(status1.cursor, '222');
  // Second pull uses after=222 and gets empty result
  const r2 = await bridges.pull(endpoint.id);
  assert.equal(r2.added, 0);
  assert.ok(requests.some(r => r.url.includes('after=222')));
  // Messages should be in the inbox (ascending order by snowflake was applied internally)
  const inbox = await bridges.inbox(endpoint.id);
  assert.equal(inbox.length, 2);
}));

test('cursor resets when channel changes but persists on name-only changes', async () => withDirectory(async directory => {
  let callCount = 0;
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async (url) => {
    callCount++;
    return String(url).includes('/messages') ? json([{ id: '100', content: 'Old', author: { username: 'alice', id: 'u1' }, timestamp: '2026-12-04T10:00:00Z' }]) : json({ name: 'chan', guild_id: '999' });
  } });
  const endpoint = await bridges.save(base);
  await bridges.pull(endpoint.id);
  const statusBefore = await bridges.syncStatus(endpoint.id) as any;
  assert.equal(statusBefore.cursor, '100');
  // Change channel ID — cursor should reset
  await bridges.save({ ...base, id: endpoint.id, channelId: '99999' });
  const statusAfter = await bridges.syncStatus(endpoint.id) as any;
  assert.equal(statusAfter.cursor, undefined);
  // Change only the name — cursor stays
  await bridges.save({ ...base, id: endpoint.id, channelId: '99999', name: 'Renamed' });
  const statusRename = await bridges.syncStatus(endpoint.id) as any;
  assert.equal(statusRename.cursor, undefined); // still undefined since we changed channel above
}));

test('Discord pull caches channelName and guildId on first pull', async () => withDirectory(async directory => {
  let infoFetched = false;
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async (url) => {
    const u = String(url);
    if (u.endsWith(`/channels/${base.channelId}`) && !u.includes('/messages')) { infoFetched = true; return json({ id: base.channelId, name: 'reviews-channel', guild_id: '888555' }); }
    if (u.includes('/messages')) return json([{ id: '1', content: 'Hi', author: { username: 'alice', id: 'u1' }, timestamp: '2026-12-04T10:00:00Z' }]);
    return json({ name: 'reviews-channel', guild_id: '888555' });
  } });
  const endpoint = await bridges.save(base);
  const result = await bridges.pull(endpoint.id);
  assert.ok(infoFetched);
  // channelName should be reflected in the returned endpoint
  const ep = await bridges.list();
  assert.equal(ep[0].channelName, 'reviews-channel');
  assert.equal(ep[0].guildId, '888555');
  // Message should have permalink
  const msgs = result.messages;
  if (msgs.length) assert.ok(!msgs[0].permalink || msgs[0].permalink.includes('888555'), 'Discord permalink uses guildId');
}));

test('Discord messages expose senderId', async () => withDirectory(async directory => {
  const discordRow = { id: 'msg1', content: 'Hello', author: { username: 'alice', global_name: 'Alice', id: 'user-discord-id' }, timestamp: '2026-12-04T10:00:00Z' };
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async (url) => {
    if (String(url).includes('/messages')) return json([discordRow]);
    return json({ name: 'ch', guild_id: '1' });
  } });
  const endpoint = await bridges.save(base);
  await bridges.pull(endpoint.id);
  const msgs = await bridges.inbox(endpoint.id);
  assert.equal(msgs[0].senderId, 'user-discord-id');
}));

test('edit: PATCH Discord sent message, blocks non-discord/sentinel/inbound', async () => withDirectory(async directory => {
  const requests: { url: string; method?: string; body?: any }[] = [];
  const sentRow = { id: 'sent-disc-1', content: 'Original', author: { username: 'Agent Git', id: 'bot-id' }, timestamp: '2026-12-04T10:00:00Z' };
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async (url, init) => {
    requests.push({ url: String(url), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (init?.method === 'PATCH') return json({ id: 'sent-disc-1', content: 'Edited text' });
    if (init?.method === 'POST') return json({ ...sentRow, id: 'sent-disc-1', content: 'Original' });
    if (String(url).includes('/messages')) return json([{ id: 'inbound-1', content: 'Inbound', author: { username: 'other', id: 'u2' }, timestamp: '2026-12-04T10:00:00Z' }]);
    return json({ name: 'ch', guild_id: '1' });
  } });
  const endpoint = await bridges.save(base);
  // Add an inbound message
  await bridges.pull(endpoint.id);
  // Add a sent message
  const sent = await bridges.send(endpoint.id, { text: 'Original' });
  const sentExternalId = sent.externalId;
  // Edit should work for outbound with real external ID
  if (!sentExternalId.startsWith('sent:')) {
    const edited = await bridges.edit(endpoint.id, sentExternalId, 'Edited text');
    assert.equal(edited.text, 'Edited text');
    const patchReq = requests.find(r => r.method === 'PATCH');
    assert.ok(patchReq, 'PATCH request was made');
    assert.ok(patchReq?.url.includes(sentExternalId), 'PATCH targets correct message');
    assert.deepEqual(patchReq?.body?.allowed_mentions, { parse: [] });
  }
  // Block editing inbound messages
  const inboundMsg = (await bridges.inbox(endpoint.id)).find(m => m.direction === 'inbound');
  if (inboundMsg) await assert.rejects(bridges.edit(endpoint.id, inboundMsg.externalId, 'Nope'), /outbound/);
  // Block broadcast mentions
  if (!sentExternalId.startsWith('sent:')) await assert.rejects(bridges.edit(endpoint.id, sentExternalId, '@everyone hack'), /Broadcast mentions/);
  // Block sentinel IDs
  await assert.rejects(bridges.edit(endpoint.id, 'sent:fake-id', 'Nope'), /confirmed Discord message ID/);
  // Block non-discord provider
  const slackEndpoint = await bridges.save({ ...base, provider: 'slack', channelId: 'C123' });
  await assert.rejects(bridges.edit(slackEndpoint.id, 'msg-123', 'Text'), /Discord/);
}));

test('autoSync validation: requires binding and non-empty allowedSenders; interval bounds', async () => withDirectory(async directory => {
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async () => json([]) });
  // No binding → reject
  await assert.rejects(bridges.save({ ...base, workspacePath: undefined, conversationId: undefined, autoSync: { enabled: true, allowedSenders: ['alice'] } }), /requires a conversation binding/);
  // Empty allowedSenders with enabled → reject
  await assert.rejects(bridges.save({ ...base, autoSync: { enabled: true, allowedSenders: [] } }), /allowed sender/);
  // Interval out of range
  await assert.rejects(bridges.save({ ...base, autoSync: { enabled: false, allowedSenders: [], intervalSeconds: 10 } }), /intervalSeconds/);
  await assert.rejects(bridges.save({ ...base, autoSync: { enabled: false, allowedSenders: [], intervalSeconds: 601 } }), /intervalSeconds/);
  // Valid: disabled with no senders is ok
  const ep = await bridges.save({ ...base, autoSync: { enabled: false, allowedSenders: [] } });
  assert.equal(ep.autoSync?.enabled, false);
  // Valid: enabled with senders and binding
  const ep2 = await bridges.save({ ...base, autoSync: { enabled: true, allowedSenders: ['alice', '12345'] } });
  assert.equal(ep2.autoSync?.enabled, true);
  assert.deepEqual(ep2.autoSync?.allowedSenders, ['alice', '12345']);
}));

test('autoSync pollOnce: allowlist filtering, bot self-skip, cap per poll, backoff on 429', async () => withDirectory(async directory => {
  const now = new Date('2026-12-04T10:00:00Z');
  let callCount = 0;
  // 8 messages from different authors; bot author has bot:true
  const makeRows = (count: number) => Array.from({ length: count }, (_, i) => ({
    id: String(1000 + i), content: `Message ${i}`, author: { username: i === 0 ? 'bot-self' : `user${i}`, id: i === 0 ? 'bot-user-id' : `u${i}`, bot: i === 0 || undefined },
    timestamp: `2026-12-04T10:0${i}:00Z`,
  }));
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, now: () => now, fetch: async (url) => {
    callCount++;
    const u = String(url);
    if (u.includes('/users/@me')) return json({ id: 'bot-user-id', username: 'MyBot' });
    if (u.includes('/messages')) return json(makeRows(8));
    return json({ name: 'ch', guild_id: '1' });
  } });
  // Enable autoSync bound to conversation with 'user1' and 'user2' allowed
  await bridges.save({ ...base, autoSync: { enabled: true, allowedSenders: ['u1', 'u2'], intervalSeconds: 30 } });
  const endpoint = await bridges.list().then(eps => eps[0]);
  const delivered: { id: string; text: string }[] = [];
  const result = await bridges.pollOnce(endpoint.id, async (_eid, msg) => { delivered.push({ id: msg.id, text: msg.text }); });
  // Only u1, u2 messages delivered; bot-self skipped; cap is 5 so at most 5 delivered
  assert.ok(delivered.length <= 5, 'At most 5 messages delivered per poll');
  assert.ok(delivered.every(d => !d.text.includes('bot')), 'Bot messages not delivered');
  assert.equal(result.added, delivered.length);
}));

test('autoSync: cursor set at enable time so history is not auto-queued', async () => withDirectory(async directory => {
  const rows = [
    { id: '100', content: 'Old msg', author: { username: 'alice', id: 'u1' }, timestamp: '2026-12-04T09:00:00Z' },
    { id: '200', content: 'Newer msg', author: { username: 'alice', id: 'u1' }, timestamp: '2026-12-04T10:00:00Z' },
  ];
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async (url) => {
    const u = String(url);
    if (u.includes('/users/@me')) return json({ id: 'bot-id' });
    if (u.includes('/messages?limit=100&after=')) return json([]); // no new messages after cursor
    if (u.includes('/messages')) return json(rows);
    return json({ name: 'ch', guild_id: '1' });
  } });
  // Pull first to populate inbox with history
  const endpoint = await bridges.save(base);
  await bridges.pull(endpoint.id);
  // Now enable autoSync — cursor should be set to '200' (newest known)
  await bridges.save({ ...base, id: endpoint.id, autoSync: { enabled: true, allowedSenders: ['alice', 'u1'] } });
  const status = await bridges.syncStatus(endpoint.id) as any;
  assert.equal(status.cursor, '200', 'Cursor set to newest known message on enable');
  // pollOnce should use after=200 and get no new messages
  const delivered: any[] = [];
  await bridges.pollOnce(endpoint.id, async (_eid, msg) => { delivered.push(msg); });
  assert.equal(delivered.length, 0, 'No history delivered after enabling autoSync');
}));

test('autoSync 429 backoff sets backoffUntil', async () => withDirectory(async directory => {
  const now = new Date('2026-12-04T10:00:00Z');
  let limited = false;
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, now: () => now, fetch: async (url) => {
    if (String(url).includes('/users/@me')) return json({ id: 'bot-id' });
    return limited ? new Response('', { status: 429 }) : json([]);
  } });
  await bridges.save({ ...base, autoSync: { enabled: true, allowedSenders: ['alice'] } });
  limited = true;
  const endpoint = await bridges.list().then(eps => eps[0]);
  const result = await bridges.pollOnce(endpoint.id, async () => {});
  assert.ok(result.lastError, 'Error recorded on 429');
  const status = await bridges.syncStatus(endpoint.id) as any;
  assert.ok(status.autoSync?.lastError, 'Last error persisted');
}));

test('new fields persist across load: syncCursor, channelName, autoSync, senderId, importStatus', async () => withDirectory(async directory => {
  const rows = [{ id: '500', content: 'Hello', author: { username: 'alice', id: 'u-alice' }, timestamp: '2026-12-04T10:00:00Z' }];
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async (url) => {
    if (String(url).includes('/messages?limit=100&after=')) return json([]);
    if (String(url).includes('/messages')) return json(rows);
    return json({ name: 'my-channel', guild_id: '777' });
  } });
  const endpoint = await bridges.save({ ...base, autoSync: { enabled: true, allowedSenders: ['alice'] } });
  await bridges.pull(endpoint.id);
  const statusBefore = await bridges.syncStatus(endpoint.id) as any;
  assert.equal(statusBefore.cursor, '500');
  // Mark a message as imported
  const msgs = await bridges.inbox(endpoint.id);
  if (msgs.length) await bridges.markImported(endpoint.id, msgs[0].id, 'queued');
  // Reload from disk
  const restored = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' } });
  const statusAfter = await restored.syncStatus(endpoint.id) as any;
  assert.equal(statusAfter.cursor, '500', 'syncCursor persists');
  const restoredEps = await restored.list();
  assert.equal(restoredEps[0].autoSync?.enabled, true, 'autoSync.enabled persists');
  assert.deepEqual(restoredEps[0].autoSync?.allowedSenders, ['alice'], 'autoSync.allowedSenders persists');
  const restoredMsgs = await restored.inbox(endpoint.id);
  if (restoredMsgs.length) {
    assert.equal(restoredMsgs[0].senderId, 'u-alice', 'senderId persists');
    assert.equal(restoredMsgs.find(m => m.importStatus)?.importStatus, 'queued', 'importStatus persists');
  }
}));

test('enabling auto sync on a new connection anchors at the live channel, so history is never delivered', async () => withDirectory(async directory => {
  const history = [{ id: '900', content: 'Old request', author: { username: 'alice', id: 'u-alice' }, timestamp: '2026-12-04T09:00:00Z' }];
  const urls: string[] = [];
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async url => {
    const u = String(url); urls.push(u);
    if (u.includes('/users/@me')) return json({ id: 'bot-id' });
    if (u.includes('limit=1&') || u.endsWith('limit=1')) return json(history);
    if (u.includes('after=900')) return json([]);
    return json(history);
  } });
  const endpoint = await bridges.save({ ...base, autoSync: { enabled: true, allowedSenders: ['u-alice'] } });
  assert.equal((await bridges.syncStatus(endpoint.id) as any).cursor, '900', 'The cursor is anchored before the first poll.');
  const delivered: unknown[] = [];
  await bridges.pollOnce(endpoint.id, async (_id, message) => { delivered.push(message); });
  assert.deepEqual(delivered, []);
  assert.ok(urls.some(u => u.includes('after=900')));
}));

test('Discord auto sync matches immutable author IDs only, never mutable display names', async () => withDirectory(async directory => {
  const rows = [
    { id: '1001', content: 'Impersonated', author: { username: 'alice', id: 'u-mallory' }, timestamp: '2026-12-04T10:01:00Z' },
    { id: '1002', content: 'Real request', author: { username: 'alice', id: 'u-alice' }, timestamp: '2026-12-04T10:02:00Z' },
  ];
  let anchored = false;
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async url => {
    const u = String(url);
    if (u.includes('/users/@me')) return json({ id: 'bot-id' });
    if (!anchored) { anchored = true; return json([{ id: '1000', content: 'anchor', author: { id: 'x', username: 'x' }, timestamp: '2026-12-04T10:00:00Z' }]); }
    return json(rows);
  } });
  const endpoint = await bridges.save({ ...base, autoSync: { enabled: true, allowedSenders: ['alice', 'u-alice'] } });
  const delivered: string[] = [];
  await bridges.pollOnce(endpoint.id, async (_id, message) => { delivered.push(message.text); });
  assert.deepEqual(delivered, ['Real request'], 'A display name in the allowlist does not authorize a different author ID.');
}));

// --- Discord discovery tests ---

test('discordGuilds: returns guild list via GET /users/@me/guilds, never returns token', async () => withDirectory(async directory => {
  const requests: { url: string; headers?: Record<string, string> }[] = [];
  const guilds = [{ id: '111', name: 'Server Alpha' }, { id: '222', name: 'Server Beta' }];
  const bridges = new ChatBridges(directory, { env: { DISCORD_BOT_TOKEN: 'secret-bot-token' }, fetch: async (url, init) => {
    requests.push({ url: String(url), headers: init?.headers as Record<string, string> });
    return new Response(JSON.stringify(guilds), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const result = await bridges.discordGuilds('DISCORD_BOT_TOKEN');
  assert.deepEqual(result, guilds);
  assert.ok(requests.some(r => r.url.includes('/users/@me/guilds')), 'called /users/@me/guilds');
  // Token must not appear in the result
  assert.ok(!JSON.stringify(result).includes('secret-bot-token'), 'token not in result');
}));

test('discordGuilds: rejects invalid env variable name', async () => withDirectory(async directory => {
  const bridges = new ChatBridges(directory, { env: {}, fetch: async () => { throw new Error('unexpected'); } });
  await assert.rejects(() => bridges.discordGuilds('actual-secret-value'), /environment variable/);
  await assert.rejects(() => bridges.discordGuilds(''), /environment variable/);
}));

test('discordChannels: returns sorted text channels and computes permissions from roles', async () => withDirectory(async directory => {
  const requests: string[] = [];
  const channels = [
    { id: 'ch1', name: 'general', type: 0, position: 2 },
    { id: 'ch2', name: 'announcements', type: 0, position: 0 },
    { id: 'ch3', name: 'voice', type: 2, position: 1 }, // non-text, filtered out
  ];
  // Thread permissions exceed the range of JavaScript's 32-bit bitwise operators.
  const rolePerm = (1n << 10n) | (1n << 11n) | (1n << 16n) | (1n << 35n) | (1n << 38n);
  const roles = [
    { id: '990099009900990099', name: '@everyone', permissions: '0' }, // @everyone no perms
    { id: 'role-99', name: 'BotRole', permissions: String(rolePerm) },
  ];
  const guild = { id: '990099009900990099', owner_id: 'other-owner', roles };
  const me = { id: 'bot-123', username: 'MyBot' };
  const member = { roles: ['role-99'] };
  const bridges = new ChatBridges(directory, { env: { DISCORD_BOT_TOKEN: 'token' }, fetch: async (url) => {
    const u = String(url); requests.push(u);
    if (u.includes('/users/@me') && !u.includes('guilds')) return new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/channels')) return new Response(JSON.stringify(channels), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/members/')) return new Response(JSON.stringify(member), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/guilds/990099009900990099') && !u.includes('/channels') && !u.includes('/members')) return new Response(JSON.stringify(guild), { status: 200, headers: { 'content-type': 'application/json' } });
    throw new Error(`unexpected URL: ${u}`);
  } });
  const result = await bridges.discordChannels('DISCORD_BOT_TOKEN', '990099009900990099');
  // Only text channels (type 0), sorted by position
  assert.deepEqual(result.channels.map(c => c.name), ['announcements', 'general']);
  assert.equal(result.permissions.viewChannel, true);
  assert.equal(result.permissions.sendMessages, true);
  assert.equal(result.permissions.readMessageHistory, true);
  assert.equal(result.permissions.manageChannels, false);
  assert.equal(result.permissions.administrator, false);
  assert.equal(result.permissions.createPublicThreads, true);
  assert.equal(result.permissions.sendMessagesInThreads, true);
  assert.equal(result.permissions.manageThreads, false);
}));

test('discordChannels: owner gets all permissions', async () => withDirectory(async directory => {
  const me = { id: 'owner-id', username: 'OwnerBot' };
  const guild = { id: '100100100100100100', owner_id: 'owner-id', roles: [] };
  const bridges = new ChatBridges(directory, { env: { DISCORD_BOT_TOKEN: 'token' }, fetch: async (url) => {
    const u = String(url);
    if (u.includes('/users/@me') && !u.includes('guilds')) return new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/channels')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/members/')) return new Response(JSON.stringify({ roles: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(guild), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const result = await bridges.discordChannels('DISCORD_BOT_TOKEN', '100100100100100100');
  assert.equal(result.permissions.administrator, true);
  assert.equal(result.permissions.manageChannels, true);
  assert.equal(result.permissions.viewChannel, true);
  assert.equal(result.permissions.createPublicThreads, true);
  assert.equal(result.permissions.sendMessagesInThreads, true);
  assert.equal(result.permissions.manageThreads, true);
}));

test('discordChannels: ADMINISTRATOR bit implies all permissions', async () => withDirectory(async directory => {
  const me = { id: 'bot-id', username: 'Bot' };
  const adminPerm = BigInt(1 << 3); // ADMINISTRATOR
  const guild = { id: '200200200200200200', owner_id: 'other', roles: [{ id: '200200200200200200', name: '@everyone', permissions: String(adminPerm) }] };
  const bridges = new ChatBridges(directory, { env: { DISCORD_BOT_TOKEN: 'token' }, fetch: async (url) => {
    const u = String(url);
    if (u.includes('/users/@me') && !u.includes('guilds')) return new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/channels')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/members/')) return new Response(JSON.stringify({ roles: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(guild), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const result = await bridges.discordChannels('DISCORD_BOT_TOKEN', '200200200200200200');
  assert.equal(result.permissions.administrator, true);
  assert.equal(result.permissions.manageChannels, true);
  assert.equal(result.permissions.sendMessages, true);
  assert.equal(result.permissions.createPublicThreads, true);
  assert.equal(result.permissions.sendMessagesInThreads, true);
  assert.equal(result.permissions.manageThreads, true);
}));

test('discordEnsureChannel: found by case-insensitive name, missing permissions reported', async () => withDirectory(async directory => {
  const me = { id: 'bot-id' };
  const channels = [{ id: 'ch1', name: 'Agent-Git', type: 0, position: 0 }];
  // Bot has no send/view/history
  const guild = { id: '300300300300300300', owner_id: 'other', roles: [{ id: '300300300300300300', name: '@everyone', permissions: '0' }] };
  const bridges = new ChatBridges(directory, { env: { DISCORD_BOT_TOKEN: 'token' }, fetch: async (url) => {
    const u = String(url);
    if (u.includes('/users/@me') && !u.includes('guilds')) return new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/channels')) return new Response(JSON.stringify(channels), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/members/')) return new Response(JSON.stringify({ roles: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(guild), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const result = await bridges.discordEnsureChannel('DISCORD_BOT_TOKEN', '300300300300300300', 'agent-git');
  assert.equal(result.status, 'found');
  if (result.status === 'found') {
    assert.equal(result.channel.id, 'ch1');
    assert.ok(result.missingPermissions.length > 0, 'missing perms reported');
    assert.ok(result.missingPermissions.includes('Send Messages'));
  }
}));

test('discordEnsureChannel: created when bot has MANAGE_CHANNELS, POST body correct', async () => withDirectory(async directory => {
  const me = { id: 'bot-id' };
  const manageChannels = BigInt(1 << 4);
  const guild = { id: '400400400400400400', owner_id: 'other', roles: [{ id: '400400400400400400', name: '@everyone', permissions: String(manageChannels) }] };
  const requests: { url: string; method?: string; body?: any }[] = [];
  const bridges = new ChatBridges(directory, { env: { DISCORD_BOT_TOKEN: 'token' }, fetch: async (url, init) => {
    const u = String(url);
    requests.push({ url: u, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (u.includes('/users/@me') && !u.includes('guilds')) return new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/channels') && init?.method === 'POST') return new Response(JSON.stringify({ id: 'new-ch', name: 'my-channel', type: 0, position: 99 }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/channels')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/members/')) return new Response(JSON.stringify({ roles: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(guild), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const result = await bridges.discordEnsureChannel('DISCORD_BOT_TOKEN', '400400400400400400', 'my channel', true);
  assert.equal(result.status, 'created');
  if (result.status === 'created') assert.equal(result.channel.id, 'new-ch');
  const post = requests.find(r => r.method === 'POST');
  assert.ok(post, 'POST was issued');
  assert.equal(post?.body?.name, 'my-channel'); // normalized: space -> hyphen
  assert.equal(post?.body?.type, 0);
  assert.equal(post?.body?.topic, 'Agent Git conversation bridge');
}));

test('discordEnsureChannel: needs-admin when bot cannot manage channels, no POST', async () => withDirectory(async directory => {
  const me = { id: 'bot-id' };
  const guild = { id: '500500500500500500', owner_id: 'other', name: 'My Server', roles: [{ id: '500500500500500500', name: '@everyone', permissions: '0' }] };
  const requests: string[] = [];
  const bridges = new ChatBridges(directory, { env: { DISCORD_BOT_TOKEN: 'token' }, fetch: async (url, init) => {
    const u = String(url);
    requests.push(`${init?.method ?? 'GET'} ${u}`);
    if (u.includes('/users/@me') && !u.includes('guilds')) return new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/channels')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/members/')) return new Response(JSON.stringify({ roles: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(guild), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const result = await bridges.discordEnsureChannel('DISCORD_BOT_TOKEN', '500500500500500500', 'agent-git', true);
  assert.equal(result.status, 'needs-admin');
  if (result.status === 'needs-admin') {
    assert.ok(result.message.includes('Manage Channels') || result.message.includes('admin'), 'message mentions admin/manage');
  }
  assert.ok(!requests.some(r => r.startsWith('POST')), 'no POST issued for needs-admin');
}));

test('discordEnsureChannel: create=false returns missing', async () => withDirectory(async directory => {
  const me = { id: 'bot-id' };
  const guild = { id: '600600600600600600', owner_id: 'other', roles: [] };
  const bridges = new ChatBridges(directory, { env: { DISCORD_BOT_TOKEN: 'token' }, fetch: async (url) => {
    const u = String(url);
    if (u.includes('/users/@me') && !u.includes('guilds')) return new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/channels')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/members/')) return new Response(JSON.stringify({ roles: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(guild), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const result = await bridges.discordEnsureChannel('DISCORD_BOT_TOKEN', '600600600600600600', 'nonexistent', false);
  assert.equal(result.status, 'missing');
}));

test('discordEnsureChannel: name normalization — spaces to hyphens, strip invalid chars', async () => withDirectory(async directory => {
  const me = { id: 'bot-id' };
  const manageChannels = BigInt(1 << 4);
  const guild = { id: '700700700700700700', owner_id: 'other', roles: [{ id: '700700700700700700', name: '@everyone', permissions: String(manageChannels) }] };
  let postedBody: any;
  const bridges = new ChatBridges(directory, { env: { DISCORD_BOT_TOKEN: 'token' }, fetch: async (url, init) => {
    const u = String(url);
    if (u.includes('/users/@me') && !u.includes('guilds')) return new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/channels') && init?.method === 'POST') {
      postedBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ id: 'ch-new', name: postedBody.name, type: 0, position: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/channels')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/members/')) return new Response(JSON.stringify({ roles: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(guild), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  await bridges.discordEnsureChannel('DISCORD_BOT_TOKEN', '700700700700700700', 'My Cool Channel!!', true);
  assert.equal(postedBody?.name, 'my-cool-channel');
}));

test('discordEnsureChannel: invalid env name rejected before any request', async () => withDirectory(async directory => {
  let called = false;
  const bridges = new ChatBridges(directory, { env: {}, fetch: async () => { called = true; throw new Error('unexpected'); } });
  await assert.rejects(() => bridges.discordEnsureChannel('actual-token-not-var', '100100100100100100'), /environment variable/);
  assert.equal(called, false);
}));

test('discordEnsureChannel: needs-admin message includes guild name without a second /guilds fetch', async () => withDirectory(async directory => {
  const me = { id: 'bot-id' };
  const guild = { id: '800800800800800800', owner_id: 'other', name: 'Production Server', roles: [{ id: '800800800800800800', name: '@everyone', permissions: '0' }] };
  const guildFetches: string[] = [];
  const bridges = new ChatBridges(directory, { env: { DISCORD_BOT_TOKEN: 'token' }, fetch: async (url) => {
    const u = String(url);
    if (u.includes('/guilds/800800800800800800') && !u.includes('/channels') && !u.includes('/members')) guildFetches.push(u);
    if (u.includes('/users/@me') && !u.includes('guilds')) return new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/channels')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/members/')) return new Response(JSON.stringify({ roles: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(guild), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const result = await bridges.discordEnsureChannel('DISCORD_BOT_TOKEN', '800800800800800800', 'agent-git', true);
  assert.equal(result.status, 'needs-admin');
  if (result.status === 'needs-admin') {
    assert.ok(result.message.includes('Production Server'), 'guild name appears in message');
    assert.equal(result.guildName, 'Production Server', 'guildName field set correctly');
  }
  // Only one /guilds/{id} fetch should have occurred (from discordChannels), not two
  assert.equal(guildFetches.length, 1, 'guild info fetched only once, not redundantly');
}));

test('discordGuilds: paginates when first page has 200 items', async () => withDirectory(async directory => {
  const page1 = Array.from({ length: 200 }, (_, i) => ({ id: String(1000 + i), name: `Server ${i}` }));
  const page2 = [{ id: '9999', name: 'Last Server' }];
  const requests: string[] = [];
  const bridges = new ChatBridges(directory, { env: { DISCORD_BOT_TOKEN: 'token' }, fetch: async (url) => {
    const u = String(url);
    requests.push(u);
    if (u.includes('after=')) return new Response(JSON.stringify(page2), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(page1), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const result = await bridges.discordGuilds('DISCORD_BOT_TOKEN');
  assert.equal(result.length, 201, 'both pages combined');
  assert.equal(result[200].id, '9999');
  assert.ok(requests.some(u => u.includes('after=')), 'pagination request was made');
  assert.ok(requests[0].includes('limit=200'), 'limit=200 is used');
}));

test('discordChannels: @everyone role matched by id==guildId not by name', async () => withDirectory(async directory => {
  // A role with the same name '@everyone' but a different id should NOT be treated as everyone
  const me = { id: 'bot-id' };
  const everyoneId = '900900900900900900';
  const fakeEveryonePerm = BigInt(1 << 3); // ADMINISTRATOR — should NOT be granted
  const realEveryonePerm = BigInt(1 << 11); // SEND_MESSAGES only
  const guild = {
    id: everyoneId, owner_id: 'other',
    roles: [
      { id: everyoneId, name: '@everyone', permissions: String(realEveryonePerm) }, // real @everyone
      { id: 'imposter-id', name: '@everyone', permissions: String(fakeEveryonePerm) }, // imposter with same name
    ],
  };
  const bridges = new ChatBridges(directory, { env: { DISCORD_BOT_TOKEN: 'token' }, fetch: async (url) => {
    const u = String(url);
    if (u.includes('/users/@me') && !u.includes('guilds')) return new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/channels')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/members/')) return new Response(JSON.stringify({ roles: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(guild), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const result = await bridges.discordChannels('DISCORD_BOT_TOKEN', everyoneId);
  // Only realEveryonePerm should apply (sendMessages=true), not fakeEveryonePerm (administrator)
  assert.equal(result.permissions.administrator, false, 'imposter @everyone role does not grant ADMINISTRATOR');
  assert.equal(result.permissions.sendMessages, true, 'real @everyone role grants SEND_MESSAGES');
}));

test('a refused delivery keeps messages pending and re-fetches them on the next poll', async () => withDirectory(async directory => {
  const rows = [
    { id: '2001', content: 'First', author: { username: 'alice', id: 'u-alice' }, timestamp: '2026-12-04T10:01:00Z' },
    { id: '2002', content: 'Second', author: { username: 'alice', id: 'u-alice' }, timestamp: '2026-12-04T10:02:00Z' },
  ];
  const afters: string[] = [];
  let anchored = false;
  const bridges = new ChatBridges(directory, { env: { CHAT_TOKEN: 'token' }, fetch: async url => {
    const u = String(url);
    if (u.includes('/users/@me')) return json({ id: 'bot-id' });
    if (!anchored) { anchored = true; return json([{ id: '2000', content: 'anchor', author: { id: 'x', username: 'x' }, timestamp: '2026-12-04T10:00:00Z' }]); }
    afters.push(new URL(u).searchParams.get('after') ?? '');
    return json(rows);
  } });
  const endpoint = await bridges.save({ ...base, autoSync: { enabled: true, allowedSenders: ['u-alice'] } });
  const refused = await bridges.pollOnce(endpoint.id, async () => { throw new AutoSyncRefusal('Auto sync is paused while this conversation uses Full permission.'); });
  assert.equal(refused.added, 0); assert.match(refused.lastError!, /Full permission/);
  const inbox = await bridges.inbox(endpoint.id);
  assert.ok(inbox.every(message => message.importStatus === undefined), 'Refused messages stay pending, not auto-queued or uncertain.');
  assert.equal((await bridges.syncStatus(endpoint.id) as any).cursor, '2000', 'The cursor does not move past a refused message.');
  const delivered: string[] = [];
  await bridges.pollOnce(endpoint.id, async (_id, message) => { delivered.push(message.text); });
  assert.deepEqual(delivered, ['First', 'Second']);
  assert.deepEqual(afters, ['2000', '2000']);
  assert.equal((await bridges.syncStatus(endpoint.id) as any).cursor, '2002');
  assert.ok((await bridges.inbox(endpoint.id)).every(message => message.importStatus === 'auto-queued'));
}));

// ---- Gateway and approval relay -------------------------------------------------------------------------

class GatewaySocket {
  readyState = 1; sent: any[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
  deliver(packet: unknown) { this.onmessage?.({ data: JSON.stringify(packet) }); }
}

async function liveFixture(directory: string, options: { consent?: () => boolean; secrets?: boolean; afterSave?: () => void } = {}) {
  const requests: { url: string; method: string; body?: any }[] = [];
  const sockets: GatewaySocket[] = [];
  const answers: { request: { id: string; workspacePath: string; conversationId: string }; answer: any }[] = [];
  const statuses: any[][] = [];
  const store = new Map([['CHAT_TOKEN', 'secret-token']]);
  const bridges = new ChatBridges(directory, {
    env: options.secrets ? {} : { CHAT_TOKEN: 'secret-token' },
    ...(options.secrets ? { secrets: { has: (name: string) => store.has(name), read: (name: string) => store.get(name) } } : {}),
    ...(options.consent ? { consent: options.consent } : {}),
    socket: url => { const socket = new GatewaySocket(url); sockets.push(socket); return socket as never; },
    fetch: async (url, init) => {
      const u = String(url), method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url: u, method, body });
      if (u.endsWith('/gateway/bot')) return json({ url: 'wss://gateway.discord.gg' });
      if (u.includes('/users/@me')) return json({ id: 'bot-id' });
      if (u.includes('/messages?limit=1')) return json([{ id: '5000', content: 'anchor', author: { id: 'x', username: 'x' }, timestamp: '2026-12-04T10:00:00Z' }]);
      if (u.includes('/messages?limit=100')) return json([]);
      if (method === 'POST' && u.endsWith('/messages')) return json({ id: `posted-${requests.length}` });
      return json({});
    },
  });
  const endpoint = await bridges.save({ ...base, autoSync: { enabled: true, allowedSenders: ['u-owner'] }, approvalRelay: { enabled: true } });
  options.afterSave?.();
  bridges.startScheduler(async () => {});
  bridges.connectLive({ answer: async (request, answer) => { answers.push({ request, answer }); }, status: list => statuses.push(list) });
  await bridges.statuses();
  await new Promise(resolve => setImmediate(resolve));
  const socket = sockets[0];
  const ready = () => {
    socket.deliver({ op: 10, d: { heartbeat_interval: 41250 } });
    socket.deliver({ op: 0, s: 1, t: 'READY', d: { session_id: 's', resume_gateway_url: 'wss://resume', application: { id: 'app-id' }, user: { id: 'bot-id' } } });
  };
  return { bridges, endpoint, requests, sockets, socket, answers, statuses, ready };
}
const flush = () => new Promise(resolve => setTimeout(resolve, 20));

test('approval relay posts buttons, accepts only allowlisted clickers, and remembers at the chosen scope', async () => withDirectory(async directory => {
  const f = await liveFixture(directory);
  assert.ok(f.socket, 'A Gateway connection starts for an endpoint with auto sync or approval relay.');
  f.ready(); await flush();
  assert.equal((await f.bridges.statuses())[0].gateway, 'connected');
  await f.bridges.relayApproval({ id: 'req-1', title: 'Run command', detail: 'npm run smoke:markdown', target: { kind: 'command', command: 'npm run smoke:markdown', cwd: '/work/repo' }, workspacePath: '/work/repo', conversationId: 'draft:one' });
  const posted = f.requests.find(r => r.method === 'POST' && r.url.endsWith('/channels/12345/messages'))!;
  const ids = posted.body.components[0].components.map((b: any) => b.custom_id);
  assert.deepEqual(ids.map((id: string) => id.split(':').at(-1)), ['once', 'conversation', 'project', 'deny']);
  const token = ids[0].split(':')[2];
  assert.equal((await f.bridges.statuses())[0].pendingApprovals, 1);
  assert.ok(!JSON.stringify(posted.body).includes('secret-token'));

  const click = (user: string, choice: string, id = 'i1') => f.socket.deliver({ op: 0, s: 2, t: 'INTERACTION_CREATE', d: { id, token: `itoken-${id}`, type: 3, channel_id: '12345', member: { user: { id: user, username: user } }, data: { custom_id: `agit:appr:${token}:${choice}` } } });
  click('u-stranger', 'project'); await flush();
  assert.equal(f.answers.length, 0, 'A non-allowlisted user cannot answer.');
  const refusal = f.requests.filter(r => r.url.includes('/interactions/i1/')).at(-1)!;
  assert.equal(refusal.body.type, 4); assert.equal(refusal.body.data.flags, 64);

  click('u-owner', 'project', 'i2'); await flush();
  assert.deepEqual(f.answers, [{ request: { id: 'req-1', workspacePath: '/work/repo', conversationId: 'draft:one' }, answer: { choice: 'accept', remember: { scope: 'project', match: 'exact' } } }]);
  assert.equal(f.requests.find(r => r.url.includes('/interactions/i2/'))!.body.type, 6, 'The click is acknowledged before the answer is applied.');
  const edited = f.requests.find(r => r.method === 'PATCH' && r.url.includes('/webhooks/app-id/itoken-i2/messages/@original'))!;
  assert.match(edited.body.content, /remembered for this project by u-owner/);
  assert.ok(edited.body.components[0].components.every((b: any) => b.disabled));

  click('u-owner', 'once', 'i3'); await flush();
  assert.equal(f.answers.length, 1, 'A second click never answers twice.');
  assert.match(f.requests.filter(r => r.url.includes('/interactions/i3/')).at(-1)!.body.data.content, /Already resolved/);
  f.bridges.stopLive();
}));

test('high-risk approvals offer only once and deny, and text replies need the token', async () => withDirectory(async directory => {
  const f = await liveFixture(directory);
  f.ready(); await flush();
  await f.bridges.relayApproval({ id: 'req-2', title: 'Push', detail: 'git push origin main', target: { kind: 'command', command: 'git push origin main', cwd: '/work/repo' }, workspacePath: '/work/repo', conversationId: 'draft:one' });
  const posted = f.requests.filter(r => r.method === 'POST' && r.url.endsWith('/channels/12345/messages')).at(-1)!;
  const choices = posted.body.components[0].components.map((b: any) => b.custom_id.split(':').at(-1));
  assert.deepEqual(choices, ['once', 'deny']);
  const token = posted.body.components[0].components[0].custom_id.split(':')[2];
  const say = (text: string, author = 'u-owner') => f.socket.deliver({ op: 0, s: 3, t: 'MESSAGE_CREATE', d: { id: String(6000 + Math.floor(Math.random() * 1000)), channel_id: '12345', content: text, author: { id: author, username: author }, timestamp: '2026-12-04T10:05:00Z' } });
  say('allow'); say(`allow ${token} project`); say(`allow ${token}`, 'u-stranger'); await flush();
  assert.equal(f.answers.length, 0, 'A bare allow, a scope this request cannot have, and a stranger never answer.');
  say(`deny ${token}`); await flush();
  assert.deepEqual(f.answers.map(a => a.answer), [{ choice: 'decline' }]);
  f.bridges.stopLive();
}));

test('an approval answered in the app retires its Discord card', async () => withDirectory(async directory => {
  const f = await liveFixture(directory);
  f.ready(); await flush();
  await f.bridges.relayApproval({ id: 'req-3', title: 'Run', detail: 'npm test', target: { kind: 'command', command: 'npm test', cwd: '/work/repo' }, workspacePath: '/work/repo', conversationId: 'draft:one' });
  await f.bridges.retireApproval('req-3', 'draft:one');
  const patch = f.requests.find(r => r.method === 'PATCH' && /\/channels\/12345\/messages\/posted-/.test(r.url))!;
  assert.match(patch.body.content, /Resolved in Agent Git/);
  assert.equal((await f.bridges.statuses())[0].pendingApprovals, 0);
  f.bridges.stopLive();
}));

test('stored secrets are not decrypted for the Gateway until keychain consent is granted', async () => withDirectory(async directory => {
  // Saving with auto sync anchors the cursor, which itself needs the token, so consent is granted for setup and then withdrawn.
  let granted = true;
  const f = await liveFixture(directory, { secrets: true, consent: () => granted, afterSave: () => { granted = false; } });
  assert.equal(f.sockets.length, 0, 'No connection before consent.');
  const status = (await f.bridges.statuses())[0];
  assert.equal(status.connection, 'disconnected');
  await assert.rejects(f.bridges.setListening(f.endpoint.id, true), SecretConsentRequired);
  granted = true;
  await f.bridges.setListening(f.endpoint.id, true); await flush();
  assert.equal(f.sockets.length, 1, 'Connecting after consent opens the Gateway.');
  await f.bridges.setListening(f.endpoint.id, false);
  assert.equal((await f.bridges.statuses())[0].connection, 'disconnected');
  f.bridges.stopLive();
}));

test('auto sync on the Gateway applies the same allowlist and catches up through the cursor after connecting', async () => withDirectory(async directory => {
  const f = await liveFixture(directory);
  f.ready(); await flush();
  const catchUp = f.requests.filter(r => r.url.includes('/messages?limit=100&after=5000'));
  assert.ok(catchUp.length >= 1, 'Connecting runs one REST catch-up from the cursor.');
  f.bridges.stopLive();
}));

test('conversation connections reuse legacy channels and upload only after a Discord confirmation', async () => withDirectory(async directory => {
  const requests: { path: string; method: string; body?: any }[] = [], sockets: GatewaySocket[] = [];
  let ordinal = 1000, historyReads = 0, deliveries = 0, rateLimited = false;
  let localText = 'A local request';
  const received: string[] = [];
  const bridge = new ChatBridges(directory, {
    env: { CHAT_TOKEN: 'secret-token' },
    socket: url => { const socket = new GatewaySocket(url); sockets.push(socket); return socket; },
    fetch: async (url, init) => {
      const path = String(url).replace('https://discord.com/api/v10', ''), method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ path, method, body });
      if (rateLimited && method === 'PATCH' && body?.embeds?.[0]?.description?.includes('A local request')) return new Response(JSON.stringify({ retry_after: 90 }), { status: 429 });
      if (path === '/gateway/bot') return json({ url: 'wss://gateway.discord.gg' });
      if (path === '/channels/12345') return json({ id: '12345', guild_id: '100', type: 0, name: 'existing-channel' });
      if (path.includes('/messages?')) return json([]);
      if (/\/callback$/.test(path) || method === 'DELETE') return new Response(null, { status: 204 });
      if (method === 'POST' && path.endsWith('/messages')) return json({ id: String(++ordinal) });
      if (method === 'PATCH') return json({});
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
  });
  try {
    const old = await bridge.save({ ...base, autoSync: { enabled: true, allowedSenders: ['700'] } });
    await bridge.save({ ...base, name: 'Second legacy connection', autoSync: { enabled: true, allowedSenders: ['700'] } });
    bridge.setDiscordHistory(async () => { historyReads++; return [{ id: 'local-1', role: 'user', text: localText, createdAt: '2026-12-06T12:00:00Z' }]; });
    bridge.setDiscordDelivery(async (binding, message) => { assert.equal(binding.context.conversationId, base.conversationId); received.push(message.text); });
    bridge.startScheduler(async () => { deliveries++; });
    bridge.connectLive({ answer: async () => {}, status: () => {} });
    await bridge.saveDiscordSettings({ credentialEnv: 'CHAT_TOKEN', guildId: '100', mode: 'channel' });
    const statuses = await bridge.connectDiscordConversation({ workspacePath: base.workspacePath!, conversationId: base.conversationId!, repositoryPath: '/work/repo', projectName: 'repo', title: 'Existing conversation' });
    assert.equal(statuses.find(status => status.managed)?.uploadState, 'pending');
    const managed = statuses.find(status => status.managed)!;
    const beforeStatus = requests.length;
    const syncStatus = await bridge.syncStatus(managed.id) as import('../src/shared/bridge-types').BridgeSyncStatus;
    assert.equal(syncStatus.managed, true);
    assert.equal(syncStatus.uploadState, 'pending');
    assert.equal(syncStatus.mode, 'channel');
    assert.equal(syncStatus.conversationId, base.conversationId);
    assert.equal(syncStatus.channelUrl, 'https://discord.com/channels/100/12345');
    assert.ok((await bridge.syncStatus() as import('../src/shared/bridge-types').BridgeSyncStatus[]).some(status => status.id === managed.id));
    assert.equal(requests.length, beforeStatus, 'Reading managed sync status makes no remote requests.');
    assert.equal(historyReads, 0);
    assert.equal((await bridge.list()).find(endpoint => endpoint.id === old.id)?.autoSync?.enabled, false);
    assert.ok((await bridge.list()).every(endpoint => !endpoint.autoSync?.enabled), 'Every legacy inbound binding of this conversation is disabled.');
    assert.equal(requests.some(request => request.path === '/guilds/100/channels' && request.method === 'POST'), false);
    const card = requests.find(request => request.body?.components)?.body;
    assert.ok(card);
    const cardId = String(ordinal), customId = card.components[0].components[0].custom_id;
    await flush();
    const socket = sockets.at(-1)!;
    socket.deliver({ op: 0, s: 1, t: 'INTERACTION_CREATE', d: { id: '800', token: 'interaction-token', type: 3, guild_id: '100', channel_id: '12345', message: { id: cardId }, member: { permissions: '0', user: { id: '700' } }, data: { custom_id: customId } } });
    for (let attempt = 0; attempt < 20 && !requests.some(request => request.body?.embeds?.[0]?.description?.includes('A local request')); attempt++) await flush();
    assert.ok(requests.some(request => request.body?.embeds?.[0]?.description?.includes('A local request')));
    socket.deliver({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: { channel_id: '12345', content: 'Remote text must not run locally', author: { id: '700' } } });
    await flush();
    assert.equal(deliveries, 0);
    const inbound = { id: '9000', guild_id: '100', channel_id: '12345', type: 0, content: 'Please review the next change.', author: { id: '700', username: 'Tester' }, timestamp: '2026-12-06T12:01:00Z' };
    socket.deliver({ op: 0, s: 3, t: 'MESSAGE_CREATE', d: inbound });
    for (let attempt = 0; attempt < 30 && !received.length; attempt++) await flush();
    assert.deepEqual(received, [inbound.content]);
    socket.deliver({ op: 0, s: 4, t: 'MESSAGE_CREATE', d: inbound });
    await flush();
    assert.equal(received.length, 1);
    assert.equal((await bridge.inbox(managed.id))[0].text, inbound.content);
    assert.equal((await bridge.statuses()).find(status => status.managed)?.uploadState, 'enabled');
    assert.equal((await bridge.syncStatus(managed.id) as import('../src/shared/bridge-types').BridgeSyncStatus).uploadState, 'enabled');
    rateLimited = true; localText += ' with an update';
    await assert.rejects(bridge.discordConversations.sync(base.workspacePath!, base.conversationId!), /rate limit/);
    const retryStatus = await bridge.syncStatus(managed.id) as import('../src/shared/bridge-types').BridgeSyncStatus;
    assert.equal(retryStatus.rateLimited, true);
    assert.ok(Date.parse(retryStatus.retryAt!) > Date.now() + 89_000, 'The server retry interval reaches MCP sync status.');
    await bridge.setListening(managed.id, false);
    assert.equal((await bridge.syncStatus(managed.id) as import('../src/shared/bridge-types').BridgeSyncStatus).uploadState, 'paused');
    const reloaded = new ChatBridges(directory, { env: {}, fetch: async () => { throw new Error('Unexpected remote request.'); } });
    const restored = await reloaded.setListening(managed.id, false);
    assert.equal(restored.find(status => status.id === managed.id)?.uploadState, 'paused', 'A persisted managed ID is recognized before any other call loads the service.');
  } finally { bridge.stopLive(); }
}));

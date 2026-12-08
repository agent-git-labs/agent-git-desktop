import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';

// Keep the real desktop and stdio bridge; replace Discord's network boundary and the model subprocess.
function mockDiscord() {
  const guildId = '100000000000000001';
  const requests = [], errors = [], channels = new Map(), messages = new Map(), sockets = [];
  let sequence = 200000000000000000n;
  const nextId = () => String(++sequence);
  globalThis.discordMcpSmoke = { requests, errors, channels, messages, sockets, nextId };
  process.on('uncaughtExceptionMonitor', error => errors.push(error instanceof Error ? error.message : String(error)));
  const response = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = init.method ?? 'GET';
    if (url.origin !== 'https://discord.com' || !url.pathname.startsWith('/api/v10/')) {
      errors.push(`Unexpected network request: ${method} ${url.origin}${url.pathname}`);
      throw new Error('The Discord smoke blocks all unmocked network requests.');
    }
    const headers = new Headers(init.headers);
    if (headers.get('authorization') !== `Bot ${process.env.AGENT_GIT_TEST_DISCORD_TOKEN}`) {
      errors.push('The mock received an unexpected credential.');
      throw new Error('The Discord smoke accepts only its isolated mock credential.');
    }
    const path = url.pathname.slice('/api/v10'.length), body = init.body ? JSON.parse(String(init.body)) : undefined;
    const recorded = { method, path, at: Date.now(), ...(url.search ? { query: Object.fromEntries(url.searchParams) } : {}), ...(body ? { body } : {}) };
    requests.push(recorded);
    if (method === 'GET' && path === '/gateway/bot') return response({ url: 'wss://discord-mcp-smoke.invalid' });
    if (method === 'GET' && path === '/users/@me/guilds') return response([{ id: guildId, name: 'Local mock server' }]);
    if (method === 'GET' && path === `/guilds/${guildId}/channels`) return response([...channels.values()].filter(channel => channel.type === 0));
    if (method === 'POST' && path === `/guilds/${guildId}/channels`) {
      const channel = { ...body, id: nextId(), guild_id: guildId };
      channels.set(channel.id, channel); return response(channel);
    }
    const channelPath = /^\/channels\/(\d+)$/.exec(path);
    if (method === 'GET' && channelPath) return channels.has(channelPath[1]) ? response(channels.get(channelPath[1])) : response({ message: 'Unknown Channel', code: 10003 }, 404);
    const threadPath = /^\/channels\/(\d+)\/threads$/.exec(path);
    if (method === 'POST' && threadPath && channels.has(threadPath[1])) {
      const thread = { ...body, id: nextId(), guild_id: guildId, parent_id: threadPath[1], thread_metadata: { archived: false } };
      channels.set(thread.id, thread); return response(thread);
    }
    if (method === 'POST' && /^\/interactions\/[^/]+\/[^/]+\/callback$/.test(path)) return new Response(null, { status: 204 });
    const messagePath = /^\/channels\/(\d+)\/messages(?:\/(\d+))?$/.exec(path);
    if (messagePath && !messagePath[2] && method === 'GET' && channels.has(messagePath[1])) {
      const limit = Number(url.searchParams.get('limit') ?? 50), after = url.searchParams.get('after');
      const rows = [...messages.values()].filter(message => message.channel_id === messagePath[1]).sort((left, right) => BigInt(left.id) < BigInt(right.id) ? -1 : 1);
      return response((after ? rows.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit) : rows.slice(-limit)).reverse());
    }
    if (messagePath && channels.has(messagePath[1]) && (method === 'POST' || method === 'PATCH')) {
      const rateLimit = globalThis.discordMcpSmoke.rateLimit;
      if (rateLimit?.remaining > 0 && JSON.stringify(body).includes(rateLimit.marker)) {
        rateLimit.remaining--; recorded.status = 429;
        return response({ message: 'Local smoke rate limit.', retry_after: rateLimit.delayMs / 1000 }, 429);
      }
      const id = messagePath[2] ?? nextId(), message = { type: 0, guild_id: guildId, timestamp: new Date().toISOString(), author: { id: '300000000000000001', username: 'Agent Git', bot: true }, ...messages.get(id), id, channel_id: messagePath[1], ...body };
      messages.set(id, message); return response(message);
    }
    if (messagePath && method === 'DELETE') { messages.delete(messagePath[2]); return new Response(null, { status: 204 }); }
    errors.push(`Unexpected Discord request: ${method} ${path}`);
    throw new Error(`Unmocked Discord request: ${method} ${path}`);
  };
  globalThis.WebSocket = class {
    readyState = 1;
    onmessage = null;
    onclose = null;
    onerror = null;
    onopen = null;
    constructor(url) {
      if (new URL(url).hostname !== 'discord-mcp-smoke.invalid') throw new Error('Unexpected gateway destination.');
      sockets.push(this);
      this.dispatch({ op: 10, d: { heartbeat_interval: 60_000 } });
    }
    dispatch(packet) {
      setTimeout(() => { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(packet) }); }, 0);
    }
    send(raw) {
      const packet = JSON.parse(raw);
      if (packet.op === 2) {
        if (packet.d.token !== process.env.AGENT_GIT_TEST_DISCORD_TOKEN) throw new Error('Unexpected gateway credential.');
        this.dispatch({ op: 0, t: 'READY', s: 1, d: { session_id: 'mock-session', resume_gateway_url: 'wss://discord-mcp-smoke.invalid', user: { id: '300000000000000001', bot: true } } });
      } else if (packet.op === 6) {
        if (packet.d.token !== process.env.AGENT_GIT_TEST_DISCORD_TOKEN || packet.d.session_id !== 'mock-session') throw new Error('Unexpected gateway resume.');
        this.dispatch({ op: 0, t: 'RESUMED', s: Number(packet.d.seq ?? 1) + 1, d: {} });
      } else if (packet.op === 1) this.dispatch({ op: 11 });
    }
    close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
  };
}

function fakeCodexMain() {
  const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline');
  if (process.argv.includes('--version')) { process.stdout.write('codex-cli discord-smoke\n'); return; }
  if (process.argv[2] === 'login') { process.stdout.write('Authenticated for local smoke test.\n'); return; }
  if (process.argv[2] !== 'app-server') process.exit(2);
  const directory = process.env.AGENT_GIT_DISCORD_CONTROL, threads = new Map(), timers = new Set();
  const send = packet => process.stdout.write(`${JSON.stringify(packet)}\n`);
  const reply = (packet, result) => send({ id: packet.id, result });
  const record = packet => fs.appendFileSync(path.join(directory, 'protocol.jsonl'), `${JSON.stringify(packet)}\n`);
  const save = thread => fs.writeFileSync(path.join(directory, `thread-${thread.id}.json`), JSON.stringify(thread));
  const next = name => { const file = path.join(directory, name), value = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) + 1 : 1; fs.writeFileSync(file, String(value)); return value; };
  const later = (work, delay) => { const timer = setTimeout(() => { timers.delete(timer); work(); }, delay); timers.add(timer); };
  let active;
  const finish = status => {
    if (!active) return;
    const { thread, turn } = active; active = undefined;
    const tool = { id: `tool-${turn.ordinal}`, type: 'commandExecution', command: `DISCORD_FAKE_TOOL_${turn.ordinal}`, status: 'completed', aggregatedOutput: `DISCORD_FAKE_TOOL_RESULT_${turn.ordinal}`, exitCode: 0 };
    const answer = { id: `reply-${turn.ordinal}`, type: 'agentMessage', phase: 'final_answer', text: `DISCORD_FAKE_REPLY_${turn.ordinal}` };
    turn.items.push(tool, answer); turn.status = status; thread.status = { type: 'idle' }; save(thread);
    for (const item of [tool, answer]) send({ method: 'item/completed', params: { threadId: thread.id, turnId: turn.id, item } });
    send({ method: 'turn/completed', params: { threadId: thread.id, turn: { id: turn.id, status, error: null } } });
    record({ method: 'local/finished', ordinal: turn.ordinal, status });
  };
  const input = readline.createInterface({ input: process.stdin });
  input.on('line', line => {
    const packet = JSON.parse(line), params = packet.params ?? {};
    if (packet.id === undefined) return;
    if (packet.method === 'initialize') return reply(packet, {});
    if (packet.method === 'model/list') return reply(packet, { data: [{ id: 'discord-local', model: 'discord-local', displayName: 'Discord local fixture', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Local only' }] }], nextCursor: null });
    if (packet.method === 'config/read') return reply(packet, { config: { mcp_servers: {} } });
    if (packet.method === 'thread/list') return reply(packet, { data: [...threads.values()].filter(thread => thread.cwd === params.cwd), nextCursor: null });
    if (packet.method === 'thread/start') {
      const ordinal = next('threads'), thread = { id: `discord-local-${ordinal}`, cwd: params.cwd, name: 'Discord smoke conversation', preview: '', originator: 'agent_git_desktop', source: 'appServer', ephemeral: false, createdAt: 1796342400, updatedAt: 1796342400, status: { type: 'idle' }, turns: [] };
      threads.set(thread.id, thread); save(thread); return reply(packet, { thread });
    }
    if (packet.method === 'thread/read' || packet.method === 'thread/resume') {
      const file = path.join(directory, `thread-${params.threadId}.json`), thread = threads.get(params.threadId) ?? (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined);
      if (!thread) return send({ id: packet.id, error: { code: -32000, message: 'Unknown local Discord thread.' } });
      threads.set(thread.id, thread); return reply(packet, { thread });
    }
    if (packet.method === 'turn/start') {
      const thread = threads.get(params.threadId), ordinal = next('turns'), prompt = params.input.map(item => item.text ?? '').join('\n');
      const turn = { id: `discord-turn-${ordinal}`, ordinal, status: 'inProgress', items: [{ id: `user-${ordinal}`, type: 'userMessage', content: params.input }] };
      thread.turns.push(turn); thread.status = { type: 'active' }; active = { thread, turn }; save(thread);
      record({ method: 'local/started', ordinal, prompt }); reply(packet, { turn: { id: turn.id } });
      later(() => send({ method: 'item/started', params: { threadId: thread.id, turnId: turn.id, item: { id: `tool-${ordinal}`, type: 'commandExecution', command: `DISCORD_FAKE_TOOL_${ordinal}`, status: 'inProgress' } } }), 10);
      if (prompt.includes('DISCORD_OUTBOUND_RETRY_SENTINEL')) {
        for (let index = 1; index <= 300; index++) later(() => {
          if (active?.turn !== turn) return;
          send({ method: 'item/commandExecution/outputDelta', params: { threadId: thread.id, turnId: turn.id, itemId: `tool-${ordinal}`, delta: `Progress ${index}\n` } });
        }, index * 20);
        later(() => finish('completed'), 6100);
      } else later(() => finish('completed'), 60);
      return;
    }
    if (packet.method === 'turn/interrupt') { reply(packet, {}); finish('interrupted'); return; }
    send({ id: packet.id, error: { code: -32601, message: `Unsupported local Discord method: ${packet.method}` } });
  });
  input.on('close', () => { for (const timer of timers) clearTimeout(timer); process.exit(0); });
}

function connect(config) {
  const env = { ...process.env, ...config.env };
  delete env.AGENT_GIT_SESSION; delete env.AGENT_GIT_WORKSPACE; delete env.AGENT_GIT_MCP_CONNECTION;
  const child = spawn(config.command, config.args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let sequence = 0, diagnostics = '';
  const lines = createInterface({ input: child.stdout });
  child.stderr.on('data', chunk => { diagnostics += chunk.toString(); });
  const failed = error => {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
    pending.clear();
  };
  child.on('error', failed);
  child.on('exit', code => failed(new Error(`MCP exited (${code}): ${diagnostics}`)));
  lines.on('line', line => {
    let packet;
    try { packet = JSON.parse(line); } catch { failed(new Error('MCP returned invalid JSON.')); return; }
    const request = pending.get(packet.id);
    if (!request) return;
    pending.delete(packet.id); clearTimeout(request.timer);
    if (packet.error) request.reject(new Error(packet.error.message)); else request.resolve(packet.result);
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timed out: ${method} ${params?.name ?? ''}`)); }, 30_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    rpc,
    initialize: () => rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'discord-mcp-smoke', version: '1' } }),
    async call(name, args = {}) {
      const result = await rpc('tools/call', { name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    close() { child.kill(); lines.close(); },
  };
}

async function until(read, matches, label) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (matches(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

const channelName = value => Array.from(value.normalize('NFC').toLowerCase().trim().replace(/\s+/gu, '-').replace(/[^\p{L}\p{N}_-]/gu, '').replace(/^-+|-+$/g, '')).slice(0, 100).join('') || 'agent-git';
const temporary = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-discord-mcp-')));
const userData = join(temporary, 'profile'), snapshot = join(temporary, 'application'), binaries = join(temporary, 'bin'), control = join(temporary, 'control');
const guildId = '100000000000000001', credentialEnv = 'AGENT_GIT_TEST_DISCORD_TOKEN';
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
let application, client;
try {
  await mkdir(userData); await mkdir(snapshot); await mkdir(binaries); await mkdir(control);
  const automatic = Object.fromEntries(['explanation', 'step-summary', 'conversation-title', 'commit-message', 'pr-description'].map(action => [action, false]));
  await writeFile(join(userData, 'preferences.json'), JSON.stringify({ language: 'en', sidecarSettings: { codex: { smart: {}, quick: {}, automatic } } }));
  for (const executable of ['gh', 'claude']) {
    const path = join(binaries, executable);
    await writeFile(path, '#!/bin/sh\nexit 1\n'); await chmod(path, 0o700);
  }
  const fake = join(control, 'fake-codex.cjs');
  await writeFile(fake, `${fakeCodexMain.toString()}\nfakeCodexMain();\n`);
  await writeFile(join(binaries, 'codex'), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fake)} "$@"\n`);
  await chmod(join(binaries, 'codex'), 0o700);
  await cp(resolve('dist'), join(snapshot, 'dist'), { recursive: true });
  await writeFile(join(snapshot, 'package.json'), JSON.stringify({ name: 'agent-git-discord-mcp-smoke', version: '1.0.0', main: 'wrapper.cjs' }));
  await writeFile(join(snapshot, 'wrapper.cjs'), `(${mockDiscord.toString()})();\nrequire('./dist/main/index.cjs');\n`);
  const env = { ...process.env, PATH: `${binaries}:${process.env.PATH ?? ''}`, AGENT_GIT_TEST_DISCORD_TOKEN: 'isolated-mock-token', AGENT_GIT_DATA_DIRECTORY: join(userData, 'agent-git'), AGENT_GIT_DISCORD_CONTROL: control };
  delete env.AGENT_GIT_DEV_URL; delete env.ELECTRON_RUN_AS_NODE;
  application = await electron.launch({ args: [snapshot, `--user-data-dir=${userData}`], env, timeout: 30_000 });
  const page = await application.firstWindow(), pageErrors = [];
  page.setDefaultTimeout(20_000);
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.locator('[data-part="welcome-demo"]').click();
  await page.locator('[data-part="step-card"]').first().waitFor({ timeout: 60_000 });
  await page.locator('[data-part="guided-tour"]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[data-part="guided-tour"]').waitFor({ state: 'detached' });
  const config = JSON.parse(await readFile(join(userData, 'mcp', 'client.json'), 'utf8')).mcpServers.agent_git;
  client = connect(config); await client.initialize();
  await until(() => client.call('desktop_state'), state => state.agent.phase === 'idle', 'idle sample conversation');
  const state = await client.call('desktop_state');
  assert.ok(state.context.workspacePath.startsWith(`${temporary}/`));
  assert.ok(state.context.directory.startsWith(`${temporary}/`));
  const context = { workspacePath: state.context.workspacePath, conversationId: state.context.conversationId };
  const catalog = await client.rpc('tools/list', {});
  const expectedTools = ['bridge_discord_settings_read', 'bridge_discord_settings_write', 'bridge_discord_connect', 'bridge_discord_disconnect', 'bridge_discord_status'];
  for (const name of expectedTools) assert.ok(catalog.tools.some(tool => tool.name === name), `Catalog is missing ${name}.`);
  for (const name of expectedTools.slice(2)) assert.deepEqual(catalog.tools.find(tool => tool.name === name).inputSchema.required, ['workspacePath', 'conversationId']);
  assert.equal(catalog.tools.find(tool => tool.name === 'bridge_configure').inputSchema.properties.provider.enum.includes('discord'), false);
  console.log('Real Electron and stdio MCP are ready; all five Discord tools are advertised.');

  const approval = page.locator('[data-part="approval-dialog"]');
  let approved = 0;
  const allow = async (name, args) => {
    const result = client.call(name, args);
    void result.catch(() => {});
    await approval.waitFor();
    await until(() => client.call('agent_approval_read'), value => value?.title === `External MCP · ${name}`, `${name} approval`);
    await approval.locator('.approval-dialog-actions').getByRole('button', { name: 'Allow once', exact: true }).click();
    approved++;
    const value = await result;
    await approval.waitFor({ state: 'hidden' });
    return value;
  };
  const requests = () => application.evaluate(() => structuredClone(globalThis.discordMcpSmoke.requests));
  const channels = () => application.evaluate(() => [...globalThis.discordMcpSmoke.channels.values()]);
  const checkConfirmationOnly = async expectedCount => {
    const posted = (await requests()).filter(request => request.method === 'POST' && /\/messages$/.test(request.path));
    assert.equal(posted.length, expectedCount);
    for (const request of posted) {
      assert.match(request.body.content, /Upload the latest 10 local chat messages and their tool calls/);
      assert.match(request.body.content, /New messages from human members will enter the connected Agent Git conversation/);
      assert.match(request.body.content, /Any member can confirm/);
      assert.deepEqual(request.body.components[0].components.map(button => button.label), ['Upload', 'Not now']);
      assert.doesNotMatch(request.body.content, /LOCAL_ONLY_SENTINEL|\*\*(?:User|Assistant|Tool call)\*\*/);
    }
  };
  assert.deepEqual(await client.call('bridge_discord_settings_read'), { credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '', mode: 'channel', includeHistory: true });
  assert.deepEqual(await client.call('bridge_discord_status', context), []);
  const compactSettings = { credentialEnv, guildId, mode: 'compact', channelId: '400000000000000001', includeHistory: false };
  assert.deepEqual(await allow('bridge_discord_settings_write', compactSettings), compactSettings);
  assert.deepEqual(await client.call('bridge_discord_settings_read'), compactSettings);
  assert.deepEqual(await requests(), [], 'Saving defaults must not connect or send messages.');

  await client.call('view_show', { panel: 'bridges' });
  const panel = page.locator('[data-part="bridge-panel"]');
  await panel.locator('[data-part="discord-settings"]').waitFor();
  await page.waitForFunction(() => document.querySelector('#discord-credential')?.value === 'AGENT_GIT_TEST_DISCORD_TOKEN');
  assert.equal(await panel.locator('#discord-server').inputValue(), guildId);
  assert.equal(await panel.locator('#discord-mode').inputValue(), 'compact');
  assert.equal(await panel.locator('#discord-shared-channel').inputValue(), compactSettings.channelId);
  assert.equal(await panel.getByRole('checkbox', { name: 'Include the latest 10 messages', exact: true }).isChecked(), false);
  assert.equal(await panel.getByRole('heading', { name: 'Inbox', exact: true }).count(), 0);
  assert.equal(await panel.getByRole('textbox', { name: 'Channel ID', exact: true }).count(), 0);
  await panel.locator('#discord-mode').selectOption('channel');
  await panel.getByRole('checkbox', { name: 'Include the latest 10 messages', exact: true }).check();
  await panel.getByRole('button', { name: 'Save Discord settings', exact: true }).click();
  await panel.getByText('Discord settings saved.', { exact: true }).waitFor();
  assert.deepEqual(await client.call('bridge_discord_settings_read'), { credentialEnv, guildId, mode: 'channel', includeHistory: true });
  await page.keyboard.press('Escape'); await panel.waitFor({ state: 'hidden' });
  assert.deepEqual(await requests(), []);
  await assert.rejects(client.call('bridge_configure', { provider: 'discord', name: 'Obsolete binding', credentialEnv, channelId: '400000000000000001', scope: 'global' }), /provider|discord|allowed|enum/i);
  console.log('MCP settings and the unified Discord UI agree in both directions; legacy Discord configuration is rejected.');

  await allow('conversation_rename', { id: context.conversationId, title: 'Discord MCP Local Conversation' });
  const history = await client.call('conversation_read', { workspacePath: context.workspacePath });
  const timestamp = new Date().toISOString();
  await writeFile(join(state.context.directory, 'history.json'), JSON.stringify({ ...history,
    messages: [...history.messages, { id: 'local-smoke-user', role: 'user', text: 'LOCAL_ONLY_SENTINEL user history', createdAt: timestamp }, { id: 'local-smoke-progress', role: 'assistant', phase: 'commentary', text: 'LOCAL_ONLY_SENTINEL progress history', createdAt: timestamp }, { id: 'local-smoke-assistant', role: 'assistant', phase: 'final_answer', text: 'LOCAL_ONLY_SENTINEL assistant history', createdAt: timestamp }],
    notifications: [...history.notifications, { id: 'local-smoke-tool', kind: 'tool', title: 'LOCAL_ONLY_SENTINEL tool call', text: `Local tool output\n${'Detailed tool output '.repeat(320)}\nLOCAL_TOOL_TAIL_SENTINEL`, status: 'completed', createdAt: timestamp }],
  }));
  assert.ok((await client.call('conversation_read')).messages.some(message => message.text.includes('LOCAL_ONLY_SENTINEL')));
  const [connected] = await allow('bridge_discord_connect', context);
  assert.equal(connected.managed, true); assert.equal(connected.uploadState, 'pending'); assert.equal(connected.mode, 'channel');
  assert.equal(connected.name, history.thread.title); assert.equal(connected.channelName, channelName(history.thread.title));
  assert.equal(connected.workspacePath, context.workspacePath); assert.equal(connected.conversationId, context.conversationId);
  await checkConfirmationOnly(1);
  await until(() => client.call('bridge_discord_status', context), statuses => statuses[0]?.gateway === 'connected', 'mock gateway connection');
  assert.equal((await client.call('bridge_list')).find(item => item.id === connected.id)?.managed, true);
  assert.equal((await client.call('bridge_sync_status', { id: connected.id })).uploadState, 'pending');
  assert.ok((await client.call('bridge_sync_status')).some(item => item.id === connected.id && item.managed));
  const beforeWrongContext = await requests();
  for (const name of expectedTools.slice(2)) await assert.rejects(client.call(name, { ...context, conversationId: `${context.conversationId}-wrong` }), /conversation.*changed|changed.*conversation|已切换/i);
  assert.deepEqual(await requests(), beforeWrongContext);
  assert.equal(await client.call('agent_approval_read'), null);

  assert.equal((await allow('bridge_discord_disconnect', context))[0].uploadState, 'paused');
  assert.equal((await client.call('bridge_discord_status', context))[0].uploadState, 'paused');
  assert.equal((await client.call('bridge_sync_status', { id: connected.id })).uploadState, 'paused');
  const [reconnected] = await allow('bridge_discord_connect', context);
  assert.equal(reconnected.id, connected.id); assert.equal(reconnected.channelUrl, connected.channelUrl); assert.equal(reconnected.uploadState, 'pending');
  assert.equal((await channels()).filter(channel => channel.type === 0).length, 1);
  await checkConfirmationOnly(2);
  console.log('Channel connections use the real conversation title, remain pending, pause, and reuse their destination after reconnect.');

  await allow('bridge_discord_disconnect', context);
  await allow('bridge_discord_settings_write', { credentialEnv, guildId, mode: 'compact', includeHistory: true });
  const [compact] = await allow('bridge_discord_connect', context);
  assert.equal(compact.id, connected.id); assert.equal(compact.mode, 'compact'); assert.equal(compact.uploadState, 'pending');
  const compactChannelId = compact.channelUrl.split('/').at(-1), allChannels = await channels();
  const thread = allChannels.find(channel => channel.id === compactChannelId);
  assert.equal(thread.type, 11); assert.ok(thread.name.startsWith(`${history.thread.title}-`));
  const parent = allChannels.find(channel => channel.id === thread.parent_id);
  assert.equal(parent.type, 0); assert.equal(parent.name, channelName(basename(state.context.repositoryPath)));
  await checkConfirmationOnly(3);
  await allow('bridge_discord_disconnect', context);
  const compactReconnect = (await allow('bridge_discord_connect', context))[0];
  assert.equal(compactReconnect.channelUrl, compact.channelUrl); assert.equal(compactReconnect.uploadState, 'pending');
  assert.equal((await channels()).length, allChannels.length);
  await checkConfirmationOnly(4);

  await until(() => client.call('bridge_discord_status', context), statuses => statuses[0]?.gateway === 'connected', 'reconnected mock gateway');
  await application.evaluate((_electron, guildId) => {
    const mock = globalThis.discordMcpSmoke;
    const card = [...mock.messages.values()].reverse().find(message => message.components?.[0]?.components?.some(button => button.custom_id?.endsWith(':upload')));
    if (!card) throw new Error('The active remote confirmation was not found.');
    const socket = [...mock.sockets].reverse().find(item => item.readyState === 1);
    if (!socket) throw new Error('The mock gateway is not connected.');
    const customId = card.components[0].components.find(button => button.custom_id.endsWith(':upload')).custom_id;
    socket.dispatch({ op: 0, t: 'INTERACTION_CREATE', s: 2, d: { id: '500000000000000001', token: 'mock-interaction-token', type: 3,
      guild_id: guildId, channel_id: card.channel_id, message: { id: card.id }, member: { permissions: '0', user: { id: '600000000000000001', bot: false } }, data: { custom_id: customId } } });
  }, guildId);
  await until(() => client.call('bridge_discord_status', context), statuses => statuses[0]?.uploadState === 'enabled', 'remote upload confirmation');
  const remoteMessages = () => application.evaluate(() => [...globalThis.discordMcpSmoke.messages.values()]);
  const expectedCards = [
    ['LOCAL_ONLY_SENTINEL user history', 'You', 0x9b59b6],
    ['LOCAL_ONLY_SENTINEL progress history', 'Progress', 0x3498db],
    ['LOCAL_ONLY_SENTINEL assistant history', 'Reply', 0x2ecc71],
  ];
  for (const [text, title, color] of expectedCards) {
    const values = await until(remoteMessages, values => values.some(message => message.embeds?.[0]?.description?.includes(text)), `${title} transcript card`);
    const card = values.find(message => message.embeds?.[0]?.description?.includes(text));
    assert.ok(card.embeds[0].title.startsWith(title));
    assert.equal(card.embeds[0].color, color);
    assert.deepEqual(card.components, []);
    assert.deepEqual(card.allowed_mentions, { parse: [], replied_user: false });
  }
  console.log('Remote confirmation uploads user, progress, reply, and tool history as distinct purple, blue, green, and grey cards.');

  await page.evaluate(() => {
    window.discordMcpThemeChanges = [];
    window.discordMcpThemeUnsubscribe = window.desktop.onAgentEvent(event => {
      if (event.type === 'settings-changed' && event.theme) window.discordMcpThemeChanges.push(event.theme.mode);
    });
  });
  const approvalCardIds = new Set();
  const buttons = card => card.components?.flatMap(row => row.components ?? []) ?? [];
  const beginSettingsApproval = async theme => {
    const result = client.call('settings_write', { theme });
    void result.catch(() => {});
    await approval.waitFor();
    const request = await until(() => client.call('agent_approval_read'), value => value?.title === 'External MCP · settings_write', 'live settings approval');
    const matches = message => !approvalCardIds.has(message.id) && message.embeds?.[0]?.title.includes('External MCP · settings_write ·') && message.embeds[0].title.includes('Waiting for you') && buttons(message).some(button => button.label === 'Allow once');
    const values = await until(remoteMessages, messages => messages.some(matches), 'actionable pending approval card');
    const card = values.find(matches);
    approvalCardIds.add(card.id);
    assert.equal(card.embeds[0].color, 0xf39c12);
    assert.deepEqual(buttons(card).map(button => button.label), ['Allow once', 'Deny']);
    assert.ok(buttons(card).every(button => button.custom_id && !button.disabled));
    assert.match(buttons(card)[0].custom_id, /^agit:approval:[a-f0-9]{32}:accept$/);
    assert.match(buttons(card)[1].custom_id, /^agit:approval:[a-f0-9]{32}:decline$/);
    assert.deepEqual(card.allowed_mentions, { parse: [], replied_user: false });
    return { result, request, card };
  };
  const waitResolved = async card => {
    const values = await until(remoteMessages, messages => messages.some(message => message.id === card.id && message.embeds?.[0]?.title.includes('Resolved') && buttons(message).length === 0), 'resolved approval card');
    const resolved = values.find(message => message.id === card.id);
    assert.deepEqual(resolved.components, []);
    assert.ok((await requests()).some(request => request.method === 'PATCH' && request.path.endsWith(`/messages/${card.id}`) && request.body.embeds?.[0]?.title.includes('Resolved')));
  };
  let interactionSequence = 100;
  const clickRemote = async (card, label, copies = 1) => {
    const customId = buttons(card).find(button => button.label === label)?.custom_id;
    assert.ok(customId, `${label} must have a remote interaction ID.`);
    const ids = Array.from({ length: copies }, () => String(500000000000000000n + BigInt(++interactionSequence)));
    await application.evaluate((_electron, { card, customId, guildId, ids }) => {
      const socket = [...globalThis.discordMcpSmoke.sockets].reverse().find(item => item.readyState === 1);
      if (!socket) throw new Error('The mock gateway is not connected.');
      for (const id of ids) socket.dispatch({ op: 0, t: 'INTERACTION_CREATE', s: Number(id.slice(-3)), d: { id, token: `mock-approval-${id}`, type: 3,
        guild_id: guildId, channel_id: card.channel_id, message: { id: card.id }, member: { permissions: '0', user: { id: '600000000000000001', bot: false } }, data: { custom_id: customId } } });
    }, { card, customId, guildId, ids });
    const callbacks = await until(requests, values => ids.every(id => values.some(request => request.path === `/interactions/${id}/mock-approval-${id}/callback`)), 'remote approval callbacks');
    return ids.map(id => callbacks.find(request => request.path === `/interactions/${id}/mock-approval-${id}/callback`).body);
  };
  const themeChanges = () => page.evaluate(() => [...window.discordMcpThemeChanges]);

  const initialToolCards = await until(remoteMessages, values => values.some(message => message.embeds?.[0]?.title.startsWith('Tool call') && message.embeds[0].title.includes('LOCAL_ONLY_SENTINEL tool call')), 'collapsed tool card');
  const toolCard = initialToolCards.find(message => message.embeds?.[0]?.title.startsWith('Tool call') && message.embeds[0].title.includes('LOCAL_ONLY_SENTINEL tool call'));
  assert.equal(toolCard.embeds[0].color, 0x95a5a6);
  assert.ok(toolCard.embeds[0].description.length <= 240);
  assert.ok(!toolCard.embeds[0].description.includes('LOCAL_TOOL_TAIL_SENTINEL'));
  assert.deepEqual(buttons(toolCard).map(button => button.label), ['Expand details']);
  assert.match(buttons(toolCard)[0].custom_id, /^agit:tool:[a-f0-9]{32}:expand$/);
  const toolPosts = () => requests().then(values => values.filter(request => request.method === 'POST' && request.body?.embeds?.[0]?.title.includes('LOCAL_ONLY_SENTINEL tool call')).length);
  const beforeToolPosts = await toolPosts();
  assert.equal((await clickRemote(toolCard, 'Expand details'))[0].type, 6);
  let toolValues = await until(remoteMessages, values => values.some(message => message.id === toolCard.id && buttons(message).some(button => button.label === 'Collapse')), 'expanded tool card');
  let openTool = toolValues.find(message => message.id === toolCard.id);
  assert.ok(openTool.embeds[0].description.length > 240);
  assert.ok(buttons(openTool).some(button => button.label === 'Next' && !button.disabled));
  assert.equal((await clickRemote(openTool, 'Next'))[0].type, 6);
  toolValues = await until(remoteMessages, values => values.some(message => message.id === toolCard.id && message.embeds?.[0]?.description?.includes('LOCAL_TOOL_TAIL_SENTINEL')), 'second tool details page');
  openTool = toolValues.find(message => message.id === toolCard.id);
  assert.ok(buttons(openTool).some(button => button.label === 'Previous' && !button.disabled));
  assert.equal((await clickRemote(openTool, 'Collapse'))[0].type, 6);
  await until(remoteMessages, values => values.some(message => message.id === toolCard.id && buttons(message).some(button => button.label === 'Expand details') && !message.embeds[0].description.includes('LOCAL_TOOL_TAIL_SENTINEL')), 'collapsed tool details');
  assert.equal(await toolPosts(), beforeToolPosts, 'Tool expansion and pagination only edit the original message.');
  assert.equal(await client.call('agent_approval_read'), null, 'Tool display controls do not create or answer an execution approval.');
  assert.deepEqual(await themeChanges(), []);
  console.log('Tool output starts collapsed; Expand details, Next, and Collapse edit one grey card without approving execution.');

  const allowed = await beginSettingsApproval('dark');
  const allowCallbacks = await clickRemote(allowed.card, 'Allow once', 2);
  assert.deepEqual(allowCallbacks.map(body => body.type).sort(), [4, 6], 'One concurrent click is accepted and its duplicate is rejected.');
  assert.equal(allowCallbacks.find(body => body.type === 4).data.flags, 64);
  const allowedResult = await allowed.result;
  assert.equal(allowedResult.theme.mode, 'dark');
  await approval.waitFor({ state: 'hidden' });
  await until(() => client.call('agent_approval_read'), value => value === null, 'remote approval cleared in Agent Git');
  await waitResolved(allowed.card);
  assert.equal((await client.call('settings_read')).theme.mode, 'dark');
  await until(themeChanges, values => values.length >= 1, 'approved settings mutation');
  assert.deepEqual(await themeChanges(), ['dark'], 'Concurrent clicks apply a pending mutation only once.');

  const denied = await beginSettingsApproval('light');
  const staleAllow = await clickRemote(allowed.card, 'Allow once');
  assert.equal(staleAllow[0].type, 4, 'An old approval button is rejected with an ephemeral response.');
  assert.equal(staleAllow[0].data.flags, 64);
  assert.equal((await client.call('agent_approval_read')).id, denied.request.id, 'An old button cannot answer the new pending request.');
  assert.equal((await client.call('settings_read')).theme.mode, 'dark');
  assert.equal((await clickRemote(denied.card, 'Deny'))[0].type, 6);
  await assert.rejects(denied.result, /declin|denied|rejected|not approved/i);
  await approval.waitFor({ state: 'hidden' });
  await waitResolved(denied.card);
  assert.equal(await client.call('agent_approval_read'), null);
  assert.equal((await client.call('settings_read')).theme.mode, 'dark', 'Deny leaves the requested settings unchanged.');
  assert.deepEqual(await themeChanges(), ['dark']);

  const desktopAllowed = await beginSettingsApproval('light');
  await approval.locator('.approval-dialog-actions').getByRole('button', { name: 'Allow once', exact: true }).click();
  approved++; await desktopAllowed.result; await approval.waitFor({ state: 'hidden' });
  await waitResolved(desktopAllowed.card);
  const retiredClick = await clickRemote(desktopAllowed.card, 'Allow once');
  assert.equal(retiredClick[0].type, 4, 'A card retired by the desktop can no longer approve a mutation.');
  assert.equal(retiredClick[0].data.flags, 64);
  assert.equal(await client.call('agent_approval_read'), null);
  assert.equal((await client.call('settings_read')).theme.mode, 'light');
  await until(themeChanges, values => values.length >= 2, 'desktop settings mutation');
  assert.deepEqual(await themeChanges(), ['dark', 'light'], 'Duplicate and retired clicks do not repeat mutation execution.');
  const approvalsSent = (await requests()).filter(request => request.method === 'POST' && /\/messages$/.test(request.path) && request.body.embeds?.[0]?.title.includes('External MCP · settings_write ·'));
  assert.equal(approvalsSent.length, 3, 'Each approval is posted once and resolved by editing its original card.');
  await page.evaluate(() => window.discordMcpThemeUnsubscribe());
  console.log('Discord Allow once and Deny answer real desktop approvals; duplicate and retired buttons cannot execute a mutation again.');

  const localIncoming = text => client.call('conversation_read', { workspacePath: context.workspacePath }).then(history => history.messages.filter(message => message.role === 'user' && message.text.includes(text)));
  const receiveStatus = () => client.call('bridge_discord_status', context).then(statuses => statuses[0]);
  await until(receiveStatus, status => status?.receiving && status.receiveState === 'ready', 'enabled Discord receiver');
  const sendIncoming = (content, patch = {}, copies = 1) => application.evaluate((_electron, { content, patch, copies, guildId, channelId }) => {
    const mock = globalThis.discordMcpSmoke;
    const socket = [...mock.sockets].reverse().find(item => item.readyState === 1);
    if (!socket) throw new Error('The mock gateway is not connected.');
    const message = { id: mock.nextId(), type: 0, guild_id: guildId, channel_id: channelId, content, timestamp: new Date().toISOString(), author: { id: '600000000000000001', username: 'Smoke member', bot: false }, ...patch };
    mock.messages.set(message.id, message);
    for (let index = 0; index < copies; index++) socket.dispatch({ op: 0, t: 'MESSAGE_CREATE', s: Number(message.id.slice(-6)) + index, d: message });
    return message;
  }, { content, patch, copies, guildId, channelId: compactChannelId });
  const ignoredSentinels = ['DISCORD_IGNORED_BOT', 'DISCORD_IGNORED_WEBHOOK', 'DISCORD_IGNORED_PARENT', 'DISCORD_IGNORED_OLD_CHANNEL', 'DISCORD_IGNORED_GUILD'];
  await sendIncoming(ignoredSentinels[0], { author: { id: '300000000000000001', username: 'A bot', bot: true } });
  await sendIncoming(ignoredSentinels[1], { webhook_id: '700000000000000001' });
  await sendIncoming(ignoredSentinels[2], { channel_id: parent.id });
  await sendIncoming(ignoredSentinels[3], { channel_id: connected.channelUrl.split('/').at(-1) });
  await sendIncoming(ignoredSentinels[4], { guild_id: '100000000000000099' });
  const liveText = 'DISCORD_INCOMING_LIVE_SENTINEL';
  const liveMessage = await sendIncoming(liveText, {}, 2);
  const [received] = await until(() => localIncoming(liveText), messages => messages.length === 1, 'Discord user message in conversation_read');
  assert.equal(received.text, `[Discord · Smoke member]\n${liveText}`);
  assert.deepEqual(received.source, { provider: 'discord', id: `${connected.id}:${compactChannelId}:${liveMessage.id}`, channelId: compactChannelId, sender: 'Smoke member' });
  const liveMessageView = page.locator('[data-part="message"].message-user').filter({ hasText: liveText });
  await liveMessageView.waitFor();
  assert.equal(await liveMessageView.count(), 1, 'The same Gateway message appears only once in the desktop conversation.');
  await until(() => client.call('desktop_state'), state => state.agent.phase === 'idle', 'completed isolated harness attempt');
  await until(receiveStatus, status => status.receiveState === 'ready' && status.receivePending === 0, 'persisted incoming delivery');
  const inbox = await client.call('bridge_messages', { id: connected.id });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].externalId, liveMessage.id);
  assert.equal(inbox[0].importStatus, 'auto-queued');
  const receivedHistory = await client.call('conversation_read', { workspacePath: context.workspacePath });
  for (const sentinel of ignoredSentinels) assert.ok(!receivedHistory.messages.some(message => message.text.includes(sentinel)), `${sentinel} must not be delivered.`);
  assert.equal((await localIncoming(liveText)).length, 1);
  assert.deepEqual((await client.call('desktop_state')).agent.queue, [], 'Duplicate Gateway delivery does not queue another turn.');
  console.log('Human Discord thread messages reach the bound desktop conversation once; bot, webhook, parent, old-channel, and wrong-guild messages are ignored.');

  const offlineText = 'DISCORD_INCOMING_OFFLINE_SENTINEL';
  const requestsBeforeOffline = (await requests()).length;
  const offline = await application.evaluate((_electron, { guildId, channelId, content }) => {
    const mock = globalThis.discordMcpSmoke;
    const socket = [...mock.sockets].reverse().find(item => item.readyState === 1);
    if (!socket) throw new Error('The mock gateway is not connected.');
    const previousSockets = mock.sockets.length;
    socket.close(4000);
    const message = { id: mock.nextId(), type: 0, guild_id: guildId, channel_id: channelId, content, timestamp: new Date().toISOString(), author: { id: '600000000000000001', username: 'Smoke member', bot: false } };
    mock.messages.set(message.id, message);
    return { message, previousSockets };
  }, { guildId, channelId: compactChannelId, content: offlineText });
  await until(() => application.evaluate(() => globalThis.discordMcpSmoke.sockets.length), count => count > offline.previousSockets, 'mock Gateway resume');
  await until(receiveStatus, status => status.gateway === 'connected', 'resumed Gateway connection');
  await until(() => localIncoming(offlineText), messages => messages.length === 1, 'REST catchup message in conversation_read');
  const offlineMessageView = page.locator('[data-part="message"].message-user').filter({ hasText: offlineText });
  await offlineMessageView.waitFor();
  assert.equal(await offlineMessageView.count(), 1);
  await until(() => client.call('desktop_state'), state => state.agent.phase === 'idle', 'completed catchup harness attempt');
  await until(receiveStatus, status => status.receiveState === 'ready' && status.receivePending === 0, 'completed REST catchup delivery');
  assert.ok((await requests()).slice(requestsBeforeOffline).some(request => request.method === 'GET' && request.path === `/channels/${compactChannelId}/messages` && request.query?.limit === '100' && request.query.after), 'Gateway resume must request messages after the persisted cursor.');
  await application.evaluate((_electron, messages) => {
    const socket = [...globalThis.discordMcpSmoke.sockets].reverse().find(item => item.readyState === 1);
    if (!socket) throw new Error('The mock gateway is not connected.');
    for (const message of messages) socket.dispatch({ op: 0, t: 'MESSAGE_CREATE', s: Number(message.id.slice(-6)), d: message });
  }, [liveMessage, offline.message]);
  const persistedInbox = await until(() => readFile(join(userData, 'bridges', 'discord-inbound.json'), 'utf8').then(JSON.parse), value => value.destinations.some(destination => destination.binding.channelId === compactChannelId && destination.items.filter(item => item.state === 'delivered').length === 2), 'durable Discord receive records');
  const delivered = persistedInbox.destinations.find(destination => destination.binding.channelId === compactChannelId).items;
  assert.deepEqual(delivered.map(item => item.message.externalId), [liveMessage.id, offline.message.id]);
  assert.equal((await client.call('bridge_messages', { id: connected.id })).length, 2);
  assert.equal((await localIncoming(liveText)).length, 1);
  assert.equal((await localIncoming(offlineText)).length, 1);
  assert.equal(await liveMessageView.count(), 1);
  assert.equal(await offlineMessageView.count(), 1);
  assert.deepEqual((await client.call('desktop_state')).agent.queue, []);
  console.log('Gateway resume catches up an offline message through REST; MCP, UI, and durable receipt records agree without replay duplicates.');

  const protocol = async () => (await readFile(join(control, 'protocol.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const textOf = message => [message.content, ...(message.embeds ?? []).flatMap(embed => [embed.title, embed.description])].filter(Boolean).join('\n');
  const outgoing = () => requests().then(values => values.filter(request => ['POST', 'PATCH'].includes(request.method) && /\/messages(?:\/\d+)?$/.test(request.path)));
  const remoteCard = async (marker, title) => {
    const matches = message => message.author?.bot && message.channel_id === compactChannelId && message.embeds?.[0]?.title.startsWith(title) && textOf(message).includes(marker);
    const values = await until(remoteMessages, messages => messages.some(matches), `${title} card for ${marker}`);
    const card = values.find(matches);
    assert.deepEqual(card.allowed_mentions, { parse: [], replied_user: false });
    return card;
  };
  const turnFor = async marker => {
    const packets = await until(protocol, packets => packets.some(packet => packet.method === 'local/started' && packet.prompt.includes(marker)), `fake provider turn for ${marker}`);
    return packets.find(packet => packet.method === 'local/started' && packet.prompt.includes(marker)).ordinal;
  };
  const verifyTurnPublication = async ordinal => {
    const replyText = `DISCORD_FAKE_REPLY_${ordinal}`, toolText = `DISCORD_FAKE_TOOL_RESULT_${ordinal}`;
    const local = await until(() => client.call('conversation_read', { workspacePath: context.workspacePath }), history => history.messages.some(message => message.text === replyText) && history.notifications.some(item => item.text === toolText), `local reply and tool for turn ${ordinal}`);
    assert.equal(local.messages.find(message => message.text === replyText).source, undefined, 'An assistant answer is a new local message, even when Discord initiated its turn.');
    await remoteCard(replyText, 'Reply');
    const postedTool = await remoteCard(`DISCORD_FAKE_TOOL_${ordinal}`, 'Tool call');
    const completedTools = await until(remoteMessages, values => values.some(message => message.id === postedTool.id && /completed/i.test(message.embeds?.[0]?.title ?? '')), `completed tool card for turn ${ordinal}`);
    const tool = completedTools.find(message => message.id === postedTool.id);
    assert.deepEqual(buttons(tool).map(button => button.label), ['Expand details']);
    assert.equal((await clickRemote(tool, 'Expand details'))[0].type, 6);
    await until(remoteMessages, messages => messages.some(message => message.id === tool.id && textOf(message).includes(toolText)), `published tool result for turn ${ordinal}`);
  };
  for (const text of [liveText, offlineText]) {
    await verifyTurnPublication(await turnFor(text));
    assert.ok(!(await outgoing()).some(request => textOf(request.body).includes(text)), 'Discord inbound messages must not be echoed back as outbound cards.');
  }
  const localTask = 'DISCORD_OUTBOUND_LOCAL_SENTINEL';
  const composer = page.locator('[data-part="composer"]');
  const sendLocal = async text => {
    await until(() => client.call('desktop_state'), state => state.agent.phase === 'idle', 'idle conversation before local task');
    await composer.locator('textarea').fill(text);
    await composer.locator('.send-button:not(.stop)').click();
    const ordinal = await turnFor(text);
    const [message] = await until(() => localIncoming(text), messages => messages.length === 1, 'local composer message in conversation_read');
    assert.equal(message.source, undefined, 'Composer input must not inherit the preceding Discord source.');
    assert.equal((await client.call('desktop_state')).context.conversationId, context.conversationId);
    return ordinal;
  };
  const localTurn = await sendLocal(localTask);
  await remoteCard(localTask, 'You');
  await verifyTurnPublication(localTurn);
  await until(() => client.call('desktop_state'), state => state.agent.phase === 'idle', 'local composer turn completed');
  assert.equal((await receiveStatus()).channelUrl, compact.channelUrl, 'Both directions keep the same connected Discord thread.');
  console.log('On the same connection, Discord turns publish their replies and tools without echoing input; a subsequent desktop composer turn publishes its user message, reply, and tool result.');

  const retryTask = 'DISCORD_OUTBOUND_RETRY_SENTINEL', retryDelayMs = 2000;
  await application.evaluate((_electron, { marker, delayMs }) => { globalThis.discordMcpSmoke.rateLimit = { marker, delayMs, remaining: 1 }; }, { marker: retryTask, delayMs: retryDelayMs });
  const retryTurn = await sendLocal(retryTask);
  const retrying = await until(receiveStatus, status => status.rateLimited === true && !!status.retryAt, 'outbound 429 retry status');
  const retryAt = retrying.retryAt;
  const failedPost = (await outgoing()).find(request => request.status === 429 && textOf(request.body).includes(retryTask));
  assert.ok(failedPost);
  assert.ok(Date.parse(retryAt) >= failedPost.at + retryDelayMs - 5);
  const sampleUntil = Date.now() + 400;
  await until(async () => {
    const status = await receiveStatus();
    assert.equal(status.retryAt, retryAt, 'Streamed tool events must not move the persisted retry deadline.');
    return Date.now();
  }, time => time >= sampleUntil, 'stable retry deadline during tool event burst');
  await remoteCard(retryTask, 'You');
  const attempts = (await outgoing()).filter(request => request.method === 'POST' && textOf(request.body).includes(retryTask));
  assert.equal(attempts.length, 2, 'One failed post is retried once after the advertised cooldown.');
  assert.ok(attempts[1].at - attempts[0].at >= retryDelayMs - 5, 'The uploader must respect Discord retry_after.');
  assert.equal((await client.call('desktop_state')).agent.phase, 'running', 'Automatic retry must recover while tool events are still streaming.');
  await verifyTurnPublication(retryTurn);
  await until(() => client.call('desktop_state'), state => state.agent.phase === 'idle', 'burst turn completed');
  await until(receiveStatus, status => !status.error && !status.retryAt && !status.rateLimited, 'recovered outbound status');
  for (const text of [liveText, offlineText]) assert.ok(!(await outgoing()).some(request => textOf(request.body).includes(text)));
  console.log('A real 429 response retains one retry deadline through 300 tool events, retries during the active turn, and clears the error after publishing the local user, reply, and final tool output.');

  await allow('bridge_discord_disconnect', context);
  await client.call('conversation_new', { workspacePath: context.workspacePath });
  const secondState = await until(() => client.call('desktop_state'), value => value.context.conversationId !== context.conversationId && value.agent.phase === 'idle' && !value.busy, 'second local conversation');
  const secondContext = { workspacePath: secondState.context.workspacePath, conversationId: secondState.context.conversationId };
  const secondTitle = 'Discord MCP Background Conversation', secondTask = 'DISCORD_BACKGROUND_ONLY_SENTINEL';
  await allow('conversation_rename', { id: secondContext.conversationId, title: secondTitle });
  await composer.locator('textarea').fill(secondTask);
  await composer.locator('.send-button:not(.stop)').click();
  const secondTurn = await turnFor(secondTask);
  await until(() => client.call('conversation_read', { workspacePath: secondContext.workspacePath }), value => value.messages.some(message => message.text === `DISCORD_FAKE_REPLY_${secondTurn}`), 'second conversation local history');
  await until(() => client.call('desktop_state'), value => value.agent.phase === 'idle' && !value.busy, 'second conversation completed turn');
  await client.call('conversation_select', { id: context.conversationId });
  const foregroundUnchanged = async () => {
    const current = await client.call('desktop_state');
    assert.equal(current.context.workspacePath, context.workspacePath);
    assert.equal(current.context.conversationId, context.conversationId);
  };
  await foregroundUnchanged();
  assert.deepEqual(await client.call('bridge_discord_status', secondContext), []);
  await foregroundUnchanged();
  const [secondConnection] = await allow('bridge_discord_connect', secondContext);
  assert.equal(secondConnection.workspacePath, secondContext.workspacePath);
  assert.equal(secondConnection.conversationId, secondContext.conversationId);
  assert.equal(secondConnection.name, secondTitle);
  assert.equal(secondConnection.uploadState, 'pending');
  const secondChannelId = secondConnection.channelUrl.split('/').at(-1);
  assert.notEqual(secondChannelId, compactChannelId);
  const secondThread = (await channels()).find(channel => channel.id === secondChannelId);
  assert.equal(secondThread.type, 11);
  assert.ok(secondThread.name.startsWith(`${secondTitle}-`));
  assert.equal(secondThread.parent_id, parent.id, 'Conversations in one project reuse the compact parent channel.');
  await foregroundUnchanged();
  const secondPending = (await client.call('bridge_discord_status', secondContext))[0];
  assert.equal(secondPending.uploadState, 'pending');
  await foregroundUnchanged();
  const secondBeforeConfirmation = (await remoteMessages()).filter(message => message.channel_id === secondChannelId);
  assert.equal(secondBeforeConfirmation.length, 1, 'A background conversation posts only its consent card before confirmation.');
  const secondConfirmation = secondBeforeConfirmation[0];
  assert.deepEqual(buttons(secondConfirmation).map(button => button.label), ['Upload', 'Not now']);
  assert.ok(!textOf(secondConfirmation).includes(secondTask));
  await until(() => client.call('bridge_discord_status', secondContext), statuses => statuses[0]?.gateway === 'connected', 'background connection Gateway');
  assert.equal((await clickRemote(secondConfirmation, 'Upload'))[0].type, 6);
  await until(() => client.call('bridge_discord_status', secondContext), statuses => statuses[0]?.uploadState === 'enabled', 'background upload confirmation');
  const backgroundCards = await until(remoteMessages, values => values.some(message => message.channel_id === secondChannelId && message.embeds?.[0]?.title.startsWith('You') && textOf(message).includes(secondTask))
    && values.some(message => message.channel_id === secondChannelId && textOf(message).includes(`DISCORD_FAKE_REPLY_${secondTurn}`))
    && values.some(message => message.channel_id === secondChannelId && textOf(message).includes(`DISCORD_FAKE_TOOL_${secondTurn}`)), 'background transcript publication');
  const backgroundText = backgroundCards.filter(message => message.channel_id === secondChannelId).map(textOf).join('\n');
  for (const marker of ['LOCAL_ONLY_SENTINEL', localTask, retryTask, liveText, offlineText]) assert.ok(!backgroundText.includes(marker), `Foreground history ${marker} must not leak into the background destination.`);
  await foregroundUnchanged();
  const beforeMismatchedTarget = (await requests()).length;
  for (const name of expectedTools.slice(2)) await assert.rejects(client.call(name, { workspacePath: context.workspacePath, conversationId: secondContext.conversationId }), /conversation.*changed|changed.*conversation|已切换/i);
  assert.equal((await requests()).length, beforeMismatchedTarget, 'A mismatched background identity performs no Discord request.');
  assert.equal(await client.call('agent_approval_read'), null);
  assert.equal((await allow('bridge_discord_disconnect', secondContext))[0].uploadState, 'paused');
  assert.equal((await client.call('bridge_discord_status', secondContext))[0].uploadState, 'paused');
  await foregroundUnchanged();
  console.log('Foreground A connects, confirms, reads, and pauses conversation B by explicit identity without changing selection; B uploads only its own user, reply, and tool history.');

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(await application.evaluate(() => globalThis.discordMcpSmoke.errors), []);
  console.log(JSON.stringify({ ok: true, stdio: true, mockDiscordOnly: true, mockModelOnly: true, tools: expectedTools.length, uiApprovals: approved, sharedSettings: true, channelMode: true, compactMode: true, pendingUntilRemoteConfirmation: true, noHistoryBeforeConfirmation: true, classifiedCards: true, collapsedToolCards: true, paginatedToolDetails: true, approvalLifecycleEdits: true, remoteApprovalAllowed: true, remoteApprovalDenied: true, duplicateApprovalRejected: true, retiredApprovalRejected: true, destinationReuse: true, wrongConversationRejected: true, incomingVisibleInMcpAndUi: true, incomingDuplicateRejected: true, incomingDestinationIsolated: true, incomingBotAndWebhookRejected: true, offlineRestCatchup: true, durableReceiveRecords: true, inboundWithoutEcho: true, sameConnectionBidirectional: true, localComposerPublication: true, assistantAndToolPublication: true, automaticRetryDuringEventBurst: true, backgroundConversationMcp: true, foregroundSelectionPreserved: true, backgroundHistoryIsolated: true }));
} finally {
  client?.close();
  try { await application?.close(); } finally { await rm(temporary, { recursive: true, force: true }); }
}

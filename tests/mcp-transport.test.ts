import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { request as httpRequest } from 'node:http';
import { DesktopMcpBridge, MCP_MAX_INPUT_BYTES, MCP_MAX_OUTPUT_BYTES, type DesktopMcpConnection } from '../src/main/mcp-bridge';

const definitions = [{ name: 'workspace_state', description: 'Read the workspace.', inputSchema: { type: 'object', properties: {} } }, { name: 'fail', inputSchema: { type: 'object' } }];

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-mcp-'));
  const file = join(directory, 'connection.json');
  const calls: { name: string; args: Record<string, unknown>; context: unknown }[] = [];
  const bridge = new DesktopMcpBridge(async (name, args, context) => {
    calls.push({ name, args, context });
    if (name === 'fail') throw new Error('The workspace is busy.');
    if (args.oversized === true) return 'x'.repeat(MCP_MAX_OUTPUT_BYTES);
    return { cwd: context?.workspacePath ?? '/workspace', selected: args.selected ?? null };
  }, definitions);
  t.after(async () => { await bridge.stop(); await rm(directory, { recursive: true, force: true }); });
  await bridge.start(file);
  const connection: DesktopMcpConnection = JSON.parse(await readFile(file, 'utf8'));
  const url = `http://127.0.0.1:${connection.port}`;
  const headers = { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' };
  return { directory, file, calls, bridge, connection, url, headers };
}

test('the bridge writes a private descriptor and authenticates every operation before dispatch', async t => {
  const { file, calls, bridge, connection, url, headers } = await fixture(t);
  assert.equal(connection.version, 1);
  assert.equal(connection.pid, process.pid);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await fetch(`${url}/tools`)).status, 401);
  assert.equal((await fetch(`${url}/tools`, { headers: { ...headers, Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(`${url}/tools`, { headers: { ...headers, Origin: 'https://untrusted.example' } })).status, 401);
  const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`${url}/tools`, { headers: { ...headers, Host: 'untrusted.example' } }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject); request.end();
  });
  assert.equal(wrongHost, 401);
  assert.deepEqual(await (await fetch(`${url}/tools`, { headers })).json(), { tools: definitions });
  const response = await fetch(`${url}/call`, { method: 'POST', headers, body: JSON.stringify({ name: 'workspace_state', arguments: { selected: 'step-one' }, context: { workspacePath: '/worktrees/one' } }) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { result: { cwd: '/worktrees/one', selected: 'step-one' } });
  assert.deepEqual(calls, [{ name: 'workspace_state', args: { selected: 'step-one' }, context: { workspacePath: '/worktrees/one' } }]);
  await bridge.stop();
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  await assert.rejects(fetch(`${url}/tools`, { headers }));
});

test('the bridge rejects malformed tools, contexts, and oversized input without dispatching', async t => {
  const { calls, url, headers } = await fixture(t);
  for (const body of ['not JSON', JSON.stringify({ name: 'unknown' }), JSON.stringify({ name: 'workspace_state', arguments: [] }), JSON.stringify({ name: 'workspace_state', context: { workspacePath: '../another' } }), JSON.stringify({ name: 'workspace_state', context: { extra: 'value' } })]) {
    assert.equal((await fetch(`${url}/call`, { method: 'POST', headers, body })).status, 400);
  }
  const oversized = JSON.stringify({ name: 'workspace_state', arguments: { value: 'x'.repeat(MCP_MAX_INPUT_BYTES) } });
  assert.equal((await fetch(`${url}/call`, { method: 'POST', headers, body: oversized })).status, 413);
  assert.deepEqual(calls, []);
  const failure = await fetch(`${url}/call`, { method: 'POST', headers, body: JSON.stringify({ name: 'fail' }) });
  assert.equal(failure.status, 500);
  assert.deepEqual(await failure.json(), { error: 'The workspace is busy.' });
  const oversizedResult = await fetch(`${url}/call`, { method: 'POST', headers, body: JSON.stringify({ name: 'workspace_state', arguments: { oversized: true } }) });
  assert.equal(oversizedResult.status, 500);
  assert.match((await oversizedResult.json() as { error: string }).error, /response limit/);
});

test('stopping an old bridge preserves a replacement connection descriptor', async t => {
  const { file, bridge, connection } = await fixture(t);
  const replacement = { ...connection, token: 'a-new-owner-token' };
  await writeFile(file, JSON.stringify(replacement), { mode: 0o600 });
  await bridge.stop();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), replacement);
});

test('disconnecting a question request cancels its pending desktop wait', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-question-transport-'));
  let started!: () => void, cancelled!: () => void;
  const start = new Promise<void>(resolve => { started = resolve; });
  const cancellation = new Promise<void>(resolve => { cancelled = resolve; });
  const bridge = new DesktopMcpBridge(async (_name, _args, _context, signal) => {
    started();
    return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => { cancelled(); reject(new Error('Question cancelled.')); }, { once: true }));
  }, [{ name: 'ask_user', inputSchema: { type: 'object' } }]);
  t.after(async () => { await bridge.stop(); await rm(directory, { recursive: true, force: true }); });
  const file = join(directory, 'connection.json'); await bridge.start(file);
  const info = JSON.parse(await readFile(file, 'utf8')) as DesktopMcpConnection;
  const controller = new AbortController();
  const request = fetch(`http://127.0.0.1:${info.port}/call`, { method: 'POST', signal: controller.signal, headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'ask_user', arguments: { question: 'Continue?' } }) });
  const rejected = assert.rejects(request);
  await start; controller.abort(); await rejected; await cancellation;
});

function stdio(t: TestContext, file: string, workspace?: string, launch?: { executable: string; args: string[]; env?: NodeJS.ProcessEnv }) {
  const child: ChildProcessWithoutNullStreams = spawn(launch?.executable ?? process.execPath, launch?.args ?? ['--import', 'tsx', resolve('src/main/mcp-stdio.ts'), '--connection', file], {
    env: { ...process.env, ...launch?.env, ...(workspace ? { AGENT_GIT_WORKSPACE: workspace } : {}) }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill('SIGTERM'); });
  const packets: any[] = [];
  const waiting = new Map<unknown, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  let buffer = '', stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  child.stdout.on('data', chunk => {
    buffer += String(chunk);
    let end: number;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const packet = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      const waiter = waiting.get(packet.id);
      if (waiter) { waiting.delete(packet.id); clearTimeout(waiter.timer); waiter.resolve(packet); }
      else packets.push(packet);
    }
  });
  child.once('exit', code => { for (const waiter of waiting.values()) { clearTimeout(waiter.timer); waiter.reject(new Error(`MCP exited with ${code}: ${stderr}`)); } waiting.clear(); });
  const receive = (id: unknown): Promise<any> => {
    const index = packets.findIndex(packet => packet.id === id);
    if (index !== -1) return Promise.resolve(packets.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`MCP response ${String(id)} timed out: ${stderr}`)); }, 10_000);
      waiting.set(id, { resolve, reject, timer });
    });
  };
  const send = (packet: unknown) => child.stdin.write(`${JSON.stringify(packet)}\n`);
  const request = (id: number, method: string, params?: unknown) => { send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }); return receive(id); };
  const initialize = () => request(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'transport-test', version: '1.0.0' } });
  return { child, request, initialize, send, receive, stderr: () => stderr };
}

test('stdio negotiates MCP, forwards context, and returns tool errors without corrupting stdout', async t => {
  const { file, calls } = await fixture(t);
  const client = stdio(t, file, '/worktrees/current');
  assert.equal((await client.request(0, 'tools/list')).error.code, -32000);
  const initialized = await client.initialize();
  assert.equal(initialized.result.protocolVersion, '2025-03-26');
  assert.equal(initialized.result.serverInfo.name, 'agent_git_desktop');
  client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.deepEqual((await client.request(2, 'tools/list')).result.tools, definitions);
  assert.deepEqual((await client.request(3, 'ping')).result, {});
  const called = await client.request(4, 'tools/call', { name: 'workspace_state', arguments: { selected: 'step-two' } });
  assert.equal(called.result.isError, false);
  assert.deepEqual(JSON.parse(called.result.content[0].text), { cwd: '/worktrees/current', selected: 'step-two' });
  assert.equal(calls[0].name, 'workspace_state');
  const failed = await client.request(5, 'tools/call', { name: 'fail', arguments: {} });
  assert.equal(failed.result.isError, true);
  assert.equal(failed.result.content[0].text, 'The workspace is busy.');
  assert.equal((await client.request(6, 'unknown/method')).error.code, -32601);
  assert.equal((await client.request(7, 'tools/call', { name: 'workspace_state', arguments: [] })).error.code, -32602);
  client.child.stdin.write('malformed JSON\n');
  assert.equal((await client.receive(null)).error.code, -32700);
  assert.equal(client.stderr(), '');
});

test('stdio refuses a connection descriptor readable by other users', async t => {
  const { file } = await fixture(t);
  const { chmod } = await import('node:fs/promises');
  await chmod(file, 0o644);
  const client = stdio(t, file);
  await client.initialize();
  const result = await client.request(2, 'tools/call', { name: 'workspace_state' });
  assert.equal(result.result.isError, true);
  assert.match(result.result.content[0].text, /accessible only to that user/);
});

for (const ending of ['cancel', 'eof'] as const) test(`stdio ${ending} cancels an outstanding human question`, { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-question-stdio-'));
  const file = join(directory, 'connection.json');
  let started!: () => void, cancelled!: () => void;
  const start = new Promise<void>(resolve => { started = resolve; });
  const cancellation = new Promise<void>(resolve => { cancelled = resolve; });
  const bridge = new DesktopMcpBridge(async (name, _args, _context, signal) => {
    assert.equal(name, 'ask_user');
    started();
    return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => { cancelled(); reject(new Error('Question cancelled.')); }, { once: true }));
  }, [{ name: 'ask_user', inputSchema: { type: 'object' } }]);
  t.after(async () => { await bridge.stop(); await rm(directory, { recursive: true, force: true }); });
  await bridge.start(file);
  const client = stdio(t, file, '/worktrees/current');
  await client.initialize();
  client.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask_user', arguments: { question: 'Which change should remain?' } } });
  await start;
  assert.deepEqual((await client.request(3, 'ping')).result, {});
  if (ending === 'cancel') {
    client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
    await cancellation;
    assert.deepEqual((await client.request(4, 'ping')).result, {});
  } else {
    const exited = new Promise<number | null>(resolve => client.child.once('exit', resolve));
    client.child.stdin.end();
    await cancellation;
    assert.equal(await exited, 0);
  }
  assert.equal(client.stderr(), '');
});

test('the bundled stdio executable runs with Electron in Node mode and exits cleanly on EOF', async t => {
  const { directory, file } = await fixture(t);
  const bundle = join(directory, 'mcp-stdio.cjs');
  await build({ entryPoints: ['src/main/mcp-stdio.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', target: 'node22' });
  const executable = (await import('electron')).default as unknown as string;
  const client = stdio(t, file, undefined, { executable, args: [bundle], env: { ELECTRON_RUN_AS_NODE: '1', AGENT_GIT_MCP_CONNECTION: file } });
  await client.initialize();
  assert.deepEqual((await client.request(2, 'tools/list')).result.tools, definitions);
  const exited = new Promise<number | null>(resolve => client.child.once('exit', resolve));
  client.child.stdin.end();
  assert.equal(await exited, 0);
  assert.equal(client.stderr(), '');
});

test('oversized stdio input terminates with a bounded diagnostic instead of forwarding a call', async t => {
  const { file, calls } = await fixture(t);
  const client = stdio(t, file);
  client.child.stdin.on('error', () => {});
  const exited = new Promise<number | null>(resolve => client.child.once('exit', resolve));
  client.child.stdin.end('x'.repeat(MCP_MAX_INPUT_BYTES + 1));
  assert.equal(await exited, 1);
  assert.match(client.stderr(), /input limit/);
  assert.ok(client.stderr().length < 200);
  assert.deepEqual(calls, []);
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { resolveCommand } from '../src/main/process';

// This probe starts local ephemeral threads and never requests a model turn.
const executable = await resolveCommand('codex');
assert.ok(executable, 'Codex is not installed.');
const directory = await mkdtemp(join(tmpdir(), 'agent-git-mcp-config-'));
const fixture = join(directory, 'fixture.cjs');
await writeFile(fixture, `
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const packet = JSON.parse(line);
  if (packet.id === undefined) return;
  const result = packet.method === 'initialize'
    ? { protocolVersion: packet.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local_config_probe', version: '1.0.0' } }
    : packet.method === 'tools/list'
      ? { tools: [{ name: 'probe_state', description: 'Read the local test fixture.', inputSchema: { type: 'object', properties: {} } }] }
      : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: packet.id, result }) + '\\n');
});
`);

function client(args: string[] = []) {
  const child = spawn(executable!, ['app-server', '--stdio', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  const requests = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  let sequence = 0;
  const closed = new Promise<void>(resolve => child.once('close', () => {
    for (const request of requests.values()) { clearTimeout(request.timer); request.reject(new Error('Codex app-server closed.')); }
    requests.clear(); resolve();
  }));
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const packet = JSON.parse(line), pending = requests.get(packet.id);
    if (!pending) return;
    clearTimeout(pending.timer); requests.delete(packet.id);
    if (packet.error) pending.reject(new Error(packet.error.message)); else pending.resolve(packet.result);
  });
  child.stderr.resume();
  const request = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { requests.delete(id); reject(new Error(`Timed out: ${method}`)); }, 20_000);
    requests.set(id, { resolve, reject, timer }); child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  return {
    request,
    async connect() {
      await request('initialize', { clientInfo: { name: 'agent_git_mcp_probe', version: '0.1.0' }, capabilities: null });
      child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
    },
    async close() {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
      try { await closed; } finally { clearTimeout(timer); lines.close(); }
    },
  };
}

let current = client();
try {
  await current.connect();
  const baseline = await current.request('config/read', { includeLayers: false });
  const disabled = Object.fromEntries(Object.keys(baseline.config.mcp_servers ?? {}).map(name => [name, { enabled: false }]));
  await current.close();
  // A separate inherited fixture proves the per-thread override preserves other servers.
  const overrides = Object.keys(disabled).flatMap(name => ['-c', `mcp_servers.${name}.enabled=false`]);
  overrides.push('-c', `mcp_servers.agent_git_sentinel={command=${JSON.stringify(process.execPath)},args=[${JSON.stringify(fixture)}]}`);
  current = client(overrides); await current.connect();
  const config = { 'mcp_servers.agent_git': { command: process.execPath, args: [fixture], env: { AGENT_GIT_WORKSPACE: directory } } };
  const started = await current.request('thread/start', { cwd: directory, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', config });
  for (const name of ['agent_git', 'agent_git_sentinel']) {
    const status = await current.request('mcpServerStatus/list', { threadId: started.thread.id, serverName: name });
    assert.equal(status.data.length, 1); assert.equal(status.data[0].name, name);
    assert.ok(status.data[0].tools.probe_state); assert.equal(status.data[0].toolsError, null);
  }
  const effective = await current.request('config/read', { includeLayers: false, cwd: directory });
  const reviewerConfig = { mcp_servers: Object.fromEntries(Object.entries(effective.config.mcp_servers ?? {}).map(([name, value]) => {
    const server = value as Record<string, unknown>;
    return [name, { ...(typeof server.command === 'string' ? { command: server.command } : { url: server.url }), enabled: false }];
  })), web_search: 'disabled' };
  const reviewed = await current.request('thread/start', { cwd: directory, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', config: reviewerConfig });
  const reviewedStatus = await current.request('mcpServerStatus/list', { threadId: reviewed.thread.id, limit: 100 });
  for (const name of Object.keys(effective.config.mcp_servers ?? {})) {
    const status = reviewedStatus.data.find((server: any) => server.name === name);
    assert.equal(status?.runtimeStatus, 'disabled', `The reviewer must disable ${name}.`);
    assert.deepEqual(status.tools, {});
  }
  assert.equal(reviewedStatus.data.some((server: any) => server.name === 'agent_git'), false);
  console.log(JSON.stringify({ ok: true, additiveRegistration: true, existingServerPreserved: true, readOnlyMcpDisabled: true, modelTurns: 0 }));
} finally { await current.close(); await rm(directory, { recursive: true, force: true }); }

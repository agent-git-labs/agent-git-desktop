import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { request as httpRequest } from 'node:http';
import { MCP_MAX_INPUT_BYTES, MCP_MAX_OUTPUT_BYTES, type DesktopMcpConnection } from './mcp-bridge';

type Id = string | number | null;
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const errorMessage = (error: unknown) => error instanceof Error ? error.message.slice(0, 4096) : 'The desktop MCP operation failed.';

/** Stdio is exclusively newline-delimited MCP JSON-RPC; diagnostics use stderr. */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let connectionFile = process.env.AGENT_GIT_MCP_CONNECTION;
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== '--connection' || !args[index + 1]) throw new Error('Usage: mcp-stdio --connection <absolute connection file>');
    connectionFile = args[++index];
  }
  if (!connectionFile || !isAbsolute(connectionFile)) throw new Error('Provide an absolute --connection path or AGENT_GIT_MCP_CONNECTION.');
  const workspacePath = process.env.AGENT_GIT_WORKSPACE;
  if (workspacePath && (!isAbsolute(workspacePath) || workspacePath.includes('\0') || workspacePath.length > 4096)) throw new Error('AGENT_GIT_WORKSPACE must be an absolute workspace path.');
  // A desktop-launched harness carries this capability so the router can tell its already
  // confirmed tool calls from an external client that only holds the connection token.
  const session = process.env.AGENT_GIT_SESSION;
  if (session && !/^[A-Za-z0-9_-]{1,256}$/.test(session)) throw new Error('AGENT_GIT_SESSION must be an opaque capability token.');
  let initialized = false;
  let stopping = false;
  const requests = new Map<Id, AbortController>();
  const send = (packet: unknown) => {
    if (stopping || process.stdout.destroyed) return;
    const output = JSON.stringify(packet);
    if (Buffer.byteLength(output) > MCP_MAX_OUTPUT_BYTES) throw new Error('The MCP response exceeds the output limit.');
    process.stdout.write(`${output}\n`);
  };
  const failure = (id: Id, code: number, message: string) => send({ jsonrpc: '2.0', id, error: { code, message } });
  const callBridge = async (path: '/tools' | '/call', body?: unknown, signal?: AbortSignal, waitForUser = false, progressToken?: string | number): Promise<Record<string, unknown>> => {
    const info = await stat(connectionFile);
    if (!info.isFile() || info.size > 4096 || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())))) throw new Error('The MCP connection file must be owned by the current user and accessible only to that user.');
    const descriptor = JSON.parse(await readFile(connectionFile, 'utf8')) as DesktopMcpConnection;
    if (descriptor.version !== 1 || !Number.isInteger(descriptor.port) || descriptor.port < 1 || descriptor.port > 65535 || !Number.isInteger(descriptor.pid) || !/^[A-Za-z0-9_-]{43}$/.test(descriptor.token)) throw new Error('The desktop MCP connection file is invalid.');
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    if (waitForUser && signal && progressToken !== undefined) {
      let progress = 0;
      heartbeat = setInterval(() => {
        if (!signal.aborted) send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: ++progress, message: 'Waiting for the user to answer in Agent Git.' } });
      }, 30_000);
      heartbeat.unref();
    }
    if (waitForUser) {
      // Human input must not inherit fetch's short response-header deadline.
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const payload = JSON.stringify(body);
        const request = httpRequest({ hostname: '127.0.0.1', port: descriptor.port, path, method: 'POST', signal, headers: { Authorization: `Bearer ${descriptor.token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, response => {
          const chunks: Buffer[] = []; let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MCP_MAX_OUTPUT_BYTES) { request.destroy(new Error('The application result exceeds the MCP response limit.')); return; }
            chunks.push(chunk);
          });
          response.once('error', reject);
          response.once('end', () => {
            try {
              const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (!object(result)) throw new Error('The desktop MCP bridge returned an invalid response.');
              if (response.statusCode !== 200) throw new Error(typeof result.error === 'string' ? result.error : 'The desktop question was rejected.');
              resolve(result);
            } catch (error) { reject(error); }
          });
        });
        request.once('error', reject); request.end(payload);
      }).finally(() => { if (heartbeat) clearInterval(heartbeat); });
    }
    const response = await fetch(`http://127.0.0.1:${descriptor.port}${path}`, {
      method: path === '/tools' ? 'GET' : 'POST', headers: { Authorization: `Bearer ${descriptor.token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: waitForUser ? signal : signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000), redirect: 'error',
    }).finally(() => { if (heartbeat) clearInterval(heartbeat); });
    const reader = response.body?.getReader();
    if (!reader) throw new Error('The desktop MCP bridge returned an empty response.');
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MCP_MAX_OUTPUT_BYTES) throw new Error('The application result exceeds the MCP response limit.');
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!object(result)) throw new Error('The desktop MCP bridge returned an invalid response.');
    if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : `The desktop MCP bridge rejected the request (${response.status}).`);
    return result;
  };
  const processPacket = async (value: unknown) => {
    if (!object(value) || value.jsonrpc !== '2.0' || typeof value.method !== 'string' || (Object.hasOwn(value, 'id') && value.id !== null && typeof value.id !== 'string' && !(typeof value.id === 'number' && Number.isSafeInteger(value.id)))) {
      failure(null, -32600, 'Invalid JSON-RPC request.'); return;
    }
    if (!Object.hasOwn(value, 'id')) {
      if (value.method === 'notifications/cancelled' && object(value.params)) requests.get(value.params.requestId as Id)?.abort();
      return;
    }
    const id = value.id as Id;
    if (value.params !== undefined && !object(value.params)) { failure(id, -32602, 'Invalid request parameters.'); return; }
    const params = (value.params ?? {}) as Record<string, unknown>;
    if (value.method === 'initialize') {
      if (initialized) { failure(id, -32600, 'MCP has already been initialized.'); return; }
      if (typeof params.protocolVersion !== 'string' || !object(params.capabilities) || !object(params.clientInfo)) { failure(id, -32602, 'Invalid initialization parameters.'); return; }
      initialized = true;
      send({ jsonrpc: '2.0', id, result: { protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'agent_git_desktop', version: '0.1.0' }, instructions: 'Use these tools to inspect and operate the running Agent Git desktop application. Read its current state before making changes.' } });
      return;
    }
    if (value.method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return; }
    if (!initialized) { failure(id, -32000, 'Initialize MCP before calling tools.'); return; }
    if (!['tools/list', 'tools/call'].includes(value.method)) { failure(id, -32601, 'Method not found.'); return; }
    if (value.method === 'tools/list' && params.cursor !== undefined) { failure(id, -32602, 'This server does not paginate its tool list.'); return; }
    if (value.method === 'tools/call' && (typeof params.name !== 'string' || !/^[\w.-]{1,128}$/.test(params.name) || (params.arguments !== undefined && !object(params.arguments)))) { failure(id, -32602, 'Invalid tool call parameters.'); return; }
    if (requests.has(id) || requests.size >= 16) { failure(id, -32000, 'The request ID is in use or too many calls are in progress.'); return; }
    const controller = new AbortController(); requests.set(id, controller);
    try {
      if (value.method === 'tools/list') {
        const result = await callBridge('/tools', undefined, controller.signal);
        if (!Array.isArray(result.tools)) throw new Error('The desktop MCP bridge returned an invalid tool list.');
        if (!controller.signal.aborted) send({ jsonrpc: '2.0', id, result: { tools: result.tools } });
      } else {
        const progressToken = object(params._meta) && (typeof params._meta.progressToken === 'string' || typeof params._meta.progressToken === 'number') ? params._meta.progressToken : undefined;
        // An unbound stdio client may legitimately be waiting on an external-mutation approval.
        // Do not apply the normal 120-second transport deadline to that human protocol; MCP
        // cancellation remains wired to the bridge AbortSignal and emits progress when supported.
        const mayWaitForHuman = params.name === 'ask_user' || !session;
        const result = await callBridge('/call', { name: params.name, arguments: params.arguments ?? {}, ...(workspacePath || session ? { context: { ...(workspacePath ? { workspacePath } : {}), ...(session ? { session } : {}) } } : {}) }, controller.signal, mayWaitForHuman, progressToken);
        if (!controller.signal.aborted) send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result.result ?? null) }], isError: false } });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (value.method === 'tools/call') send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: errorMessage(error) }], isError: true } });
        else failure(id, -32603, errorMessage(error));
      }
    } finally { requests.delete(id); }
  };
  let pending = Buffer.alloc(0);
  const active = new Set<Promise<void>>();
  const queue = (packet: unknown) => {
    const operation = processPacket(packet).catch(error => { process.stderr.write(`${errorMessage(error)}\n`); process.exitCode = 1; });
    active.add(operation); void operation.finally(() => active.delete(operation));
  };
  const shutdown = () => { stopping = true; for (const controller of requests.values()) controller.abort(); process.stdin.destroy(); };
  const outputError = (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') process.exitCode = 1; shutdown(); };
  process.stdout.on('error', outputError);
  process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
  try {
    for await (const chunk of process.stdin) {
      pending = Buffer.concat([pending, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      let end: number;
      while ((end = pending.indexOf(10)) !== -1) {
        if (end > MCP_MAX_INPUT_BYTES) throw new Error('The MCP request exceeds the input limit.');
        const line = pending.subarray(0, end).toString('utf8').trim(); pending = pending.subarray(end + 1);
        if (!line) continue;
        try { queue(JSON.parse(line)); } catch { failure(null, -32700, 'Invalid JSON.'); }
      }
      if (pending.length > MCP_MAX_INPUT_BYTES) throw new Error('The MCP request exceeds the input limit.');
      if (process.stdout.writableLength > MCP_MAX_OUTPUT_BYTES) await new Promise<void>(resolve => process.stdout.once('drain', resolve));
    }
    if (pending.toString('utf8').trim()) failure(null, -32700, 'MCP messages must end with a newline.');
    shutdown();
    await Promise.allSettled(active);
  } catch (error) { if (!stopping) throw error; }
  finally { shutdown(); process.removeListener('SIGTERM', shutdown); process.removeListener('SIGINT', shutdown); }
}

void main().catch(error => { process.stderr.write(`${errorMessage(error)}\n`); process.exitCode = 1; });

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import type { Socket } from 'node:net';

export const MCP_MAX_INPUT_BYTES = 8 * 1024 * 1024;
export const MCP_MAX_OUTPUT_BYTES = 24 * 1024 * 1024;
// Reserve four of sixteen transport slots for cancellation, approval answers, and state reads
// while external mutations wait for a human. The router remains the authorization boundary.
const CONTROL_OR_READ_TOOLS = new Set(['desktop_state', 'desktop_info', 'desktop_windows', 'desktop_capture', 'agent_approval_read', 'agent_approval_answer', 'agent_stop', 'ai_cancel', 'operation_list', 'operation_cancel', 'conversation_read', 'file_read', 'file_list', 'file_preview', 'diff_read', 'diff_read_through', 'step_list', 'branch_list', 'conversation_list', 'repository_list']);

export interface DesktopMcpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}
export interface DesktopMcpContext { workspacePath?: string; session?: string }
export interface DesktopMcpConnection { version: 1; port: number; token: string; pid: number }
type Dispatch = (name: string, args: Record<string, unknown>, context?: DesktopMcpContext, signal?: AbortSignal) => Promise<unknown>;

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Authenticates local MCP clients before forwarding named application operations. */
export class DesktopMcpBridge {
  private server?: Server;
  private sockets = new Set<Socket>();
  private connection?: DesktopMcpConnection;
  private connectionFile?: string;
  private activeCalls = 0;
  private readonly tools: DesktopMcpTool[];
  private readonly names: Set<string>;

  constructor(private readonly dispatch: Dispatch, tools: DesktopMcpTool[]) {
    this.tools = structuredClone(tools);
    this.names = new Set(tools.map(tool => tool.name));
    if (this.names.size !== tools.length || tools.some(tool => !/^[\w.-]{1,128}$/.test(tool.name))) throw new Error('Invalid MCP tool definitions.');
  }

  async start(connectionFile: string): Promise<void> {
    if (this.server) throw new Error('The desktop MCP bridge is already running.');
    if (!isAbsolute(connectionFile)) throw new Error('The MCP connection file must be an absolute path.');
    const server = createServer((request, response) => { void this.handle(request, response); });
    this.server = server;
    server.requestTimeout = 30_000;
    server.headersTimeout = 10_000;
    server.keepAliveTimeout = 1_000;
    server.maxConnections = 64;
    server.on('connection', socket => { this.sockets.add(socket); socket.on('close', () => this.sockets.delete(socket)); });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('The MCP bridge did not receive a local port.');
      const connection: DesktopMcpConnection = { version: 1, port: address.port, token: randomBytes(32).toString('base64url'), pid: process.pid };
      this.connection = connection;
      this.connectionFile = connectionFile;
      await mkdir(dirname(connectionFile), { recursive: true, mode: 0o700 });
      const temporary = `${connectionFile}.${connection.token}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(connection), { mode: 0o600, flag: 'wx' });
        await rename(temporary, connectionFile);
      } finally { await rm(temporary, { force: true }); }
    } catch (error) { await this.stop(); throw error; }
  }

  private authorized(request: IncomingMessage): boolean {
    if (!this.connection || request.headers.origin !== undefined || request.headers.host !== `127.0.0.1:${this.connection.port}`) return false;
    const actual = Buffer.from(request.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${this.connection.token}`);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  private json(response: ServerResponse, status: number, value: unknown): void {
    if (response.destroyed || response.writableEnded) return;
    let output: string;
    try {
      output = JSON.stringify(value);
      if (Buffer.byteLength(output) > MCP_MAX_OUTPUT_BYTES) throw new Error('The application result exceeds the MCP response limit.');
    } catch (error) {
      status = 500;
      output = JSON.stringify({ error: error instanceof Error ? error.message.slice(0, 4096) : 'The application result could not be serialized.' });
    }
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.end(output);
  }

  private async body(request: IncomingMessage): Promise<unknown> {
    const declared = Number(request.headers['content-length']);
    if (declared > MCP_MAX_INPUT_BYTES) throw new RequestError(413, 'The MCP request exceeds the input limit.');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > MCP_MAX_INPUT_BYTES) throw new RequestError(413, 'The MCP request exceeds the input limit.');
      chunks.push(bytes);
    }
    try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
    catch { throw new RequestError(400, 'The MCP request must contain valid JSON.'); }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.authorized(request)) { this.json(response, 401, { error: 'The desktop MCP connection is not authorized.' }); request.resume(); return; }
    if (request.method === 'GET' && request.url === '/tools') { this.json(response, 200, { tools: this.tools }); return; }
    if (request.method !== 'POST' || request.url !== '/call') { this.json(response, 404, { error: 'Unknown desktop MCP endpoint.' }); request.resume(); return; }
    // The caller can cancel through the response-close signal. Do not let the HTTP server's
    // short request timer terminate a valid human approval wait before the user can answer.
    request.setTimeout(0);
    const controller = new AbortController();
    let admitted = false;
    const disconnected = () => { if (!response.writableEnded) controller.abort(); };
    response.once('close', disconnected);
    try {
      if (!request.headers['content-type']?.startsWith('application/json')) throw new RequestError(415, 'The MCP request requires application/json.');
      const packet = await this.body(request);
      if (!object(packet) || typeof packet.name !== 'string' || !this.names.has(packet.name) || (packet.arguments !== undefined && !object(packet.arguments))) throw new RequestError(400, 'Invalid desktop MCP tool call.');
      if (this.activeCalls >= 16 || (this.activeCalls >= 12 && !CONTROL_OR_READ_TOOLS.has(packet.name))) throw new RequestError(429, 'Too many desktop MCP calls are in progress; control and read capacity is reserved.');
      this.activeCalls++; admitted = true;
      let context: DesktopMcpContext | undefined;
      if (packet.context !== undefined) {
        if (!object(packet.context) || Object.keys(packet.context).some(key => key !== 'workspacePath' && key !== 'session') ||
          (packet.context.workspacePath !== undefined && (typeof packet.context.workspacePath !== 'string' || packet.context.workspacePath.length > 4096 || packet.context.workspacePath.includes('\0') || !isAbsolute(packet.context.workspacePath))) ||
          (packet.context.session !== undefined && (typeof packet.context.session !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(packet.context.session)))) throw new RequestError(400, 'Invalid MCP workspace context.');
        context = { ...(packet.context.workspacePath !== undefined ? { workspacePath: packet.context.workspacePath as string } : {}), ...(packet.context.session !== undefined ? { session: packet.context.session as string } : {}) };
      }
      const result = await this.dispatch(packet.name, (packet.arguments ?? {}) as Record<string, unknown>, context, controller.signal);
      this.json(response, 200, { result: result ?? null });
    } catch (error) {
      this.json(response, error instanceof RequestError ? error.status : 500, { error: error instanceof Error ? error.message.slice(0, 4096) : 'The desktop operation failed.' });
      request.resume();
    } finally { response.removeListener('close', disconnected); if (admitted) this.activeCalls--; }
  }

  async stop(): Promise<void> {
    const server = this.server, connection = this.connection, connectionFile = this.connectionFile;
    this.server = undefined; this.connection = undefined; this.connectionFile = undefined;
    if (server) {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      for (const socket of this.sockets) socket.destroy();
      await closed;
    }
    if (connection && connectionFile) {
      try {
        const content = await readFile(connectionFile, 'utf8');
        let current: DesktopMcpConnection;
        try { current = JSON.parse(content) as DesktopMcpConnection; } catch { return; }
        if (current.token === connection.token && current.pid === connection.pid) await rm(connectionFile, { force: true });
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
}

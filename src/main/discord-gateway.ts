/**
 * A minimal Discord Gateway (v10, JSON) client: heartbeat, identify, resume, and reconnect.
 * It only receives events; every write still goes through the REST API in ChatBridges.
 */

export const GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 15); // GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT

/** Close codes after which reconnecting cannot succeed without a configuration change. */
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const FATAL_REASONS: Record<number, string> = {
  4004: 'Discord rejected the bot token.',
  4013: 'Discord rejected the requested gateway intents.',
  4014: 'Enable the Message Content intent for this bot in the Discord Developer Portal.',
};

export type GatewayState = 'disconnected' | 'connecting' | 'connected' | 'error';

interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}
export type SocketFactory = (url: string) => SocketLike;

interface Timers {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  random(): number;
}

export interface GatewayOptions {
  token: () => string;
  /** Resolves the gateway URL (GET /gateway/bot); called for every fresh identify. */
  gatewayUrl: () => Promise<string>;
  onDispatch: (event: string, data: any) => void;
  onState: (state: GatewayState, error?: string) => void;
  socket?: SocketFactory;
  timers?: Timers;
}

const defaultTimers: Timers = {
  setTimeout: (handler, ms) => setTimeout(handler, ms),
  clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
  setInterval: (handler, ms) => setInterval(handler, ms),
  clearInterval: handle => clearInterval(handle as NodeJS.Timeout),
  random: Math.random,
};
const query = '?v=10&encoding=json';

export class DiscordGateway {
  private socket?: SocketLike;
  private heartbeat?: unknown;
  private reconnectTimer?: unknown;
  private sequence: number | null = null;
  private sessionId?: string;
  private resumeUrl?: string;
  private acknowledged = true;
  private attempts = 0;
  private stopped = true;
  private state: GatewayState = 'disconnected';
  private readonly socketFactory: SocketFactory;
  private readonly timers: Timers;

  constructor(private readonly options: GatewayOptions) {
    this.socketFactory = options.socket ?? (url => new WebSocket(url) as unknown as SocketLike);
    this.timers = options.timers ?? defaultTimers;
  }

  get status(): GatewayState { return this.state; }
  get connected(): boolean { return this.state === 'connected'; }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false; this.attempts = 0;
    void this.open(false);
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const socket = this.socket; this.socket = undefined;
    if (socket) { socket.onclose = null; socket.onmessage = null; socket.onerror = null; try { socket.close(1000, 'Stopped'); } catch { /* already closed */ } }
    this.sessionId = undefined; this.resumeUrl = undefined; this.sequence = null;
    this.setState('disconnected');
  }

  private setState(state: GatewayState, error?: string) {
    if (this.state === state && !error) return;
    this.state = state; this.options.onState(state, error);
  }

  private clearTimers() {
    if (this.heartbeat !== undefined) { this.timers.clearInterval(this.heartbeat); this.heartbeat = undefined; }
    if (this.reconnectTimer !== undefined) { this.timers.clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
  }

  private async open(resume: boolean): Promise<void> {
    if (this.stopped) return;
    this.setState('connecting');
    let url: string;
    try { url = resume && this.resumeUrl ? this.resumeUrl : await this.options.gatewayUrl(); }
    catch (error) { this.scheduleReconnect(false, error instanceof Error ? error.message : 'Discord gateway is unavailable.'); return; }
    if (this.stopped) return;
    if (!resume) { this.sessionId = undefined; this.sequence = null; }
    const socket = this.socketFactory(`${url.replace(/\/?(\?.*)?$/, '')}/${query}`);
    this.socket = socket; this.acknowledged = true;
    socket.onmessage = event => { if (this.socket === socket) this.receive(socket, event.data, resume); };
    socket.onclose = event => { if (this.socket === socket) this.closed(event.code); };
    socket.onerror = () => { /* followed by close */ };
  }

  private send(socket: SocketLike, payload: unknown) { if (socket.readyState === 1) socket.send(JSON.stringify(payload)); }

  private receive(socket: SocketLike, raw: unknown, resume: boolean) {
    let packet: { op: number; d: any; s: number | null; t: string | null };
    try { packet = JSON.parse(typeof raw === 'string' ? raw : String(raw)); } catch { return; }
    if (typeof packet.s === 'number') this.sequence = packet.s;
    switch (packet.op) {
      case 10: { // HELLO
        const interval = Number(packet.d?.heartbeat_interval);
        if (!Number.isFinite(interval) || interval <= 0) { socket.close(4000, 'Invalid hello'); return; }
        this.startHeartbeat(socket, interval);
        if (resume && this.sessionId) this.send(socket, { op: 6, d: { token: this.options.token(), session_id: this.sessionId, seq: this.sequence } });
        else this.send(socket, { op: 2, d: { token: this.options.token(), intents: GATEWAY_INTENTS, properties: { os: process.platform, browser: 'Agent Git', device: 'Agent Git' } } });
        return;
      }
      case 11: this.acknowledged = true; return; // HEARTBEAT_ACK
      case 1: this.send(socket, { op: 1, d: this.sequence }); return; // HEARTBEAT request
      case 7: socket.close(4000, 'Reconnect requested'); return; // RECONNECT -> resume
      case 9: { // INVALID_SESSION: d tells whether the session can be resumed
        const resumable = packet.d === true;
        if (!resumable) { this.sessionId = undefined; this.sequence = null; }
        this.detach();
        this.reconnectTimer = this.timers.setTimeout(() => { this.reconnectTimer = undefined; void this.open(resumable); }, 1000 + Math.floor(this.timers.random() * 4000));
        return;
      }
      case 0: { // DISPATCH
        if (packet.t === 'READY') {
          this.sessionId = packet.d?.session_id; this.resumeUrl = packet.d?.resume_gateway_url;
          this.attempts = 0; this.setState('connected');
        } else if (packet.t === 'RESUMED') {
          this.attempts = 0; this.setState('connected');
        }
        if (packet.t) { try { this.options.onDispatch(packet.t, packet.d); } catch { /* one bad handler must not drop the connection */ } }
        return;
      }
    }
  }

  private startHeartbeat(socket: SocketLike, interval: number) {
    if (this.heartbeat !== undefined) this.timers.clearInterval(this.heartbeat);
    const beat = () => {
      // A missing ACK means a zombie connection: close it and resume on a fresh socket.
      if (!this.acknowledged) { socket.close(4000, 'Heartbeat not acknowledged'); return; }
      this.acknowledged = false;
      this.send(socket, { op: 1, d: this.sequence });
    };
    // The first beat is jittered so many clients do not hit Discord at the same instant.
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.socket !== socket) return;
      beat();
      this.heartbeat = this.timers.setInterval(beat, interval);
    }, Math.floor(interval * this.timers.random()));
  }

  /** Forget the current socket without reacting to its close event. */
  private detach() {
    this.clearTimers();
    const socket = this.socket; this.socket = undefined;
    if (socket) { socket.onclose = null; socket.onmessage = null; try { socket.close(4000, 'Reconnecting'); } catch { /* already closed */ } }
  }

  private closed(code: number) {
    this.clearTimers(); this.socket = undefined;
    if (this.stopped) return;
    if (FATAL_CLOSE_CODES.has(code)) {
      this.stopped = true;
      this.setState('error', FATAL_REASONS[code] ?? `Discord closed the gateway (code ${code}).`);
      return;
    }
    // 4007 (invalid seq) and 4009 (session timed out) require a fresh identify.
    const resumable = !!this.sessionId && code !== 4007 && code !== 4009 && code !== 1000;
    this.scheduleReconnect(resumable);
  }

  private scheduleReconnect(resume: boolean, error?: string) {
    if (this.stopped) return;
    this.setState('connecting', error);
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.attempts, 6)) + Math.floor(this.timers.random() * 1000);
    this.attempts++;
    this.reconnectTimer = this.timers.setTimeout(() => { this.reconnectTimer = undefined; void this.open(resume); }, delay);
  }
}

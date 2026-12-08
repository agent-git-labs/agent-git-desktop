import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DiscordGateway, type GatewayState, type SocketFactory } from './discord-gateway';
import { DiscordConversations } from './discord-conversations';
import { DiscordInbound, DiscordInboundDeferred, type DiscordInboundBinding } from './discord-inbound';
import { approvalMessage, outcomeText, parseCustomId, parseReply, relayAnswer, RelayedApprovals, resolvedMessage, type RelayAnswer, type RelayChoice } from './discord-approvals';
import type { ApprovalTarget } from '../shared/approval-types';
import type { ApprovalRequest } from '../shared/types';
import type { BridgeStatus } from '../shared/bridge-types';
import type { DiscordConversationContext, DiscordSettings, DiscordTranscriptEntry } from '../shared/bridge-types';
import type { BridgeConfigInput, BridgeEndpoint, BridgeMessage, BridgePullResult, BridgeSendInput, BridgeSyncStatus, BridgeTestResult, ImportStatus, DiscordGuild, DiscordChannel, DiscordChannelResult, DiscordEnsureChannelResult, DiscordGuildPermissions } from '../shared/bridge-types';

type StoredEndpoint = Omit<BridgeEndpoint, 'configured'> & {
  syncCursor?: string;
  autoSync?: { enabled: boolean; allowedSenders: string[]; intervalSeconds?: number; lastPolledAt?: string; lastError?: string; backoffUntil?: string };
  approvalRelay?: { enabled: boolean };
};
interface StoredBridges { version: 1; endpoints: StoredEndpoint[]; messages: BridgeMessage[] }
/** Stored secrets take precedence over the process environment, so a token never has to be set with launchctl. */
interface SecretSource { has(name: string): boolean; read(name: string): string | undefined }
interface Options {
  fetch?: typeof globalThis.fetch; env?: NodeJS.ProcessEnv; secrets?: SecretSource; now?: () => Date;
  /** Asked before the first decryption of a stored secret; rejects with SecretConsentRequired until the user agrees. */
  consent?: () => boolean;
  socket?: SocketFactory;
}

/** Thrown before a stored secret is decrypted for the first time, so the user sees why the keychain is used. */
export class SecretConsentRequired extends Error {
  constructor() { super('Allow Agent Git to use the keychain before connecting. Open the channel button or Settings to continue.'); }
}

/** A pending approval of a bound conversation, as seen by the relay. */
export interface RelayRequest { id: string; title: string; detail: string; target?: ApprovalTarget; workspacePath: string; conversationId: string }
/** Answers an approval in the conversation that owns it; rejects if the request is no longer pending there. */
export type RelayAnswerFn = (request: { id: string; workspacePath: string; conversationId: string }, answer: RelayAnswer) => Promise<void>;

/** Injected deliver callback — receives (endpointId, message, workspacePath, conversationId) */
export type AutoSyncDeliver = (endpointId: string, message: BridgeMessage, workspacePath: string, conversationId: string) => Promise<void>;
/** Thrown by a deliver callback when it declines before queueing; the message stays pending in the inbox. */
export class AutoSyncRefusal extends Error {}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_INBOX_PER_ENDPOINT = 500;
const AUTO_SYNC_CAP_PER_POLL = 5;
const BACKOFF_INITIAL_MS = 60_000;
const BACKOFF_MAX_MS = 10 * 60_000;
/** Sanitize error strings before persisting/surfacing via MCP to avoid leaking provider internals. */
const sanitizeError = (msg: string): string => msg.replace(/https?:\/\/\S+/g, '[url]').replace(/[^\x20-\x7E]/g, '').slice(0, 200);
const providers = new Set(['discord', 'slack', 'teams', 'teams-webhook']);
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const string = (value: unknown, maximum: number) => typeof value === 'string' && value.length <= maximum && !value.includes('\0');

/** Preserve status for missing-destination recovery without exposing response bodies. */
class ChatHttpError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) { super(message); }
}

/** Read provider bodies with the same timeout and size limit for successes and rate limits. */
async function responseText(response: Response, signal: AbortSignal): Promise<string> {
  const chunks: Uint8Array[] = []; let size = 0;
  const reader = response.body?.getReader();
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) { await reader?.cancel().catch(() => undefined); throw new Error('Chat response exceeded the 2 MiB limit.'); }
  if (reader) try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await reader.read(); } catch { throw new Error(signal.aborted ? 'Chat request timed out.' : 'Chat response could not be read.'); }
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) { await reader.cancel().catch(() => undefined); throw new Error('Chat response exceeded the 2 MiB limit.'); }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}

function retryAfterMilliseconds(response: Response, text: string, now: number): number | undefined {
  const seconds = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value * 1000 : undefined;
  const delays: number[] = [];
  try { const delay = seconds(JSON.parse(text)?.retry_after); if (delay !== undefined) delays.push(delay); } catch { /* Headers may still supply the retry deadline. */ }
  for (const name of ['retry-after', 'x-ratelimit-reset-after']) {
    const value = response.headers.get(name)?.trim();
    if (!value) continue;
    const delay = /^\d+(?:\.\d+)?$/.test(value) ? seconds(Number(value)) : name === 'retry-after' ? Date.parse(value) - now : undefined;
    if (delay !== undefined && Number.isFinite(delay) && delay >= 0) delays.push(delay);
  }
  return delays.length ? Math.ceil(Math.max(...delays)) + 250 : undefined;
}

interface DiscordRateLimits {
  routes: Map<string, string>;
  deadlines: Map<string, number>;
  globalUntil: number;
}

/** Bucket hashes exclude major resources; keep channels and credentials isolated. */
function discordRateLimitRoute(path: string, method: string): { route: string; major: string } {
  const parts = path.split('?')[0].split('/');
  let major = '';
  if (parts[1] === 'channels' || parts[1] === 'guilds') major = `${parts[1]}/${parts[2]}`;
  if (parts[1] === 'interactions' || parts[1] === 'webhooks') {
    major = `${parts[1]}/${parts[2]}`;
    if (parts[1] === 'webhooks' && parts[3]) major += `/${createHash('sha256').update(parts[3]).digest('hex')}`;
    parts[2] = ':id';
    if (parts[3]) parts[3] = ':token';
  }
  return { route: `${method.toUpperCase()} ${parts.map(part => /^\d+$/.test(part) ? ':id' : part).join('/')}`, major };
}

/** Maintains explicit, user-triggered chat connections without starting background listeners. */
export class ChatBridges {
  readonly discordConversations: DiscordConversations;
  readonly discordInbound: DiscordInbound;
  private deliverDiscord?: (binding: DiscordInboundBinding, message: BridgeMessage) => Promise<void>;
  private inboundReconcile: Promise<void> = Promise.resolve();
  private state: StoredBridges = { version: 1, endpoints: [], messages: [] };
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly request: typeof globalThis.fetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly secrets?: SecretSource;
  private readonly now: () => Date;
  private readonly discordRateLimits = new Map<string, DiscordRateLimits>();

  // Auto-sync scheduler: per-endpoint timers
  private schedulers = new Map<string, NodeJS.Timeout>();
  private runningPoll = new Set<string>();
  private deliver?: AutoSyncDeliver;
  // Cached bot user ID per credentialEnv value (to skip self-messages)
  private botUserIdCache = new Map<string, string>();
  private readonly consent?: () => boolean;
  private readonly socket?: SocketFactory;
  // One Gateway per credential; endpoints sharing a bot token share the connection.
  private gateways = new Map<string, { gateway: DiscordGateway; error?: string; applicationId?: string }>();
  /** Why a needed Gateway could not start (missing credential, or keychain consent not yet given). */
  private gatewayBlocked = new Map<string, string>();
  private relayed = new RelayedApprovals();
  private answerApproval?: RelayAnswerFn;
  private pendingApproval?: (context: DiscordConversationContext, requestId: string) => ApprovalRequest | undefined;
  private statusListener?: (statuses: BridgeStatus[]) => void;
  private listening = new Set<string>();

  constructor(private readonly directory: string, options: Options = {}) {
    this.request = options.fetch ?? globalThis.fetch;
    this.env = options.env ?? process.env;
    this.secrets = options.secrets;
    this.now = options.now ?? (() => new Date());
    this.consent = options.consent;
    this.socket = options.socket;
    this.discordInbound = new DiscordInbound(directory, {
      request: (credentialEnv, path, body, method) => this.call(this.tempDiscordEndpoint(credentialEnv), path, body, method),
      deliver: async (binding, message) => {
        if (!this.deliverDiscord) throw new DiscordInboundDeferred('Open the connected conversation in Agent Git to receive messages.');
        const current = this.discordConversations.inboundBindings().find(item => item.id === binding.id && item.enabled && item.channelId === binding.channelId && item.credentialEnv === binding.credentialEnv && item.guildId === binding.guildId);
        if (!current) throw new DiscordInboundDeferred('Discord conversation sync is paused.');
        await this.deliverDiscord(current, message);
      },
      changed: () => this.emitStatuses(), now: this.now,
    });
    this.discordConversations = new DiscordConversations(directory, {
      request: (credentialEnv, path, body, method) => this.call(this.tempDiscordEndpoint(credentialEnv), path, body, method),
      changed: () => { this.reconcileGateways(); void this.reconcileDiscordInbound().catch(() => {}); },
      history: async context => this.discordHistory ? this.discordHistory(context) : [],
      pendingApproval: (context, requestId) => this.pendingApproval?.(context, requestId),
      answerApproval: async (context, requestId, choice) => {
        if (!this.answerApproval) throw new Error('Discord approval handling is not available.');
        await this.answerApproval({ id: requestId, workspacePath: context.workspacePath, conversationId: context.conversationId }, { choice });
      },
      now: this.now,
    });
  }

  private discordHistory?: (context: DiscordConversationContext) => Promise<DiscordTranscriptEntry[]>;
  setDiscordDelivery(deliver: (binding: DiscordInboundBinding, message: BridgeMessage) => Promise<void>): void { this.deliverDiscord = deliver; }
  private reconcileDiscordInbound(): Promise<void> {
    const bindings = this.discordConversations.inboundBindings();
    const work = this.inboundReconcile.then(() => this.discordInbound.reconcile(bindings));
    this.inboundReconcile = work.catch(() => {}); return work;
  }
  setDiscordHistory(reader: (context: DiscordConversationContext) => Promise<DiscordTranscriptEntry[]>): void { this.discordHistory = reader; }
  discordSettings(): Promise<DiscordSettings> { return this.discordConversations.settings(); }
  saveDiscordSettings(settings: DiscordSettings): Promise<DiscordSettings> { return this.discordConversations.saveSettings(settings); }
  async connectDiscordConversation(context: DiscordConversationContext): Promise<BridgeStatus[]> {
    const settings = await this.discordSettings();
    const previous = await this.serial(async () => this.state.endpoints.filter(endpoint => endpoint.provider === 'discord' && endpoint.workspacePath === context.workspacePath && endpoint.conversationId === context.conversationId));
    const legacy = previous.find(endpoint => endpoint.credentialEnv === settings.credentialEnv && (!endpoint.guildId || endpoint.guildId === settings.guildId));
    if (previous.length) await this.serial(async () => {
      const ids = new Set(previous.map(endpoint => endpoint.id));
      const endpoints = this.state.endpoints.map(endpoint => {
        if (!ids.has(endpoint.id) || endpoint.workspacePath !== context.workspacePath || endpoint.conversationId !== context.conversationId) return endpoint;
        this.listening.add(`off:${endpoint.id}`);
        this.unscheduleEndpoint(endpoint.id);
        return { ...endpoint, ...(endpoint.autoSync ? { autoSync: { ...endpoint.autoSync, enabled: false } } : {}), ...(endpoint.approvalRelay ? { approvalRelay: { enabled: false } } : {}) };
      });
      await this.persist({ ...this.state, endpoints });
      this.reconcileGateways();
    });
    await this.discordConversations.connect(context, legacy?.channelId ? { channelId: legacy.channelId, channelName: legacy.channelName, guildId: legacy.guildId } : undefined);
    return this.statuses();
  }

  /** Call once at startup to wire up auto-sync delivery and start schedulers. */
  startScheduler(deliver: AutoSyncDeliver): void {
    this.deliver = deliver;
    // Start timers after the first load
    void this.serial(async () => {
      for (const ep of this.state.endpoints) this.scheduleEndpoint(ep);
    });
  }

  /** Stop all timers (call on app quit). */
  stopScheduler(): void {
    for (const timer of this.schedulers.values()) clearTimeout(timer);
    this.schedulers.clear();
  }

  private scheduleEndpoint(ep: StoredEndpoint): void {
    // Only schedule if the scheduler has been started (startScheduler was called)
    if (!this.deliver) return;
    this.unscheduleEndpoint(ep.id);
    if (!ep.autoSync?.enabled || !ep.conversationId || !ep.workspacePath) return;
    if (!ep.autoSync.allowedSenders.length) return;
    const intervalMs = Math.max(15_000, Math.min(600_000, (ep.autoSync.intervalSeconds ?? 30) * 1000));
    const timer = setTimeout(() => void this.runPoll(ep.id), intervalMs);
    timer.unref?.();
    this.schedulers.set(ep.id, timer);
  }

  private unscheduleEndpoint(id: string): void {
    const existing = this.schedulers.get(id);
    if (existing) { clearTimeout(existing); this.schedulers.delete(id); }
  }

  private async runPoll(id: string): Promise<void> {
    if (this.runningPoll.has(id)) return;
    this.runningPoll.add(id);
    try {
      // Check backoff directly (snapshot read is fine — state is in-memory)
      const ep = this.state.endpoints.find(e => e.id === id);
      if (!ep?.autoSync?.enabled || !ep.conversationId || !ep.workspacePath) return;
      if (ep.autoSync.backoffUntil && new Date(ep.autoSync.backoffUntil) > this.now()) {
        this.scheduleEndpoint(ep);
        return;
      }
      // While the Gateway pushes messages, REST polling is unnecessary; it resumes on disconnect.
      if (this.gatewayLive(ep) || this.listening.has(`off:${id}`)) return;
      // pollOnce already serialises all state access via serial(); do not add an outer serial() here
      await this.pollOnce(id);
    } finally {
      this.runningPoll.delete(id);
      // Re-schedule after poll completes
      const updated = this.state.endpoints.find(e => e.id === id);
      if (updated) this.scheduleEndpoint(updated);
    }
  }

  /**
   * Run one auto-sync poll for an endpoint. Exposed for testability.
   * deliver callback is called for each new allowed message.
   */
  async pollOnce(id: string, deliverOverride?: AutoSyncDeliver): Promise<{ added: number; lastError?: string }> {
    return this.serial(async () => {
      const ep = this.state.endpoints.find(e => e.id === id);
      if (!ep?.autoSync?.enabled || !ep.conversationId || !ep.workspacePath) throw new Error('Auto sync not configured for this endpoint.');
      const deliverFn = deliverOverride ?? this.deliver;
      if (!deliverFn) throw new Error('No deliver callback configured.');

      let lastError: string | undefined;
      let newBotUserId: string | undefined;

      // Fetch bot user ID for Discord to skip self-authored messages
      if (ep.provider === 'discord') {
        // Key by credentialEnv name only — the token value must not be used as a map key
        const credKey = ep.credentialEnv;
        if (!this.botUserIdCache.has(credKey)) {
          try {
            const me = await this.call(ep, '/users/@me');
            if (typeof me.id === 'string') { this.botUserIdCache.set(credKey, me.id); }
          } catch { /* skip — we'll still filter by direction/author.bot */ }
        }
        newBotUserId = this.botUserIdCache.get(credKey);
      }

      // Fetch messages since cursor
      let rows: any[];
      try {
        rows = await this.fetchSince(ep);
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        const msg = sanitizeError(raw);
        const is429 = /rate limit/i.test(raw);
        const existing = ep.autoSync.backoffUntil ? Math.max(0, new Date(ep.autoSync.backoffUntil).getTime() - this.now().getTime()) : 0;
        const backoff = is429 ? Math.min(BACKOFF_MAX_MS, existing > 0 ? existing * 2 : BACKOFF_INITIAL_MS) : undefined;
        const updated: StoredEndpoint = { ...ep, autoSync: { ...ep.autoSync, lastError: msg, lastPolledAt: this.now().toISOString(), ...(backoff ? { backoffUntil: new Date(this.now().getTime() + backoff).toISOString() } : {}) } };
        await this.persist({ ...this.state, endpoints: [...this.state.endpoints.filter(e => e.id !== id), updated] });
        return { added: 0, lastError: msg };
      }

      const messages = rows.map(row => this.message(ep, row)).filter((m): m is BridgeMessage => !!m);

      // Filter: only inbound, only allowed senders, skip bot self
      const { allowedSenders } = ep.autoSync;
      const allowed = messages.filter(m => {
        // Bot-authored messages (this bot or any other) are never auto-queued; they stay readable in the inbox.
        if (m.direction !== 'inbound' || m.senderBot) return false;
        // Skip bot self for Discord
        if (ep.provider === 'discord' && newBotUserId && m.senderId === newBotUserId) return false;
        // Discord and Slack match the immutable author ID only: display names can be changed by anyone
        // to impersonate an allowed sender. Teams has no stable ID here and falls back to the name.
        if (m.senderId) return allowedSenders.includes(m.senderId);
        return ep.provider !== 'discord' && ep.provider !== 'slack' && allowedSenders.some(a => a.toLowerCase() === m.sender.toLowerCase());
      });

      // Dedup on delivery, not on presence: a message already in the inbox but never queued (a refused or
      // manually synced one) is still pending; anything with an import status was handled and is skipped.
      const handled = new Set(this.state.messages.filter(m => m.importStatus).map(m => m.id));
      const fresh = allowed.filter(m => !handled.has(m.id));

      // Cap per poll
      const toDeliver = fresh.slice(0, AUTO_SYNC_CAP_PER_POLL);

      // Record every fetched message in the inbox first; auto-queued is set only after delivery succeeds.
      if (messages.length) await this.remember(messages);

      let delivered = 0;
      const delivering = toDeliver.slice();
      for (const m of delivering) {
        let status: ImportStatus | undefined;
        try {
          await deliverFn(ep.id, m, ep.workspacePath!, ep.conversationId!);
          status = 'auto-queued'; delivered++;
        } catch (error) {
          lastError = sanitizeError(error instanceof Error ? error.message : String(error));
          // A refusal before queueing (conversation closed, Full permission) leaves the message pending;
          // only a failure after the agent may have received it is uncertain.
          if (!(error instanceof AutoSyncRefusal)) status = 'uncertain';
        }
        if (status) {
          const importedAt = this.now().toISOString();
          await this.persist({ ...this.state, messages: this.state.messages.map(msg => msg.id === m.id ? { ...msg, importStatus: status, importedAt } : msg) });
        }
        // Stop at the first refusal: later messages would be refused for the same reason and must stay in order.
        if (!status) break;
      }

      // Advance only past what was handled: if delivery stopped early (cap, refusal), keep the cursor just before
      // the first undelivered allowed message so it is fetched again; otherwise move past every fetched row.
      const firstPending = fresh.find(m => !this.state.messages.find(x => x.id === m.id)?.importStatus);
      const newCursor = firstPending ? this.cursorBefore(ep, rows, firstPending) : this.computeCursorFromRows(ep, rows);
      // Only clear backoffUntil when the poll succeeded with no errors
      const updatedEndpoint: StoredEndpoint = { ...ep, autoSync: { ...ep.autoSync, lastPolledAt: this.now().toISOString(), lastError, ...(lastError ? {} : { backoffUntil: undefined }) } };
      if (newCursor !== undefined) updatedEndpoint.syncCursor = newCursor;

      await this.persist({ ...this.state, endpoints: [...this.state.endpoints.filter(e => e.id !== id), updatedEndpoint] });
      return { added: delivered, lastError };
    });
  }

  private computeCursor(ep: StoredEndpoint, messages: BridgeMessage[]): string | undefined {
    if (!messages.length) return undefined;
    if (ep.provider === 'discord') {
      // Find max snowflake by BigInt comparison
      const ids = messages.map(m => m.externalId).filter(id => /^\d+$/.test(id));
      if (!ids.length) return undefined;
      return ids.reduce((best, cur) => BigInt(cur) > BigInt(best) ? cur : best);
    }
    if (ep.provider === 'slack') {
      const tss = messages.map(m => m.externalId).filter(ts => /^\d+\.\d+$/.test(ts));
      if (!tss.length) return undefined;
      return tss.reduce((best, cur) => Number(cur) > Number(best) ? cur : best);
    }
    return undefined;
  }

  /** The cursor just before a pending message: the newest fetched row older than it, or the previous cursor. */
  private cursorBefore(ep: StoredEndpoint, rows: any[], pending: BridgeMessage): string | undefined {
    const key = (value: string) => ep.provider === 'discord' ? BigInt(value) : Number(value);
    const pendingKey = key(pending.externalId);
    const older = rows.map(r => ep.provider === 'discord' ? r.id : r.ts).filter((id): id is string => typeof id === 'string' && (ep.provider === 'discord' ? /^\d+$/ : /^\d+\.\d+$/).test(id) && key(id) < pendingKey);
    if (!older.length) return ep.syncCursor;
    return older.reduce((best, cur) => key(cur) > key(best) ? cur : best);
  }

  /** Advance cursor from raw API rows so system/authorless messages don't stall the cursor. */
  private computeCursorFromRows(ep: StoredEndpoint, rows: any[]): string | undefined {
    if (!rows.length) return undefined;
    if (ep.provider === 'discord') {
      const ids = rows.map(r => r.id).filter((id): id is string => typeof id === 'string' && /^\d+$/.test(id));
      if (!ids.length) return undefined;
      return ids.reduce((best, cur) => BigInt(cur) > BigInt(best) ? cur : best);
    }
    if (ep.provider === 'slack') {
      const tss = rows.map(r => r.ts).filter((ts): ts is string => typeof ts === 'string' && /^\d+\.\d+$/.test(ts));
      if (!tss.length) return undefined;
      return tss.reduce((best, cur) => Number(cur) > Number(best) ? cur : best);
    }
    return undefined;
  }

  private async fetchSince(ep: StoredEndpoint): Promise<any[]> {
    if (ep.provider === 'discord') {
      const cursor = ep.syncCursor;
      const url = `/channels/${ep.channelId}/messages?limit=100${cursor ? `&after=${cursor}` : ''}`;
      const result = await this.call(ep, url);
      if (!Array.isArray(result)) throw new Error('Chat service returned an invalid message list.');
      // Sort ascending by snowflake for cursor tracking
      return [...result].sort((a, b) => (BigInt(a.id ?? 0) < BigInt(b.id ?? 0) ? -1 : BigInt(a.id ?? 0) > BigInt(b.id ?? 0) ? 1 : 0));
    }
    if (ep.provider === 'slack') {
      const cursor = ep.syncCursor;
      const url = `conversations.history?channel=${ep.channelId}&limit=100${cursor ? `&oldest=${cursor}` : ''}`;
      const result = await this.call(ep, url);
      return Array.isArray(result.messages) ? result.messages : [];
    }
    // Teams: use regular pull
    const result = await this.call(ep, `${this.teamsPath(ep)}/messages?$top=50`);
    return Array.isArray(result.value) ? result.value : [];
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => { await this.load(); return work(); });
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    await this.discordConversations.load();
    await this.discordInbound.load();
    await this.reconcileDiscordInbound();
    try {
      const saved = JSON.parse(await readFile(join(this.directory, 'bridges.json'), 'utf8'));
      if (!object(saved) || saved.version !== 1 || !Array.isArray(saved.endpoints) || !Array.isArray(saved.messages) || saved.endpoints.length > 32) throw new Error('Invalid chat bridge storage.');
      const endpoints = saved.endpoints.map((item: StoredEndpoint) => {
        const input = this.validate(item);
        if (!input.id || !string(item.updatedAt, 100)) throw new Error('Invalid chat bridge storage.');
        return { ...input, id: input.id, updatedAt: item.updatedAt, ...(item.syncCursor ? { syncCursor: item.syncCursor } : {}), ...(item.channelName ? { channelName: item.channelName } : {}), ...(item.guildId ? { guildId: item.guildId } : {}), ...(item.autoSync ? { autoSync: item.autoSync } : {}) };
      });
      if (new Set(endpoints.map(item => item.id)).size !== endpoints.length) throw new Error('Duplicate chat bridge identifiers.');
      const ids = new Set(endpoints.map(item => item.id));
      const messages = saved.messages.filter((item: unknown): item is BridgeMessage => object(item) && ids.has(item.endpointId) &&
        string(item.id, 1024) && string(item.externalId, 500) && ['inbound', 'outbound'].includes(item.direction) &&
        string(item.sender, 200) && string(item.text, 32000) && string(item.createdAt, 100) && string(item.receivedAt, 100));
      this.state = { version: 1, endpoints, messages };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.loaded = true;
  }

  private async persist(next: StoredBridges): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const file = join(this.directory, 'bridges.json'), temporary = `${file}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' }); await rename(temporary, file); }
    finally { await rm(temporary, { force: true }); }
    this.state = next;
  }

  private validate(input: BridgeConfigInput): BridgeConfigInput & { id?: string } {
    if (!object(input) || !providers.has(input.provider) || !string(input.name, 100) || !input.name.trim()) throw new Error('Choose a chat provider and a connection name.');
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(input.credentialEnv ?? '')) throw new Error('Provide an environment variable name, not a credential value.');
    if (input.id !== undefined && !/^[a-zA-Z0-9-]{1,100}$/.test(input.id)) throw new Error('Invalid connection identifier.');
    if (input.workspacePath !== undefined && (!string(input.workspacePath, 4096) || !isAbsolute(input.workspacePath))) throw new Error('Workspace scope must be an absolute path.');
    if (input.conversationId !== undefined && (!string(input.conversationId, 256) || !input.conversationId.trim())) throw new Error('Invalid conversation scope.');
    if (input.provider === 'discord' && !/^\d{1,30}$/.test(input.channelId ?? '')) throw new Error('Discord requires a numeric channel ID.');
    if (input.provider === 'slack' && !/^[A-Z0-9]{1,40}$/.test(input.channelId ?? '')) throw new Error('Slack requires a channel ID.');
    if (input.provider === 'teams' && (!/^[a-fA-F0-9-]{1,64}$/.test(input.teamId ?? '') || !string(input.channelId, 300) || !input.channelId?.trim() || /[\r\n]/.test(input.channelId))) throw new Error('Teams requires a team ID and a channel ID.');
    // Validate autoSync if present
    if (input.autoSync !== undefined) {
      if (!object(input.autoSync)) throw new Error('autoSync must be an object.');
      if (typeof input.autoSync.enabled !== 'boolean') throw new Error('autoSync.enabled must be a boolean.');
      if (!Array.isArray(input.autoSync.allowedSenders) || input.autoSync.allowedSenders.length > 256 || input.autoSync.allowedSenders.some((s: unknown) => typeof s !== 'string' || s.length > 256)) throw new Error('autoSync.allowedSenders must be a string array.');
      if (input.autoSync.enabled && !input.autoSync.allowedSenders.length) throw new Error('Enabling auto sync requires at least one allowed sender.');
      if (input.autoSync.enabled && (!input.workspacePath || !input.conversationId)) throw new Error('Auto sync requires a conversation binding (workspacePath and conversationId).');
      if (input.autoSync.intervalSeconds !== undefined && (typeof input.autoSync.intervalSeconds !== 'number' || input.autoSync.intervalSeconds < 15 || input.autoSync.intervalSeconds > 600)) throw new Error('autoSync.intervalSeconds must be between 15 and 600.');
    }
    if (input.approvalRelay !== undefined) {
      if (!object(input.approvalRelay) || typeof input.approvalRelay.enabled !== 'boolean') throw new Error('approvalRelay.enabled must be a boolean.');
      if (input.approvalRelay.enabled && input.provider !== 'discord') throw new Error('Approval relay is available for Discord connections only.');
      if (input.approvalRelay.enabled && (!input.workspacePath || !input.conversationId)) throw new Error('Approval relay requires a conversation binding (workspacePath and conversationId).');
      if (input.approvalRelay.enabled && !input.autoSync?.allowedSenders?.length) throw new Error('Approval relay requires at least one allowed sender (autoSync.allowedSenders), who will be the only people able to answer.');
    }
    return {
      ...(input.id ? { id: input.id } : {}), provider: input.provider, name: input.name.trim(), credentialEnv: input.credentialEnv,
      ...(input.approvalRelay ? { approvalRelay: { enabled: input.approvalRelay.enabled } } : {}),
      ...(input.provider !== 'teams-webhook' ? { channelId: input.channelId } : {}), ...(input.provider === 'teams' ? { teamId: input.teamId } : {}),
      ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}), ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.autoSync ? { autoSync: { enabled: input.autoSync.enabled, allowedSenders: [...input.autoSync.allowedSenders], ...(input.autoSync.intervalSeconds !== undefined ? { intervalSeconds: input.autoSync.intervalSeconds } : {}) } } : {}),
    };
  }

  private endpoint(id: string): StoredEndpoint {
    const endpoint = this.state.endpoints.find(item => item.id === id);
    if (!endpoint) throw new Error('Chat connection was not found.');
    return endpoint;
  }
  private publicEndpoint(endpoint: StoredEndpoint): BridgeEndpoint {
    return {
      ...endpoint,
      configured: !!this.secrets?.has(endpoint.credentialEnv) || !!this.env[endpoint.credentialEnv]?.trim(),
      // Include scheduler status fields so the UI can display last-polled / errors
      ...(endpoint.autoSync ? { autoSync: { enabled: endpoint.autoSync.enabled, allowedSenders: [...endpoint.autoSync.allowedSenders], ...(endpoint.autoSync.intervalSeconds !== undefined ? { intervalSeconds: endpoint.autoSync.intervalSeconds } : {}), ...(endpoint.autoSync.lastPolledAt ? { lastPolledAt: endpoint.autoSync.lastPolledAt } : {}), ...(endpoint.autoSync.lastError ? { lastError: endpoint.autoSync.lastError } : {}), ...(endpoint.autoSync.backoffUntil ? { backoffUntil: endpoint.autoSync.backoffUntil } : {}) } } : {}),
    };
  }
  private credential(endpoint: StoredEndpoint): string {
    if (this.secrets?.has(endpoint.credentialEnv) && this.consent && !this.consent()) throw new SecretConsentRequired();
    const secret = (this.secrets?.read(endpoint.credentialEnv) ?? this.env[endpoint.credentialEnv])?.trim();
    if (!secret) throw new Error(`Add ${endpoint.credentialEnv} in Settings → Secrets, or set it in the app environment and restart Agent Git.`);
    if (secret.length > 16384 || /[\r\n\0]/.test(secret)) throw new Error('The chat credential is invalid.');
    return secret;
  }
  list(): Promise<BridgeEndpoint[]> { return this.serial(async () => this.state.endpoints.map(item => this.publicEndpoint(item))); }
  save(input: BridgeConfigInput): Promise<BridgeEndpoint> {
    return this.serial(async () => {
      const value = this.validate(input);
      const previous = value.id ? this.endpoint(value.id) : undefined;
      if (!previous && this.state.endpoints.length >= 32) throw new Error('At most 32 chat connections are supported.');
      const channelChanged = previous && ['provider', 'channelId', 'teamId', 'workspacePath', 'conversationId'].some(key => previous[key as keyof StoredEndpoint] !== (value as any)[key]);
      // When enabling autoSync, set cursor to the latest known message so history is not auto-queued
      let syncCursor = previous?.syncCursor;
      if (!previous?.autoSync?.enabled && value.autoSync?.enabled && !channelChanged) {
        // Find the newest message for this endpoint
        const msgs = this.state.messages.filter(m => m.endpointId === (previous?.id ?? ''));
        if (msgs.length) {
          const newest = msgs.reduce((best, m) => m.createdAt > best.createdAt ? m : best);
          if (previous?.provider === 'discord' && /^\d+$/.test(newest.externalId)) syncCursor = newest.externalId;
          else if (previous?.provider === 'slack' && /^\d+\.\d+$/.test(newest.externalId)) syncCursor = newest.externalId;
        }
      }
      if (channelChanged) syncCursor = undefined;
      // Enabling without a known cursor (new connection, empty inbox, or a moved channel) must not deliver history:
      // anchor the cursor at the channel's current newest message before the first poll.
      if (value.autoSync?.enabled && !syncCursor && (value.provider === 'discord' || value.provider === 'slack')) {
        const anchor = { ...value, id: previous?.id ?? 'pending', updatedAt: '' } as StoredEndpoint;
        const newest = await this.call(anchor, value.provider === 'discord' ? `/channels/${value.channelId}/messages?limit=1` : `conversations.history?channel=${value.channelId}&limit=1`);
        const row = value.provider === 'discord' ? (Array.isArray(newest) ? newest[0] : undefined) : newest?.messages?.[0];
        const id = value.provider === 'discord' ? row?.id : row?.ts;
        // An empty channel anchors at "now" for Discord (snowflake of the current time) so nothing older is fetched.
        syncCursor = typeof id === 'string' && id ? id : value.provider === 'discord' ? ((BigInt(this.now().getTime()) - 1420070400000n) << 22n).toString() : (this.now().getTime() / 1000).toFixed(6);
      }
      // Preserve scheduler-side state from existing endpoint
      const existingAutoSyncState = !channelChanged && previous?.autoSync ? { lastPolledAt: previous.autoSync.lastPolledAt, lastError: previous.autoSync.lastError, backoffUntil: previous.autoSync.backoffUntil } : {};
      const autoSyncWithState = value.autoSync ? { ...value.autoSync, ...existingAutoSyncState } : undefined;
      const endpoint: StoredEndpoint = { ...value, id: previous?.id ?? randomUUID(), updatedAt: this.now().toISOString(), ...(syncCursor ? { syncCursor } : {}), ...(previous?.channelName ? { channelName: previous.channelName } : {}), ...(previous?.guildId ? { guildId: previous.guildId } : {}), ...(autoSyncWithState ? { autoSync: autoSyncWithState } : {}) };
      await this.persist({ ...this.state, endpoints: [...this.state.endpoints.filter(item => item.id !== endpoint.id), endpoint], messages: channelChanged ? this.state.messages.filter(item => item.endpointId !== endpoint.id) : this.state.messages });
      // Update scheduler and live connections
      this.scheduleEndpoint(endpoint);
      if (!endpoint.autoSync?.enabled) this.unscheduleEndpoint(endpoint.id);
      this.reconcileGateways();
      return this.publicEndpoint(endpoint);
    });
  }
  remove(id: string): Promise<void> {
    return this.serial(async () => {
      this.endpoint(id);
      this.unscheduleEndpoint(id);
      this.listening.delete(`off:${id}`);
      await this.persist({ ...this.state, endpoints: this.state.endpoints.filter(item => item.id !== id), messages: this.state.messages.filter(item => item.endpointId !== id) });
      this.reconcileGateways();
    });
  }
  inbox(id?: string): Promise<BridgeMessage[]> { return this.serial(async () => {
    if (id && this.discordConversations.has(id)) return this.discordInbound.inbox(id);
    if (id) this.endpoint(id);
    const received = id ? [] : await this.discordInbound.inbox();
    return structuredClone([...this.state.messages.filter(item => !id || item.endpointId === id), ...received].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }); }
  readMessage(id: string, messageId: string): Promise<{ endpoint: BridgeEndpoint; message: BridgeMessage }> {
    return this.serial(async () => {
      const endpoint = this.endpoint(id), message = this.state.messages.find(item => item.endpointId === id && item.id === messageId);
      if (!message) throw new Error('The message is no longer available in this connection. Sync the channel again.');
      return { endpoint: this.publicEndpoint(endpoint), message: structuredClone(message) };
    });
  }

  /** Mark a message's import status and record importedAt. */
  markImported(endpointId: string, messageId: string, status: 'queued' | 'steered' | 'uncertain'): Promise<void> {
    return this.serial(async () => {
      const idx = this.state.messages.findIndex(m => m.endpointId === endpointId && m.id === messageId);
      if (idx === -1) return;
      const updated = [...this.state.messages];
      updated[idx] = { ...updated[idx], importStatus: status, importedAt: this.now().toISOString() };
      await this.persist({ ...this.state, messages: updated });
    });
  }

  syncStatus(id?: string): Promise<BridgeSyncStatus | BridgeSyncStatus[]> {
    return this.serial(async () => {
      const statuses = this.statusList();
      const toStatus = (ep: StoredEndpoint): BridgeSyncStatus => ({
        id: ep.id, managed: false, cursor: ep.syncCursor, channelName: ep.channelName,
        ...(ep.autoSync ? { autoSync: { ...ep.autoSync } } : {}),
        ...(ep.provider === 'discord' ? { gateway: statuses.find(item => item.id === ep.id)?.gateway ?? 'disconnected', ...(this.gatewayFor(ep)?.error ? { gatewayError: this.gatewayFor(ep)!.error } : {}) } : {}),
        approvalRelay: !!ep.approvalRelay?.enabled, pendingApprovals: this.relayed.pending(ep.id).length,
        ...(this.consent ? { keychainConsent: this.consent() } : {}),
      });
      const managed: BridgeSyncStatus[] = statuses.filter(status => status.managed).map(status => ({
        id: status.id, managed: true, workspacePath: status.workspacePath, conversationId: status.conversationId,
        channelName: status.channelName, channelUrl: status.channelUrl, mode: status.mode, uploadState: status.uploadState,
        uploading: status.uploading, retryAt: status.retryAt, rateLimited: status.rateLimited, connection: status.connection, gateway: status.gateway, error: status.error,
        approvalRelay: status.approvalRelay, pendingApprovals: status.pendingApprovals,
        receiving: status.receiving, receiveState: status.receiveState, receivePending: status.receivePending, receiveUncertain: status.receiveUncertain,
        receiveError: status.receiveError, receiveRetryAt: status.receiveRetryAt, receiveCursor: status.receiveCursor,
        ...(this.consent ? { keychainConsent: this.consent() } : {}),
      }));
      if (id) return managed.find(status => status.id === id) ?? toStatus(this.endpoint(id));
      return [...this.state.endpoints.map(toStatus), ...managed];
    });
  }

  private teamsPath(endpoint: StoredEndpoint): string { return `/teams/${encodeURIComponent(endpoint.teamId!)}/channels/${encodeURIComponent(endpoint.channelId!)}`; }
  private webhook(endpoint: StoredEndpoint): string {
    let url: URL;
    try { url = new URL(this.credential(endpoint)); } catch { throw new Error('The Teams webhook environment variable must contain an HTTPS URL.'); }
    const allowed = /(^|\.)(webhook\.office\.com|logic\.azure\.com|environment\.api\.powerplatform\.com|api\.powerautomate\.com)$/.test(url.hostname) || url.hostname === 'outlook.office.com';
    if (url.protocol !== 'https:' || !allowed || url.username || url.password || url.hash || (url.port && url.port !== '443')) throw new Error('Use an official Microsoft Teams or Power Automate webhook URL.');
    return url.href;
  }

  private async call(endpoint: StoredEndpoint, path: string, body?: unknown, method?: string): Promise<any> {
    const secret = this.credential(endpoint);
    const base = endpoint.provider === 'discord' ? 'https://discord.com/api/v10' : endpoint.provider === 'slack' ? 'https://slack.com/api/' : 'https://graph.microsoft.com/v1.0';
    const url = endpoint.provider === 'teams-webhook' ? this.webhook(endpoint) : base + path;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (endpoint.provider !== 'teams-webhook') headers.Authorization = `${endpoint.provider === 'discord' ? 'Bot' : 'Bearer'} ${secret}`;
    const httpMethod = method ?? (body === undefined ? 'GET' : 'POST');
    const rateLimitRoute = endpoint.provider === 'discord' ? discordRateLimitRoute(path, httpMethod) : undefined;
    let rateLimits: DiscordRateLimits | undefined;
    if (rateLimitRoute) {
      rateLimits = this.discordRateLimits.get(endpoint.credentialEnv);
      if (!rateLimits) {
        rateLimits = { routes: new Map(), deadlines: new Map(), globalUntil: 0 };
        this.discordRateLimits.set(endpoint.credentialEnv, rateLimits);
      }
      const bucket = rateLimits.routes.get(rateLimitRoute.route);
      const keys = [`${rateLimitRoute.major}\0route:${rateLimitRoute.route}`, ...(bucket ? [`${rateLimitRoute.major}\0bucket:${bucket}`] : [])];
      const now = this.now().getTime();
      let until = rateLimits.globalUntil;
      for (const key of keys) {
        const deadline = rateLimits.deadlines.get(key) ?? 0;
        if (deadline <= now) rateLimits.deadlines.delete(key);
        else until = Math.max(until, deadline);
      }
      // Callers persist their own retry deadline; never hold their queues in a sleep.
      if (until > now) throw new ChatHttpError('Chat service rate limit reached. Wait before retrying.', 429, Math.ceil(until - now));
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 20_000);
    try {
      let response: Response;
      try { response = await this.request(url, { method: httpMethod, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: controller.signal }); }
      catch { throw new Error(controller.signal.aborted ? 'Chat request timed out.' : 'Chat service could not be reached.'); }
      const bucket = response.headers.get('x-ratelimit-bucket');
      if (rateLimits && rateLimitRoute && bucket) rateLimits.routes.set(rateLimitRoute.route, bucket);
      const rememberRateLimit = (delay: number | undefined, global = false) => {
        if (!rateLimits || !rateLimitRoute || delay === undefined) return;
        const until = this.now().getTime() + delay;
        if (global) rateLimits.globalUntil = Math.max(rateLimits.globalUntil, until);
        else {
          const knownBucket = rateLimits.routes.get(rateLimitRoute.route);
          const key = `${rateLimitRoute.major}\0${knownBucket ? `bucket:${knownBucket}` : `route:${rateLimitRoute.route}`}`;
          rateLimits.deadlines.set(key, Math.max(rateLimits.deadlines.get(key) ?? 0, until));
        }
      };
      if (!response.ok) {
        if (response.status === 429) {
          const text = await responseText(response, controller.signal).catch(() => '');
          const retryAfterMs = retryAfterMilliseconds(response, text, this.now().getTime());
          let global = response.headers.get('x-ratelimit-global') === 'true' || response.headers.get('x-ratelimit-scope') === 'global';
          try { global ||= JSON.parse(text)?.global === true; } catch { /* Header scope remains authoritative for malformed bodies. */ }
          rememberRateLimit(retryAfterMs, global);
          throw new ChatHttpError('Chat service rate limit reached. Wait before retrying.', response.status, retryAfterMs);
        }
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 401 || response.status === 403) throw new ChatHttpError('Chat authentication or channel permission failed. Check the credential and channel access.', response.status);
        throw new ChatHttpError(`Chat service returned HTTP ${response.status}.`, response.status);
      }
      if (response.headers.get('x-ratelimit-remaining')?.trim() === '0') rememberRateLimit(retryAfterMilliseconds(response, '', this.now().getTime()));
      if (response.status === 204) return {};
      const text = await responseText(response, controller.signal);
      if (endpoint.provider === 'teams-webhook') return { accepted: true };
      let data: any;
      try { data = JSON.parse(text); } catch { throw new Error('Chat service returned an invalid response.'); }
      if (endpoint.provider === 'slack' && data?.ok !== true) {
        const known: Record<string, string> = { invalid_auth: 'Slack authentication failed.', token_revoked: 'Slack token was revoked.', not_authed: 'Slack authentication is required.', missing_scope: 'Slack token is missing the required scope.', not_in_channel: 'Invite the Slack bot to this channel.', channel_not_found: 'Slack channel was not found.', ratelimited: 'Slack rate limit reached. Wait before retrying.' };
        throw new Error(known[String(data?.error)] ?? 'Slack rejected the request.');
      }
      return data;
    } finally { clearTimeout(timer); }
  }

  test(id: string): Promise<BridgeTestResult> {
    return this.serial(async () => {
      const endpoint = this.endpoint(id);
      if (endpoint.provider === 'teams-webhook') {
        this.webhook(endpoint);
        return { ok: true, provider: endpoint.provider, name: endpoint.name, detail: 'Webhook URL format is valid. No message was sent; server access is checked when sending.' };
      }
      const result = await this.call(endpoint, endpoint.provider === 'discord' ? `/channels/${endpoint.channelId}` : endpoint.provider === 'slack' ? `conversations.info?channel=${endpoint.channelId}` : this.teamsPath(endpoint));
      const channelName = endpoint.provider === 'slack' ? result.channel?.name : result.name ?? result.displayName;
      // Cache channel name and guildId for Discord
      if (endpoint.provider === 'discord' && typeof result.name === 'string') {
        const updated: StoredEndpoint = { ...endpoint, channelName: result.name.slice(0, 200), ...(result.guild_id ? { guildId: String(result.guild_id) } : {}) };
        await this.persist({ ...this.state, endpoints: [...this.state.endpoints.filter(e => e.id !== endpoint.id), updated] });
      }
      return { ok: true as const, provider: endpoint.provider, name: endpoint.name, detail: typeof channelName === 'string' ? `Connected to ${channelName.slice(0, 200)}.` : 'Channel access verified.' };
    });
  }

  private message(endpoint: StoredEndpoint, row: any): BridgeMessage | undefined {
    if (!object(row)) return;
    const slack = endpoint.provider === 'slack', discord = endpoint.provider === 'discord';
    const externalId = slack ? row.ts : row.id;
    if (!string(externalId, 500) || !externalId) return;
    const raw = discord ? row.content : slack ? row.text : row.body?.content;
    let content = typeof raw === 'string' ? raw : '';
    if (!discord && !slack && row.body?.contentType === 'html') content = content.replace(/<br\s*\/?\s*>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    const sender = discord ? row.author?.global_name ?? row.author?.username : slack ? row.user ?? row.bot_id : row.from?.user?.displayName ?? row.from?.application?.displayName;
    // senderId for Discord (author.id) and Slack (user field is already id)
    const senderId = discord ? row.author?.id : slack ? row.user : undefined;
    const timestamp = slack ? Number(row.ts) * 1000 : Date.parse(discord ? row.timestamp : row.createdDateTime);
    const validTimestamp = Number.isFinite(timestamp) && Math.abs(timestamp) <= 8.64e15;
    const threadId = slack ? row.thread_ts : discord ? row.message_reference?.message_id : row.replyToId;
    // Build permalink for Discord
    let permalink: string | undefined;
    if (discord && endpoint.guildId && endpoint.channelId && string(externalId, 500)) {
      permalink = `https://discord.com/channels/${endpoint.guildId}/${endpoint.channelId}/${externalId}`;
    }
    return {
      id: `${endpoint.id}:${externalId}`, endpointId: endpoint.id, externalId, direction: 'inbound', sender: typeof sender === 'string' ? sender.slice(0, 200) : 'Unknown sender',
      ...(senderId ? { senderId: String(senderId).slice(0, 100) } : {}),
      ...(discord && row.author?.bot === true ? { senderBot: true } : {}),
      text: content.slice(0, 32000), createdAt: validTimestamp ? new Date(timestamp).toISOString() : this.now().toISOString(), receivedAt: this.now().toISOString(),
      ...(typeof threadId === 'string' ? { threadId: threadId.slice(0, 500) } : {}),
      ...(permalink ? { permalink } : {}),
    };
  }

  private async remember(messages: BridgeMessage[]): Promise<number> {
    const existing = new Map(this.state.messages.map(item => [item.id, item])); let added = 0;
    for (const message of messages) {
      const old = existing.get(message.id);
      if (!old) added++;
      existing.set(message.id, { ...message, direction: old?.direction ?? message.direction, receivedAt: old?.receivedAt ?? message.receivedAt, importStatus: old?.importStatus ?? message.importStatus, importedAt: old?.importedAt ?? message.importedAt });
    }
    const retained = this.state.endpoints.flatMap(endpoint => [...existing.values()].filter(item => item.endpointId === endpoint.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MAX_INBOX_PER_ENDPOINT));
    await this.persist({ ...this.state, messages: retained });
    return added;
  }

  pull(id: string): Promise<BridgePullResult> {
    return this.serial(async () => {
      const endpoint = this.endpoint(id);
      if (endpoint.provider === 'teams-webhook') throw new Error('Teams webhooks only send messages. Use Teams Graph to read a channel.');
      let rows: any[];
      if (endpoint.provider === 'discord') {
        const cursor = endpoint.syncCursor;
        const result = await this.call(endpoint, `/channels/${endpoint.channelId}/messages?limit=100${cursor ? `&after=${cursor}` : ''}`);
        if (!Array.isArray(result) || result.length > 1000) throw new Error('Chat service returned an invalid message list.');
        rows = cursor ? [...result].sort((a, b) => (BigInt(a.id ?? 0) < BigInt(b.id ?? 0) ? -1 : 1)) : result;
        // Cache channel name and guildId on first successful pull for Discord
        if (!endpoint.channelName) {
          try {
            const channelInfo = await this.call(endpoint, `/channels/${endpoint.channelId}`);
            if (typeof channelInfo.name === 'string') {
              const updated: StoredEndpoint = { ...endpoint, channelName: channelInfo.name.slice(0, 200), ...(channelInfo.guild_id ? { guildId: String(channelInfo.guild_id) } : {}) };
              await this.persist({ ...this.state, endpoints: [...this.state.endpoints.filter(e => e.id !== endpoint.id), updated] });
              // Re-read the endpoint after update so messages get permalinks
              Object.assign(endpoint, { channelName: updated.channelName, guildId: updated.guildId });
            }
          } catch { /* non-fatal */ }
        }
      } else if (endpoint.provider === 'slack') {
        const cursor = endpoint.syncCursor;
        const result = await this.call(endpoint, `conversations.history?channel=${endpoint.channelId}&limit=100${cursor ? `&oldest=${cursor}` : ''}`);
        if (!result.messages || !Array.isArray(result.messages) || result.messages.length > 1000) throw new Error('Chat service returned an invalid message list.');
        rows = result.messages;
      } else {
        const result = await this.call(endpoint, `${this.teamsPath(endpoint)}/messages?$top=50`);
        if (!Array.isArray(result.value) || result.value.length > 1000) throw new Error('Chat service returned an invalid message list.');
        rows = result.value;
      }
      const messages = rows.map(row => this.message(endpoint, row)).filter((row): row is BridgeMessage => !!row);
      // Update cursor
      const newCursor = this.computeCursor(endpoint, messages);
      if (newCursor !== undefined) {
        const updated: StoredEndpoint = { ...endpoint, syncCursor: newCursor };
        await this.persist({ ...this.state, endpoints: [...this.state.endpoints.filter(e => e.id !== endpoint.id), updated] });
        Object.assign(endpoint, { syncCursor: newCursor });
      }
      const added = await this.remember(messages);
      return { endpoint: this.publicEndpoint(endpoint), added, messages: structuredClone(this.state.messages.filter(item => item.endpointId === id)) };
    });
  }

  send(id: string, input: BridgeSendInput): Promise<BridgeMessage> {
    return this.serial(async () => {
      const endpoint = this.endpoint(id), maximum = endpoint.provider === 'discord' ? 2000 : 12000;
      if (!object(input) || !string(input.text, maximum) || !input.text.trim()) throw new Error(`Enter a message of at most ${maximum} characters.`);
      if (/@(?:everyone|here|channel|team)\b|<!(?:everyone|here|channel)(?:\||>)/i.test(input.text)) throw new Error('Broadcast mentions are not allowed.');
      if (input.replyTo !== undefined && (!string(input.replyTo, 500) || !input.replyTo || /[\r\n]/.test(input.replyTo))) throw new Error('Invalid reply message identifier.');
      const repliedMessage = input.replyTo ? this.state.messages.find(item => item.endpointId === id && item.externalId === input.replyTo) : undefined;
      if (input.replyTo && !repliedMessage) throw new Error('Sync the destination message before replying.');
      let path: string, body: unknown;
      if (endpoint.provider === 'discord') {
        path = `/channels/${endpoint.channelId}/messages`; body = { content: input.text, allowed_mentions: { parse: [], replied_user: false }, ...(input.replyTo ? { message_reference: { message_id: input.replyTo, fail_if_not_exists: false } } : {}) };
      } else if (endpoint.provider === 'slack') {
        path = 'chat.postMessage'; body = { channel: endpoint.channelId, text: input.text, parse: 'none', link_names: false, unfurl_links: false, unfurl_media: false, ...(input.replyTo ? { thread_ts: repliedMessage?.threadId ?? input.replyTo } : {}) };
      } else if (endpoint.provider === 'teams') {
        path = `${this.teamsPath(endpoint)}/messages${input.replyTo ? `/${encodeURIComponent(input.replyTo)}/replies` : ''}`; body = { body: { contentType: 'text', content: input.text } };
      } else {
        if (input.replyTo) throw new Error('Teams webhooks do not support replies.');
        path = ''; body = { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: { type: 'AdaptiveCard', version: '1.2', body: [{ type: 'TextBlock', text: input.text, wrap: true }] } }] };
      }
      let result: any;
      try { result = await this.call(endpoint, path, body); }
      catch (error) {
        const message = error instanceof Error ? error.message : 'Chat request failed.';
        if (/could not be reached|timed out|could not be read|invalid response|2 MiB limit/.test(message)) throw new Error(`${message} Delivery could not be confirmed. Check the channel before retrying.`);
        throw error;
      }
      const row = endpoint.provider === 'slack' ? { ...result.message, ts: result.ts } : result;
      const returned = this.message(endpoint, row), now = this.now().toISOString();
      const message: BridgeMessage = returned ? { ...returned, text: input.text, direction: 'outbound', sender: 'Agent Git' } : {
        id: `${endpoint.id}:sent:${randomUUID()}`, endpointId: endpoint.id, externalId: `sent:${randomUUID()}`, direction: 'outbound', sender: 'Agent Git', text: input.text, createdAt: now, receivedAt: now,
      };
      try { await this.remember([message]); } catch { throw new Error('The message was sent, but its local record could not be saved. Check the channel before retrying.'); }
      return message;
    });
  }

  edit(id: string, externalId: string, text: string): Promise<BridgeMessage> {
    return this.serial(async () => {
      const endpoint = this.endpoint(id);
      if (endpoint.provider !== 'discord') throw new Error('Editing messages is only supported for Discord.');
      if (externalId.startsWith('sent:')) throw new Error('Cannot edit a message without a confirmed Discord message ID.');
      const maximum = 2000;
      if (!string(text, maximum) || !text.trim()) throw new Error(`Enter a message of at most ${maximum} characters.`);
      if (/@(?:everyone|here|channel|team)\b|<!(?:everyone|here|channel)(?:\||>)/i.test(text)) throw new Error('Broadcast mentions are not allowed.');
      const local = this.state.messages.find(m => m.endpointId === id && m.externalId === externalId);
      if (!local) throw new Error('Message not found in local inbox. Sync the channel first.');
      if (local.direction !== 'outbound') throw new Error('Only outbound messages can be edited.');
      const result = await this.call(endpoint, `/channels/${endpoint.channelId}/messages/${externalId}`, { content: text, allowed_mentions: { parse: [] } }, 'PATCH');
      const updatedText = typeof result?.content === 'string' ? result.content : text;
      const updated = { ...local, text: updatedText };
      const updatedMessages = this.state.messages.map(m => m.id === local.id ? updated : m);
      await this.persist({ ...this.state, messages: updatedMessages });
      return structuredClone(updated);
    });
  }

  /**
   * Build a minimal temporary endpoint for credential-only Discord API calls (no saved endpoint needed).
   * Validates the credentialEnv name with the same regex used by validate().
   */
  private tempDiscordEndpoint(credentialEnv: string): StoredEndpoint {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(credentialEnv)) throw new Error('Provide an environment variable name, not a credential value.');
    // Build a minimal StoredEndpoint stub sufficient for call() / credential().
    return { provider: 'discord', name: '', credentialEnv, channelId: '', id: '', updatedAt: '' } as StoredEndpoint;
  }

  /** List the Discord servers (guilds) the bot token belongs to. Never returns the token itself.
   * Paginates using after= so bots in more than 200 servers retrieve all pages. */
  async discordGuilds(credentialEnv: string): Promise<DiscordGuild[]> {
    const ep = this.tempDiscordEndpoint(credentialEnv);
    const guilds: DiscordGuild[] = [];
    let after: string | undefined;
    // Discord returns at most 200 guilds per page; paginate until a page is not full.
    for (;;) {
      const url = `/users/@me/guilds?limit=200${after ? `&after=${after}` : ''}`;
      const page = await this.call(ep, url);
      if (!Array.isArray(page)) throw new Error('Discord returned an invalid guild list.');
      const items = page
        .filter(item => object(item) && typeof item.id === 'string' && typeof item.name === 'string')
        .map(item => ({ id: String(item.id).slice(0, 30), name: String(item.name).slice(0, 200) }));
      guilds.push(...items);
      if (page.length < 200) break; // last page
      after = items[items.length - 1]?.id;
      if (!after) break; // no valid id to paginate from
    }
    return guilds;
  }

  /**
   * List text channels (type 0) in a guild, sorted by position.
   * Also computes the bot's effective permissions for the guild.
   */
  async discordChannels(credentialEnv: string, guildId: string): Promise<DiscordChannelResult> {
    if (!/^\d{1,30}$/.test(guildId)) throw new Error('Discord requires a numeric guild ID.');
    const ep = this.tempDiscordEndpoint(credentialEnv);

    // Fetch in parallel: channels list, guild info (for owner_id), roles, bot user
    const [channelsRaw, guildRaw, meRaw] = await Promise.all([
      this.call(ep, `/guilds/${guildId}/channels`),
      this.call(ep, `/guilds/${guildId}`),
      this.call(ep, '/users/@me'),
    ]);

    if (!Array.isArray(channelsRaw)) throw new Error('Discord returned an invalid channel list.');

    const channels: DiscordChannel[] = channelsRaw
      .filter(item => object(item) && item.type === 0 && typeof item.id === 'string' && typeof item.name === 'string')
      .map(item => ({ id: String(item.id).slice(0, 30), name: String(item.name).slice(0, 100), position: typeof item.position === 'number' ? item.position : 0 }))
      .sort((a, b) => a.position - b.position);

    const botId = typeof meRaw?.id === 'string' ? meRaw.id : '';
    const ownerId = typeof guildRaw?.owner_id === 'string' ? guildRaw.owner_id : '';

    // Fetch bot member roles to compute effective permissions
    let memberRoles: string[] = [];
    try {
      const memberRaw = await this.call(ep, `/guilds/${guildId}/members/${botId}`);
      if (Array.isArray(memberRaw?.roles)) memberRoles = memberRaw.roles.filter((r: unknown) => typeof r === 'string');
    } catch { /* non-fatal – treat as no roles */ }

    // Build combined permissions from guild roles
    const guildRoles: any[] = Array.isArray(guildRaw?.roles) ? guildRaw.roles : [];

    const guildName = typeof guildRaw?.name === 'string' ? guildRaw.name : undefined;
    const permissions = this.computeGuildPermissions(botId, ownerId, guildId, memberRoles, guildRoles);
    return { channels, permissions, guildName };
  }

  /**
   * Compute effective guild-level permissions for the bot from role data.
   * Uses BigInt for the 53-bit+ permission bitfield.
   */
  private computeGuildPermissions(botId: string, ownerId: string, guildId: string, memberRoles: string[], guildRoles: any[]): DiscordGuildPermissions {
    // If the bot owns the server it has all permissions
    if (botId && botId === ownerId) {
      return { administrator: true, manageChannels: true, viewChannel: true, sendMessages: true, readMessageHistory: true, createPublicThreads: true, sendMessagesInThreads: true, manageThreads: true, embedLinks: true };
    }

    const ADMINISTRATOR = 1n << 3n;
    const MANAGE_CHANNELS = 1n << 4n;
    const VIEW_CHANNEL = 1n << 10n;
    const SEND_MESSAGES = 1n << 11n;
    const READ_MESSAGE_HISTORY = 1n << 16n;
    const EMBED_LINKS = 1n << 14n;
    const MANAGE_THREADS = 1n << 34n;
    const CREATE_PUBLIC_THREADS = 1n << 35n;
    const SEND_MESSAGES_IN_THREADS = 1n << 38n;

    // Find @everyone role (id equal to the guild id — Discord's canonical invariant) and member roles
    const memberRoleSet = new Set(memberRoles);
    let combined = 0n;
    for (const role of guildRoles) {
      if (!object(role)) continue;
      // @everyone role is identified by id == guildId (Discord canonical rule)
      const isEveryone = String(role.id) === guildId;
      if (!isEveryone && !memberRoleSet.has(String(role.id))) continue;
      try { combined |= BigInt(role.permissions ?? '0'); } catch { /* ignore malformed */ }
    }

    const has = (bit: bigint) => (combined & ADMINISTRATOR) !== 0n || (combined & bit) !== 0n;
    return {
      administrator: (combined & ADMINISTRATOR) !== 0n,
      manageChannels: has(MANAGE_CHANNELS),
      viewChannel: has(VIEW_CHANNEL),
      sendMessages: has(SEND_MESSAGES),
      readMessageHistory: has(READ_MESSAGE_HISTORY),
      createPublicThreads: has(CREATE_PUBLIC_THREADS),
      sendMessagesInThreads: has(SEND_MESSAGES_IN_THREADS),
      manageThreads: has(MANAGE_THREADS),
      embedLinks: has(EMBED_LINKS),
    };
  }

  /**
   * Normalize a name to Discord channel naming rules:
   * lowercase, spaces to hyphens, strip invalid characters, truncate to 100 chars.
   */
  private normalizeChannelName(name: string): string {
    return name
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9\-_]/g, '')
      .replace(/^-+|-+$/g, '')
      .slice(0, 100) || 'agent-git';
  }

  /**
   * Find or optionally create a Discord text channel by name in a guild.
   * When create=true and the bot lacks Manage Channels, returns status:'needs-admin' instead of throwing.
   * Always returns missingPermissions for send/view/history even on success.
   */
  async discordEnsureChannel(credentialEnv: string, guildId: string, name = 'agent-git', create = false): Promise<DiscordEnsureChannelResult> {
    const ep = this.tempDiscordEndpoint(credentialEnv); // validates credentialEnv first
    if (!/^\d{1,30}$/.test(guildId)) throw new Error('Discord requires a numeric guild ID.');
    const normalizedName = this.normalizeChannelName(name);

    // Get channels + permissions (guildName comes from the same fetch, no extra call needed)
    const { channels, permissions, guildName } = await this.discordChannels(credentialEnv, guildId);

    // Compute missing runtime permissions (view/send/history) for the found/created channel
    const missingPermissions: string[] = [];
    if (!permissions.viewChannel) missingPermissions.push('View Channel');
    if (!permissions.sendMessages) missingPermissions.push('Send Messages');
    if (!permissions.readMessageHistory) missingPermissions.push('Read Message History');

    // Look for existing channel by case-insensitive name match
    const existing = channels.find(ch => ch.name.toLowerCase() === normalizedName.toLowerCase());
    if (existing) return { status: 'found', channel: existing, missingPermissions };

    if (!create) return { status: 'missing', missingPermissions };

    // Check if bot can manage channels
    if (!permissions.manageChannels) {
      const resolvedGuildName = guildName ?? guildId;
      return {
        status: 'needs-admin',
        guildName: resolvedGuildName,
        name: normalizedName,
        message: `Ask a server admin to create #${normalizedName} in "${resolvedGuildName}", or grant the bot the Manage Channels permission, then try again.`,
        missingPermissions,
      };
    }

    // Create the channel
    const created = await this.call(ep, `/guilds/${guildId}/channels`, { name: normalizedName, type: 0, topic: 'Agent Git conversation bridge' });
    if (!object(created) || typeof created.id !== 'string') throw new Error('Discord did not return the created channel.');
    const channel: DiscordChannel = { id: String(created.id).slice(0, 30), name: String(created.name ?? normalizedName).slice(0, 100), position: typeof created.position === 'number' ? created.position : 0 };
    return { status: 'created', channel, missingPermissions };
  }

  // ---- Live connection: Gateway, approval relay, and status -------------------------------------------------

  /** Wire the approval relay and status reporting; called once at startup with the coordinator bridge. */
  connectLive(options: { answer: RelayAnswerFn; pending?: (context: DiscordConversationContext, requestId: string) => ApprovalRequest | undefined; status: (statuses: BridgeStatus[]) => void }): void {
    this.answerApproval = options.answer; this.pendingApproval = options.pending; this.statusListener = options.status;
    void this.serial(async () => { this.reconcileGateways(); });
  }

  /** Close every Gateway connection (app quit). */
  stopLive(): void {
    this.discordInbound.stop();
    this.discordConversations.stop();
    for (const { gateway } of this.gateways.values()) gateway.stop();
    this.gateways.clear(); this.relayed.clear();
    this.stopScheduler();
  }

  private needsGateway(ep: StoredEndpoint): boolean {
    return ep.provider === 'discord' && !!ep.conversationId && !!ep.workspacePath && !!(ep.autoSync?.enabled || ep.approvalRelay?.enabled) && !this.listening.has(`off:${ep.id}`);
  }

  /** Start one Gateway per credential that some endpoint needs, and stop the rest. Runs inside serial(). */
  private reconcileGateways(): void {
    if (!this.answerApproval) return;
    const needed = new Set([...this.state.endpoints.filter(ep => this.needsGateway(ep)).map(ep => ep.credentialEnv), ...this.discordConversations.credentials()]);
    for (const [credentialEnv, entry] of this.gateways) if (!needed.has(credentialEnv)) { entry.gateway.stop(); this.gateways.delete(credentialEnv); }
    for (const credentialEnv of [...this.gatewayBlocked.keys()]) if (!needed.has(credentialEnv)) this.gatewayBlocked.delete(credentialEnv);
    for (const credentialEnv of needed) {
      if (this.gateways.has(credentialEnv)) continue;
      const probe = this.tempDiscordEndpoint(credentialEnv);
      let token: string;
      // A blocked start is retried on the next reconcile (consent granted, secret saved), so it is not cached as a gateway.
      try { token = this.credential(probe); this.gatewayBlocked.delete(credentialEnv); }
      catch (error) { this.gatewayBlocked.set(credentialEnv, error instanceof SecretConsentRequired ? 'consent' : sanitizeError(error instanceof Error ? error.message : String(error))); continue; }
      const entry: { gateway: DiscordGateway; error?: string; applicationId?: string } = { gateway: undefined as unknown as DiscordGateway };
      entry.gateway = new DiscordGateway({
        token: () => token,
        gatewayUrl: async () => { const data = await this.call(probe, '/gateway/bot'); if (typeof data?.url !== 'string' || !data.url.startsWith('wss://')) throw new Error('Discord returned an invalid gateway URL.'); return data.url; },
        onDispatch: (event, data) => { void this.dispatch(credentialEnv, event, data).catch(() => undefined); },
        onState: (state, error) => {
          entry.error = state === 'error' || (state === 'connecting' && error) ? sanitizeError(error ?? 'Discord gateway error.') : undefined;
          // Reconnecting catches up through REST with the cursor so nothing sent while offline is missed.
          if (state === 'connected') void this.catchUp(credentialEnv);
          this.emitStatuses();
        },
        ...(this.socket ? { socket: this.socket } : {}),
      });
      this.gateways.set(credentialEnv, entry);
      entry.gateway.start();
    }
    this.emitStatuses();
  }

  private gatewayFor(ep: StoredEndpoint) { return ep.provider === 'discord' ? this.gateways.get(ep.credentialEnv) : undefined; }
  private gatewayLive(ep: StoredEndpoint): boolean { return !!this.gatewayFor(ep)?.gateway.connected; }

  private async catchUp(credentialEnv: string): Promise<void> {
    await this.reconcileDiscordInbound();
    await this.discordInbound.catchUp(credentialEnv).catch(() => {});
    for (const ep of this.state.endpoints) {
      if (ep.credentialEnv !== credentialEnv || !ep.autoSync?.enabled || !this.needsGateway(ep) || !this.deliver) continue;
      try { await this.pollOnce(ep.id); } catch { /* status already records the poll error */ }
    }
    for (const status of this.discordConversations.statuses(name => ({ usable: true, state: name === credentialEnv ? 'connected' : 'disconnected' }))) {
      if (status.gateway === 'connected' && status.uploadState === 'enabled' && status.workspacePath && status.conversationId) {
        try { await this.discordConversations.sync(status.workspacePath, status.conversationId); } catch { /* Upload status records failures for the owning conversation. */ }
      }
    }
    this.emitStatuses();
  }

  private async dispatch(credentialEnv: string, event: string, data: any): Promise<void> {
    if (event === 'READY' && typeof data?.application?.id === 'string') {
      const entry = this.gateways.get(credentialEnv); if (entry) entry.applicationId = data.application.id;
      if (typeof data?.user?.id === 'string') this.botUserIdCache.set(credentialEnv, data.user.id);
      return;
    }
    if (event === 'INTERACTION_CREATE') { await this.interaction(credentialEnv, data); return; }
    if (event !== 'MESSAGE_CREATE' || !object(data) || typeof data.channel_id !== 'string') return;
    await this.reconcileDiscordInbound();
    await this.discordInbound.receive(credentialEnv, data);
    const endpoints = this.state.endpoints.filter(ep => ep.credentialEnv === credentialEnv && ep.provider === 'discord' && ep.channelId === data.channel_id && this.needsGateway(ep));
    for (const ep of endpoints) {
      // A text reply to a relayed approval is consumed here and never queued as a task.
      const reply = typeof data.content === 'string' ? parseReply(data.content) : undefined;
      if (reply && ep.approvalRelay?.enabled) { await this.answerByText(ep, data, reply); continue; }
      if (ep.autoSync?.enabled && this.deliver) {
        try { await this.pollOnce(ep.id); } catch { /* recorded in status */ }
      }
    }
    this.emitStatuses();
  }

  private allowedSender(ep: StoredEndpoint, userId: unknown): boolean {
    return typeof userId === 'string' && !!ep.autoSync?.allowedSenders.includes(userId);
  }

  private async interaction(credentialEnv: string, data: any): Promise<void> {
    if (!object(data) || data.type !== 3 || typeof data.id !== 'string' || typeof data.token !== 'string') return;
    if (await this.discordConversations.interaction(credentialEnv, data)) return;
    const parsed = parseCustomId(data.data?.custom_id);
    if (!parsed) return;
    const userId = data.member?.user?.id ?? data.user?.id, userName = data.member?.user?.global_name ?? data.member?.user?.username ?? data.user?.username ?? 'Discord user';
    const probe = this.tempDiscordEndpoint(credentialEnv);
    const respond = (body: unknown) => this.call(probe, `/interactions/${data.id}/${data.token}/callback`, body).catch(() => undefined);
    const ephemeral = (content: string) => respond({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
    const approval = this.relayed.get(parsed.token);
    const ep = approval ? this.state.endpoints.find(item => item.id === approval.endpointId) : undefined;
    if (!approval || !ep || ep.credentialEnv !== credentialEnv || ep.channelId !== data.channel_id) { await ephemeral('This approval is no longer available.'); return; }
    if (!this.allowedSender(ep, userId)) { await ephemeral('You are not allowed to answer approvals for this conversation.'); return; }
    if (approval.resolved) { await ephemeral('Already resolved.'); return; }
    if (!approval.choices.includes(parsed.choice)) { await ephemeral('That choice is not available for this request.'); return; }
    // Acknowledge within Discord's 3-second window before the answer is applied.
    await respond({ type: 6 });
    const outcome = await this.applyAnswer(approval.token, parsed.choice, userName);
    const applicationId = this.gateways.get(credentialEnv)?.applicationId;
    if (applicationId) await this.call(probe, `/webhooks/${applicationId}/${data.token}/messages/@original`, resolvedMessage(approval, outcome), 'PATCH').catch(() => undefined);
    this.emitStatuses();
  }

  private async answerByText(ep: StoredEndpoint, data: any, reply: { token: string; choice: RelayChoice }): Promise<void> {
    const approval = this.relayed.get(reply.token);
    if (!approval || approval.endpointId !== ep.id || approval.resolved || !this.allowedSender(ep, data.author?.id) || data.author?.bot) return;
    if (!approval.choices.includes(reply.choice)) return;
    const outcome = await this.applyAnswer(approval.token, reply.choice, data.author?.global_name ?? data.author?.username ?? 'Discord user');
    if (approval.messageId) await this.call(ep, `/channels/${ep.channelId}/messages/${approval.messageId}`, resolvedMessage(approval, outcome), 'PATCH').catch(() => undefined);
  }

  private async applyAnswer(token: string, choice: RelayChoice, by: string): Promise<string> {
    const approval = this.relayed.get(token);
    if (!approval || approval.resolved || !this.answerApproval) return 'This approval is no longer available.';
    // Mark first so a concurrent click or reply cannot answer twice.
    const outcome = outcomeText(choice, by);
    this.relayed.resolve(token, outcome);
    try { await this.answerApproval({ id: approval.requestId, workspacePath: approval.workspacePath, conversationId: approval.conversationId }, relayAnswer(choice)); return outcome; }
    catch (error) { const failed = `Could not apply the answer: ${sanitizeError(error instanceof Error ? error.message : String(error))}`; approval.resolved = failed; return failed; }
  }

  /** Post a pending approval of a bound conversation to every relay-enabled channel bound to it. */
  relayApproval(request: RelayRequest): Promise<void> {
    return this.serial(async () => {
      const endpoints = this.state.endpoints.filter(ep => ep.provider === 'discord' && ep.approvalRelay?.enabled && ep.workspacePath === request.workspacePath && ep.conversationId === request.conversationId && !!ep.autoSync?.allowedSenders.length && this.needsGateway(ep));
      for (const ep of endpoints) {
        if (this.relayed.forRequest(request.id, request.conversationId).some(item => item.endpointId === ep.id)) continue;
        const approval = this.relayed.create({ requestId: request.id, endpointId: ep.id, workspacePath: request.workspacePath, conversationId: request.conversationId, channelId: ep.channelId!, title: request.title.slice(0, 200), ...(request.target ? { target: request.target } : {}) });
        try {
          const sent = await this.call(ep, `/channels/${ep.channelId}/messages`, approvalMessage(approval, request.detail.slice(0, 1500), request.workspacePath));
          if (typeof sent?.id === 'string') approval.messageId = sent.id;
        } catch (error) {
          this.relayed.resolve(approval.token, 'Not delivered');
          const updated: StoredEndpoint = { ...ep, autoSync: { ...(ep.autoSync ?? { enabled: false, allowedSenders: [] }), lastError: sanitizeError(`Approval was not posted: ${error instanceof Error ? error.message : String(error)}`) } };
          await this.persist({ ...this.state, endpoints: [...this.state.endpoints.filter(e => e.id !== ep.id), updated] });
        }
      }
      this.emitStatuses();
    });
  }

  /** An approval was answered or cancelled elsewhere: retire its Discord cards. */
  retireApproval(requestId: string, conversationId: string): Promise<void> {
    return this.serial(async () => {
      for (const approval of this.relayed.forRequest(requestId, conversationId)) {
        if (!this.relayed.resolve(approval.token, 'Resolved in Agent Git.')) continue;
        const ep = this.state.endpoints.find(item => item.id === approval.endpointId);
        if (ep && approval.messageId) await this.call(ep, `/channels/${ep.channelId}/messages/${approval.messageId}`, resolvedMessage(approval, 'Resolved in Agent Git.'), 'PATCH').catch(() => undefined);
      }
      this.emitStatuses();
    });
  }

  /** Pause or resume listening (Gateway and auto sync) for one connection without changing its saved settings. */
  async setListening(id: string, listening: boolean): Promise<BridgeStatus[]> {
    if (!this.loaded) await this.serial(async () => {});
    if (this.discordConversations.has(id)) return this.discordConversations.setListening(id, listening).then(() => this.statuses());
    return this.serial(async () => {
      const ep = this.endpoint(id);
      if (listening) {
        if (ep.provider === 'discord' && this.secrets?.has(ep.credentialEnv) && this.consent && !this.consent()) throw new SecretConsentRequired();
        this.listening.delete(`off:${id}`);
      } else this.listening.add(`off:${id}`);
      this.reconcileGateways();
      if (listening) this.scheduleEndpoint(ep); else this.unscheduleEndpoint(id);
      return this.statusList();
    });
  }

  statuses(): Promise<BridgeStatus[]> { return this.serial(async () => this.statusList()); }

  private statusList(): BridgeStatus[] {
    const legacy: BridgeStatus[] = this.state.endpoints.map(ep => {
      const live = this.gatewayFor(ep);
      const paused = this.listening.has(`off:${ep.id}`);
      const blockedReason = ep.provider === 'discord' ? this.gatewayBlocked.get(ep.credentialEnv) : undefined;
      const gateway: GatewayState = ep.provider !== 'discord' || !this.needsGateway(ep) ? 'disconnected' : blockedReason && blockedReason !== 'consent' ? 'error' : live?.error && !live.gateway.connected ? 'error' : live?.gateway.status ?? 'disconnected';
      // Polling counts as connected only when it can actually authenticate (credential present and keychain consent given).
      const usable = (!!this.secrets?.has(ep.credentialEnv) && (!this.consent || this.consent())) || !!this.env[ep.credentialEnv]?.trim();
      const polling = !!ep.autoSync?.enabled && !paused && !!ep.conversationId && this.schedulers.has(ep.id) && usable;
      const connection = gateway === 'connected' || (polling && gateway !== 'connecting') ? 'connected' : gateway === 'connecting' ? 'connecting' : 'disconnected';
      const inbound = this.state.messages.filter(m => m.endpointId === ep.id && m.direction === 'inbound');
      const blockedMessages = ep.autoSync?.enabled && ep.autoSync.lastError ? inbound.filter(m => !m.importStatus && !m.senderBot && !!m.senderId && ep.autoSync!.allowedSenders.includes(m.senderId)).length : 0;
      const pendingApprovals = this.relayed.pending(ep.id).length;
      const configured = !!this.secrets?.has(ep.credentialEnv) || !!this.env[ep.credentialEnv]?.trim();
      const error = !configured ? `Add ${ep.credentialEnv} in Settings → Secrets.` : !usable ? undefined : gateway === 'error' ? (blockedReason && blockedReason !== 'consent' ? blockedReason : live?.error) : ep.autoSync?.lastError && !/paused|Open the bound conversation/i.test(ep.autoSync.lastError) ? ep.autoSync.lastError : undefined;
      return {
        id: ep.id, provider: ep.provider, name: ep.name, ...(ep.channelName ? { channelName: ep.channelName } : {}),
        ...(ep.provider === 'discord' && ep.guildId && ep.channelId ? { channelUrl: `https://discord.com/channels/${ep.guildId}/${ep.channelId}` } : {}),
        ...(ep.workspacePath ? { workspacePath: ep.workspacePath } : {}), ...(ep.conversationId ? { conversationId: ep.conversationId } : {}),
        configured, connection, gateway,
        ...(inbound.length ? { latestInboundAt: inbound.map(m => m.createdAt).sort().at(-1) } : {}),
        blocked: blockedMessages + pendingApprovals, pendingApprovals, ...(error ? { error } : {}),
        autoSync: !!ep.autoSync?.enabled && !paused, approvalRelay: !!ep.approvalRelay?.enabled && !paused,
      };
    });
    const managed = this.discordConversations.statuses(credentialEnv => {
      const live = this.gateways.get(credentialEnv), blocked = this.gatewayBlocked.get(credentialEnv);
      const configured = !!this.secrets?.has(credentialEnv) || !!this.env[credentialEnv]?.trim();
      const usable = configured && (!this.secrets?.has(credentialEnv) || !this.consent || this.consent());
      return { usable, state: live?.gateway.status ?? 'disconnected', ...(live?.error ? { error: live.error } : blocked && blocked !== 'consent' ? { error: blocked } : {}) };
    });
    const inbound = new Map(this.discordInbound.statuses().map(status => [status.id, status]));
    return [...legacy, ...managed.map(status => {
      const received = inbound.get(status.id);
      return { ...status, receiving: !!received && received.state !== 'disabled', receiveState: received?.state, receivePending: received?.pending ?? 0, receiveUncertain: received?.uncertain ?? 0,
        receiveError: received?.error, receiveRetryAt: received?.retryAt, receiveCursor: received?.cursor, latestInboundAt: received?.latestInboundAt,
        blocked: status.blocked + (received?.pending ?? 0) + (received?.uncertain ?? 0) };
    })];
  }

  private emitStatuses(): void { if (this.statusListener) { try { this.statusListener(this.statusList()); } catch { /* listener errors never break the bridge */ } } }

}


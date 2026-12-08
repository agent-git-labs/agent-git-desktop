import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { BridgeMessage, DiscordConversationContext } from '../shared/bridge-types';

export interface DiscordInboundBinding {
  id: string;
  context: DiscordConversationContext;
  credentialEnv: string;
  guildId: string;
  channelId: string;
  enabled: boolean;
  /** New bindings start after the confirmation card, never at the beginning of channel history. */
  baselineId?: string;
}
export interface DiscordInboundStatus {
  id: string;
  enabled: boolean;
  state: 'disabled' | 'initializing' | 'ready' | 'pending' | 'uncertain' | 'error';
  pending: number;
  uncertain: number;
  cursor?: string;
  latestInboundAt?: string;
  error?: string;
  retryAt?: string;
}
export type DiscordInboundMessage = BridgeMessage;
interface Options {
  request: (credentialEnv: string, path: string, body?: unknown, method?: string) => Promise<any>;
  deliver: (binding: DiscordInboundBinding, message: BridgeMessage) => Promise<void>;
  changed: () => void;
  now?: () => Date;
  retryMs?: number;
}
interface Item { message: BridgeMessage; state: 'pending' | 'delivering' | 'delivered' | 'uncertain'; error?: string }
interface Destination {
  binding: DiscordInboundBinding;
  cursor?: string;
  latestInboundAt?: string;
  items: Item[];
  error?: string;
  retryAt?: string;
}
interface Stored { version: 1; destinations: Destination[] }
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const snowflake = (value: unknown): value is string => typeof value === 'string' && /^\d{1,30}$/.test(value);
const compare = (left: string, right: string) => BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0;
const safeError = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)).replace(/https?:\/\/\S+/g, '[url]').slice(0, 300);
const sameDestination = (left: DiscordInboundBinding, right: DiscordInboundBinding) => left.id === right.id && left.credentialEnv === right.credentialEnv && left.guildId === right.guildId && left.channelId === right.channelId && left.context.workspacePath === right.context.workspacePath && left.context.conversationId === right.context.conversationId && left.context.repositoryPath === right.context.repositoryPath;

/** Delivery was refused before any task was started or queued, so it is safe to retry later. */
export class DiscordInboundDeferred extends Error {}

function validateBinding(value: unknown): DiscordInboundBinding {
  if (!object(value) || typeof value.id !== 'string' || !value.id || value.id.length > 256 || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value.credentialEnv ?? '') || !snowflake(value.guildId) || !snowflake(value.channelId) || typeof value.enabled !== 'boolean') throw new Error('Invalid Discord inbound binding.');
  const context = value.context;
  if (!object(context) || !isAbsolute(context.workspacePath ?? '') || !isAbsolute(context.repositoryPath ?? '') || typeof context.conversationId !== 'string' || !context.conversationId || typeof context.title !== 'string' || typeof context.projectName !== 'string') throw new Error('Discord inbound messages require a conversation binding.');
  if (value.baselineId !== undefined && !snowflake(value.baselineId)) throw new Error('Invalid Discord inbound baseline.');
  return { id: value.id, credentialEnv: value.credentialEnv, guildId: value.guildId, channelId: value.channelId, enabled: value.enabled, context: { workspacePath: context.workspacePath, repositoryPath: context.repositoryPath, conversationId: context.conversationId, title: context.title, projectName: context.projectName }, ...(value.baselineId ? { baselineId: value.baselineId } : {}) };
}

/** A persistent inbox independent of outbound publication and conversation execution queues. */
export class DiscordInbound {
  private state: Stored = { version: 1, destinations: [] };
  private loading?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private active = new Map<string, DiscordInboundBinding>();
  private fetches = new Map<Destination, Promise<void>>();
  private fetchDirty = new Set<Destination>();
  private deliveries = new Map<Destination, Promise<void>>();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private readonly now: () => Date;
  private readonly retryMs: number;

  constructor(private readonly directory: string, private readonly options: Options) {
    this.now = options.now ?? (() => new Date());
    this.retryMs = Math.max(1, options.retryMs ?? 10_000);
  }

  load(): Promise<void> {
    if (!this.loading) this.loading = this.read().catch(cause => { this.loading = undefined; throw cause; });
    return this.loading;
  }

  private async read(): Promise<void> {
    let recovering = false;
    try {
      const saved: unknown = JSON.parse(await readFile(join(this.directory, 'discord-inbound.json'), 'utf8'));
      if (!object(saved) || saved.version !== 1 || !Array.isArray(saved.destinations)) throw new Error('Invalid Discord inbound storage.');
      const destinations: Destination[] = saved.destinations.map((value: unknown) => {
        if (!object(value) || !Array.isArray(value.items) || (value.cursor !== undefined && !snowflake(value.cursor))) throw new Error('Invalid Discord inbound destination.');
        const binding = validateBinding(value.binding);
        const items: Item[] = value.items.map((item: unknown) => {
          if (!object(item) || !object(item.message) || !snowflake(item.message.externalId) || typeof item.message.id !== 'string' || typeof item.message.text !== 'string' || item.message.direction !== 'inbound' || typeof item.message.sender !== 'string' || !snowflake(item.message.senderId) || typeof item.message.createdAt !== 'string' || !Number.isFinite(Date.parse(item.message.createdAt)) || item.message.endpointId !== binding.id || !['pending', 'delivering', 'delivered', 'uncertain'].includes(item.state)) throw new Error('Invalid Discord inbound message.');
          if (item.state === 'delivering') { recovering = true; return { ...item, message: { ...item.message, importStatus: 'uncertain' }, state: 'uncertain', error: 'Delivery was interrupted. Check the local conversation before retrying this message.' } as Item; }
          return item as Item;
        });
        if (new Set(items.map(item => item.message.externalId)).size !== items.length) throw new Error('Duplicate Discord inbound message.');
        return { binding, items: items.sort((left, right) => compare(left.message.externalId, right.message.externalId)), ...(value.cursor ? { cursor: value.cursor } : {}), ...(typeof value.latestInboundAt === 'string' ? { latestInboundAt: value.latestInboundAt } : {}), ...(typeof value.error === 'string' ? { error: value.error } : {}), ...(typeof value.retryAt === 'string' && Number.isFinite(Date.parse(value.retryAt)) ? { retryAt: value.retryAt } : {}) };
      });
      this.state = { version: 1, destinations };
      if (recovering) await this.persist();
    } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause; }
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(async () => { await this.load(); return work(); });
    this.queue = pending.catch(() => {}); return pending;
  }

  private async persist(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const destination = join(this.directory, 'discord-inbound.json'), temporary = `${destination}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, JSON.stringify(this.state, null, 2), { mode: 0o600, flag: 'wx' }); await rename(temporary, destination); }
    finally { await rm(temporary, { force: true }); }
    this.changed();
  }
  private changed(): void { try { this.options.changed(); } catch { /* A status subscriber cannot discard inbox messages. */ } }
  private enabled(destination: Destination): boolean {
    const active = this.active.get(destination.binding.id);
    return !this.stopped && !!active?.enabled && sameDestination(active, destination.binding);
  }

  async reconcile(bindings: DiscordInboundBinding[]): Promise<void> {
    if (this.stopped) return;
    const validated = bindings.map(validateBinding);
    if (new Set(validated.map(binding => binding.id)).size !== validated.length) throw new Error('Duplicate Discord inbound binding.');
    // Disable old destinations synchronously, including while a delivery callback is running.
    const changed = JSON.stringify([...this.active.values()]) !== JSON.stringify(validated);
    this.active = new Map(validated.map(binding => [binding.id, binding]));
    if (changed) this.changed();
    const initialize = await this.serial(async () => {
      if (this.stopped) return [];
      let dirty = false;
      for (const binding of validated) {
        const destination = this.state.destinations.find(item => sameDestination(item.binding, binding));
        if (destination) {
          if (JSON.stringify(destination.binding) !== JSON.stringify(binding)) { destination.binding = structuredClone(binding); dirty = true; }
          if (!destination.cursor && binding.baselineId) { destination.cursor = binding.baselineId; dirty = true; }
        } else {
          this.state.destinations.push({ binding: structuredClone(binding), items: [], ...(binding.baselineId ? { cursor: binding.baselineId } : {}) }); dirty = true;
        }
      }
      for (const destination of this.state.destinations) {
        if (!this.enabled(destination) && destination.binding.enabled) { destination.binding.enabled = false; dirty = true; }
      }
      if (dirty) await this.persist();
      return this.state.destinations.filter(destination => this.enabled(destination) && !destination.cursor);
    });
    await Promise.all(initialize.map(destination => this.initialize(destination)));
    this.schedule();
  }

  private async initialize(destination: Destination): Promise<void> {
    if (!this.enabled(destination) || destination.cursor || destination.retryAt && Date.parse(destination.retryAt) > this.now().getTime()) return;
    try {
      const rows = await this.options.request(destination.binding.credentialEnv, `/channels/${destination.binding.channelId}/messages?limit=1`);
      if (!Array.isArray(rows)) throw new Error('Discord returned an invalid message list.');
      const ids = rows.filter(row => snowflake(row?.id)).map(row => row.id as string).sort(compare);
      const cursor = ids.at(-1) ?? ((BigInt(Math.max(0, this.now().getTime() - 1420070400000)) << 22n)).toString();
      await this.serial(async () => {
        if (!this.enabled(destination) || destination.cursor) return;
        destination.cursor = cursor; destination.error = undefined; destination.retryAt = undefined;
        await this.persist();
      });
    } catch (cause) { await this.recordError(destination, cause); }
  }

  statuses(): DiscordInboundStatus[] {
    return [...this.active.values()].map(binding => {
      const destination = this.state.destinations.find(item => sameDestination(item.binding, binding));
      const items = destination?.items ?? [], pending = items.filter(item => item.state === 'pending' || item.state === 'delivering').length, uncertain = items.filter(item => item.state === 'uncertain').length;
      const deferred = items.find(item => item.state === 'pending' && item.error)?.error;
      const error = destination?.error ?? items.find(item => item.state === 'uncertain')?.error ?? deferred;
      return { id: binding.id, enabled: binding.enabled && !this.stopped, state: !binding.enabled || this.stopped ? 'disabled' : uncertain ? 'uncertain' : destination?.error ? 'error' : !destination?.cursor ? 'initializing' : pending ? 'pending' : 'ready', pending, uncertain,
        ...(destination?.cursor ? { cursor: destination.cursor } : {}), ...(destination?.latestInboundAt ? { latestInboundAt: destination.latestInboundAt } : {}), ...(error ? { error } : {}), ...(destination?.retryAt ? { retryAt: destination.retryAt } : {}) };
    });
  }

  inbox(id?: string): Promise<BridgeMessage[]> {
    return this.serial(async () => structuredClone(this.state.destinations.filter(destination => !id || destination.binding.id === id).flatMap(destination => destination.items.map(item => item.message)).sort((left, right) => compare(left.externalId, right.externalId))));
  }

  private incoming(binding: DiscordInboundBinding, row: any, gateway: boolean): BridgeMessage | undefined {
    if (!object(row) || !snowflake(row.id) || row.channel_id !== binding.channelId || (gateway ? row.guild_id !== binding.guildId : row.guild_id !== undefined && row.guild_id !== binding.guildId) || !object(row.author) || !snowflake(row.author.id) || row.author.bot === true || row.webhook_id || row.application_id || row.type !== 0 && row.type !== 19 || typeof row.content !== 'string' || !row.content.trim()) return;
    const snowflakeDate = Number((BigInt(row.id) >> 22n) + 1420070400000n);
    const createdAt = typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp)) ? new Date(row.timestamp).toISOString() : Number.isFinite(snowflakeDate) && Math.abs(snowflakeDate) <= 8.64e15 ? new Date(snowflakeDate).toISOString() : this.now().toISOString();
    return { id: `${binding.id}:${binding.channelId}:${row.id}`, endpointId: binding.id, externalId: row.id, direction: 'inbound', sender: String(row.author.global_name ?? row.author.username ?? row.author.id).slice(0, 200), senderId: row.author.id, text: row.content, createdAt, receivedAt: this.now().toISOString(), permalink: `https://discord.com/channels/${binding.guildId}/${binding.channelId}/${row.id}`, ...(row.message_reference?.message_id ? { threadId: String(row.message_reference.message_id) } : {}) };
  }

  async receive(credentialEnv: string, data: unknown): Promise<void> {
    await this.load();
    const destinations = await this.serial(async () => {
      const matched: Destination[] = [];
      for (const destination of this.state.destinations) {
        if (!this.enabled(destination) || destination.binding.credentialEnv !== credentialEnv || !destination.cursor) continue;
        const message = this.incoming(destination.binding, data, true);
        if (!message || compare(message.externalId, destination.cursor) <= 0 || destination.items.some(item => item.message.externalId === message.externalId)) continue;
        destination.items.push({ message, state: 'pending' });
        destination.items.sort((left, right) => compare(left.message.externalId, right.message.externalId));
        destination.latestInboundAt = !destination.latestInboundAt || message.createdAt > destination.latestInboundAt ? message.createdAt : destination.latestInboundAt;
        matched.push(destination);
      }
      if (matched.length) await this.persist();
      return matched;
    });
    // REST fills any earlier missed messages before the newest Gateway message is delivered.
    await Promise.all(destinations.map(destination => this.fetch(destination)));
    this.schedule();
  }

  async catchUp(credentialEnv?: string): Promise<void> {
    await this.load();
    const destinations = this.state.destinations.filter(destination => this.enabled(destination) && (!credentialEnv || destination.binding.credentialEnv === credentialEnv));
    await Promise.all(destinations.map(destination => this.fetch(destination)));
    this.schedule();
  }

  private fetch(destination: Destination): Promise<void> {
    const pending = this.fetches.get(destination);
    if (pending) { this.fetchDirty.add(destination); return pending; }
    const drain = async () => {
      // Register the promise before a disabled/backoff path can finish synchronously.
      await Promise.resolve();
      try {
        do { this.fetchDirty.delete(destination); await this.fetchNow(destination); }
        while (this.fetchDirty.has(destination) && this.enabled(destination));
      } finally { this.fetches.delete(destination); this.fetchDirty.delete(destination); }
    };
    const work = drain();
    this.fetches.set(destination, work); return work;
  }

  private async fetchNow(destination: Destination): Promise<void> {
    if (!this.enabled(destination) || (destination.retryAt && Date.parse(destination.retryAt) > this.now().getTime())) return;
    if (!destination.cursor) await this.initialize(destination);
    if (!destination.cursor || !this.enabled(destination) || destination.retryAt && Date.parse(destination.retryAt) > this.now().getTime()) return;
    try {
      for (;;) {
        const cursor = destination.cursor;
        const result = await this.options.request(destination.binding.credentialEnv, `/channels/${destination.binding.channelId}/messages?limit=100&after=${cursor}`);
        if (!Array.isArray(result)) throw new Error('Discord returned an invalid message list.');
        if (result.some(row => !snowflake(row?.id))) throw new Error('Discord returned a message without a valid identifier.');
        const rows = [...result].filter(row => compare(row.id, cursor) > 0).sort((left, right) => compare(left.id, right.id));
        await this.serial(async () => {
          if (!this.enabled(destination)) return;
          for (const row of rows) {
            const message = this.incoming(destination.binding, row, false);
            if (message && !destination.items.some(item => item.message.externalId === message.externalId)) {
              destination.items.push({ message, state: 'pending' });
              destination.latestInboundAt = !destination.latestInboundAt || message.createdAt > destination.latestInboundAt ? message.createdAt : destination.latestInboundAt;
            }
          }
          destination.items.sort((left, right) => compare(left.message.externalId, right.message.externalId));
          if (rows.length) destination.cursor = rows.at(-1)!.id;
          destination.error = undefined; destination.retryAt = undefined;
          await this.persist();
        });
        if (!this.enabled(destination) || result.length < 100 || !rows.length) break;
      }
      await this.drain(destination);
    } catch (cause) {
      await this.recordError(destination, cause);
      // Messages already accepted into the durable inbox do not depend on REST remaining available.
      await this.drain(destination);
    }
  }

  private async recordError(destination: Destination, cause: unknown): Promise<void> {
    await this.serial(async () => {
      const status = object(cause) ? cause.status : undefined;
      destination.error = status === 401 || status === 403 ? 'Discord access failed. Check the bot credential and channel permissions.' : status === 429 ? 'Discord rate limit reached. Receiving will retry automatically.' : safeError(cause);
      const advertised = object(cause) && typeof cause.retryAfterMs === 'number' && Number.isFinite(cause.retryAfterMs) ? Math.max(0, cause.retryAfterMs) : 0;
      destination.retryAt = new Date(this.now().getTime() + Math.max(this.retryMs, advertised)).toISOString();
      await this.persist();
    });
    this.schedule();
  }

  private drain(destination: Destination): Promise<void> {
    const pending = this.deliveries.get(destination);
    if (pending) return pending;
    const work = this.drainNow(destination).finally(() => { if (this.deliveries.get(destination) === work) this.deliveries.delete(destination); });
    this.deliveries.set(destination, work); return work;
  }

  private async drainNow(destination: Destination): Promise<void> {
    while (this.enabled(destination)) {
      const item = await this.serial(async () => {
        if (!this.enabled(destination)) return;
        const next = destination.items.find(item => item.state !== 'delivered');
        // Uncertain delivery blocks later messages until a human can establish what happened.
        if (!next || next.state !== 'pending') return;
        next.state = 'delivering'; next.error = undefined; await this.persist(); return next;
      });
      if (!item) return;
      let failure: unknown, succeeded = false;
      try {
        if (!this.enabled(destination)) throw new DiscordInboundDeferred('Receiving is paused.');
        // Execution is deliberately outside the inbox queue: delivery may publish status or reconcile bindings.
        await this.options.deliver(structuredClone(destination.binding), structuredClone(item.message));
        succeeded = true;
      } catch (cause) { failure = cause; }
      await this.serial(async () => {
        item.state = succeeded ? 'delivered' : failure instanceof DiscordInboundDeferred ? 'pending' : 'uncertain';
        item.error = succeeded ? undefined : safeError(failure);
        if (succeeded) { item.message.importStatus = 'auto-queued'; item.message.importedAt = this.now().toISOString(); }
        else if (!(failure instanceof DiscordInboundDeferred)) item.message.importStatus = 'uncertain';
        await this.persist();
      });
      if (!succeeded) return;
    }
  }

  async retry(id?: string): Promise<void> {
    await this.load();
    const destinations = this.state.destinations.filter(destination => this.enabled(destination) && (!id || destination.binding.id === id));
    await Promise.all(destinations.map(async destination => {
      if (destination.retryAt && Date.parse(destination.retryAt) > this.now().getTime()) { await this.drain(destination); return; }
      await this.fetch(destination);
    }));
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped || this.timer || ![...this.active.values()].some(binding => binding.enabled)) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.retry().catch(() => { this.schedule(); }); }, this.retryMs);
    this.timer.unref?.();
  }

  stop(): void { this.stopped = true; if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.changed(); }
}

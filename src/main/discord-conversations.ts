import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { discordMessagePayloads, discordToolMessagePayload, discordToolControlLabels, type DiscordMessagePayload } from './discord-presentation';
import type { BridgeStatus, DiscordConversationContext, DiscordSettings, DiscordTranscriptEntry, DiscordUploadState } from '../shared/bridge-types';
import type { ApprovalRequest } from '../shared/types';
import type { DiscordInboundBinding } from './discord-inbound';

interface Options {
  request: (credentialEnv: string, path: string, body?: unknown, method?: string) => Promise<any>;
  changed: () => void;
  history: (context: DiscordConversationContext) => Promise<DiscordTranscriptEntry[]>;
  pendingApproval?: (context: DiscordConversationContext, requestId: string) => ApprovalRequest | undefined;
  answerApproval?: (context: DiscordConversationContext, requestId: string, choice: 'accept' | 'decline') => Promise<void>;
  now?: () => Date;
}
type ApprovalChoice = 'accept' | 'decline';
interface ApprovalControl {
  token: string;
  bindingId: string;
  context: DiscordConversationContext;
  credentialEnv: string;
  guildId: string;
  channelId: string;
  messageId?: string;
  entryId: string;
  requestId: string;
  choices: ApprovalChoice[];
  expiresAt: number;
  state: 'ready' | 'handling' | 'consumed';
  handled?: boolean;
}
interface UploadedChunk { id: string; hash: string }
/** Read-only display controls may survive restarts; they never authorize execution. */
interface ToolView { token: string; expanded: boolean; page: number }
interface Binding {
  id: string;
  context: DiscordConversationContext;
  settings: DiscordSettings;
  channelId?: string;
  channelName?: string;
  parentId?: string;
  pendingThreadName?: string;
  uploadState: DiscordUploadState;
  confirmation?: { token: string; messageId?: string; createdAt: string };
  inboundBaseline?: string;
  ignoredMessageIds?: string[];
  initialized?: boolean;
  sent: Record<string, UploadedChunk[]>;
  toolViews?: Record<string, ToolView>;
  error?: string;
  retryAt?: string;
  rateLimited?: boolean;
  /** Fall back to labeled text when Discord refuses embedded cards. */
  embeds?: boolean;
}
interface Stored {
  version: 1;
  settings: DiscordSettings;
  bindings: Binding[];
  parents: Record<string, string>;
}
interface Gateway { state: 'connected' | 'connecting' | 'disconnected' | 'error'; error?: string; usable: boolean }
interface LegacyDestination { channelId: string; channelName?: string; guildId?: string }
const defaults = (): DiscordSettings => ({ credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '', mode: 'channel', includeHistory: true });
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const snowflake = (value: unknown): value is string => typeof value === 'string' && /^\d{1,30}$/.test(value);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const safeError = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/https?:\/\/\S+/g, '[url]').slice(0, 300);
const isMissing = (error: unknown) => object(error) && error.status === 404;
const bindingKey = (context: DiscordConversationContext) => `${context.repositoryPath}\0${context.conversationId}`;
const mentions = { parse: [] as string[], replied_user: false };
const approvalLifetimeMs = 15 * 60_000;
const sameContext = (a: DiscordConversationContext, b: DiscordConversationContext) => a.workspacePath === b.workspacePath && a.repositoryPath === b.repositoryPath && a.conversationId === b.conversationId;
const publicationPriority = (entry: DiscordTranscriptEntry): number => entry.status === 'pending' && (entry.style === 'approval' || entry.style === 'question') ? 0 : entry.role === 'user' || entry.role === 'assistant' && entry.style !== 'progress' ? 1 : 2;

function settingsValue(value: unknown, allowEmptyGuild = false): DiscordSettings {
  if (!object(value) || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value.credentialEnv ?? '')) throw new Error('Provide a credential environment variable name.');
  if (!snowflake(value.guildId) && !(allowEmptyGuild && value.guildId === '')) throw new Error('Choose a Discord server.');
  if (value.mode !== 'channel' && value.mode !== 'compact') throw new Error('Choose channel or compact mode.');
  if (value.channelId !== undefined && value.channelId !== '' && !snowflake(value.channelId)) throw new Error('Choose a valid Discord text channel.');
  if (value.includeHistory !== undefined && typeof value.includeHistory !== 'boolean') throw new Error('Choose whether to upload existing messages.');
  return { credentialEnv: value.credentialEnv, guildId: value.guildId, mode: value.mode, ...(value.mode === 'compact' && value.channelId ? { channelId: value.channelId } : {}), includeHistory: value.includeHistory !== false };
}

function contextValue(value: DiscordConversationContext): DiscordConversationContext {
  if (!object(value) || !isAbsolute(value.workspacePath ?? '') || !isAbsolute(value.repositoryPath ?? '') || typeof value.conversationId !== 'string' || !value.conversationId || value.conversationId.length > 256 || value.conversationId.includes('\0')) throw new Error('Open a local conversation before connecting Discord.');
  if (typeof value.title !== 'string' || typeof value.projectName !== 'string') throw new Error('The conversation title and project name are required.');
  return { workspacePath: value.workspacePath, repositoryPath: value.repositoryPath, conversationId: value.conversationId, title: value.title.slice(0, 500), projectName: value.projectName.slice(0, 500) };
}

function channelName(value: string): string {
  return Array.from(value.normalize('NFC').toLowerCase().trim().replace(/\s+/gu, '-').replace(/[^\p{L}\p{N}_-]/gu, '').replace(/^-+|-+$/g, '')).slice(0, 100).join('') || 'agent-git';
}
function threadName(value: string): string { return Array.from(value.trim().replace(/[\u0000-\u001f\u007f]/g, ' ')).slice(0, 100).join('') || 'Conversation'; }
/** Owns conversation destinations, publication, and the bindings consumed by the inbound receiver. */
export class DiscordConversations {
  private state: Stored = { version: 1, settings: defaults(), bindings: [], parents: {} };
  private loading?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private paused = new Set<string>();
  private uploading = new Set<string>();
  private syncRequests = new Map<string, { dirty: boolean; promise: Promise<void> }>();
  private scheduledSyncs = new Map<string, NodeJS.Timeout>();
  private retries = new Map<string, { timer: NodeJS.Timeout; delay: number }>();
  // These capabilities deliberately never enter persisted binding or transcript data.
  private approvals = new Map<string, ApprovalControl>();
  private stopped = false;
  private readonly now: () => Date;

  constructor(private readonly directory: string, private readonly options: Options) { this.now = options.now ?? (() => new Date()); }

  load(): Promise<void> {
    if (!this.loading) this.loading = this.read().catch(error => { this.loading = undefined; throw error; });
    return this.loading;
  }

  private async read(): Promise<void> {
    try {
      const value: unknown = JSON.parse(await readFile(join(this.directory, 'discord-conversations.json'), 'utf8'));
      if (!object(value) || value.version !== 1 || !Array.isArray(value.bindings) || !object(value.parents)) throw new Error('Invalid Discord conversation storage.');
      const bindings: Binding[] = value.bindings.map((entry: unknown) => {
        if (!object(entry) || typeof entry.id !== 'string' || !/^discord-conversation-[a-f0-9-]+$/.test(entry.id) || !['pending', 'enabled', 'declined', 'paused'].includes(entry.uploadState) || !object(entry.sent)) throw new Error('Invalid Discord conversation binding.');
        if (entry.channelId !== undefined && !snowflake(entry.channelId)) throw new Error('Invalid stored Discord channel.');
        if (entry.inboundBaseline !== undefined && !snowflake(entry.inboundBaseline)) throw new Error('Invalid stored Discord receive baseline.');
        if (entry.parentId !== undefined && !snowflake(entry.parentId)) throw new Error('Invalid stored Discord parent channel.');
        if (entry.confirmation && (!object(entry.confirmation) || !/^[a-f0-9]{32}$/.test(entry.confirmation.token) || (entry.confirmation.messageId !== undefined && !snowflake(entry.confirmation.messageId)))) throw new Error('Invalid Discord confirmation.');
        if (entry.ignoredMessageIds !== undefined && (!Array.isArray(entry.ignoredMessageIds) || entry.ignoredMessageIds.some((id: unknown) => typeof id !== 'string'))) throw new Error('Invalid Discord history baseline.');
        if (entry.retryAt !== undefined && (typeof entry.retryAt !== 'string' || !Number.isFinite(Date.parse(entry.retryAt)))) throw new Error('Invalid Discord retry time.');
        if (entry.rateLimited !== undefined && typeof entry.rateLimited !== 'boolean') throw new Error('Invalid Discord rate-limit status.');
        if (entry.embeds !== undefined && typeof entry.embeds !== 'boolean') throw new Error('Invalid Discord presentation setting.');
        if (entry.toolViews !== undefined && (!object(entry.toolViews) || Object.entries(entry.toolViews).some(([key, view]) => !/^[a-f0-9]{64}$/.test(key) || !object(view) || !/^[a-f0-9]{32}$/.test(view.token) || typeof view.expanded !== 'boolean' || !Number.isSafeInteger(view.page) || view.page < 0))) throw new Error('Invalid stored Discord tool display.');
        for (const chunks of Object.values(entry.sent)) if (!Array.isArray(chunks) || chunks.some(chunk => !object(chunk) || !snowflake(chunk.id) || typeof chunk.hash !== 'string')) throw new Error('Invalid Discord upload progress.');
        return { ...entry, context: contextValue(entry.context), settings: settingsValue(entry.settings),
          retryAt: entry.uploadState === 'enabled' ? entry.retryAt : undefined,
          rateLimited: entry.uploadState === 'enabled' && entry.retryAt ? entry.rateLimited : undefined } as Binding;
      });
      if (new Set(bindings.map(binding => binding.id)).size !== bindings.length) throw new Error('Duplicate Discord conversation binding.');
      const parents = Object.fromEntries(Object.entries(value.parents).filter(([, id]) => snowflake(id)));
      this.state = { version: 1, settings: settingsValue(value.settings, true), bindings, parents };
      for (const binding of bindings) if (binding.retryAt && this.canUpload(binding)) this.armRetry(binding, Math.max(30_000, Date.parse(binding.retryAt) - this.now().getTime()));
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(async () => { await this.load(); return work(); });
    this.queue = pending.catch(() => {}); return pending;
  }

  private async persist(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const destination = join(this.directory, 'discord-conversations.json'), temporary = `${destination}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, JSON.stringify(this.state, null, 2), { mode: 0o600, flag: 'wx' }); await rename(temporary, destination); }
    finally { await rm(temporary, { force: true }); }
    this.changed();
  }

  private changed() { try { this.options.changed(); } catch { /* Status listeners do not change publication results. */ } }
  async settings(): Promise<DiscordSettings> { await this.load(); return { ...this.state.settings }; }
  saveSettings(input: DiscordSettings): Promise<DiscordSettings> {
    return this.serial(async () => { this.state.settings = settingsValue(input); await this.persist(); return { ...this.state.settings }; });
  }

  credentials(): string[] {
    return [...new Set(this.state.bindings.filter(binding => !this.stopped && !this.paused.has(binding.id) && ['pending', 'enabled'].includes(binding.uploadState)).map(binding => binding.settings.credentialEnv))];
  }
  has(id: string): boolean { return this.state.bindings.some(binding => binding.id === id); }
  inboundBindings(): DiscordInboundBinding[] {
    return this.state.bindings.flatMap(binding => {
      if (!binding.channelId) return [];
      // Older upload-only bindings have no receive baseline. Their first published message anchors catch-up.
      const sent = Object.values(binding.sent).flat().map(chunk => chunk.id);
      const baselineId = binding.inboundBaseline ?? sent.reduce<string | undefined>((earliest, id) => !earliest || BigInt(id) < BigInt(earliest) ? id : earliest, undefined);
      return [{ id: binding.id, context: { ...binding.context }, credentialEnv: binding.settings.credentialEnv, guildId: binding.settings.guildId, channelId: binding.channelId,
        enabled: this.canUpload(binding), baselineId }];
    });
  }
  statuses(gateway: (credentialEnv: string) => Gateway): BridgeStatus[] {
    return this.state.bindings.map(binding => {
      const live = gateway(binding.settings.credentialEnv), listening = !this.stopped && !this.paused.has(binding.id) && ['pending', 'enabled'].includes(binding.uploadState);
      const error = binding.error ?? live.error;
      const retrying = listening && binding.uploadState === 'enabled' && !!binding.retryAt;
      return { id: binding.id, provider: 'discord', name: binding.context.title, channelName: binding.channelName, workspacePath: binding.context.workspacePath, conversationId: binding.context.conversationId,
        ...(binding.channelId ? { channelUrl: `https://discord.com/channels/${binding.settings.guildId}/${binding.channelId}` } : {}),
        configured: live.usable, connection: listening && live.usable ? live.state === 'connected' ? 'connected' : live.state === 'connecting' ? 'connecting' : 'disconnected' : 'disconnected', gateway: listening ? live.state : 'disconnected',
        blocked: binding.uploadState === 'pending' ? 1 : 0, pendingApprovals: [...this.approvals.values()].filter(control => control.bindingId === binding.id && control.state === 'ready' && !!control.messageId && !!this.liveApproval(binding, control)).length, ...(error ? { error } : {}),
        ...(retrying ? { retryAt: binding.retryAt, rateLimited: binding.rateLimited === true } : {}),
        autoSync: false, approvalRelay: !!this.options.pendingApproval && !!this.options.answerApproval, managed: true, uploadState: this.paused.has(binding.id) ? 'paused' : binding.uploadState, uploading: this.uploading.has(binding.id), mode: binding.settings.mode };
    });
  }

  connect(context: DiscordConversationContext, legacyDestination?: LegacyDestination): Promise<void> {
    const validated = contextValue(context);
    const binding = this.state.bindings.find(item => bindingKey(item.context) === bindingKey(validated));
    const revoked = binding ? this.invalidateApprovals(binding.id) : [];
    if (binding) { this.paused.add(binding.id); binding.confirmation = undefined; }
    return this.serial(async () => { for (const control of revoked) await this.removeApprovalButtons(control); await this.connectNow(validated, legacyDestination); });
  }

  private async connectNow(context: DiscordConversationContext, legacyDestination?: LegacyDestination): Promise<void> {
    if (this.stopped) throw new Error('Discord connections are stopping.');
    const settings = settingsValue(this.state.settings);
    let binding = this.state.bindings.find(item => bindingKey(item.context) === bindingKey(context));
    if (!binding) {
      const legacy = settings.mode === 'channel' && legacyDestination && snowflake(legacyDestination.channelId) && (!legacyDestination.guildId || legacyDestination.guildId === settings.guildId) ? legacyDestination : undefined;
      binding = { id: `discord-conversation-${randomUUID()}`, context, settings, uploadState: 'paused', sent: {}, ...(legacy ? { channelId: legacy.channelId, channelName: legacy.channelName } : {}) };
      this.state.bindings.push(binding);
    }
    const configChanged = ['credentialEnv', 'guildId', 'mode', 'channelId'].some(key => binding!.settings[key as keyof DiscordSettings] !== settings[key as keyof DiscordSettings]);
    for (const control of this.invalidateApprovals(binding.id)) await this.removeApprovalButtons(control);
    this.clearRetry(binding.id);
    this.paused.delete(binding.id);
    binding.context = context;
    binding.uploadState = 'paused';
    binding.initialized = false;
    binding.confirmation = undefined;
    binding.error = undefined;
    binding.embeds = undefined;
    binding.toolViews = {};
    if (configChanged) { binding.channelId = undefined; binding.channelName = undefined; binding.parentId = undefined; binding.sent = {}; binding.ignoredMessageIds = undefined; binding.initialized = false; }
    binding.settings = settings;
    await this.persist();
    try {
      await this.ensureDestination(binding);
      if (this.paused.has(binding.id) || this.stopped) return;
      binding.uploadState = 'pending';
      binding.confirmation = { token: randomBytes(16).toString('hex'), createdAt: this.now().toISOString() };
      await this.persist();
      const posted = await this.options.request(settings.credentialEnv, `/channels/${binding.channelId}/messages`, this.confirmationCard(binding));
      if (!snowflake(posted?.id)) throw new Error('Discord did not return the confirmation message.');
      binding.confirmation.messageId = posted.id;
      binding.inboundBaseline = posted.id;
      await this.persist();
    } catch (error) { binding.error = safeError(error); await this.persist(); throw error; }
  }

  private validateChannel(channel: any, binding: Binding, type: number): void {
    if (!object(channel) || !snowflake(channel.id) || channel.guild_id !== binding.settings.guildId || channel.type !== type) throw new Error('The Discord destination must belong to the selected server and have the expected channel type.');
  }

  private async channel(binding: Binding, id: string): Promise<any | undefined> {
    try { return await this.options.request(binding.settings.credentialEnv, `/channels/${id}`); }
    catch (error) { if (isMissing(error)) return; throw error; }
  }

  private async ensureDestination(binding: Binding): Promise<void> {
    if (binding.channelId) {
      const existing = await this.channel(binding, binding.channelId);
      if (existing) {
        this.validateChannel(existing, binding, binding.settings.mode === 'compact' ? 11 : 0);
        if (binding.settings.mode === 'compact' && existing.parent_id !== binding.parentId) throw new Error('The Discord thread no longer belongs to its configured parent channel.');
        if (existing.thread_metadata?.archived) await this.options.request(binding.settings.credentialEnv, `/channels/${existing.id}`, { archived: false }, 'PATCH');
        binding.channelName = existing.name;
        await this.persist(); return;
      }
      binding.channelId = undefined; binding.sent = {}; binding.ignoredMessageIds = undefined; binding.initialized = false;
      await this.persist();
    }
    if (binding.settings.mode === 'channel') {
      const marker = `Agent Git conversation ${hash(bindingKey(binding.context))}`;
      const channel = await this.findOrCreateChannel(binding, binding.context.title, marker);
      binding.channelId = channel.id; binding.channelName = channel.name;
      await this.persist(); return;
    }
    const parent = await this.ensureParent(binding);
    if (binding.parentId !== parent.id) binding.pendingThreadName = undefined;
    binding.parentId = parent.id;
    await this.persist();
    this.checkConnecting(binding);
    let thread: any;
    if (binding.pendingThreadName) {
      const active = await this.options.request(binding.settings.credentialEnv, `/guilds/${binding.settings.guildId}/threads/active`);
      if (!Array.isArray(active?.threads)) throw new Error('Discord returned an invalid thread list.');
      thread = active.threads.find((item: any) => item.parent_id === parent.id && item.name === binding.pendingThreadName);
      let before: string | undefined;
      while (!thread) {
        this.checkConnecting(binding);
        const page = await this.options.request(binding.settings.credentialEnv, `/channels/${parent.id}/threads/archived/public?limit=100${before ? `&before=${encodeURIComponent(before)}` : ''}`);
        if (!Array.isArray(page?.threads)) throw new Error('Discord returned an invalid archived thread list.');
        thread = page.threads.find((item: any) => item.parent_id === parent.id && item.name === binding.pendingThreadName);
        if (thread || !page.has_more) break;
        const next = page.threads.at(-1)?.thread_metadata?.archive_timestamp;
        if (typeof next !== 'string' || next === before) throw new Error('Discord did not return the next archived thread page.');
        before = next;
      }
    } else {
      binding.pendingThreadName = `${Array.from(threadName(binding.context.title)).slice(0, 89).join('')}-${hash(binding.id).slice(0, 8)}`;
      await this.persist();
    }
    this.checkConnecting(binding);
    if (!thread) thread = await this.options.request(binding.settings.credentialEnv, `/channels/${parent.id}/threads`, { name: binding.pendingThreadName, type: 11, auto_archive_duration: 1440 });
    this.validateChannel(thread, binding, 11);
    if (thread.parent_id !== parent.id) throw new Error('Discord returned a thread in another channel.');
    if (thread.thread_metadata?.archived) await this.options.request(binding.settings.credentialEnv, `/channels/${thread.id}`, { archived: false }, 'PATCH');
    binding.channelId = thread.id; binding.channelName = thread.name;
    binding.pendingThreadName = undefined;
    await this.persist();
  }

  private checkConnecting(binding: Binding): void {
    if (this.stopped || this.paused.has(binding.id)) throw new Error('Discord connection was cancelled.');
  }

  private async ensureParent(binding: Binding): Promise<any> {
    const { settings, context } = binding;
    if (settings.channelId) {
      const selected = await this.channel(binding, settings.channelId);
      if (selected) { this.validateChannel(selected, binding, 0); return selected; }
    }
    const key = hash(`${settings.credentialEnv}\0${settings.guildId}\0${context.repositoryPath}`), saved = this.state.parents[key];
    if (saved) {
      const existing = await this.channel(binding, saved);
      if (existing) { this.validateChannel(existing, binding, 0); return existing; }
      delete this.state.parents[key]; await this.persist();
    }
    const parent = await this.findOrCreateChannel(binding, context.projectName, `Agent Git project ${hash(context.repositoryPath)}`);
    this.state.parents[key] = parent.id;
    await this.persist(); return parent;
  }

  private async findOrCreateChannel(binding: Binding, title: string, marker: string): Promise<any> {
    const channels = await this.options.request(binding.settings.credentialEnv, `/guilds/${binding.settings.guildId}/channels`);
    if (!Array.isArray(channels)) throw new Error('Discord returned an invalid channel list.');
    this.checkConnecting(binding);
    const matching = channels.find(item => item?.type === 0 && item.topic === marker);
    if (matching) { this.validateChannel(matching, binding, 0); return matching; }
    let name = channelName(title);
    if (channels.some(item => item?.name === name)) name = `${Array.from(name).slice(0, 89).join('')}-${hash(marker).slice(0, 10)}`;
    const created = await this.options.request(binding.settings.credentialEnv, `/guilds/${binding.settings.guildId}/channels`, { name, type: 0, topic: marker });
    this.validateChannel(created, binding, 0); return created;
  }

  private confirmationCard(binding: Binding) {
    const token = binding.confirmation!.token;
    return { content: `Sync this conversation with this Discord ${binding.settings.mode === 'compact' ? 'thread' : 'channel'}?\nUpload ${binding.settings.includeHistory !== false ? 'the latest 10 local chat messages and their tool calls, then future updates' : 'future local chat messages and tool calls'}. New messages from human members will enter the connected Agent Git conversation. Any member can confirm and use approval buttons to allow once or deny execution directly in Discord.`, allowed_mentions: mentions,
      components: [{ type: 1, components: [{ type: 2, style: 1, label: 'Upload', custom_id: `agit:sync:${token}:upload` }, { type: 2, style: 2, label: 'Not now', custom_id: `agit:sync:${token}:decline` }] }] };
  }

  async setListening(id: string, enabled: boolean): Promise<void> {
    const revoked = this.invalidateApprovals(id);
    const retiring = this.state.bindings.find(item => item.id === id);
    let confirmation = retiring?.confirmation;
    if (retiring) retiring.confirmation = undefined;
    // Stop immediately, including while an earlier network request owns the serial queue.
    this.paused.add(id); this.clearRetry(id); this.changed();
    return this.serial(async () => {
      const binding = this.state.bindings.find(item => item.id === id);
      if (!binding) throw new Error('Discord conversation connection was not found.');
      confirmation ??= binding.confirmation;
      for (const control of revoked) await this.removeApprovalButtons(control);
      if (enabled) { await this.connectNow(binding.context); return; }
      this.clearRetry(binding.id);
      binding.uploadState = 'paused'; binding.confirmation = undefined; binding.error = undefined;
      await this.persist();
      if (confirmation?.messageId && binding.channelId) await this.options.request(binding.settings.credentialEnv, `/channels/${binding.channelId}/messages/${confirmation.messageId}`, { content: 'Upload paused in Agent Git.', components: [], allowed_mentions: mentions }, 'PATCH').catch(() => {});
    });
  }

  async interaction(credentialEnv: string, data: any): Promise<boolean> {
    const tool = typeof data?.data?.custom_id === 'string' ? /^agit:tool:([a-f0-9]{32}):(expand|collapse|prev|next)$/.exec(data.data.custom_id) : null;
    if (tool) return this.toolInteraction(credentialEnv, data, tool[1], tool[2] as 'expand' | 'collapse' | 'prev' | 'next');
    const approval = typeof data?.data?.custom_id === 'string' ? /^agit:approval:([a-f0-9]{32}):(accept|decline)$/.exec(data.data.custom_id) : null;
    if (approval) return this.approvalInteraction(credentialEnv, data, approval[1], approval[2] as ApprovalChoice);
    const match = typeof data?.data?.custom_id === 'string' ? /^agit:sync:([a-f0-9]{32}):(upload|decline)$/.exec(data.data.custom_id) : null;
    if (!match) return false;
    if (!object(data) || data.type !== 3 || typeof data.id !== 'string' || typeof data.token !== 'string') return true;
    await this.load();
    const binding = this.state.bindings.find(item => item.confirmation?.token === match[1]);
    const user = data.member?.user;
    const current = () => !!binding && !this.stopped && !this.paused.has(binding.id) && binding.uploadState === 'pending' && binding.confirmation?.token === match[1] && !!binding.confirmation.messageId && binding.settings.credentialEnv === credentialEnv && binding.settings.guildId === data.guild_id && binding.channelId === data.channel_id && binding.confirmation.messageId === data.message?.id;
    const callback = (body: unknown) => this.options.request(credentialEnv, `/interactions/${encodeURIComponent(data.id)}/${encodeURIComponent(data.token)}/callback`, body);
    if (!current() || !user || typeof user.id !== 'string' || user.bot === true) {
      await callback({ type: 4, data: { content: 'This request is unavailable. Confirm from the connected channel using your Discord account.', flags: 64, allowed_mentions: mentions } }).catch(() => {}); return true;
    }
    // The callback happens before queueing storage or history work, meeting Discord's short deadline.
    await callback({ type: 6 });
    await this.serial(async () => {
      if (!current() || !binding) return;
      const messageId = binding.confirmation!.messageId!;
      binding.confirmation = undefined;
      binding.uploadState = match[2] === 'upload' ? 'enabled' : 'declined';
      binding.error = undefined;
      if (binding.uploadState === 'enabled' && !binding.initialized) {
        try {
          const history = await this.options.history(binding.context);
          binding.ignoredMessageIds = this.initiallyIgnored(history, binding.settings.includeHistory !== false);
          binding.initialized = true;
        }
        catch (error) { binding.uploadState = 'paused'; binding.error = safeError(error); }
      }
      try { await this.persist(); }
      catch (error) {
        binding.uploadState = 'paused'; binding.error = safeError(error); this.paused.add(binding.id); this.changed();
        throw error;
      }
      await this.options.request(credentialEnv, `/channels/${binding.channelId}/messages/${messageId}`, { content: binding.uploadState === 'enabled' ? 'Conversation sync enabled. New human messages here enter the connected Agent Git conversation; local replies and tools are published here.' : binding.uploadState === 'declined' ? 'Sync declined. Local messages remain in Agent Git.' : 'Sync could not start. Reconnect in Agent Git to retry.', components: [], allowed_mentions: mentions }, 'PATCH').catch(() => {});
    });
    if (binding?.uploadState === 'enabled') void this.sync(binding.context.workspacePath, binding.context.conversationId).catch(() => {});
    return true;
  }

  private async toolInteraction(credentialEnv: string, data: any, token: string, action: 'expand' | 'collapse' | 'prev' | 'next'): Promise<boolean> {
    if (!object(data) || data.type !== 3 || typeof data.id !== 'string' || typeof data.token !== 'string') return true;
    await this.load();
    const binding = this.state.bindings.find(item => Object.values(item.toolViews ?? {}).some(view => view.token === token));
    const pair = binding && Object.entries(binding.toolViews ?? {}).find(([, view]) => view.token === token);
    const key = pair?.[0], view = pair?.[1], user = data.member?.user;
    const current = () => !!binding && !!key && !!view && binding.toolViews?.[key] === view && this.canUpload(binding) && binding.settings.credentialEnv === credentialEnv && binding.settings.guildId === data.guild_id && binding.channelId === data.channel_id && !!binding.sent[key]?.[0]?.id && binding.sent[key][0].id === data.message?.id && snowflake(user?.id) && user.bot !== true;
    const callback = (body: unknown) => this.options.request(credentialEnv, `/interactions/${encodeURIComponent(data.id)}/${encodeURIComponent(data.token)}/callback`, body);
    if (!current() || (binding?.retryAt && Date.parse(binding.retryAt) > this.now().getTime())) {
      await callback({ type: 4, data: { content: 'Tool details are unavailable while this connection is paused, stale, or waiting to retry. Open the connected conversation in Agent Git.', flags: 64, allowed_mentions: mentions } }).catch(() => {}); return true;
    }
    // Acknowledge before waiting for the upload queue or loading the local transcript.
    await callback({ type: 6 });
    let reconcile = false;
    await this.serial(async () => {
      if (!current() || !binding || !key || !view) return;
      if (binding.retryAt && Date.parse(binding.retryAt) > this.now().getTime()) return;
      try {
        const history = await this.options.history(binding.context);
        if (!current()) return;
        const message = history.find(entry => hash(entry.id) === key && entry.role === 'tool');
        if (!message) return;
        if (action === 'expand') { view.expanded = true; view.page = 0; }
        else if (action === 'collapse') { view.expanded = false; view.page = 0; }
        else if (view.expanded) view.page = Math.max(0, view.page + (action === 'next' ? 1 : -1));
        await this.uploadMessage(binding, message);
        reconcile = !!binding.error || !!binding.retryAt;
      } catch (error) { binding.error = safeError(error); await this.scheduleRetry(binding, error); throw error; }
    });
    // Clear a recovered display error only after the rest of the transcript also uploads successfully.
    if (reconcile && binding && this.canUpload(binding)) await this.sync(binding.context.workspacePath, binding.context.conversationId);
    return true;
  }

  private toolPayload(binding: Binding, message: DiscordTranscriptEntry, embeds: boolean): DiscordMessagePayload {
    const views = binding.toolViews ??= {}, key = hash(message.id);
    const view = views[key] ??= { token: randomBytes(16).toString('hex'), expanded: false, page: 0 };
    const { payload, page, pages } = discordToolMessagePayload(message, embeds, view.expanded, view.page);
    view.page = page;
    const labels = discordToolControlLabels();
    const button = (action: 'expand' | 'collapse' | 'prev' | 'next' | 'page', label: string, disabled = false) => ({ type: 2 as const, style: 2, label, custom_id: `agit:tool:${view.token}:${action}`, ...(disabled ? { disabled } : {}) });
    payload.components = [{ type: 1, components: view.expanded
      ? [button('collapse', labels.collapse), ...(pages > 1 ? [button('prev', labels.previous, page === 0), button('page', `${page + 1} / ${pages}`, true), button('next', labels.next, page >= pages - 1)] : [])]
      : [button('expand', labels.expand)] }];
    return payload;
  }

  private pendingApproval(binding: Binding, requestId: string): ApprovalRequest | undefined {
    if (!this.options.answerApproval || !this.canUpload(binding)) return;
    try {
      const request = this.options.pendingApproval?.(binding.context, requestId);
      if (request?.id === requestId && request.kind === 'approval' && !request.isSecret && request.choices.some(choice => choice === 'accept' || choice === 'decline')) return request;
    } catch { /* A missing live runtime can never authorize a transcript card. */ }
  }

  private liveApproval(binding: Binding, control: ApprovalControl): ApprovalRequest | undefined {
    if (this.approvals.get(control.token) !== control || control.expiresAt <= this.now().getTime() || !sameContext(binding.context, control.context) || binding.settings.credentialEnv !== control.credentialEnv || binding.settings.guildId !== control.guildId || binding.channelId !== control.channelId) return;
    return this.pendingApproval(binding, control.requestId);
  }

  private invalidateApprovals(bindingId: string): ApprovalControl[] {
    const revoked: ApprovalControl[] = [];
    for (const control of this.approvals.values()) {
      if (control.bindingId !== bindingId) continue;
      control.state = 'consumed'; this.approvals.delete(control.token); revoked.push(control);
    }
    return revoked;
  }

  private approvalControl(binding: Binding, message: DiscordTranscriptEntry): ApprovalControl | undefined {
    const existing = [...this.approvals.values()].find(control => control.bindingId === binding.id && control.entryId === message.id);
    if (message.style !== 'approval' || message.status !== 'pending' || !message.requestId) {
      if (existing) { existing.state = 'consumed'; this.approvals.delete(existing.token); }
      return;
    }
    const request = this.pendingApproval(binding, message.requestId);
    if (!request) { if (existing) existing.state = 'consumed'; return existing; }
    const choices = (['accept', 'decline'] as ApprovalChoice[]).filter(choice => request.choices.includes(choice));
    if (existing) {
      if (existing.state !== 'ready') return existing;
      if (existing.requestId === message.requestId && existing.expiresAt > this.now().getTime() && sameContext(existing.context, binding.context) && existing.choices.join() === choices.join()) return existing;
      this.approvals.delete(existing.token);
    }
    const control: ApprovalControl = { token: randomBytes(16).toString('hex'), bindingId: binding.id, context: { ...binding.context }, credentialEnv: binding.settings.credentialEnv, guildId: binding.settings.guildId, channelId: binding.channelId!, entryId: message.id, requestId: message.requestId, choices, expiresAt: this.now().getTime() + approvalLifetimeMs, state: 'ready' };
    this.approvals.set(control.token, control); return control;
  }

  private async removeApprovalButtons(control: ApprovalControl): Promise<void> {
    if (!control.messageId) return;
    try {
      await this.options.request(control.credentialEnv, `/channels/${control.channelId}/messages/${control.messageId}`, { components: [], allowed_mentions: mentions }, 'PATCH');
      const binding = this.state.bindings.find(item => item.id === control.bindingId);
      const chunk = binding?.channelId === control.channelId ? binding.sent[hash(control.entryId)]?.[0] : undefined;
      // Force the next snapshot to reconcile its complete body after this components-only patch.
      if (chunk?.id === control.messageId) { chunk.hash = ''; await this.persist(); }
    } catch { /* Revoked capabilities stay unusable even when remote cleanup fails. */ }
  }

  private async approvalInteraction(credentialEnv: string, data: any, token: string, choice: ApprovalChoice): Promise<boolean> {
    if (!object(data) || data.type !== 3 || typeof data.id !== 'string' || typeof data.token !== 'string') return true;
    const callback = (body: unknown) => this.options.request(credentialEnv, `/interactions/${encodeURIComponent(data.id)}/${encodeURIComponent(data.token)}/callback`, body);
    const unavailable = () => callback({ type: 4, data: { content: 'This approval is no longer available. Use the current request in Agent Git or its connected Discord channel.', flags: 64, allowed_mentions: mentions } }).catch(() => {});
    const control = this.approvals.get(token);
    const binding = control && this.state.bindings.find(item => item.id === control.bindingId);
    const user = data.member?.user;
    const current = () => {
      if (!control || !binding || this.approvals.get(token) !== control || control.credentialEnv !== credentialEnv || control.guildId !== data.guild_id || control.channelId !== data.channel_id || !control.messageId || control.messageId !== data.message?.id || !snowflake(user?.id) || user.bot === true || !control.choices.includes(choice)) return false;
      return this.liveApproval(binding, control)?.choices.includes(choice) === true;
    };
    if (control?.state !== 'ready' || !current()) { await unavailable(); return true; }
    // Claim before awaiting Discord so concurrent button clicks cannot both reach the coordinator.
    control.state = 'handling'; this.changed();
    try { await callback({ type: 6 }); }
    catch (error) { if (this.approvals.get(token) === control) control.state = 'ready'; this.changed(); throw error; }
    if (!current()) {
      control.state = 'consumed'; this.changed();
      await this.serial(async () => this.removeApprovalButtons(control)); return true;
    }
    control.state = 'consumed'; this.changed();
    // Coordinator callbacks can emit a notification that awaits sync. Never hold the upload queue here.
    try { await this.options.answerApproval!(control.context, control.requestId, choice); control.handled = true; }
    finally {
      await this.serial(async () => this.removeApprovalButtons(control));
      if (binding && this.canUpload(binding)) await this.sync(binding.context.workspacePath, binding.context.conversationId);
    }
    return true;
  }

  /** Merge streamed activity within a fixed window; chat and approvals bypass that window. */
  scheduleSync(workspacePath: string, conversationId: string, immediate = false): void {
    if (this.stopped) return;
    const key = `${workspacePath}\0${conversationId}`;
    if (immediate) {
      const timer = this.scheduledSyncs.get(key);
      if (timer) clearTimeout(timer);
      this.scheduledSyncs.delete(key);
      void this.sync(workspacePath, conversationId).catch(() => {});
    } else if (!this.scheduledSyncs.has(key)) {
      const timer = setTimeout(() => {
        this.scheduledSyncs.delete(key);
        void this.sync(workspacePath, conversationId).catch(() => {});
      }, 1_200);
      timer.unref?.(); this.scheduledSyncs.set(key, timer);
    }
  }

  sync(workspacePath: string, conversationId: string): Promise<void> {
    const key = `${workspacePath}\0${conversationId}`, existing = this.syncRequests.get(key);
    if (existing) { existing.dirty = true; return existing.promise; }
    const request = { dirty: true, promise: Promise.resolve() };
    // A burst of streamed tool updates needs at most one subsequent transcript snapshot.
    const drain = async () => {
      try {
        do {
          await this.serial(async () => {
            request.dirty = false;
            await this.syncNow(workspacePath, conversationId, () => request.dirty);
          });
          // Release the storage queue between snapshots so another conversation can connect or pause.
        } while (request.dirty && !this.stopped);
      } finally {
        if (this.syncRequests.get(key) === request) this.syncRequests.delete(key);
      }
    };
    request.promise = drain();
    this.syncRequests.set(key, request); return request.promise;
  }

  private async syncNow(workspacePath: string, conversationId: string, superseded: () => boolean): Promise<void> {
    const binding = this.state.bindings.find(item => item.context.workspacePath === workspacePath && item.context.conversationId === conversationId);
    if (!binding || !this.canUpload(binding)) return;
    if (binding.retryAt && Date.parse(binding.retryAt) > this.now().getTime()) return;
    this.uploading.add(binding.id); this.changed();
    try {
      const history = await this.options.history(binding.context);
      await this.reconcileApprovals(binding);
      const ignored = new Set(binding.ignoredMessageIds ?? []);
      // Keep chat ordering within its priority while preventing a tool backlog from blocking a reply.
      const ordered = [...history].sort((left, right) => publicationPriority(left) - publicationPriority(right));
      for (const message of ordered) {
        if (!this.canUpload(binding)) return;
        if (!['user', 'assistant', 'tool', 'status'].includes(message.role) || ignored.has(message.id) || typeof message.text !== 'string') continue;
        await this.uploadMessage(binding, message);
        // A new chat message or approval can overtake the remaining low-priority snapshot.
        if (superseded()) return;
      }
      const recovered = !!binding.error || !!binding.retryAt;
      this.clearRetry(binding.id); binding.error = undefined;
      if (recovered) await this.persist();
    } catch (error) { binding.error = safeError(error); await this.scheduleRetry(binding, error); throw error; }
    finally { this.uploading.delete(binding.id); this.changed(); }
  }

  private canUpload(binding: Binding): boolean { return !this.stopped && !this.paused.has(binding.id) && binding.uploadState === 'enabled' && !!binding.channelId; }

  private async reconcileApprovals(binding: Binding): Promise<void> {
    for (const control of this.approvals.values()) {
      if (control.bindingId !== binding.id || control.state !== 'ready') continue;
      if (this.liveApproval(binding, control)) continue;
      const expired = control.expiresAt <= this.now().getTime();
      control.state = 'consumed';
      await this.removeApprovalButtons(control);
      // A pending request can receive a fresh capability on the next transcript snapshot.
      if (expired) this.approvals.delete(control.token);
    }
  }

  private cancelRetryTimer(id: string): void {
    const pending = this.retries.get(id);
    if (pending) clearTimeout(pending.timer);
    this.retries.delete(id);
  }

  private clearRetry(id: string): void {
    this.cancelRetryTimer(id);
    const binding = this.state.bindings.find(item => item.id === id);
    if (binding) { binding.retryAt = undefined; binding.rateLimited = undefined; }
  }

  private async scheduleRetry(binding: Binding, error: unknown): Promise<void> {
    const status = object(error) ? error.status : undefined;
    const transient = status === 429 || (typeof status === 'number' && status >= 500) || /timed out|could not be reached|could not be read/i.test(safeError(error));
    const fallback = Math.min(300_000, (this.retries.get(binding.id)?.delay ?? 15_000) * 2);
    const serverDelay = status === 429 && object(error) ? error.retryAfterMs : undefined;
    const delay = typeof serverDelay === 'number' && Number.isFinite(serverDelay) && serverDelay >= 0
      ? Math.max(1_000, Math.ceil(serverDelay)) : fallback;
    this.clearRetry(binding.id);
    if (transient && !this.paused.has(binding.id) && binding.uploadState === 'enabled' && binding.channelId) {
      binding.retryAt = new Date(Math.min(8.64e15, this.now().getTime() + delay)).toISOString();
      binding.rateLimited = status === 429;
    }
    // Persist the deadline before arming the retry so restarting cannot bypass a known cooldown.
    await this.persist();
    if (binding.retryAt && this.canUpload(binding)) this.armRetry(binding, delay);
  }

  private armRetry(binding: Binding, delay: number): void {
    const at = Date.parse(binding.retryAt!);
    this.cancelRetryTimer(binding.id);
    const timer = setTimeout(() => {
      const retry = this.retries.get(binding.id);
      if (retry?.timer !== timer || !this.canUpload(binding)) return;
      // Node clamps delays beyond its signed 32-bit timer range. Re-arm long waits without uploading early.
      if (this.now().getTime() < at) { this.armRetry(binding, delay); return; }
      void this.sync(binding.context.workspacePath, binding.context.conversationId).catch(() => {});
    }, Math.max(1, Math.min(2_147_483_647, at - this.now().getTime())));
    timer.unref?.(); this.retries.set(binding.id, { timer, delay });
  }

  private initiallyIgnored(history: DiscordTranscriptEntry[], includeHistory: boolean): string[] {
    if (!includeHistory) return history.map(message => message.id);
    const chat = history.filter(message => (message.role === 'user' || message.role === 'assistant') && message.text.trim());
    const selected = chat.slice(-10), included = new Set(selected.map(message => message.id));
    if (!selected.length) return history.filter(message => !['tool', 'status'].includes(message.role)).map(message => message.id);
    const first = selected[0];
    const precedingUser = first.role === 'assistant' ? chat.slice(0, chat.length - selected.length).reverse().find(message => message.role === 'user') : undefined;
    const since = Date.parse(precedingUser?.createdAt ?? first.createdAt);
    return history.filter(message => !included.has(message.id) && !(['tool', 'status'].includes(message.role) && Date.parse(message.createdAt) >= since)).map(message => message.id);
  }

  private async uploadMessage(binding: Binding, message: DiscordTranscriptEntry): Promise<void> {
    const embedded = binding.embeds !== false;
    try { await this.uploadPayloads(binding, message, embedded); }
    catch (error) {
      if (!embedded || !object(error) || error.status !== 403 || !this.canUpload(binding)) throw error;
      // A bot can send text without Embed Links. Retry once with labeled text;
      // a second denial still reports the original permission failure to the user.
      await this.uploadPayloads(binding, message, false);
      binding.embeds = false; await this.persist();
    }
  }

  private async uploadPayloads(binding: Binding, message: DiscordTranscriptEntry, embeds: boolean): Promise<void> {
    const control = this.approvalControl(binding, message);
    const chunks = message.role === 'tool' ? [this.toolPayload(binding, message, embeds)] : discordMessagePayloads(control?.handled ? { ...message, status: 'resolved' } : message, embeds), key = hash(message.id), sent = binding.sent[key] ?? [];
    if (control?.state === 'ready' && this.liveApproval(binding, control)) chunks[0].components = [{ type: 1, components: control.choices.map(choice => ({ type: 2, style: choice === 'accept' ? 3 : 4, label: choice === 'accept' ? 'Allow once' : 'Deny', custom_id: `agit:approval:${control.token}:${choice}` })) }];
    binding.sent[key] = sent;
    for (let index = 0; index < chunks.length; index++) {
      if (!this.canUpload(binding)) return;
      const body = chunks[index], digest = hash(JSON.stringify(body)), previous = sent[index];
      if (previous?.hash === digest) { if (index === 0 && control) control.messageId = previous.id; continue; }
      let needsPost = !previous;
      if (previous) {
        try { await this.options.request(binding.settings.credentialEnv, `/channels/${binding.channelId}/messages/${previous.id}`, body, 'PATCH'); previous.hash = digest; }
        catch (error) { if (!isMissing(error)) throw error; needsPost = true; }
      }
      if (needsPost) {
        if (!this.canUpload(binding)) return;
        // A deterministic nonce limits duplicate posts if the API accepted a request whose response was lost.
        const nonce = hash(`${binding.id}\0${binding.channelId}\0${message.id}\0${index}\0${digest}`).slice(0, 24);
        const posted = await this.options.request(binding.settings.credentialEnv, `/channels/${binding.channelId}/messages`, { ...body, nonce, enforce_nonce: true });
        if (!snowflake(posted?.id)) throw new Error('Discord did not return the uploaded message.');
        sent[index] = { id: posted.id, hash: digest };
      }
      if (index === 0 && control && this.approvals.get(control.token) === control) control.messageId = sent[index].id;
      await this.persist();
    }
    while (sent.length > chunks.length) {
      if (!this.canUpload(binding)) return;
      const last = sent.at(-1)!;
      try { await this.options.request(binding.settings.credentialEnv, `/channels/${binding.channelId}/messages/${last.id}`, undefined, 'DELETE'); }
      catch (error) { if (!isMissing(error)) throw error; }
      sent.pop(); await this.persist();
    }
  }

  stop(): void { this.stopped = true; this.approvals.clear(); for (const timer of this.scheduledSyncs.values()) clearTimeout(timer); this.scheduledSyncs.clear(); for (const id of this.retries.keys()) this.cancelRetryTimer(id); this.changed(); }
}

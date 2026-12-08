export type BridgeProvider = 'discord' | 'slack' | 'teams' | 'teams-webhook';

export interface DiscordSettings {
  credentialEnv: string;
  guildId: string;
  mode: 'channel' | 'compact';
  /** Shared text channel in compact mode; absent means one channel per project. */
  channelId?: string;
  /** Upload the latest ten chat messages and their tool calls after remote confirmation. Defaults to true. */
  includeHistory?: boolean;
}

export interface DiscordConversationContext {
  workspacePath: string;
  conversationId: string;
  repositoryPath: string;
  projectName: string;
  title: string;
}

export type DiscordUploadState = 'pending' | 'enabled' | 'declined' | 'paused';
export type DiscordMessageStyle = 'progress' | 'reply' | 'tool' | 'question' | 'approval' | 'error' | 'user' | 'notice' | 'status';

export interface DiscordTranscriptEntry {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'status';
  text: string;
  createdAt: string;
  style?: DiscordMessageStyle;
  title?: string;
  status?: 'running' | 'completed' | 'failed' | 'pending' | 'resolved';
  /** Identifies a public approval; interactivity still requires a matching live request. */
  requestId?: string;
}

/** Credentials are referenced by environment variable name and never returned. */
export interface BridgeConfigInput {
  id?: string;
  provider: BridgeProvider;
  name: string;
  credentialEnv: string;
  channelId?: string;
  teamId?: string;
  workspacePath?: string;
  conversationId?: string;
  autoSync?: {
    enabled: boolean;
    allowedSenders: string[];
    intervalSeconds?: number;
  };
  /** Discord only: post pending approvals of the bound conversation to this channel with buttons. Uses autoSync.allowedSenders as approvers. */
  approvalRelay?: { enabled: boolean };
}

export type GatewayState = 'disconnected' | 'connecting' | 'connected' | 'error';

/** Live state of one connection, driving the composer channel button. */
export interface BridgeStatus {
  id: string;
  provider: BridgeProvider;
  name: string;
  channelName?: string;
  channelUrl?: string;
  workspacePath?: string;
  conversationId?: string;
  configured: boolean;
  /** connected: receiving (Gateway live, or polling with auto sync on); disconnected: nothing is listening. */
  connection: 'connected' | 'connecting' | 'disconnected';
  gateway: GatewayState;
  /** Newest inbound message time, so the renderer can tell whether there is something unseen. */
  latestInboundAt?: string;
  /** Messages waiting because delivery was refused, plus relayed approvals waiting for an answer. */
  blocked: number;
  pendingApprovals: number;
  error?: string;
  autoSync: boolean;
  approvalRelay: boolean;
  /** Binds one local conversation to a Discord channel or thread for message sync and approval buttons. */
  managed?: boolean;
  receiving?: boolean;
  receiveState?: 'disabled' | 'initializing' | 'ready' | 'pending' | 'uncertain' | 'error';
  receivePending?: number;
  receiveUncertain?: number;
  receiveError?: string;
  receiveRetryAt?: string;
  receiveCursor?: string;
  uploadState?: DiscordUploadState;
  uploading?: boolean;
  /** Next automatic upload attempt after a transient failure, as an ISO timestamp. */
  retryAt?: string;
  /** Discord asked the uploader to wait before sending more requests. */
  rateLimited?: boolean;
  mode?: DiscordSettings['mode'];
}

export interface AutoSyncStatus {
  enabled: boolean;
  allowedSenders: string[];
  intervalSeconds?: number;
  lastPolledAt?: string;
  lastError?: string;
  backoffUntil?: string;
}

export interface BridgeEndpoint extends Omit<BridgeConfigInput, 'id' | 'autoSync'> {
  approvalRelay?: { enabled: boolean };
  id: string;
  updatedAt: string;
  configured: boolean;
  channelName?: string;
  guildId?: string;
  autoSync?: AutoSyncStatus;
}

export type ImportStatus = 'queued' | 'steered' | 'auto-queued' | 'uncertain';

export interface BridgeMessage {
  id: string;
  endpointId: string;
  externalId: string;
  direction: 'inbound' | 'outbound';
  sender: string;
  senderId?: string;
  /** The author is a bot account (Discord); such messages are shown but never auto-queued. */
  senderBot?: boolean;
  text: string;
  createdAt: string;
  receivedAt: string;
  threadId?: string;
  permalink?: string;
  importStatus?: ImportStatus;
  importedAt?: string;
}

export interface BridgeSyncStatus {
  id: string;
  managed?: boolean;
  receiving?: boolean;
  receiveState?: BridgeStatus['receiveState'];
  receivePending?: number;
  receiveUncertain?: number;
  receiveError?: string;
  receiveRetryAt?: string;
  receiveCursor?: string;
  workspacePath?: string;
  conversationId?: string;
  connection?: BridgeStatus['connection'];
  mode?: DiscordSettings['mode'];
  uploadState?: DiscordUploadState;
  uploading?: boolean;
  retryAt?: string;
  rateLimited?: boolean;
  channelUrl?: string;
  error?: string;
  gateway?: GatewayState;
  gatewayError?: string;
  pendingApprovals?: number;
  approvalRelay?: boolean;
  keychainConsent?: boolean;
  cursor?: string;
  channelName?: string;
  autoSync?: BridgeConfigInput['autoSync'] & {
    lastPolledAt?: string;
    lastError?: string;
    backoffUntil?: string;
  };
}

export interface BridgeTestResult { ok: true; provider: BridgeProvider; name: string; detail: string }
export interface BridgePullResult { endpoint: BridgeEndpoint; added: number; messages: BridgeMessage[] }
export interface BridgeSendInput { text: string; replyTo?: string }
export interface BridgeApi {
  discordSettings(): Promise<DiscordSettings>;
  saveDiscordSettings(settings: DiscordSettings): Promise<DiscordSettings>;
  connectDiscordConversation(expected: { workspacePath: string; conversationId: string }): Promise<BridgeStatus[]>;
  list(): Promise<BridgeEndpoint[]>;
  save(input: BridgeConfigInput): Promise<BridgeEndpoint>;
  remove(id: string): Promise<void>;
  test(id: string): Promise<BridgeTestResult>;
  pull(id: string): Promise<BridgePullResult>;
  inbox(id?: string): Promise<BridgeMessage[]>;
  send(id: string, input: BridgeSendInput): Promise<BridgeMessage>;
  edit(id: string, externalId: string, text: string): Promise<BridgeMessage>;
  syncStatus(id?: string): Promise<BridgeSyncStatus | BridgeSyncStatus[]>;
  discordGuilds(credentialEnv: string): Promise<DiscordGuild[]>;
  discordChannels(credentialEnv: string, guildId: string): Promise<DiscordChannelResult>;
  discordEnsureChannel(credentialEnv: string, guildId: string, name?: string, create?: boolean): Promise<DiscordEnsureChannelResult>;
  statuses(): Promise<BridgeStatus[]>;
  /** Start or stop listening for one connection (auto sync and approval relay); used by the composer channel button. */
  setListening(id: string, listening: boolean): Promise<BridgeStatus[]>;
}

/** A Discord server (guild) the bot belongs to. */
export interface DiscordGuild {
  id: string;
  name: string;
}

/** A Discord text channel (type 0) in a guild. */
export interface DiscordChannel {
  id: string;
  name: string;
  position: number;
}

/** Effective bot permissions in a guild. */
export interface DiscordGuildPermissions {
  administrator: boolean;
  manageChannels: boolean;
  viewChannel: boolean;
  sendMessages: boolean;
  readMessageHistory: boolean;
  createPublicThreads: boolean;
  sendMessagesInThreads: boolean;
  manageThreads: boolean;
  embedLinks: boolean;
}

export interface DiscordChannelResult {
  channels: DiscordChannel[];
  permissions: DiscordGuildPermissions;
  guildName?: string;
}

export type DiscordEnsureChannelResult =
  | { status: 'found'; channel: DiscordChannel; missingPermissions: string[] }
  | { status: 'created'; channel: DiscordChannel; missingPermissions: string[] }
  | { status: 'needs-admin'; guildName: string; name: string; message: string; missingPermissions: string[] }
  | { status: 'missing'; missingPermissions: string[] };

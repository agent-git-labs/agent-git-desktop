import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, LoaderCircle } from 'lucide-react';
import type { BridgeApi, BridgeProvider, BridgeStatus } from '../shared/bridge-types';
import { useI18n } from './i18n';
import { useKeychainConsent } from './KeychainConsent';
import './ChannelControl.css';

/** Connection, upload, and attention states of the composer channel button. */
export type ChannelVisual = 'connected' | 'unread' | 'blocked' | 'error' | 'disconnected' | 'pending' | 'uploading' | 'retrying';

/** Managed Discord uploads and legacy receiving connections use distinct activity states. */
export function channelVisual(status: BridgeStatus, seenAt?: string): ChannelVisual {
  if (status.managed && status.uploadState === 'enabled' && status.rateLimited && status.retryAt) return 'retrying';
  if (status.error) return 'error';
  if (status.managed) {
    if (status.uploadState === 'pending') return 'pending';
    if (status.uploadState !== 'enabled') return 'disconnected';
    if (status.receiveState === 'error') return 'error';
    if (status.receivePending || status.receiveUncertain) return 'blocked';
    if (status.latestInboundAt && (!seenAt || status.latestInboundAt > seenAt)) return 'unread';
    return status.uploading ? 'uploading' : 'connected';
  }
  if (status.connection !== 'connected') return 'disconnected';
  if (status.blocked > 0) return 'blocked';
  if (status.latestInboundAt && (!seenAt || status.latestInboundAt > seenAt)) return 'unread';
  return 'connected';
}

const copy = {
  en: {
    open: 'Open channel settings', pick: 'Choose channel', connect: 'Connect', disconnect: 'Disconnect', openDiscord: 'Open in Discord',
    states: { connected: 'Connected', unread: 'New messages', blocked: 'Waiting for you', error: 'Connection problem', disconnected: 'Disconnected' },
    approvals: '{count} approval(s) waiting in the channel',
    settings: 'Discord settings', connectDiscord: 'Connect Discord', reconnect: 'Reconnect Discord', pending: 'Confirm synchronization in Discord', uploading: 'Uploading messages', retrying: 'Waiting for Discord rate limit', retryHelp: 'Discord limited the upload rate. Uploads will retry automatically at {time}; no reconnection is needed.', enabled: 'Conversation syncs with Discord', declined: 'Synchronization declined', paused: 'Synchronization paused', missingConversation: 'Open a conversation to connect Discord.', pendingHelp: 'Open Discord and confirm whether to upload this conversation.',
  },
  'zh-CN': {
    open: '打开频道设置', pick: '选择频道', connect: '连接', disconnect: '断开', openDiscord: '在 Discord 中打开',
    states: { connected: '已连接', unread: '有新消息', blocked: '有待处理', error: '连接出错', disconnected: '已断开' },
    approvals: '频道里有 {count} 个审批等你处理',
    settings: 'Discord 设置', connectDiscord: '连接 Discord', reconnect: '重新连接 Discord', pending: '等待 Discord 确认同步', uploading: '正在上传消息', retrying: 'Discord 限流，等待重试', retryHelp: 'Discord 暂时限制了上传频率，将于 {time} 自动重试，无需重新连接。', enabled: '与 Discord 双向同步', declined: '已拒绝同步', paused: '同步已暂停', missingConversation: '先打开一个对话，再连接 Discord。', pendingHelp: '在 Discord 中确认是否上传此对话。',
  },
  de: {
    open: 'Kanaleinstellungen öffnen', pick: 'Kanal wählen', connect: 'Verbinden', disconnect: 'Trennen', openDiscord: 'In Discord öffnen',
    states: { connected: 'Verbunden', unread: 'Neue Nachrichten', blocked: 'Wartet auf dich', error: 'Verbindungsproblem', disconnected: 'Getrennt' },
    approvals: '{count} Freigabe(n) warten im Kanal',
    settings: 'Discord-Einstellungen', connectDiscord: 'Discord verbinden', reconnect: 'Discord erneut verbinden', pending: 'Synchronisierung in Discord bestätigen', uploading: 'Nachrichten werden hochgeladen', retrying: 'Warten auf Discord-Ratenlimit', retryHelp: 'Discord begrenzt die Upload-Rate. Automatischer Wiederholungsversuch um {time}; eine neue Verbindung ist nicht nötig.', enabled: 'Unterhaltung wird mit Discord synchronisiert', declined: 'Synchronisierung abgelehnt', paused: 'Synchronisierung pausiert', missingConversation: 'Öffne eine Unterhaltung, um Discord zu verbinden.', pendingHelp: 'Bestätige in Discord, ob diese Unterhaltung hochgeladen werden soll.',
  },
};

/** Brand glyphs drawn inline so the button needs no external assets. */
function ProviderGlyph({ provider }: { provider: BridgeProvider }) {
  if (provider === 'discord') return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.6 5.3A16.5 16.5 0 0 0 15.5 4l-.5 1a15.3 15.3 0 0 0-6 0l-.5-1a16.4 16.4 0 0 0-4.1 1.3C1.8 9.2 1.1 13 1.4 16.8a16.6 16.6 0 0 0 5 2.5l1.1-1.7c-.6-.2-1.2-.5-1.7-.9l.4-.3a11.8 11.8 0 0 0 11.6 0l.4.3c-.5.4-1.1.7-1.7.9l1.1 1.7a16.6 16.6 0 0 0 5-2.5c.4-4.4-.7-8.2-3-11.5ZM8.7 14.5c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2Zm6.6 0c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2Z" /></svg>;
  if (provider === 'slack') return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15a2 2 0 1 1-2-2h2v2Zm1 0a2 2 0 1 1 4 0v5a2 2 0 1 1-4 0v-5Zm2-9a2 2 0 1 1 2-2v2H9Zm0 1a2 2 0 1 1 0 4H4a2 2 0 1 1 0-4h5Zm9 2a2 2 0 1 1 2 2h-2V9Zm-1 0a2 2 0 1 1-4 0V4a2 2 0 1 1 4 0v5Zm-2 9a2 2 0 1 1-2 2v-2h2Zm0-1a2 2 0 1 1 0-4h5a2 2 0 1 1 0 4h-5Z" /></svg>;
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 6.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm5.5 1a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM2 7.5h11v11H2v-11Zm2.5 2.6v1.6h2.3v5.1h1.6v-5.1h2.3v-1.6H4.5ZM14.5 8h5.3c.7 0 1.2.5 1.2 1.2v5.3a4 4 0 0 1-5.4 3.8 6.3 6.3 0 0 0 .4-2.3V8.5c0-.2-.2-.4-.4-.5h-1.1Z" /></svg>;
}

export interface ChannelControlProps {
  statuses: BridgeStatus[];
  workspacePath?: string;
  conversationId?: string;
  api: BridgeApi;
  onStatuses: (statuses: BridgeStatus[]) => void;
  onSettings: () => void;
  onOpen: (endpointId: string) => void;
  onListen: (endpointId: string, listening: boolean) => Promise<void>;
  openExternal: (url: string) => void | Promise<void>;
}

const pickKey = (workspacePath: string, conversationId: string) => `agent-git:channel:${workspacePath}\0${conversationId}`;
const seenKey = (id: string) => `agent-git:channel-seen:${id}`;

/** Discord is always available; other configured providers retain their channel controls. */
export function ChannelControl(props: ChannelControlProps) {
  const bound = props.workspacePath && props.conversationId ? props.statuses.filter(item => item.workspacePath === props.workspacePath && item.conversationId === props.conversationId) : [];
  const managedDiscord = bound.some(item => item.provider === 'discord' && item.managed);
  const providers = [...new Set<BridgeProvider>(['discord', ...bound.map(item => item.provider)])];
  return <div className="composer-channels" data-part="channel-control">{providers.map(provider =>
    <ChannelButton key={`${props.workspacePath}\0${props.conversationId}\0${provider}`} {...props} provider={provider} statuses={bound.filter(item => item.provider === provider && (provider !== 'discord' || !managedDiscord || item.managed))} />
  )}</div>;
}

function ChannelButton({ statuses: bound, provider, workspacePath, conversationId, api, onStatuses, onSettings, onOpen, onListen, openExternal }: ChannelControlProps & { provider: BridgeProvider }) {
  const { locale } = useI18n(), c = copy[locale];
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties>();
  const { withConsent, dialog: consentDialog } = useKeychainConsent();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [, refresh] = useState(0);
  const picked = workspacePath && conversationId ? localStorage.getItem(pickKey(workspacePath, conversationId)) : null;
  const active = bound.find(item => item.managed) ?? bound.find(item => item.id === picked) ?? bound[0];
  const seenAt = active ? localStorage.getItem(seenKey(active.id)) ?? undefined : undefined;
  const visual = active ? channelVisual(active, seenAt) : 'disconnected';
  const stateText = (status: BridgeStatus) => {
    const state = channelVisual(status, localStorage.getItem(seenKey(status.id)) ?? undefined);
    if (state === 'pending' || state === 'uploading' || state === 'retrying') return c[state];
    if (status.managed && !status.error) {
      if (status.uploadState === 'paused' || status.uploadState === 'declined') return c[status.uploadState];
      if (state === 'connected') return c.enabled;
    }
    return c.states[state];
  };
  const close = useCallback((restore: boolean) => { setOpen(false); if (restore) trigger.current?.focus(); }, []);

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const sync = (event: StorageEvent) => { if (!event.key || event.key.startsWith('agent-git:channel')) refresh(value => value + 1); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  useLayoutEffect(() => {
    if (!open || !trigger.current) return;
    const bounds = trigger.current.getBoundingClientRect(), width = Math.min(280, window.innerWidth - 16);
    setPosition({ width, left: Math.max(8, Math.min(bounds.left, window.innerWidth - width - 8)), bottom: window.innerHeight - bounds.top + 6 });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => { if (event.target instanceof Node && !trigger.current?.contains(event.target) && !popup.current?.contains(event.target)) close(false); };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open, close]);

  const markSeen = (status: BridgeStatus) => { if (status.latestInboundAt) { localStorage.setItem(seenKey(status.id), status.latestInboundAt); refresh(value => value + 1); } };
  const pick = (status: BridgeStatus) => {
    if (!workspacePath || !conversationId) return;
    localStorage.setItem(pickKey(workspacePath, conversationId), status.id); markSeen(status); refresh(value => value + 1);
  };
  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true); setError('');
    try { await action(); }
    catch (cause) { if (alive.current) { setError(cause instanceof Error ? cause.message : String(cause)); setOpen(true); } }
    finally { if (alive.current) setBusy(false); }
  }
  async function connect() {
    if (!workspacePath || !conversationId) { setOpen(true); return; }
    await run(async () => {
      const settings = await api.discordSettings();
      if (!alive.current) return;
      if (!settings.guildId) { close(false); onSettings(); return; }
      const statuses = await withConsent(async () => {
        if (!alive.current) return undefined;
        return api.connectDiscordConversation({ workspacePath, conversationId });
      }, settings.credentialEnv);
      if (alive.current && statuses) { onStatuses(statuses); setOpen(true); }
    });
  }
  const listen = (status: BridgeStatus, listening: boolean) => run(() => withConsent(async () => {
    if (alive.current) await onListen(status.id, listening);
  }));
  const label = active ? `${active.channelName ?? active.name} · ${stateText(active)}${active.pendingApprovals ? ` · ${c.approvals.replace('{count}', String(active.pendingApprovals))}` : ''}${active.error && visual !== 'retrying' ? ` · ${active.error}` : ''}` : c.connectDiscord;
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); } };
  return <div className="composer-channel">
    <button ref={trigger} type="button" className={`composer-channel-trigger channel-${provider}`} data-state={visual} data-provider={provider}
      disabled={busy} aria-busy={busy} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? `${id}-menu` : undefined}
      onClick={() => { if (!active && provider === 'discord') { void connect(); } else { if (active) markSeen(active); setOpen(value => !value); } }}>
      {busy ? <LoaderCircle className="spin channel-loading" aria-hidden="true" /> : <ProviderGlyph provider={provider} />}
      {(visual === 'blocked' || visual === 'error') && <span className="composer-channel-badge" data-kind={visual} aria-hidden="true">!</span>}
      {(visual === 'unread' || visual === 'uploading' || visual === 'pending' || visual === 'retrying') && <span className="composer-channel-dot" data-kind={visual} aria-hidden="true" />}
    </button>
    {open && createPortal(<div ref={popup} className="approval-mode-popover channel-popover" data-part="channel-menu" data-provider={provider} style={position ?? { visibility: 'hidden' }} onKeyDown={onKey}>
      <div className="approval-menu-heading">{bound.length > 1 ? c.pick : active?.channelName ?? active?.name ?? 'Discord'}</div>
      {!workspacePath || !conversationId ? <p className="channel-help">{c.missingConversation}</p> : null}
      {active?.receiveError && <p className="channel-help" role="status">{active.receiveError}</p>}
      {active?.uploadState === 'pending' && <p className="channel-help" role="status">{c.pendingHelp}</p>}
      {visual === 'retrying' && active?.retryAt && <p className="channel-help" role="status">{c.retryHelp.replace('{time}', new Date(active.retryAt).toLocaleTimeString(locale))}</p>}
      <div id={`${id}-menu`} role="menu" aria-label={c.pick}>
        {bound.length > 1 && bound.map(status => <div key={status.id} role="menuitemradio" aria-checked={status.id === active?.id} className="approval-mode-option" tabIndex={0}
          onClick={() => pick(status)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(status); } }}>
          <span className={`channel-option-icon channel-${status.provider}`} data-state={channelVisual(status, localStorage.getItem(seenKey(status.id)) ?? undefined)}><ProviderGlyph provider={status.provider} /></span>
          <span><strong>{status.channelName ?? status.name}</strong><small>{stateText(status)}</small></span>
          <span className="approval-mode-check">{status.id === active?.id && <Check size={14} aria-hidden="true" />}</span>
        </div>)}
        {bound.length > 1 && <div className="approval-menu-divider" role="separator" />}
        {provider === 'discord' && <button type="button" role="menuitem" className="approval-mode-manage" disabled={busy || !workspacePath || !conversationId} onClick={() => void connect()}>{active?.managed ? c.reconnect : c.connectDiscord}</button>}
        {active && (!active.managed || active.uploadState === 'enabled' || active.uploadState === 'pending') && <button type="button" role="menuitem" className="approval-mode-manage" disabled={busy} onClick={() => void listen(active, active.managed ? false : active.connection !== 'connected')}>{active.managed || active.connection === 'connected' ? c.disconnect : c.connect}</button>}
        {active?.channelUrl && <button type="button" role="menuitem" className="approval-mode-manage" onClick={() => void run(async () => { await openExternal(active.channelUrl!); if (alive.current) close(false); })}>{c.openDiscord}</button>}
        {provider === 'discord' && <button type="button" role="menuitem" className="approval-mode-manage" onClick={() => { close(false); onSettings(); }}>{c.settings}</button>}
        {active && provider !== 'discord' && !active.managed && <button type="button" role="menuitem" className="approval-mode-manage" onClick={() => { close(false); onOpen(active.id); }}>{c.open}</button>}
      </div>
      {(error || (active?.error && visual !== 'retrying')) && <p className="approval-error" role="alert">{error || active?.error}</p>}
    </div>, trigger.current?.closest<HTMLDialogElement>('dialog[open]') ?? document.body)}
    {consentDialog}
  </div>;
}

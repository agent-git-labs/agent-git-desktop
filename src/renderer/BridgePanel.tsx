import { useEffect, useId, useRef, useState } from 'react';
import { Check, ExternalLink, LoaderCircle, Pencil, Plus, RefreshCw, Send, Trash2 } from 'lucide-react';
import type { BridgeApi, BridgeConfigInput, BridgeEndpoint, BridgeProvider } from '../shared/bridge-types';
import { BRIDGE_SETUP } from '../shared/bridge-setup';
import { useKeychainConsent } from './KeychainConsent';
import { useI18n } from './i18n';
import { DiscordSettingsPanel } from './DiscordSettingsPanel';
import { KeychainToken } from './BridgeCredential';
import './BridgePanel.css';

const copy = {
  en: {
    title: 'Chat bridges', connections: 'Slack / Teams', add: 'Add connection', refresh: 'Refresh connections', name: 'Connection name', provider: 'Service', credential: 'Credential environment variable',
    channel: 'Channel ID', team: 'Team ID', scope: 'Scope', global: 'All workspaces', workspace: 'This workspace', conversation: 'This conversation', save: 'Save connection', cancel: 'Cancel',
    edit: 'Edit connection', remove: 'Remove connection', test: 'Test connection',
    noConnections: 'Add a connection to manage a channel.', noCredential: 'Credential unavailable', configured: 'Credential available', send: 'Send to channel',
    message: 'Message to send', placeholder: 'Write a message for this channel…',
    help: 'Configure Discord here, then connect from a conversation to upload its messages.',
    envHelp: 'Save the credential under this name in the Keychain, or use an environment variable already set when launching Agent Git. Slack uses a bot token; Teams uses a Microsoft Graph access token.',
    webhookHelp: 'Use an environment variable containing a Teams Workflow webhook URL. Webhooks can send messages but cannot read a channel.',
    removeHelp: 'Remove this connection?', sent: 'Message sent.',
    connected: 'Connection test completed',
    autoSyncSection: 'Auto sync to this conversation',
    autoSyncEnable: 'Enable auto sync', autoSyncDisable: 'Disable auto sync',
    allowedSenders: 'Allowed sender IDs or usernames (one per line)',
    intervalLabel: 'Poll interval (seconds, 15–600)',
    autoSyncLastPolled: 'Last polled', autoSyncLastError: 'Last error', autoSyncPaused: 'Paused until',
    autoSyncSave: 'Save auto sync', autoSyncRequiresBinding: 'Auto sync requires a conversation binding (set scope to This conversation).',
    autoSyncOff: 'Auto sync is off.', autoSyncOn: 'Auto sync is on.',
    credentialSetupLink: 'Where do I get this credential?', storedInKeychain: 'Stored in Keychain', saveToKeychain: 'Save the token to the Keychain', tokenValue: 'Token (encrypted, never shown again)', saveToken: 'Save',
  },
  'zh-CN': {
    title: '聊天桥接', connections: 'Slack / Teams', add: '添加连接', refresh: '刷新连接', name: '连接名称', provider: '服务', credential: '凭据环境变量',
    channel: '频道 ID', team: '团队 ID', scope: '范围', global: '全部工作区', workspace: '当前工作区', conversation: '当前对话', save: '保存连接', cancel: '取消',
    edit: '编辑连接', remove: '删除连接', test: '测试连接',
    noConnections: '添加连接，管理频道。', noCredential: '凭据未配置', configured: '凭据已配置', send: '发送到频道',
    message: '待发送消息', placeholder: '输入要发送到频道的消息…',
    help: '在这里配置 Discord，再从对话输入框连接并上传消息。',
    envHelp: '以此名称将凭据存入钥匙串，或使用启动 Agent Git 时已设置的环境变量。Slack 使用 Bot Token；Teams 使用 Microsoft Graph Access Token。',
    webhookHelp: '环境变量中保存 Teams Workflow 的 Webhook URL。Webhook 可以发送消息，不能读取频道。',
    removeHelp: '删除这个连接？', sent: '消息已发送。',
    connected: '连接测试完成',
    autoSyncSection: '自动同步到此对话',
    autoSyncEnable: '启用自动同步', autoSyncDisable: '禁用自动同步',
    allowedSenders: '允许的发件人 ID 或用户名（每行一个）',
    intervalLabel: '轮询间隔（秒，15–600）',
    autoSyncLastPolled: '上次轮询', autoSyncLastError: '上次错误', autoSyncPaused: '暂停至',
    autoSyncSave: '保存自动同步', autoSyncRequiresBinding: '自动同步需要绑定对话（将范围设置为”当前对话”）。',
    autoSyncOff: '自动同步已关闭。', autoSyncOn: '自动同步已开启。',
    credentialSetupLink: '如何获取凭据？', storedInKeychain: '已存入钥匙串', saveToKeychain: '把 token 存入钥匙串', tokenValue: 'Token（加密保存，不再显示）', saveToken: '保存',
  },
  de: {
    title: 'Chat-Verbindungen', connections: 'Slack / Teams', add: 'Verbindung hinzufügen', refresh: 'Verbindungen aktualisieren', name: 'Verbindungsname', provider: 'Dienst', credential: 'Umgebungsvariable für Zugangsdaten',
    channel: 'Kanal-ID', team: 'Team-ID', scope: 'Bereich', global: 'Alle Arbeitsbereiche', workspace: 'Dieser Arbeitsbereich', conversation: 'Diese Unterhaltung', save: 'Verbindung speichern', cancel: 'Abbrechen',
    edit: 'Verbindung bearbeiten', remove: 'Verbindung entfernen', test: 'Verbindung testen',
    noConnections: 'Füge eine Verbindung hinzu, um einen Kanal zu verwalten.', noCredential: 'Zugangsdaten fehlen', configured: 'Zugangsdaten verfügbar', send: 'An Kanal senden',
    message: 'Zu sendende Nachricht', placeholder: 'Schreibe eine Nachricht für diesen Kanal…',
    help: 'Konfiguriere Discord hier und verbinde es dann in einer Unterhaltung, um ihre Nachrichten hochzuladen.',
    envHelp: 'Speichere die Zugangsdaten unter diesem Namen im Schlüsselbund oder verwende eine beim App-Start gesetzte Umgebungsvariable. Slack verwendet ein Bot-Token, Teams ein Microsoft-Graph-Zugriffstoken.',
    webhookHelp: 'Die Umgebungsvariable enthält eine Teams-Workflow-Webhook-URL. Webhooks können Nachrichten senden, aber keinen Kanal lesen.',
    removeHelp: 'Diese Verbindung entfernen?', sent: 'Nachricht gesendet.',
    connected: 'Verbindungstest abgeschlossen',
    autoSyncSection: 'Auto-Sync mit dieser Unterhaltung',
    autoSyncEnable: 'Auto-Sync aktivieren', autoSyncDisable: 'Auto-Sync deaktivieren',
    allowedSenders: 'Erlaubte Absender-IDs oder Benutzernamen (einer pro Zeile)',
    intervalLabel: 'Abfrageintervall (Sekunden, 15–600)',
    autoSyncLastPolled: 'Zuletzt abgefragt', autoSyncLastError: 'Letzter Fehler', autoSyncPaused: 'Pausiert bis',
    autoSyncSave: 'Auto-Sync speichern', autoSyncRequiresBinding: 'Auto-Sync erfordert eine Unterhaltungsbindung (Bereich auf „Diese Unterhaltung“ setzen).',
    autoSyncOff: 'Auto-Sync ist deaktiviert.', autoSyncOn: 'Auto-Sync ist aktiviert.',
    credentialSetupLink: 'Wo bekomme ich diese Zugangsdaten?', storedInKeychain: 'Im Schlüsselbund gespeichert', saveToKeychain: 'Token im Schlüsselbund speichern', tokenValue: 'Token (verschlüsselt, wird nicht erneut angezeigt)', saveToken: 'Speichern',
  },
};
type OtherProvider = Exclude<BridgeProvider, 'discord'>;
const providerLabels: Record<OtherProvider, string> = { slack: 'Slack', teams: 'Microsoft Teams · Graph', 'teams-webhook': 'Microsoft Teams · Webhook' };
const emptyForm = (): BridgeConfigInput => ({ provider: 'slack', name: '', credentialEnv: 'SLACK_BOT_TOKEN', channelId: '' });
const defaultVariable: Record<OtherProvider, string> = { slack: 'SLACK_BOT_TOKEN', teams: 'TEAMS_ACCESS_TOKEN', 'teams-webhook': 'TEAMS_WEBHOOK_URL' };

interface Props {
  api: BridgeApi;
  workspacePath?: string;
  conversationId?: string;
  openExternal?: (url: string) => void;
  /** Connection to show first, for example when opened from the composer channel button. */
  initialEndpoint?: string;
}

/** Discord defaults live here; conversation buttons only create or reuse their destinations. */
export function BridgePanel(props: Props) {
  const { locale } = useI18n(), c = copy[locale];
  const id = useId();
  const [view, setView] = useState<'discord' | 'connections'>(props.initialEndpoint ? 'connections' : 'discord');
  return <section className="bridge-panel" data-part="bridge-panel">
    <div className="bridge-heading"><div><h3>{c.title}</h3><p>{c.help}</p></div></div>
    <div className="bridge-tabs" role="tablist" aria-label={c.title} onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 'discord' : event.key === 'End' ? 'connections' : view === 'discord' ? 'connections' : 'discord';
      setView(next); document.getElementById(`${id}-${next}-tab`)?.focus();
    }}>
      <button type="button" id={`${id}-discord-tab`} role="tab" aria-selected={view === 'discord'} aria-controls={`${id}-discord`} tabIndex={view === 'discord' ? 0 : -1} onClick={() => setView('discord')}>Discord</button>
      <button type="button" id={`${id}-connections-tab`} role="tab" aria-selected={view === 'connections'} aria-controls={`${id}-connections`} tabIndex={view === 'connections' ? 0 : -1} onClick={() => setView('connections')}>{c.connections}</button>
    </div>
    {view === 'discord' ? <div id={`${id}-discord`} role="tabpanel" aria-labelledby={`${id}-discord-tab`}><DiscordSettingsPanel api={props.api} openExternal={props.openExternal} /></div>
      : <div id={`${id}-connections`} role="tabpanel" aria-labelledby={`${id}-connections-tab`}><OtherConnectionsPanel {...props} /></div>}
  </section>;
}

function OtherConnectionsPanel({ api, workspacePath, conversationId, openExternal, initialEndpoint }: Props) {
  const { locale, formatDate } = useI18n(), c = copy[locale];
  const { withConsent, dialog: consentDialog } = useKeychainConsent();
  const [endpoints, setEndpoints] = useState<(BridgeEndpoint & { provider: OtherProvider })[]>([]);
  const [selected, setSelected] = useState(initialEndpoint ?? '');
  const [form, setForm] = useState<BridgeConfigInput | null>(null);
  const [scope, setScope] = useState<'global' | 'workspace' | 'conversation'>('global');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [text, setText] = useState('');
  const [autoSyncSenders, setAutoSyncSenders] = useState('');
  const [autoSyncInterval, setAutoSyncInterval] = useState('30');
  const mounted = useRef(true);
  const refreshVersion = useRef(0);
  const endpoint = endpoints.find(item => item.id === selected);
  const canAutoSync = !!(endpoint?.conversationId && endpoint.workspacePath && conversationId && workspacePath);

  async function run(work: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await withConsent(work, endpoint?.credentialEnv ?? form?.credentialEnv); } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function refresh() {
    const request = ++refreshVersion.current;
    const values = (await api.list()).filter((item): item is BridgeEndpoint & { provider: OtherProvider } => item.provider !== 'discord');
    if (!mounted.current || request !== refreshVersion.current) return;
    setEndpoints(values); setSelected(previous => values.some(item => item.id === previous) ? previous : values[0]?.id ?? '');
  }
  useEffect(() => {
    mounted.current = true; void run(refresh);
    const unsubscribe = window.desktop.onAgentEvent(event => {
      if (event.type === 'bridge-status') void refresh().catch(cause => { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)); });
    });
    return () => { mounted.current = false; ++refreshVersion.current; unsubscribe(); };
  }, []);
  useEffect(() => {
    setText(''); setNotice('');
  }, [selected]);

  useEffect(() => {
    if (!endpoint) return;
    setAutoSyncSenders(endpoint.autoSync?.allowedSenders.join('\n') ?? '');
    setAutoSyncInterval(String(endpoint.autoSync?.intervalSeconds ?? 30));
  // Re-sync when id, allowedSenders, or interval changes (e.g., via MCP bridge_configure)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint?.id, endpoint?.autoSync?.allowedSenders?.join(','), endpoint?.autoSync?.intervalSeconds]);

  function edit(value?: BridgeEndpoint) {
    setForm(value ? { id: value.id, name: value.name, provider: value.provider, credentialEnv: value.credentialEnv, channelId: value.channelId, teamId: value.teamId, workspacePath: value.workspacePath, conversationId: value.conversationId } : { ...emptyForm(), workspacePath, conversationId });
    setScope(value?.conversationId ? 'conversation' : value?.workspacePath ? 'workspace' : 'global');
    setError(''); setNotice('');
  }
  async function save() {
    if (!form) return;
    const { workspacePath: oldWorkspace, conversationId: oldConversation, ...input } = form;
    const saved = await api.save({ ...input, ...(scope !== 'global' ? { workspacePath: oldWorkspace ?? workspacePath } : {}), ...(scope === 'conversation' ? { conversationId: oldConversation ?? conversationId } : {}) });
    await refresh(); setSelected(saved.id); setForm(null);
  }

  async function saveAutoSync(enabled: boolean) {
    if (!endpoint) return;
    const senders = autoSyncSenders.split('\n').map(s => s.trim()).filter(Boolean);
    const intervalSec = parseInt(autoSyncInterval, 10);
    const autoSync = { enabled, allowedSenders: senders, intervalSeconds: Number.isFinite(intervalSec) ? intervalSec : 30 };
    const saved = await api.save({ id: endpoint.id, name: endpoint.name, provider: endpoint.provider, credentialEnv: endpoint.credentialEnv, channelId: endpoint.channelId, teamId: endpoint.teamId, workspacePath: endpoint.workspacePath, conversationId: endpoint.conversationId, autoSync });
    await refresh(); setSelected(saved.id);
  }

  function openLink(url: string) {
    if (openExternal) openExternal(url);
  }

  return <section className="bridge-other-connections" data-part="bridge-connections">
    <div className="bridge-heading"><div><h3>{c.connections}</h3></div><div><button className="icon-button" type="button" aria-label={c.refresh} title={c.refresh} disabled={busy} onClick={() => void run(refresh)}><RefreshCw size={14} /></button><button className="button compact" type="button" disabled={busy} onClick={() => edit()}><Plus size={13} />{c.add}</button></div></div>
    {error && <p className="bridge-error" role="alert">{error}</p>}
    {notice && <p className="bridge-notice" role="status"><Check size={12} />{notice}</p>}
    {form && <form className="bridge-form" onSubmit={event => { event.preventDefault(); void run(save); }}>
      <label>{c.name}<input value={form.name} required maxLength={100} disabled={busy} onChange={event => setForm({ ...form, name: event.target.value })} /></label>
      <label>{c.provider}<select value={form.provider} disabled={busy} onChange={event => { const provider = event.target.value as OtherProvider; setForm({ ...form, provider, credentialEnv: defaultVariable[provider], channelId: '', teamId: '' }); }}>{Object.entries(providerLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label className="bridge-field-wide">{c.credential}
        <input value={form.credentialEnv} required pattern="[A-Za-z_][A-Za-z0-9_]*" disabled={busy} autoComplete="off" spellCheck={false}
          onChange={event => { setForm({ ...form, credentialEnv: event.target.value }); }} />
      </label>
      {BRIDGE_SETUP[form.provider] && openExternal && (
        <p className="bridge-field-wide bridge-help bridge-setup-hint">
          {BRIDGE_SETUP[form.provider].hint[locale as 'en' | 'zh-CN' | 'de'] ?? BRIDGE_SETUP[form.provider].hint.en}
          {' '}
          <button type="button" className="text-button bridge-setup-link" onClick={() => openLink(BRIDGE_SETUP[form.provider].url)}>
            <ExternalLink size={11} />{c.credentialSetupLink}
          </button>
        </p>
      )}
      <KeychainToken name={form.credentialEnv} labels={c} disabled={busy} />
      <p className="bridge-field-wide bridge-help">{form.provider === 'teams-webhook' ? c.webhookHelp : c.envHelp}</p>
      {form.provider !== 'teams-webhook' && <label>{c.channel}<input value={form.channelId ?? ''} required disabled={busy} onChange={event => setForm({ ...form, channelId: event.target.value })} /></label>}
      {form.provider === 'teams' && <label>{c.team}<input value={form.teamId ?? ''} required disabled={busy} onChange={event => setForm({ ...form, teamId: event.target.value })} /></label>}
      <label>{c.scope}<select value={scope} disabled={busy} onChange={event => { setScope(event.target.value as typeof scope); setForm({ ...form, workspacePath, conversationId }); }}><option value="global">{c.global}</option><option value="workspace" disabled={!workspacePath && !form.workspacePath}>{c.workspace}</option><option value="conversation" disabled={!conversationId && !form.conversationId}>{c.conversation}</option></select></label>
      <div className="bridge-form-actions"><button type="button" className="button compact" disabled={busy} onClick={() => setForm(null)}>{c.cancel}</button><button className="button compact primary" disabled={busy}>{busy && <LoaderCircle size={12} className="spin" />}{c.save}</button></div>
    </form>}
    {!endpoints.length && !busy && !form && <p className="bridge-empty">{c.noConnections}</p>}
    {!!endpoints.length && <div className="bridge-workspace">
      <nav className="bridge-connections" aria-label={c.title}>{endpoints.map(item => {
        const now = Date.now();
        const hasError = !!item.autoSync?.lastError;
        const inBackoff = !!(item.autoSync?.backoffUntil && new Date(item.autoSync.backoffUntil).getTime() > now);
        const statusClass = !item.configured ? 'bridge-status-dot disconnected' : hasError ? 'bridge-status-dot error' : inBackoff ? 'bridge-status-dot backoff' : 'bridge-status-dot connected';
        return <button type="button" className={selected === item.id ? 'selected' : ''} key={item.id} disabled={busy} onClick={() => setSelected(item.id)}><span className={statusClass} aria-hidden="true" /><strong>{item.name}</strong><span>{providerLabels[item.provider]}</span><small className={item.configured ? '' : 'bridge-missing-credential'}>{item.configured ? c.configured : c.noCredential}</small></button>;
      })}</nav>
      {endpoint && <div className="bridge-detail">
        <div className="bridge-toolbar"><strong>{endpoint.name}</strong><button type="button" className="icon-button" title={c.edit} aria-label={c.edit} disabled={busy} onClick={() => edit(endpoint)}><Pencil size={13} /></button><button type="button" className="icon-button" title={c.remove} aria-label={c.remove} disabled={busy} onClick={() => { if (window.confirm(c.removeHelp)) void run(async () => { await api.remove(endpoint.id); await refresh(); }); }}><Trash2 size={13} /></button></div>
        <div className="bridge-channel">
          <span>{endpoint.channelName ?? endpoint.channelId ?? providerLabels[endpoint.provider]}</span>
          <small>{endpoint.conversationId ?? endpoint.workspacePath ?? c.global}</small>
          <code>{endpoint.credentialEnv}</code>
        </div>
        <div className="bridge-actions"><button type="button" className="button compact" disabled={busy || !endpoint.configured} onClick={() => void run(async () => { const result = await api.test(endpoint.id); setNotice(result.detail || c.connected); await refresh(); })}>{c.test}</button></div>
        <form className="bridge-send" onSubmit={event => { event.preventDefault(); void run(async () => { await api.send(endpoint.id, { text }); setText(''); setNotice(c.sent); }); }}>
          <textarea aria-label={c.message} placeholder={c.placeholder} value={text} maxLength={12000} disabled={busy} onChange={event => setText(event.target.value)} rows={3} />
          <button className="button compact primary" disabled={busy || !endpoint.configured || !text.trim()}><Send size={12} />{c.send}</button>
        </form>
        {endpoint.provider !== 'teams-webhook' && <div className="bridge-autosync">
          <h4>{c.autoSyncSection}</h4>
          {!canAutoSync && <p className="bridge-help">{c.autoSyncRequiresBinding}</p>}
          {canAutoSync && <>
            <div className="bridge-autosync-status">
              <span>{endpoint.autoSync?.enabled ? c.autoSyncOn : c.autoSyncOff}</span>
              {endpoint.autoSync?.lastPolledAt && <small>{c.autoSyncLastPolled}: {formatDate(endpoint.autoSync.lastPolledAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</small>}
              {endpoint.autoSync?.lastError && <small className="bridge-error-inline">{c.autoSyncLastError}: {endpoint.autoSync.lastError}</small>}
              {endpoint.autoSync?.backoffUntil && <small>{c.autoSyncPaused}: {formatDate(endpoint.autoSync.backoffUntil, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</small>}
            </div>
            <label className="bridge-autosync-label">{c.allowedSenders}
              <textarea className="bridge-autosync-senders" value={autoSyncSenders} disabled={busy} rows={3} placeholder={'123456789012345678\nusername'} onChange={event => setAutoSyncSenders(event.target.value)} />
            </label>
            <label className="bridge-autosync-interval">{c.intervalLabel}
              <input type="number" min={15} max={600} value={autoSyncInterval} disabled={busy} onChange={event => setAutoSyncInterval(event.target.value)} />
            </label>
            <div className="bridge-autosync-actions">
              {endpoint.autoSync?.enabled
                ? <button type="button" className="button compact" disabled={busy} onClick={() => void run(() => saveAutoSync(false))}>{c.autoSyncDisable}</button>
                : <button type="button" className="button compact primary" disabled={busy || !autoSyncSenders.trim()} onClick={() => void run(() => saveAutoSync(true))}>{c.autoSyncEnable}</button>}
              {endpoint.autoSync?.enabled && <button type="button" className="button compact" disabled={busy || !autoSyncSenders.trim()} onClick={() => void run(() => saveAutoSync(true))}>{c.autoSyncSave}</button>}
            </div>
          </>}
        </div>}
      </div>}
    </div>}
  {consentDialog}
  </section>;
}

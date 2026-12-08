import { useEffect, useRef, useState } from 'react';
import { ExternalLink, LoaderCircle } from 'lucide-react';
import type { BridgeApi, DiscordChannel, DiscordGuild, DiscordSettings } from '../shared/bridge-types';
import { BRIDGE_SETUP } from '../shared/bridge-setup';
import { KeychainToken } from './BridgeCredential';
import { useI18n } from './i18n';
import { useKeychainConsent } from './KeychainConsent';
import './DiscordSettingsPanel.css';
import { trackSettingsWrite } from './pendingSettings';

const copy = {
  en: {
    help: 'Choose where conversations connect. Connect Discord from a conversation, then confirm in Discord to sync messages both ways.',
    credential: 'Bot credential', credentialHelp: 'Save the bot token below under this name. An existing environment variable with this name can also supply the token.',
    storedInKeychain: 'Stored in Keychain', saveToKeychain: 'Save the token to the Keychain', tokenValue: 'Token (encrypted, never shown again)', saveToken: 'Save', credentialSetupLink: 'Where do I get this credential?',
    setupHelp: 'Create an application → Bot → Reset Token. Enable Message Content Intent, then invite the bot with View Channels, Send Messages, and Read Message History.',
    permissionsHelp: 'Automatic channel creation requires Manage Channels. Compact mode also requires Create Public Threads and Send Messages in Threads. Manage Threads is needed to reopen a locked, archived thread. Embed Links enables colored message cards; otherwise messages use labeled text.',
    server: 'Server', chooseServer: 'Choose a server', loadServers: 'Load servers',
    mode: 'Connection mode', channel: 'Channel mode', compact: 'Compact mode',
    channelHelp: 'Each conversation uses a channel named after its title. Existing channels are reused; deleted channels are recreated.',
    compactHelp: 'Each conversation uses a thread in a shared channel. Without a selected channel, the project name is used to find or create one.',
    sharedChannel: 'Shared channel', projectChannel: 'Create or reuse a channel named after the project', loadChannels: 'Load channels',
    history: 'Include the latest 10 messages', historyHelp: 'After confirmation in Discord, upload the latest 10 chat messages and their tool calls, then continue with new messages. Otherwise, upload only new messages.',
    save: 'Save Discord settings', saved: 'Discord settings saved.', loading: 'Loading Discord settings…',
  },
  'zh-CN': {
    help: '设置对话连接的位置。在对话中点击 Discord，再到 Discord 确认，即可双向同步消息。',
    credential: 'Bot 凭据名称', credentialHelp: '在下方以此名称保存 Bot Token，也可使用已有的同名环境变量。',
    storedInKeychain: '已存入钥匙串', saveToKeychain: '把 Token 存入钥匙串', tokenValue: 'Token（加密保存，不再显示）', saveToken: '保存', credentialSetupLink: '如何获取凭据？',
    setupHelp: '创建应用 → Bot → 重置 Token。启用 Message Content Intent，邀请 Bot 时授予查看频道、发送消息和读取消息历史权限。',
    permissionsHelp: '自动创建频道需要「管理频道」权限。紧凑模式还需要「创建公共帖子」和「在帖子中发送消息」权限；重新打开已锁定并归档的 thread 需要「管理帖子」权限。「嵌入链接」用于显示彩色信息卡；缺少时使用带类型标题的文本。',
    server: '服务器', chooseServer: '选择服务器', loadServers: '加载服务器',
    mode: '连接模式', channel: 'Channel 模式', compact: '紧凑模式',
    channelHelp: '每个对话使用以对话标题命名的频道。已有频道会复用，已删除的频道会重新创建。',
    compactHelp: '每个对话使用共用频道中的一个 thread。未指定频道时，按项目名查找或创建频道。',
    sharedChannel: '共用频道', projectChannel: '按项目名查找或创建频道', loadChannels: '加载频道',
    history: '包含最近 10 条消息', historyHelp: '在 Discord 确认后，上传最近 10 条聊天消息及其工具调用，再持续同步新消息；关闭后只上传新消息。',
    save: '保存 Discord 设置', saved: 'Discord 设置已保存。', loading: '正在加载 Discord 设置…',
  },
  de: {
    help: 'Wähle das Ziel für Unterhaltungen. Verbinde Discord in einer Unterhaltung und bestätige dort die Synchronisierung in beide Richtungen.',
    credential: 'Bot-Zugangsdaten', credentialHelp: 'Speichere den Bot-Token unten unter diesem Namen. Eine vorhandene Umgebungsvariable mit diesem Namen kann den Token ebenfalls bereitstellen.',
    storedInKeychain: 'Im Schlüsselbund gespeichert', saveToKeychain: 'Token im Schlüsselbund speichern', tokenValue: 'Token (verschlüsselt, wird nicht erneut angezeigt)', saveToken: 'Speichern', credentialSetupLink: 'Wo bekomme ich diese Zugangsdaten?',
    setupHelp: 'Anwendung erstellen → Bot → Token zurücksetzen. Message Content Intent aktivieren und den Bot mit View Channels, Send Messages und Read Message History einladen.',
    permissionsHelp: 'Automatische Kanalerstellung erfordert Manage Channels. Der kompakte Modus benötigt außerdem Create Public Threads und Send Messages in Threads. Zum erneuten Öffnen gesperrter, archivierter Threads ist Manage Threads erforderlich. Embed Links ermöglicht farbige Karten; andernfalls wird beschrifteter Text verwendet.',
    server: 'Server', chooseServer: 'Server auswählen', loadServers: 'Server laden',
    mode: 'Verbindungsmodus', channel: 'Kanalmodus', compact: 'Kompakter Modus',
    channelHelp: 'Jede Unterhaltung erhält einen Kanal mit ihrem Titel. Vorhandene Kanäle werden wiederverwendet; gelöschte werden neu erstellt.',
    compactHelp: 'Jede Unterhaltung erhält einen Thread in einem gemeinsamen Kanal. Ohne Auswahl wird ein Kanal mit dem Projektnamen gesucht oder erstellt.',
    sharedChannel: 'Gemeinsamer Kanal', projectChannel: 'Kanal mit dem Projektnamen suchen oder erstellen', loadChannels: 'Kanäle laden',
    history: 'Die letzten 10 Nachrichten einschließen', historyHelp: 'Nach der Bestätigung in Discord werden die letzten 10 Chat-Nachrichten samt Werkzeugaufrufen und danach neue Nachrichten hochgeladen. Andernfalls nur neue Nachrichten.',
    save: 'Discord-Einstellungen speichern', saved: 'Discord-Einstellungen gespeichert.', loading: 'Discord-Einstellungen werden geladen…',
  },
};

/** Server and channel layout defaults; conversation bindings are created by the composer button. */
export function DiscordSettingsPanel({ api, openExternal }: { api: BridgeApi; openExternal?: (url: string) => void }) {
  const { locale } = useI18n(), c = copy[locale];
  const [settings, setSettings] = useState<DiscordSettings>({ credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '', mode: 'channel', includeHistory: true });
  const [guilds, setGuilds] = useState<DiscordGuild[]>([]);
  const [channels, setChannels] = useState<DiscordChannel[]>([]);
  const [busy, setBusy] = useState<'loading' | 'servers' | 'channels' | 'saving' | null>('loading');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const alive = useRef(true);
  const version = useRef(0);
  const edited = useRef(new Set<keyof DiscordSettings>());
  const { withConsent, dialog } = useKeychainConsent();
  useEffect(() => {
    alive.current = true;
    const request = ++version.current;
    const apply = (value: DiscordSettings) => {
      // Keep unsaved field edits while accepting changes made from another window.
      setSettings(previous => ({ ...value, ...Object.fromEntries([...edited.current].map(key => [key, previous[key]])) }));
    };
    const unsubscribe = window.desktop.onAgentEvent(event => {
      if (event.type !== 'settings-changed' || !event.discord) return;
      ++version.current; apply(event.discord); setSaved(false); setGuilds([]); setChannels([]);
    });
    void api.discordSettings().then(value => { if (alive.current && request === version.current) apply(value); })
      .catch(cause => { if (alive.current) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (alive.current) setBusy(null); });
    return () => { alive.current = false; ++version.current; unsubscribe(); };
  }, [api]);

  function update(patch: Partial<DiscordSettings>) {
    for (const key of Object.keys(patch) as (keyof DiscordSettings)[]) edited.current.add(key);
    setSettings(value => ({ ...value, ...patch })); setSaved(false); setError('');
  }
  async function run(kind: 'servers' | 'channels' | 'saving', action: () => Promise<void>) {
    if (busy) return;
    setBusy(kind); setError(''); setSaved(false);
    try { await (kind === 'saving' ? trackSettingsWrite(action()) : action()); }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (alive.current) setBusy(null); }
  }
  async function loadServers() {
    const credentialEnv = settings.credentialEnv.trim();
    const values = await withConsent(() => api.discordGuilds(credentialEnv), credentialEnv);
    if (alive.current && values) setGuilds(values);
  }
  async function loadChannels() {
    const credentialEnv = settings.credentialEnv.trim();
    const result = await withConsent(() => api.discordChannels(credentialEnv, settings.guildId), credentialEnv);
    if (alive.current && result) setChannels(result.channels);
  }
  async function save() {
    const changed = Object.fromEntries([...edited.current].map(key => [key, settings[key]]));
    const latest = await api.discordSettings();
    const combined = { ...latest, ...changed };
    const next = await api.saveDiscordSettings({ ...combined, credentialEnv: combined.credentialEnv.trim(), ...(combined.mode === 'channel' ? { channelId: undefined } : {}) });
    if (alive.current) { edited.current.clear(); setSettings(next); setSaved(true); }
  }
  const credentialValid = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(settings.credentialEnv.trim());
  return <section className="discord-settings" data-part="discord-settings">
    <p className="subtle">{c.help}</p>
    {busy === 'loading' && <p role="status">{c.loading}</p>}
    <form onSubmit={event => { event.preventDefault(); void run('saving', save); }}>
      <label className="field-label" htmlFor="discord-credential">{c.credential}</label>
      <input id="discord-credential" className="form-input" value={settings.credentialEnv} disabled={!!busy} spellCheck={false} autoComplete="off" onChange={event => { update({ credentialEnv: event.target.value, guildId: '', channelId: undefined }); setGuilds([]); setChannels([]); }} />
      <p className="subtle">{c.credentialHelp}</p>
      <KeychainToken name={settings.credentialEnv.trim()} labels={c} disabled={!!busy} />
      <p className="subtle discord-setup-help">{c.setupHelp} {openExternal && <button type="button" className="text-button" onClick={() => openExternal(BRIDGE_SETUP.discord.url)}><ExternalLink size={11} aria-hidden="true" />{c.credentialSetupLink}</button>}</p>
      <p className="subtle">{c.permissionsHelp}</p>

      <label className="field-label" htmlFor="discord-server">{c.server}</label>
      <div className="discord-settings-row">
        <select id="discord-server" className="form-input" value={settings.guildId} disabled={!!busy} onChange={event => { update({ guildId: event.target.value, channelId: undefined }); setChannels([]); }}>
          <option value="">{c.chooseServer}</option>
          {settings.guildId && !guilds.some(guild => guild.id === settings.guildId) && <option value={settings.guildId}>{settings.guildId}</option>}
          {guilds.map(guild => <option key={guild.id} value={guild.id}>{guild.name}</option>)}
        </select>
        <button type="button" className="button compact" disabled={!!busy || !credentialValid} onClick={() => void run('servers', loadServers)}>{busy === 'servers' && <LoaderCircle size={12} className="spin" />}{c.loadServers}</button>
      </div>

      <label className="field-label" htmlFor="discord-mode">{c.mode}</label>
      <select id="discord-mode" className="form-input" value={settings.mode} disabled={!!busy} onChange={event => update({ mode: event.target.value as DiscordSettings['mode'] })}>
        <option value="channel">{c.channel}</option><option value="compact">{c.compact}</option>
      </select>
      <p className="subtle">{settings.mode === 'channel' ? c.channelHelp : c.compactHelp}</p>
      {settings.mode === 'compact' && <>
        <label className="field-label" htmlFor="discord-shared-channel">{c.sharedChannel}</label>
        <div className="discord-settings-row">
          <select id="discord-shared-channel" className="form-input" value={settings.channelId ?? ''} disabled={!!busy} onChange={event => update({ channelId: event.target.value || undefined })}>
            <option value="">{c.projectChannel}</option>
            {settings.channelId && !channels.some(channel => channel.id === settings.channelId) && <option value={settings.channelId}>#{settings.channelId}</option>}
            {channels.map(channel => <option key={channel.id} value={channel.id}>#{channel.name}</option>)}
          </select>
          <button type="button" className="button compact" disabled={!!busy || !credentialValid || !settings.guildId} onClick={() => void run('channels', loadChannels)}>{busy === 'channels' && <LoaderCircle size={12} className="spin" />}{c.loadChannels}</button>
        </div>
      </>}
      <label className="checkbox-label discord-history-option"><input type="checkbox" checked={settings.includeHistory !== false} disabled={!!busy} onChange={event => update({ includeHistory: event.target.checked })} />{c.history}</label>
      <p className="subtle">{c.historyHelp}</p>
      <div className="discord-settings-actions"><button type="submit" className="button primary" disabled={!!busy || !credentialValid || !settings.guildId}>{busy === 'saving' && <LoaderCircle size={12} className="spin" />}{c.save}</button>{saved && <span role="status">{c.saved}</span>}</div>
    </form>
    {error && <p className="approval-error" role="alert">{error}</p>}
    {dialog}
  </section>;
}

import { useEffect, useState } from 'react';
import { KeyRound, Trash2 } from 'lucide-react';
import type { SecretInfo } from '../shared/types';
import { useI18n } from './i18n';
import './SecretsSettings.css';

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Stores passwords and tokens without ever showing them again; the list only knows names. */
export function SecretsSettings() {
  const { t, formatDate } = useI18n();
  const [secrets, setSecrets] = useState<SecretInfo[]>([]);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    void window.desktop.secrets.list().then(list => { if (alive) setSecrets(list); }, cause => { if (alive) setError(String(cause)); });
    const unsubscribe = window.desktop.onAgentEvent(event => { if (event.type === 'settings-changed' && event.secrets) setSecrets(event.secrets); });
    return () => { alive = false; unsubscribe(); };
  }, []);
  const replacing = secrets.some(item => item.name === name.trim());
  async function save() {
    const key = name.trim();
    if (!NAME.test(key) || !value || saving) return;
    setSaving(true); setError('');
    try {
      await window.desktop.secrets.set(key, value);
      setSecrets(await window.desktop.secrets.list());
      setName(''); setValue('');
    } catch (cause) { setError(String(cause)); }
    finally { setSaving(false); }
  }
  async function remove(key: string) {
    setError('');
    try { await window.desktop.secrets.remove(key); setSecrets(await window.desktop.secrets.list()); }
    catch (cause) { setError(String(cause)); }
  }
  return <section className="secrets-settings" data-part="secrets-settings">
    <h3 className="field-label">{t('ui.secrets.title')}</h3>
    <p className="subtle">{t('ui.secrets.help')}</p>
    <form className="secrets-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <input className="form-input" aria-label={t('ui.secrets.name')} placeholder="DISCORD_BOT_TOKEN" value={name} spellCheck={false} autoComplete="off" onChange={event => setName(event.target.value)} />
      <input className="form-input" type="password" aria-label={t('ui.secrets.value')} placeholder={t('ui.secrets.value')} value={value} autoComplete="new-password" onChange={event => setValue(event.target.value)} />
      <button type="submit" className="button" disabled={saving || !NAME.test(name.trim()) || !value}>{t(replacing ? 'ui.secrets.replace' : 'ui.secrets.save')}</button>
    </form>
    {name.trim() && !NAME.test(name.trim()) && <p className="form-note">{t('ui.secrets.invalidName')}</p>}
    {error && <p className="approval-error" role="alert">{error}</p>}
    {secrets.length ? <ul className="secrets-list">{secrets.map(item => <li key={item.name}>
      <KeyRound size={13} /><code>{item.name}</code><span className="secrets-keychain-badge">{t('ui.secrets.keychain')}</span><small>{t('ui.secrets.updated', { date: formatDate(item.updatedAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) })}</small>
      <button type="button" className="icon-button" aria-label={t('ui.secrets.remove', { name: item.name })} title={t('ui.secrets.remove', { name: item.name })} onClick={() => void remove(item.name)}><Trash2 size={13} /></button>
    </li>)}</ul> : <p className="subtle">{t('ui.secrets.empty')}</p>}
  </section>;
}

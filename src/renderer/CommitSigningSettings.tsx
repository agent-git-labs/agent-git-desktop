import { FolderOpen, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { CommitSigningSettings as SigningSettings, DesktopApi } from '../shared/types';
import { isCommitSigningConfigured } from '../shared/commit-signing';
import { useI18n } from './i18n';
import { HelpIconButton } from './HelpIconButton';

export function CommitSigningSettings({ api, workspacePath, onAskAgent, askingAgent = false }: { api: DesktopApi; workspacePath: string; onAskAgent?: () => void; askingAgent?: boolean }) {
  const { t } = useI18n();
  const [settings, setSettings] = useState<SigningSettings | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const revision = useRef(0);
  const saveRequest = useRef(0);
  useEffect(() => {
    let active = true;
    saveRequest.current++;
    const current = ++revision.current;
    setSettings(null); setError(''); setSaved(false); setSaving(false);
    void api.getCommitSigning(workspacePath).then(value => { if (active && revision.current === current) setSettings({ ...value, enabled: value.enabled && isCommitSigningConfigured(value) }); }).catch(cause => { if (active && revision.current === current) setError(String(cause)); });
    return () => { active = false; saveRequest.current++; revision.current++; };
  }, [api, workspacePath]);
  function change(patch: Partial<SigningSettings>) { revision.current++; setSettings(value => { if (!value) return value; const next = { ...value, ...patch }; return { ...next, enabled: next.enabled && isCommitSigningConfigured(next) }; }); setSaved(false); }
  async function choosePath(kind: 'key' | 'program') {
    try {
      const path = await api.chooseCommitSigningPath(kind);
      if (path) change({ [kind]: path });
    } catch (cause) { setError(String(cause)); }
  }
  async function save() {
    if (!settings) return;
    const current = revision.current;
    const request = ++saveRequest.current;
    setSaving(true); setError(''); setSaved(false);
    try {
      const result = await api.setCommitSigning(settings, workspacePath);
      if (request === saveRequest.current && current === revision.current) { setSettings(result); setSaved(true); }
    } catch (cause) { if (request === saveRequest.current && current === revision.current) setError(String(cause)); }
    finally { if (request === saveRequest.current && current === revision.current) setSaving(false); }
  }
  return <section className="signing-settings" data-part="commit-signing-settings">
    <div className="signing-heading"><h3 className="field-label">{t('ui.signing.title')}</h3>{onAskAgent && <HelpIconButton part="signing-assistant" label={t('ui.signing.askAgent')} help={t('ui.signing.askAgentHelp')} disabled={askingAgent} onClick={onAskAgent}><Sparkles size={13} /></HelpIconButton>}</div>
    <p className="subtle">{t('ui.signing.scope')}</p>
    {error && <p role="alert">{error}</p>}
    {settings && <fieldset disabled={saving}>
      <label className="signing-toggle" title={!isCommitSigningConfigured(settings) ? t('ui.signing.keyRequired') : undefined}><input type="checkbox" checked={settings.enabled} disabled={!isCommitSigningConfigured(settings)} onChange={event => change({ enabled: event.target.checked })} />{t('ui.signing.enabled')}</label>
      <label className="field-label" htmlFor="signing-format">{t('ui.signing.format')}</label>
      <select id="signing-format" className="form-input" value={settings.format} onChange={event => change({ format: event.target.value, program: '' })}>
        <option value="openpgp">GPG (OpenPGP)</option><option value="ssh">SSH</option>
        {!['openpgp', 'ssh'].includes(settings.format) && <option value={settings.format}>{settings.format}</option>}
      </select>
      <label className="field-label" htmlFor="signing-key">{t('ui.signing.key')}</label>
      <div className="signing-path-field"><input id="signing-key" className="form-input" value={settings.key} onChange={event => change({ key: event.target.value })} />{settings.format === 'ssh' && <button type="button" className="button compact" onClick={() => void choosePath('key')}><FolderOpen size={13} />{t('ui.signing.chooseKey')}</button>}</div>
      <p className="subtle">{t(settings.format === 'ssh' ? 'ui.signing.sshHelp' : 'ui.signing.gpgHelp')}</p>
      <label className="field-label" htmlFor="signing-program">{t('ui.signing.program')}</label>
      <div className="signing-path-field"><input id="signing-program" className="form-input" value={settings.program} placeholder={settings.format === 'ssh' ? 'ssh-keygen' : 'gpg'} onChange={event => change({ program: event.target.value })} /><button type="button" className="button compact" onClick={() => void choosePath('program')}><FolderOpen size={13} />{t('ui.signing.chooseProgram')}</button></div>
      <p className="subtle">{t('ui.signing.programHelp')}</p>
      <div className="signing-actions"><button type="button" className="button" disabled={!['openpgp', 'ssh'].includes(settings.format)} onClick={() => void save()}>{t(saving ? 'ui.signing.saving' : 'ui.signing.save')}</button>{saved && <span className="subtle" role="status">{t('ui.signing.saved')}</span>}</div>
    </fieldset>}
  </section>;
}

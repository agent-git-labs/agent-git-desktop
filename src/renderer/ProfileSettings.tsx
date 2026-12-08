import { useState } from 'react';
import { Copy, FolderOpen, Search } from 'lucide-react';
import type { DesktopApi, ProfileInfo, ProfileSummary } from '../shared/types';
import { useI18n } from './i18n';

export function ProfileSettings({ api, profile }: { api: DesktopApi; profile: ProfileInfo }) {
  const { t } = useI18n();
  const [candidate, setCandidate] = useState<ProfileSummary | null>(null);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [copied, setCopied] = useState(false);
  async function action(work: () => Promise<void>) {
    setError('');
    try { await work(); }
    catch (cause) { setError(String(cause)); }
  }
  async function choose() {
    setWorking(true); setError(''); setCandidate(null); setCopied(false);
    try { setCandidate(await api.chooseProfile()); }
    catch (cause) { setError(String(cause)); }
    finally { setWorking(false); }
  }
  async function copy(command?: string) {
    if (!command) return;
    await action(async () => { await api.copyText(command); setCopied(true); });
  }
  return <section className="profile-settings" data-part="profile-settings">
    <h3 className="field-label">{t('ui.profile.title')}</h3>
    <p className="subtle">{t(profile.explicit ? 'ui.profile.explicit' : 'ui.profile.default')}</p>
    <code className="profile-path">{profile.path}</code>
    <div className="profile-actions"><button type="button" className="button" onClick={() => void action(() => api.openProfile(profile.path))}><FolderOpen size={14} />{t('ui.profile.open')}</button>{profile.launchCommand && <button type="button" className="button" onClick={() => void copy(profile.launchCommand)}><Copy size={14} />{t(copied ? 'ui.profile.copied' : 'ui.profile.copy')}</button>}</div>
    <p className="form-note">{t(profile.launchCommand ? 'ui.profile.recoveryHelp' : 'ui.profile.launchUnsupported')}</p>
    <div className="profile-discovery"><button type="button" className="button" disabled={working} onClick={() => void choose()}><Search size={14} />{t(working ? 'ui.profile.inspecting' : 'ui.profile.choose')}</button>{candidate && <div className="profile-summary"><code>{candidate.path}</code>{candidate.registry === 'found' ? <><span>{t('ui.profile.summary', { repositories: candidate.repositories, conversations: candidate.conversations })}</span>{candidate.launchCommand && <button type="button" className="button compact" onClick={() => void copy(candidate.launchCommand)}><Copy size={13} />{t('ui.profile.copyRecovery')}</button>}</> : <span>{t('ui.profile.registryMissing')}</span>}<button type="button" className="button compact" onClick={() => void action(() => api.openProfile(candidate.path))}><FolderOpen size={13} />{t('ui.profile.open')}</button></div>}</div>
    {error && <p className="profile-error" role="alert">{error}</p>}
  </section>;
}

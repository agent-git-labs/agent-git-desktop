import { useEffect, useRef, useState } from 'react';
import { KeyRound, LoaderCircle } from 'lucide-react';
import { useI18n } from './i18n';

interface CredentialLabels {
  storedInKeychain: string;
  saveToKeychain: string;
  tokenValue: string;
  saveToken: string;
}

interface Props {
  name: string;
  labels: CredentialLabels;
  disabled: boolean;
}

const errors = {
  en: { read: 'Could not check the saved credential. Reopen this panel to try again.', save: 'Could not save the credential. Enter it again and retry.' },
  'zh-CN': { read: '无法检查已保存的凭据，请重新打开此面板重试。', save: '无法保存凭据，请重新输入后重试。' },
  de: { read: 'Die gespeicherten Zugangsdaten konnten nicht geprüft werden. Öffne dieses Fenster erneut.', save: 'Die Zugangsdaten konnten nicht gespeichert werden. Gib sie erneut ein und versuche es noch einmal.' },
};

/** A new credential name gets fresh local state, including any unsaved token. */
export function KeychainToken(props: Props) {
  return <CredentialEditor key={props.name} {...props} />;
}

/** Reads credential names only; saved token values are never returned to the renderer. */
function CredentialEditor({ name, labels, disabled }: Props) {
  const { locale } = useI18n();
  const [stored, setStored] = useState<boolean | null>(null);
  const [value, setValue] = useState('');
  const [error, setError] = useState<'read' | 'save' | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const alive = useRef(true);
  const valid = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name);
  const secrets = window.desktop.secrets;

  useEffect(() => {
    alive.current = true;
    let current = true;
    if (valid && secrets) {
      void secrets.list().then(list => {
        if (current) setStored(list.some(item => item.name === name));
      }, () => { if (current) setError('read'); });
    }
    return () => { current = false; alive.current = false; };
  }, [name, valid, secrets]);

  async function save() {
    if (!value || disabled || savingRef.current || !secrets) return;
    savingRef.current = true;
    setSaving(true); setError(null);
    const token = value;
    setValue('');
    try {
      await secrets.set(name, token);
      if (alive.current) setStored(true);
    } catch {
      // Provider errors can contain request details, so never display them beside a token field.
      if (alive.current) setError('save');
    } finally {
      savingRef.current = false;
      if (alive.current) setSaving(false);
    }
  }

  if (!valid || !secrets) return null;
  if (stored === null) return error ? <p className="approval-error" role="alert">{errors[locale][error]}</p> : null;
  if (stored) return <p className="bridge-field-wide bridge-help bridge-keychain-stored" data-part="keychain-stored"><KeyRound size={11} aria-hidden="true" />{labels.storedInKeychain}</p>;
  return <div className="bridge-field-wide bridge-keychain-save" data-part="keychain-save" aria-busy={saving}>
    <span className="bridge-help">{labels.saveToKeychain}</span>
    <input type="password" aria-label={labels.tokenValue} placeholder={labels.tokenValue} autoComplete="new-password" spellCheck={false} value={value} disabled={disabled || saving} onChange={event => setValue(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void save(); } }} />
    <button type="button" className="button compact" disabled={disabled || saving || !value} onClick={() => void save()}>{saving && <LoaderCircle size={12} className="spin" aria-hidden="true" />}{labels.saveToken}</button>
    {error && <small className="approval-error" role="alert">{errors[locale][error]}</small>}
  </div>;
}

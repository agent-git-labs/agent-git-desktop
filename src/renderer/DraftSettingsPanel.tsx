import { useEffect, useRef, useState } from 'react';
import { DEFAULT_DRAFT_SETTINGS, isDraftPrompt, MAX_DRAFT_PROMPT, type DraftSettings } from '../shared/draft-settings';
import { useI18n } from './i18n';
import { trackSettingsWrite } from './pendingSettings';
import './DraftSettingsPanel.css';

const copy = {
  en: {
    title: 'Commit and PR writing prompts',
    help: 'Set the language and style for commit messages and PR titles and descriptions. These prompts apply to both Codex and Claude Code, independently of the interface language. Changes are saved when you leave a field and apply to the next draft.',
    commitPrompt: 'Commit message prompt', prPrompt: 'PR title and description prompt', reset: 'Restore default',
    loading: 'Loading writing prompts…', saving: 'Saving…', saved: 'Saved', retry: 'Retry',
    invalid: 'Enter a prompt of at most 12,000 characters without null bytes.',
  },
  'zh-CN': {
    title: 'Commit 与 PR 生成提示词',
    help: '设置 commit message、PR 标题和描述的语言与写作风格。Codex 和 Claude Code 共用，不受界面语言影响。离开输入框时自动保存，对下一次生成生效。',
    commitPrompt: 'Commit message 提示词', prPrompt: 'PR 标题与描述提示词', reset: '恢复默认',
    loading: '正在读取提示词…', saving: '正在保存…', saved: '已保存', retry: '重试',
    invalid: '请输入不超过 12,000 个字符的提示词，且不包含空字符。',
  },
  de: {
    title: 'Schreibanweisungen für Commits und PRs',
    help: 'Lege Sprache und Stil für Commit-Nachrichten sowie PR-Titel und -Beschreibungen fest. Die Anweisungen gelten für Codex und Claude Code, unabhängig von der Oberflächensprache. Änderungen werden beim Verlassen des Feldes gespeichert und gelten für den nächsten Entwurf.',
    commitPrompt: 'Anweisung für Commit-Nachrichten', prPrompt: 'Anweisung für PR-Titel und -Beschreibungen', reset: 'Standard wiederherstellen',
    loading: 'Schreibanweisungen werden geladen…', saving: 'Wird gespeichert…', saved: 'Gespeichert', retry: 'Erneut versuchen',
    invalid: 'Gib eine Anweisung mit höchstens 12.000 Zeichen ohne Nullzeichen ein.',
  },
};
type Field = keyof DraftSettings;
const fields: Field[] = ['commitPrompt', 'prPrompt'];

export function DraftSettingsPanel() {
  const { locale } = useI18n(), labels = copy[locale];
  const [settings, setSettings] = useState<DraftSettings>();
  const [saving, setSaving] = useState<Partial<Record<Field, boolean>>>({});
  const [errors, setErrors] = useState<Partial<Record<Field | 'load', string>>>({});
  const [reload, setReload] = useState(0);
  const draft = useRef<DraftSettings | undefined>(undefined);
  const confirmed = useRef<DraftSettings | undefined>(undefined);
  const version = useRef(0);
  const dirty = useRef(new Set<Field>());
  const pending = useRef(new Set<Field>());
  const alive = useRef(false);
  const apply = (next: DraftSettings) => {
    confirmed.current = next;
    const merged = { ...next };
    for (const key of fields) if (draft.current && dirty.current.has(key)) merged[key] = draft.current[key];
    draft.current = merged; setSettings(merged); setErrors(value => ({ ...value, load: undefined }));
  };
  useEffect(() => {
    alive.current = true;
    let current = true;
    const atVersion = version.current;
    const unsubscribe = window.desktop.onAgentEvent(event => {
      if (event.type === 'settings-changed' && event.drafts) { ++version.current; apply(event.drafts); }
    });
    void window.desktop.getDraftSettings().then(next => { if (current && atVersion === version.current) apply(next); }).catch(cause => {
      if (current && atVersion === version.current) setErrors(value => ({ ...value, load: String(cause) }));
    });
    return () => { current = false; alive.current = false; unsubscribe(); };
  }, [reload]);
  const edit = (key: Field, value: string) => {
    if (!draft.current) return;
    dirty.current.add(key);
    draft.current = { ...draft.current, [key]: value }; setSettings(draft.current);
    setErrors(previous => ({ ...previous, [key]: undefined }));
  };
  const save = async (key: Field) => {
    if (!draft.current || !dirty.current.has(key) || pending.current.has(key)) return;
    const value = draft.current[key];
    if (!isDraftPrompt(value)) { setErrors(previous => ({ ...previous, [key]: labels.invalid })); return; }
    pending.current.add(key); setSaving(previous => ({ ...previous, [key]: true }));
    const atVersion = version.current;
    try {
      const next = await trackSettingsWrite(window.desktop.setDraftSettings({ [key]: value }));
      if (alive.current && draft.current?.[key] === value) {
        dirty.current.delete(key); setErrors(previous => ({ ...previous, [key]: undefined }));
        apply(atVersion === version.current ? next : confirmed.current ?? next);
      }
    } catch (cause) {
      if (alive.current) setErrors(previous => ({ ...previous, [key]: String(cause) }));
    } finally {
      pending.current.delete(key);
      if (alive.current) setSaving(previous => ({ ...previous, [key]: false }));
    }
  };
  return <section className="draft-settings" data-part="draft-settings" aria-labelledby="draft-settings-title">
    <h3 id="draft-settings-title">{labels.title}</h3>
    <p className="subtle">{labels.help}</p>
    {!settings && !errors.load && <p role="status">{labels.loading}</p>}
    {errors.load && <p role="alert">{errors.load} <button className="text-button" onClick={() => setReload(value => value + 1)}>{labels.retry}</button></p>}
    {settings && fields.map(key => <div key={key}>
      <div className="draft-settings-heading">
        <label className="field-label" htmlFor={`draft-${key}`}>{labels[key]}</label>
        <button className="text-button" disabled={saving[key]} onMouseDown={event => event.preventDefault()} onClick={() => { edit(key, DEFAULT_DRAFT_SETTINGS[key]); void save(key); }}>{labels.reset}</button>
      </div>
      <textarea id={`draft-${key}`} className="form-textarea" rows={4} maxLength={MAX_DRAFT_PROMPT} value={settings[key]} disabled={saving[key]} aria-invalid={!!errors[key]} aria-describedby={`draft-${key}-status`} onChange={event => edit(key, event.target.value)} onBlur={() => void save(key)} />
      <p id={`draft-${key}-status`} className="subtle" role={errors[key] ? 'alert' : 'status'}>{errors[key] || (saving[key] ? labels.saving : dirty.current.has(key) ? '' : labels.saved)}{errors[key] && <button className="text-button" onClick={() => void save(key)}>{labels.retry}</button>}</p>
    </div>)}
  </section>;
}

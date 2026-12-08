import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DEFAULT_DRAFT_SETTINGS, isDraftPrompt, MAX_DRAFT_PROMPT, type DraftSettings, type DraftSettingsState } from '../shared/draft-settings';
import { useI18n } from './i18n';
import { trackSettingsWrite } from './pendingSettings';
import './DraftSettingsPanel.css';

const copy = {
  en: {
    help: 'Set the language and style for explanations, commit messages, PR drafts, and branch names. Codex and Claude Code share these prompts. Changes are saved when you leave a field and apply to the next request.',
    resetHelp: 'Restore the Global prompt to its built-in default.', inheritHelp: 'Remove the Project prompt override and follow Global.',
    scopeHelp: 'Scope applies to prompts. Model tiers and automatic execution are global settings for the selected agent.',
    global: 'Global', project: 'Project', scope: 'Prompt scope', globalHelp: 'Global prompts apply to every project unless a project overrides them.', projectHelp: 'Project prompts override Global for this project only. Fields without an override follow Global automatically.',
    inherited: 'Following Global', overridden: 'Project override',
    loading: 'Loading writing prompts…', saving: 'Saving…', saved: 'Saved', retry: 'Retry',
    invalid: 'Enter a prompt of at most 12,000 characters without null bytes.',
  },
  'zh-CN': {
    help: '设置解释、提交信息、PR 草稿和分支名称的语言与风格。Codex 和 Claude Code 共用。离开输入框时自动保存，对下一次生成生效。',
    resetHelp: 'Global 提示词恢复为内置默认值。', inheritHelp: '取消 Project 提示词覆盖，重新跟随 Global。',
    scopeHelp: '范围仅用于提示词；模型档位和自动执行开关按 Agent 全局保存。',
    global: 'Global', project: 'Project', scope: '提示词范围', globalHelp: 'Global 提示词适用于所有项目；项目可单独覆盖。', projectHelp: 'Project 提示词仅覆盖当前项目。未覆盖的字段会自动跟随 Global。',
    inherited: '跟随 Global', overridden: '项目覆盖',
    loading: '正在读取提示词…', saving: '正在保存…', saved: '已保存', retry: '重试',
    invalid: '请输入不超过 12,000 个字符的提示词，且不包含空字符。',
  },
  de: {
    help: 'Lege Sprache und Stil für Erklärungen, Commit-Nachrichten, PR-Entwürfe und Branch-Namen fest. Codex und Claude Code verwenden dieselben Anweisungen. Änderungen werden beim Verlassen des Feldes gespeichert und gelten für die nächste Anfrage.',
    resetHelp: 'Die globale Anweisung auf den integrierten Standard zurücksetzen.', inheritHelp: 'Die Projektanweisung entfernen und wieder Global folgen.',
    scopeHelp: 'Der Geltungsbereich betrifft Anweisungen. Modellstufen und automatische Ausführung gelten global für den gewählten Agent.',
    global: 'Global', project: 'Projekt', scope: 'Geltungsbereich', globalHelp: 'Globale Anweisungen gelten für alle Projekte, sofern ein Projekt sie nicht überschreibt.', projectHelp: 'Projektanweisungen überschreiben die globalen Werte nur für dieses Projekt. Nicht überschriebene Felder folgen automatisch den globalen Werten.',
    inherited: 'Folgt Global', overridden: 'Projektwert',
    loading: 'Schreibanweisungen werden geladen…', saving: 'Wird gespeichert…', saved: 'Gespeichert', retry: 'Erneut versuchen',
    invalid: 'Gib eine Anweisung mit höchstens 12.000 Zeichen ohne Nullzeichen ein.',
  },
};
type Field = keyof DraftSettings;
type Scope = 'global' | 'project';
const fields = Object.keys(DEFAULT_DRAFT_SETTINGS) as Field[];
export interface PromptControls { reset: () => Promise<boolean>; resetHelp: string; saving: boolean; editor: ReactNode }
type RenderPromptFields = (renderPrompt: (field: Field) => PromptControls | null) => ReactNode;

export function DraftSettingsPanel({ repositoryPath, children }: { repositoryPath?: string; children: RenderPromptFields }) {
  return <DraftPromptFields key={repositoryPath ?? ''} repositoryPath={repositoryPath}>{children}</DraftPromptFields>;
}

function DraftPromptFields({ repositoryPath, children }: { repositoryPath?: string; children: RenderPromptFields }) {
  const { locale } = useI18n(), labels = copy[locale];
  const [scopes, setScopes] = useState<Partial<Record<Field, Scope>>>({});
  const global = useDraftScopeFields('global', repositoryPath), project = useDraftScopeFields('project', repositoryPath);
  return <section className="draft-settings" data-part="draft-settings" aria-label={labels.scope}>
    {global.status}
    {Object.values(scopes).includes('project') && project.status}
    {children(key => {
      const scope = repositoryPath ? scopes[key] ?? 'global' : 'global';
      const controls = (scope === 'global' ? global : project).renderPrompt(key);
      return { reset: controls?.reset ?? (() => Promise.resolve(false)), resetHelp: scope === 'global' ? labels.resetHelp : labels.inheritHelp, saving: !controls || controls.saving, editor: <div className="draft-settings-field" data-prompt-scope={scope}>
        <div className="draft-settings-editor">
          <div className="draft-settings-editor-toolbar">
            <div className="segmented small draft-settings-scope" role="group" aria-label={labels.scope}>
              {(['global', 'project'] as const).map(value => <button key={value} type="button" className={scope === value ? 'chosen' : ''} aria-pressed={scope === value} disabled={value === 'project' && !repositoryPath} title={value === 'global' ? labels.globalHelp : labels.projectHelp} onMouseDown={event => event.preventDefault()} onClick={() => {
                if (scope === value) return;
                void controls?.save(); setScopes(previous => ({ ...previous, [key]: value }));
              }}>{labels[value]}</button>)}
            </div>
          </div>
          {controls?.editor}
        </div>
        {controls?.status}
      </div> };
    })}
    <p className="subtle draft-settings-help">{labels.help} {labels.scopeHelp}</p>
  </section>;
}

function useDraftScopeFields(scope: Scope, repositoryPath?: string) {
  const { locale } = useI18n(), labels = copy[locale];
  const [settings, setSettings] = useState<DraftSettings>();
  const [overrides, setOverrides] = useState<Partial<DraftSettings>>({});
  const [saving, setSaving] = useState<Partial<Record<Field, boolean>>>({});
  const [errors, setErrors] = useState<Partial<Record<Field | 'load', string>>>({});
  const [reload, setReload] = useState(0);
  const draft = useRef<DraftSettings | undefined>(undefined);
  const confirmed = useRef<DraftSettingsState | undefined>(undefined);
  const version = useRef(0);
  const latestGlobal = useRef<DraftSettings | undefined>(undefined);
  const latestProject = useRef<Partial<DraftSettings> | undefined>(undefined);
  const dirty = useRef(new Set<Field>());
  const pending = useRef(new Set<Field>());
  const failedInheritance = useRef(new Set<Field>());
  const alive = useRef(false);
  const apply = (next: DraftSettingsState) => {
    confirmed.current = next;
    const merged = { ...(scope === 'global' ? next.global : next.effective) };
    for (const key of fields) if (draft.current && dirty.current.has(key)) merged[key] = draft.current[key];
    draft.current = merged; setSettings(merged); setOverrides(next.project); setErrors(value => ({ ...value, load: undefined }));
  };
  useEffect(() => {
    alive.current = true;
    let current = true;
    const atVersion = version.current;
    const unsubscribe = window.desktop.onAgentEvent(event => {
      if (event.type !== 'settings-changed' || (!event.drafts && (!event.projectDrafts || event.projectDrafts.repositoryPath !== repositoryPath))) return;
      ++version.current;
      if (event.drafts) latestGlobal.current = event.drafts;
      if (event.projectDrafts?.repositoryPath === repositoryPath) latestProject.current = event.projectDrafts?.overrides;
      const previous = confirmed.current;
      if (!previous) return;
      const global = event.drafts ?? previous.global;
      const project = event.projectDrafts && event.projectDrafts.repositoryPath === repositoryPath ? event.projectDrafts.overrides : previous.project;
      apply({ ...previous, global, project, effective: { ...global, ...project } });
    });
    const read = window.desktop.getDraftSettingsState
      ? window.desktop.getDraftSettingsState(repositoryPath)
      : window.desktop.getDraftSettings().then(global => ({ global, project: {}, effective: global, repositoryPath }));
    void read.then(next => {
      if (!current) return;
      if (atVersion === version.current) apply(next);
      else {
        const global = latestGlobal.current ?? next.global, project = latestProject.current ?? next.project;
        apply({ ...next, global, project, effective: { ...global, ...project } });
      }
    }).catch(cause => {
      if (current && !confirmed.current) setErrors(value => ({ ...value, load: String(cause) }));
    });
    return () => { current = false; alive.current = false; unsubscribe(); };
  }, [reload]);
  const edit = (key: Field, value: string) => {
    if (!draft.current) return;
    dirty.current.add(key);
    failedInheritance.current.delete(key);
    draft.current = { ...draft.current, [key]: value }; setSettings(draft.current);
    setErrors(previous => ({ ...previous, [key]: undefined }));
  };
  const save = async (key: Field, inherit = false) => {
    if (!draft.current || pending.current.has(key)) return false;
    if (!inherit && !dirty.current.has(key)) return true;
    const value = inherit ? null : draft.current[key];
    if (value !== null && !isDraftPrompt(value)) { setErrors(previous => ({ ...previous, [key]: labels.invalid })); return false; }
    pending.current.add(key); setSaving(previous => ({ ...previous, [key]: true }));
    const atVersion = version.current;
    try {
      const write = scope === 'project' && repositoryPath
        ? window.desktop.setProjectDraftSettings(repositoryPath, { [key]: value })
        : window.desktop.setDraftSettings({ [key]: value! }).then(global => {
          const project = confirmed.current?.project ?? {};
          return { global, project, effective: { ...global, ...project }, repositoryPath };
        });
      const next = await trackSettingsWrite(write);
      failedInheritance.current.delete(key);
      if (alive.current && (inherit || draft.current?.[key] === value)) {
        dirty.current.delete(key); setErrors(previous => ({ ...previous, [key]: undefined }));
        if (atVersion === version.current) apply(next);
        else {
          const global = latestGlobal.current ?? next.global, project = latestProject.current ?? next.project;
          apply({ ...next, global, project, effective: { ...global, ...project } });
        }
      }
      return true;
    } catch (cause) {
      if (inherit) failedInheritance.current.add(key);
      if (alive.current) setErrors(previous => ({ ...previous, [key]: String(cause) }));
      return false;
    } finally {
      pending.current.delete(key);
      if (alive.current) setSaving(previous => ({ ...previous, [key]: false }));
    }
  };
  return {
    status: <>
      {!settings && !errors.load && <p role="status">{labels.loading}</p>}
      {errors.load && <p role="alert">{errors.load} <button className="text-button" onClick={() => setReload(value => value + 1)}>{labels.retry}</button></p>}
    </>,
    renderPrompt: (key: Field) => settings ? {
      save: () => save(key),
      reset: () => {
        if (pending.current.has(key)) return Promise.resolve(false);
        if (scope === 'project') return save(key, true);
        edit(key, DEFAULT_DRAFT_SETTINGS[key]); return save(key);
      },
      saving: !!saving[key],
      editor: <textarea id={`draft-${key}`} className="form-textarea" rows={4} maxLength={MAX_DRAFT_PROMPT} value={settings[key]} disabled={saving[key]} aria-invalid={!!errors[key]} aria-describedby={`draft-${key}-status`} onChange={event => edit(key, event.target.value)} onBlur={() => void save(key)} />,
      status: <p id={`draft-${key}-status`} className="subtle" role={errors[key] ? 'alert' : 'status'}>{errors[key] || (saving[key] ? labels.saving : dirty.current.has(key) ? '' : scope === 'project' ? Object.hasOwn(overrides, key) ? labels.overridden : labels.inherited : labels.saved)}{errors[key] && <button className="text-button" onClick={() => void save(key, failedInheritance.current.has(key))}>{labels.retry}</button>}</p>,
    } : null,
  };
}

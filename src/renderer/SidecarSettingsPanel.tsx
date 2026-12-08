import { useEffect, useId, useRef, useState } from 'react';
import { LoaderCircle, RefreshCw, RotateCcw, ShieldCheck, Sparkles, Zap } from 'lucide-react';
import type { AgentModel, HarnessId } from '../shared/types';
import type { SidecarAction, SidecarProfile, SidecarProfileKey, SidecarProfiles, SidecarSettings, SidecarTier, SidecarUpdate } from '../shared/ai-types';
import { AUTOMATIC_SIDECAR_ACTIONS, SIDECAR_ACTIONS, assignSidecarActions, resolveGuardrailProfile, sidecarTierFor } from '../shared/sidecar-settings';
import type { DraftSettings } from '../shared/draft-settings';
import { DraftSettingsPanel, type PromptControls } from './DraftSettingsPanel';
import { HelpIconButton } from './HelpIconButton';
import { ModelControls } from './ModelControls';
import { useSidecarLabels } from './sidecar-labels';
import './SidecarSettingsPanel.css';
import { trackSettingsWrite } from './pendingSettings';

function SidecarProfileCard({ harness, tier, profile, inherited = false, saving, error, update }: {
  harness: HarnessId; tier: SidecarProfileKey; profile: SidecarProfile; inherited?: boolean; saving: boolean; error: string;
  update: (tier: SidecarProfileKey, value: SidecarUpdate) => void;
}) {
  const labels = useSidecarLabels();
  const [catalog, setCatalog] = useState<{ harness: HarnessId; models: AgentModel[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [catalogError, setCatalogError] = useState('');
  const [reload, setReload] = useState(0);
  const requestVersion = useRef(0);
  useEffect(() => {
    const request = ++requestVersion.current;
    setLoading(true); setCatalogError('');
    void window.desktop.agentModels(harness).then(models => {
      if (request === requestVersion.current) setCatalog({ harness, models });
    }).catch(cause => {
      if (request === requestVersion.current) { setCatalog(null); setCatalogError(cause instanceof Error ? cause.message : String(cause)); }
    }).finally(() => { if (request === requestVersion.current) setLoading(false); });
    return () => { ++requestVersion.current; };
  }, [harness, reload]);
  const models = catalog?.harness === harness ? catalog.models : [];
  const profileLoading = loading || (!catalogError && catalog?.harness !== harness);
  const selected = models.find(model => model.model === profile.model);
  const available = selected ?? (!profile.model ? models.find(model => model.isDefault) ?? models[0] : undefined);
  const missingModel = !profileLoading && !catalogError && !!profile.model && !selected;
  const missingEffort = !profileLoading && !!selected && !!profile.effort && !selected.supportedReasoningEfforts.some(option => option.reasoningEffort === profile.effort);
  return <fieldset className="sidecar-profile" data-part={`sidecar-${tier}`}>
    <legend>{tier === 'guardrail' ? <ShieldCheck size={14} /> : tier === 'smart' ? <Sparkles size={14} /> : <Zap size={14} />}{labels[tier]}</legend>
    <p className="sidecar-profile-help">{tier === 'guardrail' ? labels.guardrailHelp : tier === 'smart' ? labels.smartHelp : labels.quickHelp}</p>
    {tier === 'guardrail' && <p className="sidecar-guardrail-inheritance" data-part="guardrail-inheritance">{inherited ? labels.guardrailInherited : labels.guardrailIndependent}</p>}
    <div className="sidecar-profile-controls">
      <ModelControls models={models} model={profile.model} effort={profile.effort} effortModel={available?.model} modelFallback={profile.model ?? labels.providerDefault} effortFallback={profile.effort ?? labels.providerDefault} loading={profileLoading} selectModel={value => {
        const model = models.find(item => item.model === value);
        if (model) update(tier, { model: model.model, effort: model.defaultReasoningEffort || undefined });
      }} selectEffort={value => { if (available) update(tier, { model: available.model, effort: value }); }} />
      <button type="button" className="icon-button" aria-label={labels.catalog} title={labels.catalog} disabled={loading} onClick={() => setReload(value => value + 1)}><RefreshCw size={13} className={loading ? 'spin' : ''} /></button>
    </div>
    {tier === 'guardrail' && <div className="sidecar-guardrail-actions">
      <button type="button" className="text-button" disabled={saving || inherited} onClick={() => update('guardrail', { inherit: true })}>{labels.guardrailInherit}</button>
      <button type="button" className="text-button" disabled={saving || (!inherited && !profile.model && !profile.effort)} onClick={() => update('guardrail', { model: undefined, effort: undefined })}>{labels.guardrailDefault}</button>
    </div>}
    <div className="sidecar-profile-status"><p className="sidecar-default-help">{labels.defaultHelp}</p><span className="sidecar-saving" role="status" aria-live="polite" hidden={!saving}><LoaderCircle size={12} className="spin" />{labels.saving}</span></div>
    {(error || catalogError) && <p className="sidecar-error" role="alert">{error || catalogError}</p>}
    {!error && !catalogError && (missingModel || missingEffort) && <p className="sidecar-error" role="alert">{missingModel ? labels.modelMissing : labels.effortMissing}</p>}
    {!profileLoading && !catalogError && !models.length && <p className="sidecar-empty">{labels.unavailable}</p>}
  </fieldset>;
}

const actionPrompts: Partial<Record<SidecarAction, keyof DraftSettings>> = {
  explanation: 'explanationPrompt',
  'commit-message': 'commitPrompt',
  'pr-description': 'prPrompt',
  'branch-name': 'branchPrompt',
};

function FunctionRow({ action, profiles, update, promptControls }: {
  action: SidecarAction; profiles: SidecarProfiles; update: (tier: SidecarTier, value: SidecarUpdate) => Promise<boolean>; promptControls: PromptControls | null;
}) {
  const labels = useSidecarLabels();
  const [resetting, setResetting] = useState(false), [resetError, setResetError] = useState(false);
  const resetPending = useRef(false);
  const automatic = profiles.automatic ?? {};
  const tier = sidecarTierFor(profiles, action), defaultTier = sidecarTierFor({ smart: {}, quick: {} }, action);
  const prompt = actionPrompts[action], supportsAutomatic = AUTOMATIC_SIDECAR_ACTIONS.includes(action);
  const targetActions = (target: SidecarTier) => SIDECAR_ACTIONS.filter(value => (value === action ? target : sidecarTierFor(profiles, value)) === target);
  const moveTo = (target: SidecarTier) => {
    if (sidecarTierFor(profiles, action) === target) return;
    void update(target, { actions: targetActions(target) });
  };
  const reset = async () => {
    if (resetPending.current || (prompt && (!promptControls || promptControls.saving))) return;
    resetPending.current = true; setResetting(true); setResetError(false);
    try {
      const results = await Promise.all([
        update(defaultTier, { actions: targetActions(defaultTier), ...(supportsAutomatic ? { automatic: { ...automatic, [action]: true } } : {}) }),
        promptControls?.reset() ?? true,
      ]);
      setResetError(results.some(ok => !ok));
    } finally { resetPending.current = false; setResetting(false); }
  };
  const resetHelp = [labels.resetTier.replace('{model}', labels[defaultTier]), supportsAutomatic ? labels.resetAutomatic : '', promptControls?.resetHelp ?? ''].filter(Boolean).join(' ');
  return <li className="sidecar-function" data-action={action}>
    <div className="sidecar-function-header">
      <div className="sidecar-function-text">
        <div className="sidecar-function-title">
          {prompt ? <label htmlFor={`draft-${prompt}`}>{labels.actions[action]}</label> : <strong>{labels.actions[action]}</strong>}
        </div>
        <small>{labels.actionHelp[action]}</small>
      </div>
      <div className="sidecar-function-controls">
        <div className="segmented small sidecar-function-tier" role="group" aria-label={labels.actions[action]}>
          <button type="button" disabled={resetting} className={tier === 'smart' ? 'chosen' : ''} aria-pressed={tier === 'smart'} onClick={() => moveTo('smart')}>{labels.smart}</button>
          <button type="button" disabled={resetting} className={tier === 'quick' ? 'chosen' : ''} aria-pressed={tier === 'quick'} onClick={() => moveTo('quick')}>{labels.quick}</button>
        </div>
        {supportsAutomatic && <label className="sidecar-function-auto" title={labels.automaticHelp}>
          <input type="checkbox" disabled={resetting} checked={automatic[action] === true} onChange={event => void update('smart', { automatic: { ...automatic, [action]: event.target.checked } })} />
          <span>{labels.automatic}</span>
        </label>}
        <HelpIconButton label={labels.reset} help={resetHelp} part="sidecar-function-reset" busy={resetting} disabled={!!prompt && (!promptControls || promptControls.saving)} onMouseDown={event => event.preventDefault()} onClick={() => void reset()}>
          {resetting ? <LoaderCircle size={14} className="spin" /> : <RotateCcw size={14} />}
        </HelpIconButton>
      </div>
    </div>
    {promptControls?.editor}
    {resetError && <p className="sidecar-error" role="alert">{labels.resetFailed}</p>}
  </li>;
}

function FunctionList({ harness, profiles, update, repositoryPath }: { harness: HarnessId; profiles: SidecarProfiles; update: (tier: SidecarTier, value: SidecarUpdate) => Promise<boolean>; repositoryPath?: string }) {
  const labels = useSidecarLabels();
  return <div className="sidecar-functions" data-part="sidecar-functions">
    <h4>{labels.actionsLabel}</h4>
    <DraftSettingsPanel repositoryPath={repositoryPath}>{renderPrompt => <ul className="sidecar-function-list">
      {SIDECAR_ACTIONS.map(action => {
        const prompt = actionPrompts[action];
        return <FunctionRow key={`${harness}:${action}`} action={action} profiles={profiles} update={update} promptControls={prompt ? renderPrompt(prompt) : null} />;
      })}
    </ul>}</DraftSettingsPanel>
    <p className="sidecar-function-help">{labels.exclusiveHelp} {labels.automaticHelp}</p>
  </div>;
}

interface PendingUpdate { harness: HarnessId; tier: SidecarProfileKey; value: SidecarUpdate; complete: (ok: boolean) => void }
function applyUpdate(settings: SidecarSettings, { harness, tier, value }: PendingUpdate): SidecarSettings {
  const { actions, automatic, inherit, ...profile } = value;
  const profiles = settings[harness];
  if (tier === 'guardrail') {
    const next = { ...profiles };
    if (inherit) delete next.guardrail;
    else next.guardrail = { ...resolveGuardrailProfile(profiles), ...profile };
    return { ...settings, [harness]: next };
  }
  return {
    ...settings,
    [harness]: {
      ...profiles,
      [tier]: { ...profiles[tier], ...profile },
      ...(actions ? { assignments: assignSidecarActions(profiles, tier, actions) } : {}),
      ...(automatic ? { automatic: Object.keys(automatic).length ? { ...automatic } : undefined } : {}),
    },
  };
}

export function SidecarSettingsPanel({ currentHarness = 'codex', section = 'all', repositoryPath }: { currentHarness?: HarnessId; section?: 'all' | 'guardrail'; repositoryPath?: string }) {
  const labels = useSidecarLabels();
  const instanceId = useId();
  const tabs = useRef<Partial<Record<HarnessId, HTMLButtonElement>>>({});
  const [harness, setHarness] = useState(currentHarness);
  const [settings, setSettings] = useState<SidecarSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const [reload, setReload] = useState(0);
  const alive = useRef(false), version = useRef(0), edits = useRef(0);
  const confirmed = useRef<SidecarSettings | null>(null);
  // Reapply queued edits over server events until each serialized write settles.
  const pending = useRef<PendingUpdate[]>([]), draining = useRef(false);
  const publish = () => {
    if (!alive.current) return;
    setSettings(confirmed.current ? pending.current.reduce(applyUpdate, confirmed.current) : null);
    setSaving(Object.fromEntries(pending.current.map(item => [`${item.harness}:${item.tier}`, true])));
  };
  useEffect(() => { setHarness(currentHarness); }, [currentHarness]);
  useEffect(() => {
    alive.current = true;
    const unsubscribe = window.desktop.onAgentEvent(event => {
      if (event.type !== 'settings-changed' || !event.sidecar) return;
      ++version.current; confirmed.current = event.sidecar; publish(); setLoading(false); setError('');
    });
    return () => { alive.current = false; ++version.current; unsubscribe(); };
  }, []);
  useEffect(() => {
    const request = ++version.current, atEdit = edits.current;
    if (!confirmed.current) setLoading(true);
    setError('');
    void window.desktop.sidecar.read().then(value => {
      if (alive.current && request === version.current && atEdit === edits.current) { confirmed.current = value; publish(); }
    }).catch(cause => { if (alive.current && request === version.current) setError(cause instanceof Error ? cause.message : String(cause)); }).finally(() => { if (alive.current && request === version.current) setLoading(false); });
  }, [reload]);
  const drain = async () => {
    if (draining.current) return;
    draining.current = true;
    try {
      while (pending.current.length) {
        const item = pending.current[0], atVersion = version.current;
        let ok = false;
        if (alive.current) setErrors(current => ({ ...current, [`${item.harness}:${item.tier}`]: '' }));
        try {
          const next = await window.desktop.sidecar.write(item.harness, item.tier, item.value);
          // A newer settings event takes precedence over an older request response.
          if (atVersion === version.current) { ++version.current; confirmed.current = next; }
          ok = true;
        } catch (cause) {
          if (alive.current) setErrors(current => ({ ...current, [`${item.harness}:${item.tier}`]: cause instanceof Error ? cause.message : String(cause) }));
        }
        pending.current.shift(); publish(); item.complete(ok);
      }
    } finally { draining.current = false; }
  };
  const update = (tier: SidecarProfileKey, value: SidecarUpdate) => {
    if (!confirmed.current) return Promise.resolve(false);
    ++edits.current;
    const result = new Promise<boolean>(complete => pending.current.push({ harness, tier, value, complete }));
    setErrors(current => ({ ...current, [`${harness}:${tier}`]: '' }));
    publish(); void trackSettingsWrite(drain());
    return result;
  };
  return <div className="sidecar-settings" data-part="sidecar-settings">
    {section === 'all' && <p className="sidecar-settings-help">{labels.help}</p>}
    <div className="sidecar-agent-tabs" role="tablist" aria-label={labels.harness} onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation();
      const next = event.key === 'Home' ? 'codex' : event.key === 'End' ? 'claude' : harness === 'codex' ? 'claude' : 'codex';
      setHarness(next); tabs.current[next]?.focus();
    }}>{(['codex', 'claude'] as const).map(value => <button type="button" key={value} ref={element => { tabs.current[value] = element ?? undefined; }} id={`sidecar-agent-${instanceId}-${value}`} role="tab" aria-selected={harness === value} aria-controls={`sidecar-agent-profiles-${instanceId}`} tabIndex={harness === value ? 0 : -1} onClick={() => setHarness(value)}>{value === 'codex' ? 'Codex' : 'Claude Code'}</button>)}</div>
    {loading && <p className="sidecar-loading" role="status"><LoaderCircle size={13} className="spin" />{labels.loading}</p>}
    {error && <div className="sidecar-error" role="alert"><span>{error}</span><button type="button" className="text-button" onClick={() => setReload(value => value + 1)}>{labels.retry}</button></div>}
    <div id={`sidecar-agent-profiles-${instanceId}`} role="tabpanel" aria-labelledby={`sidecar-agent-${instanceId}-${harness}`} data-harness={harness}>
      {settings && section === 'guardrail' && <SidecarProfileCard harness={harness} tier="guardrail" profile={resolveGuardrailProfile(settings[harness])} inherited={settings[harness].guardrail === undefined} saving={!!saving[`${harness}:guardrail`]} error={errors[`${harness}:guardrail`] ?? ''} update={update} />}
      {settings && section === 'all' && <>
        <div className="sidecar-profiles-grid">
          {(['smart', 'quick'] as const).map(tier => <SidecarProfileCard key={tier} harness={harness} tier={tier} profile={settings[harness][tier]} saving={!!saving[`${harness}:${tier}`]} error={errors[`${harness}:${tier}`] ?? ''} update={update} />)}
        </div>
        <FunctionList harness={harness} profiles={settings[harness]} update={update} repositoryPath={repositoryPath} />
      </>}
    </div>
  </div>;
}

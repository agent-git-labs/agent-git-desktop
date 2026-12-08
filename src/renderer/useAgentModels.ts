import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentModel, AgentSelection, HarnessId } from '../shared/types';
import { trackSettingsWrite } from './pendingSettings';

const storageKey = 'agent-git-model-selection';
function savedSelection(harness: HarnessId): { model?: string; effort?: string } {
  try {
    const value = JSON.parse(localStorage.getItem(harness === 'codex' ? storageKey : `${storageKey}-${harness}`) ?? '{}');
    return { model: typeof value.model === 'string' ? value.model : undefined, effort: typeof value.effort === 'string' ? value.effort : undefined };
  } catch { return {}; }
}

export function useAgentModels(enabled: boolean, harness: HarnessId = 'codex') {
  const [models, setModels] = useState<AgentModel[]>([]);
  const [catalogHarness, setCatalogHarness] = useState(harness);
  const [selection, setSelection] = useState(() => savedSelection(harness));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const version = useRef(0);
  const selectionVersion = useRef(0);
  const writes = useRef(Promise.resolve());
  const selectedHarness = useRef(harness);
  selectedHarness.current = harness;
  const reload = useCallback(async () => {
    const request = ++version.current;
    setLoading(true); setError('');
    try {
      const atSelection = selectionVersion.current;
      const [next, persisted] = await Promise.all([window.desktop.agentModels(harness), window.desktop.getAgentSelection?.(harness)]);
      if (request !== version.current) return;
      setModels(next); setCatalogHarness(harness);
      setSelection(previous => {
        if (atSelection !== selectionVersion.current) return previous;
        if (persisted?.model) previous = persisted;
        const model = next.find(item => item.model === previous.model) ?? next.find(item => item.isDefault) ?? next[0];
        if (!model) return {};
        const effort = model.model === previous.model && model.supportedReasoningEfforts.some(item => item.reasoningEffort === previous.effort) ? previous.effort : model.defaultReasoningEffort;
        return { model: model.model, effort };
      });
    } catch (cause) { if (request === version.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (request === version.current) setLoading(false); }
  }, [harness]);
  useEffect(() => {
    setModels([]); setSelection(savedSelection(harness));
    if (enabled) void reload();
    else setLoading(false);
    return () => { ++version.current; };
  }, [enabled, reload, harness]);
  useEffect(() => window.desktop.onAgentEvent(event => {
    if (event.type === 'settings-changed' && event.agent && (event.harness ?? 'codex') === selectedHarness.current) { ++selectionVersion.current; setSelection(event.agent); }
  }), []);
  useEffect(() => {
    if (!models.length || catalogHarness !== harness) return;
    try { localStorage.setItem(harness === 'codex' ? storageKey : `${storageKey}-${harness}`, JSON.stringify(selection)); } catch {}
  }, [selection, models, harness, catalogHarness]);
  const activeModels = catalogHarness === harness ? models : [];
  const selected = activeModels.find(item => item.model === selection.model);
  const effort = selected?.supportedReasoningEfforts.some(item => item.reasoningEffort === selection.effort) ? selection.effort : undefined;
  function persist(next: AgentSelection) {
    ++selectionVersion.current; setSelection(next); setError('');
    if (!window.desktop.setAgentSelection) return;
    const target = harness;
    writes.current = trackSettingsWrite(writes.current.catch(() => {}).then(async () => { await window.desktop.setAgentSelection(next, target); })).catch(cause => { if (target === selectedHarness.current) setError(cause instanceof Error ? cause.message : String(cause)); });
  }
  function selectModel(value: string) {
    const model = activeModels.find(item => item.model === value);
    if (model) persist({ model: value, effort: model.defaultReasoningEffort });
  }
  function selectEffort(value: string) {
    if (selected?.supportedReasoningEfforts.some(item => item.reasoningEffort === value)) persist({ model: selected.model, effort: value });
  }
  return { models: activeModels, selected, model: selected?.model, effort, loading: loading || (enabled && catalogHarness !== harness), error, reload, selectModel, selectEffort };
}

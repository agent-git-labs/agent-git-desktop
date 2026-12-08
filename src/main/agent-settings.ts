import type { AgentModel, AgentSelection } from '../shared/types';
import type { SidecarProfile, SidecarProfileKey, SidecarUpdate } from '../shared/ai-types';
import { isSidecarActions, isSidecarAutomatic } from '../shared/sidecar-settings';

const profileKeys = ['model', 'effort'];
const identifier = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
function isSidecarObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Reflect.ownKeys(value).every(key => typeof key === 'string' && profileKeys.includes(key));
}

/** Validate stored profiles without requiring an installed or authenticated provider. */
export function isSidecarProfile(value: unknown): value is SidecarProfile {
  return isSidecarObject(value) && (value.model === undefined || identifier(value.model)) && (value.effort === undefined || identifier(value.effort));
}

export function isSidecarUpdate(value: unknown, profileKey?: SidecarProfileKey): value is SidecarUpdate {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  if (!Reflect.ownKeys(value).every(key => typeof key === 'string' && ['model', 'effort', 'actions', 'automatic', 'inherit'].includes(key))) return false;
  if (Object.hasOwn(value, 'inherit')) return profileKey === 'guardrail' && (value as SidecarUpdate).inherit === true && Reflect.ownKeys(value).length === 1;
  if (profileKey === 'guardrail' && (Object.hasOwn(value, 'actions') || Object.hasOwn(value, 'automatic'))) return false;
  const { actions, automatic, ...profile } = value as SidecarUpdate;
  return isSidecarProfile(profile) && (actions === undefined || isSidecarActions(actions)) && (automatic === undefined || isSidecarAutomatic(automatic));
}

/** Keep sidecar defaults independent from chat settings and validate explicit catalog choices. */
export function validateSidecarProfile(models: AgentModel[], saved: SidecarProfile, update: Partial<SidecarProfile>): SidecarProfile {
  if (!isSidecarProfile(saved) || !isSidecarProfile(update)) throw new Error('Invalid sidecar profile.');
  const model = Object.hasOwn(update, 'model') ? update.model : saved.model;
  const effort = Object.hasOwn(update, 'effort') ? update.effort : model === saved.model ? saved.effort : undefined;
  if (model === undefined && effort === undefined) return {};
  const selected = model === undefined ? models.find(item => item.isDefault) : models.find(item => item.model === model);
  if (!selected) throw new Error(model === undefined ? 'This provider has no default model for the requested reasoning effort.' : 'Select an available model for this sidecar profile.');
  if (effort !== undefined && !selected.supportedReasoningEfforts.some(item => item.reasoningEffort === effort)) throw new Error('This model does not support the requested reasoning effort.');
  return { model: selected.model, ...(effort === undefined ? {} : { effort }) };
}

/** Resolve persisted defaults against the harness catalog without inventing capabilities. */
export function resolveAgentSelection(models: AgentModel[], saved: AgentSelection): AgentSelection {
  const chosen = models.find(item => item.model === saved.model) ?? models.find(item => item.isDefault) ?? models[0];
  if (!chosen) return {};
  const effort = chosen.model === saved.model && chosen.supportedReasoningEfforts.some(item => item.reasoningEffort === saved.effort)
    ? saved.effort : chosen.defaultReasoningEffort;
  return { model: chosen.model, effort };
}

export function validateAgentSelection(models: AgentModel[], saved: AgentSelection, update: AgentSelection): AgentSelection {
  if (!update || typeof update !== 'object' || Array.isArray(update) || Object.keys(update).some(key => !['model', 'effort'].includes(key))) throw new Error('Invalid model settings.');
  const current = resolveAgentSelection(models, saved);
  const model = models.find(item => item.model === (update.model ?? current.model));
  if (!model) throw new Error('Select a model from agent_models.');
  const effort = update.effort ?? (model.model === current.model ? current.effort : model.defaultReasoningEffort);
  if (effort && !model.supportedReasoningEfforts.some(item => item.reasoningEffort === effort)) throw new Error('This model does not support the requested reasoning effort.');
  return { model: model.model, effort };
}

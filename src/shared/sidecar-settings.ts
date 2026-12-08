import type { SidecarAction, SidecarAssignments, SidecarAutomatic, SidecarProfile, SidecarProfiles, SidecarTier } from './ai-types';

export const SIDECAR_ACTIONS: readonly SidecarAction[] = [
  'explanation', 'step-review', 'step-summary',
  'conversation-title', 'commit-message', 'pr-description', 'branch-name',
];

/**
 * Actions with an automatic trigger. Step reviews (one note per changed file) stay manual-only
 * through the agent tool; diff explanations already cover the change.
 */
export const AUTOMATIC_SIDECAR_ACTIONS: readonly SidecarAction[] = SIDECAR_ACTIONS.filter(action => action !== 'step-review');

export function sidecarTierFor(profiles: SidecarProfiles, action: SidecarAction): SidecarTier {
  const saved = profiles.assignments?.[action];
  return saved === 'smart' || saved === 'quick' ? saved : action === 'explanation' ? 'smart' : 'quick';
}

/** Older settings inherit Smart until a dedicated Guardrail profile is saved. */
export function resolveGuardrailProfile(profiles: SidecarProfiles): SidecarProfile {
  return { ...(profiles.guardrail ?? profiles.smart) };
}

export function isSidecarActions(value: unknown): value is SidecarAction[] {
  return Array.isArray(value) && value.length <= SIDECAR_ACTIONS.length && new Set(value).size === value.length
    && [...value].every(action => SIDECAR_ACTIONS.includes(action));
}

export function isSidecarAutomatic(value: unknown): value is SidecarAutomatic {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Reflect.ownKeys(value).every(key => typeof key === 'string' && SIDECAR_ACTIONS.includes(key as SidecarAction) && typeof (value as Record<string, unknown>)[key] === 'boolean');
}

/** Selecting an action moves it to this tier; clearing it moves it to the other tier. */
export function assignSidecarActions(profiles: SidecarProfiles, tier: SidecarTier, actions: readonly SidecarAction[]): SidecarAssignments {
  if ((tier !== 'smart' && tier !== 'quick') || !isSidecarActions(actions)) throw new Error('Invalid sidecar action assignment.');
  const selected = new Set(actions);
  return Object.fromEntries(SIDECAR_ACTIONS.map(action => {
    const current = sidecarTierFor(profiles, action);
    return [action, selected.has(action) ? tier : current === tier ? (tier === 'smart' ? 'quick' : 'smart') : current];
  })) as SidecarAssignments;
}

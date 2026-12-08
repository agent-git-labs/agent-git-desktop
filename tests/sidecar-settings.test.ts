import assert from 'node:assert/strict';
import test from 'node:test';
import type { SidecarProfiles } from '../src/shared/ai-types';
import { assignSidecarActions, AUTOMATIC_SIDECAR_ACTIONS, isSidecarAutomatic, resolveGuardrailProfile, SIDECAR_ACTIONS, sidecarTierFor } from '../src/shared/sidecar-settings';

test('Guardrail inherits Smart until configured and explicit provider defaults remain independent', () => {
  const profiles: SidecarProfiles = { smart: { model: 'review-model', effort: 'high' }, quick: {} };
  assert.deepEqual(resolveGuardrailProfile(profiles), profiles.smart);
  const resolved = resolveGuardrailProfile(profiles); resolved.model = 'caller-change';
  assert.equal(profiles.smart.model, 'review-model');
  profiles.guardrail = {};
  assert.deepEqual(resolveGuardrailProfile(profiles), {});
  profiles.guardrail = { model: 'guardrail-model', effort: 'low' };
  assert.deepEqual(resolveGuardrailProfile(profiles), profiles.guardrail);
  assert.equal(sidecarTierFor(profiles, 'explanation'), 'smart');
});

test('legacy settings route only explanations to Smart', () => {
  const profiles: SidecarProfiles = { smart: { model: 'review-model' }, quick: { model: 'simple-model' } };
  assert.equal(sidecarTierFor(profiles, 'explanation'), 'smart');
  for (const action of SIDECAR_ACTIONS.filter(action => action !== 'explanation')) assert.equal(sidecarTierFor(profiles, action), 'quick', action);
});

test('branch naming is an automatic Simple function with an independently configurable tier', () => {
  const profiles: SidecarProfiles = { smart: {}, quick: {} };
  assert.ok(AUTOMATIC_SIDECAR_ACTIONS.includes('branch-name'));
  assert.equal(sidecarTierFor(profiles, 'branch-name'), 'quick');
  profiles.assignments = assignSidecarActions(profiles, 'smart', ['branch-name']);
  assert.equal(sidecarTierFor(profiles, 'branch-name'), 'smart');
  assert.equal(isSidecarAutomatic({ 'branch-name': false }), true);
  assert.equal(isSidecarAutomatic({ 'branch-name': 'false' }), false);
});

test('changing either tier moves actions exclusively and preserves the profile selections', () => {
  const profiles: SidecarProfiles = { smart: { model: 'review-model' }, quick: { model: 'simple-model' } };
  const changed = { ...profiles, assignments: assignSidecarActions(profiles, 'smart', ['explanation', 'commit-message']) };
  assert.equal(sidecarTierFor(changed, 'explanation'), 'smart');
  assert.equal(sidecarTierFor(changed, 'commit-message'), 'smart');
  assert.equal(sidecarTierFor(changed, 'step-summary'), 'quick');
  assert.equal(sidecarTierFor(profiles, 'explanation'), 'smart');
  assert.equal(profiles.assignments, undefined);
  const simple = assignSidecarActions(changed, 'quick', ['explanation', 'step-summary']);
  assert.deepEqual(SIDECAR_ACTIONS.filter(action => simple[action] === 'quick'), ['explanation', 'step-summary']);
  assert.deepEqual(SIDECAR_ACTIONS.filter(action => simple[action] === 'smart'), SIDECAR_ACTIONS.filter(action => !['explanation', 'step-summary'].includes(action)));
  assert.deepEqual(profiles.smart, { model: 'review-model' });
  assert.deepEqual(profiles.quick, { model: 'simple-model' });
});

test('empty and full action sets keep every action assigned while invalid sets are rejected', () => {
  const profiles: SidecarProfiles = { smart: {}, quick: {} };
  assert.ok(Object.values(assignSidecarActions(profiles, 'smart', [])).every(tier => tier === 'quick'));
  assert.ok(Object.values(assignSidecarActions(profiles, 'smart', SIDECAR_ACTIONS)).every(tier => tier === 'smart'));
  for (const actions of [null, {}, ['unknown'], ['explanation', 'explanation']]) assert.throws(() => assignSidecarActions(profiles, 'smart', actions as never), /Invalid sidecar action/);
});

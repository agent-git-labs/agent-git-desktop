import assert from 'node:assert/strict';
import test from 'node:test';
import { isSidecarUpdate, resolveAgentSelection, validateAgentSelection, validateSidecarProfile } from '../src/main/agent-settings';
import type { AgentModel } from '../src/shared/types';

const models: AgentModel[] = [
  { id: 'a', model: 'a', displayName: 'A', description: '', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort, description: '' })) },
  { id: 'b', model: 'b', displayName: 'B', description: '', isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['high', 'xhigh'].map(reasoningEffort => ({ reasoningEffort, description: '' })) },
];
test('model defaults, supported efforts, and stale catalog selections resolve consistently', () => {
  assert.deepEqual(resolveAgentSelection(models, { model: 'removed', effort: 'xhigh' }), { model: 'a', effort: 'medium' });
  assert.deepEqual(validateAgentSelection(models, { model: 'a', effort: 'low' }, { model: 'b' }), { model: 'b', effort: 'high' });
  assert.deepEqual(validateAgentSelection(models, { model: 'b', effort: 'high' }, { effort: 'xhigh' }), { model: 'b', effort: 'xhigh' });
  assert.throws(() => validateAgentSelection(models, { model: 'b' }, { effort: 'low' }), /does not support/);
  assert.throws(() => validateAgentSelection(models, {}, { model: 'missing' }), /agent_models/);
  assert.deepEqual(resolveAgentSelection([], {}), {});
});

test('sidecar provider defaults remain unbound and do not require a model catalog', () => {
  assert.deepEqual(validateSidecarProfile([], {}, {}), {});
  assert.deepEqual(validateSidecarProfile(models, {}, {}), {});
  assert.deepEqual(validateSidecarProfile([], { model: 'old', effort: 'xhigh' }, { model: undefined, effort: undefined }), {});
});

test('changing a sidecar model discards incompatible inherited selections', () => {
  const saved = { model: 'b', effort: 'xhigh' };
  assert.deepEqual(validateSidecarProfile(models, saved, { model: 'a' }), { model: 'a' });
  assert.deepEqual(validateSidecarProfile(models, saved, {}), saved);
  assert.deepEqual(validateSidecarProfile(models, saved, { model: undefined, effort: undefined }), {});
  assert.deepEqual(saved, { model: 'b', effort: 'xhigh' });
});

test('an explicit sidecar effort resolves the catalog default and validates actual capabilities', () => {
  assert.deepEqual(validateSidecarProfile(models, {}, { effort: 'high' }), { model: 'a', effort: 'high' });
  assert.deepEqual(validateSidecarProfile(models, { model: 'b' }, { effort: 'xhigh' }), { model: 'b', effort: 'xhigh' });
  assert.throws(() => validateSidecarProfile(models, {}, { effort: 'xhigh' }), /does not support/);
  assert.throws(() => validateSidecarProfile(models.map(model => ({ ...model, isDefault: false })), {}, { effort: 'high' }), /no default model/);
  assert.throws(() => validateSidecarProfile([], {}, { model: 'a' }), /available model/);
  assert.throws(() => validateSidecarProfile(models, { model: 'removed' }, {}), /available model/);
});

test('sidecar updates reject malformed profiles and unknown fields before resolving models', () => {
  const invalid = [null, [], 'codex', 1, new Date(), { harness: 'codex' }, { harness: 'claude' }, { harness: ['codex'] }, { harness: { toString: () => 'codex' } }, { model: '' }, { model: ' a' }, { model: 'a\n' }, { effort: 4 }, { effort: '\t' }, { model: 'x'.repeat(257) }, { extra: 'field' }, Object.create({ model: 'a' })];
  for (const update of invalid) assert.throws(() => validateSidecarProfile(models, {}, update as never), /Invalid sidecar profile/);
});

test('sidecar updates independently validate exclusive action lists and model selections', () => {
  assert.ok(isSidecarUpdate({ actions: [] }));
  assert.ok(isSidecarUpdate({ actions: ['explanation'], model: 'a', effort: 'low' }));
  assert.ok(isSidecarUpdate({ automatic: { explanation: true, 'step-summary': false } }));
  for (const update of [{ actions: ['unknown'] }, { actions: ['explanation', 'explanation'] }, { actions: 'explanation' }, { actions: [], model: '' }, { actions: [], extra: true }, Object.create({ actions: [] }), { automatic: { explanation: 'yes' } }, { automatic: { unknown: true } }, { automatic: [] }]) assert.equal(isSidecarUpdate(update), false);
});

test('Guardrail only accepts model settings or an explicit inheritance reset', () => {
  assert.ok(isSidecarUpdate({ model: 'a', effort: 'high' }, 'guardrail'));
  assert.ok(isSidecarUpdate({ model: undefined, effort: undefined }, 'guardrail'));
  assert.ok(isSidecarUpdate({ inherit: true }, 'guardrail'));
  for (const update of [{ actions: [] }, { automatic: {} }, { actions: undefined }, { automatic: undefined }, { inherit: false }, { inherit: true, model: 'a' }, { inherit: true, effort: undefined }]) assert.equal(isSidecarUpdate(update, 'guardrail'), false);
  assert.equal(isSidecarUpdate({ inherit: true }, 'smart'), false);
  assert.equal(isSidecarUpdate({ inherit: true }, 'quick'), false);
  assert.equal(isSidecarUpdate({ inherit: true }), false);
});

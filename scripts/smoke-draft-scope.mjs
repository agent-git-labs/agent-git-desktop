import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { fileURLToPath } from 'node:url';
import { DEFAULT_DRAFT_SETTINGS } from '../src/shared/draft-settings.ts';
const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const code = await build({
  stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client'; import { I18nProvider } from './src/renderer/i18n'; import { SidecarSettingsPanel } from './src/renderer/SidecarSettingsPanel'; createRoot(document.getElementById('root')).render(<I18nProvider><SidecarSettingsPanel repositoryPath='/project/a' /></I18nProvider>);`, resolveDir: repositoryRoot, loader: 'tsx' },
  bundle: true, write: false, format: 'iife', outfile: 'check.js', loader: { '.css': 'empty' },
});
const browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  const errors = [], externalRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => { externalRequests.push(route.request().url()); return route.abort(); });
  await page.setContent('<!doctype html><html lang="en"><body><div id="root"></div></body></html>');
  await page.evaluate(defaults => {
    let global = defaults, project = {}, deferred;
    const actions = ['explanation', 'step-review', 'step-summary', 'conversation-title', 'commit-message', 'pr-description', 'branch-name'];
    const automatic = Object.fromEntries(actions.filter(action => action !== 'step-review').map(action => [action, true]));
    let sidecar = { codex: { smart: { model: 'custom-smart' }, quick: { model: 'custom-simple' }, automatic: { ...automatic, 'branch-name': false } }, claude: { smart: {}, quick: {}, automatic } };
    const listeners = new Set();
    const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
    const state = () => structuredClone({ global, project, effective: { ...global, ...project }, repositoryPath: '/project/a' });
    window.draftScopeTest = { delay: false, failSidecar: false, failProject: false, draftWrites: [], sidecar: () => structuredClone(sidecar), get: state, release: () => { deferred?.(); deferred = undefined; }, emit, global: update => { global = { ...global, ...update }; emit({ type: 'settings-changed', drafts: global }); } };
    window.desktop = {
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }), onAgentEvent: callback => { listeners.add(callback); return () => listeners.delete(callback); },
      agentModels: async () => [],
      sidecar: {
        read: async () => structuredClone(sidecar),
        write: async (harness, tier, update) => {
          if (window.draftScopeTest.failSidecar) throw new Error('Sidecar reset failed.');
          const { actions: selected, automatic, ...profile } = update;
          const prior = sidecar[harness];
          sidecar = { ...sidecar, [harness]: { ...prior, [tier]: { ...prior[tier], ...profile }, ...(selected ? { assignments: Object.fromEntries(actions.map(action => [action, selected.includes(action) ? tier : tier === 'smart' ? 'quick' : 'smart'])) } : {}), ...(automatic ? { automatic } : {}) } };
          emit({ type: 'settings-changed', sidecar }); return structuredClone(sidecar);
        },
      },
      getDraftSettingsState: async () => state(), getDraftSettings: async () => global,
      setDraftSettings: async update => { window.draftScopeTest.draftWrites.push(update); global = { ...global, ...update }; emit({ type: 'settings-changed', drafts: global }); return structuredClone(global); },
      setProjectDraftSettings: async (path, update) => {
        assertPath(path);
        if (window.draftScopeTest.failProject) throw new Error('Project reset failed.');
        for (const [key, value] of Object.entries(update)) { if (value === null) delete project[key]; else project[key] = value; }
        emit({ type: 'settings-changed', projectDrafts: { repositoryPath: path, overrides: project } });
        const result = state(); if (window.draftScopeTest.delay) await new Promise(resolve => { deferred = resolve; }); return result;
      },
    };
    function assertPath(path) { if (path !== '/project/a') throw new Error('Wrong project'); }
  }, DEFAULT_DRAFT_SETTINGS);
  await page.addScriptTag({ content: code.outputFiles[0].text });
  const row = action => page.locator(`[data-action="${action}"]`);
  const scope = (action, name) => row(action).getByRole('button', { name, exact: true });
  const commit = page.locator('#draft-commitPrompt'), branch = page.locator('#draft-branchPrompt'), explanation = page.getByRole('textbox', { name: 'Explanations', exact: true });
  await commit.waitFor(); assert.equal(await commit.inputValue(), DEFAULT_DRAFT_SETTINGS.commitPrompt);
  assert.equal(await explanation.inputValue(), DEFAULT_DRAFT_SETTINGS.explanationPrompt);
  await scope('branch-name', 'Project').click();
  await scope('commit-message', 'Project').click();
  assert.equal(await page.getByRole('group', { name: 'Prompt scope', exact: true }).count(), 4);
  assert.equal(await scope('pr-description', 'Global').getAttribute('aria-pressed'), 'true', 'Each prompt selects its own scope.');
  await branch.fill('Use fix/ for branch names.'); await page.getByRole('heading').click();
  await page.waitForFunction(() => document.querySelector('#draft-branchPrompt').disabled === false);
  assert.equal(await page.evaluate(() => window.draftScopeTest.get().project.branchPrompt), 'Use fix/ for branch names.');
  await page.evaluate(() => window.draftScopeTest.global({ commitPrompt: 'Updated global commit.', branchPrompt: 'Updated global branch.' }));
  await page.waitForFunction(() => document.querySelector('#draft-commitPrompt').value === 'Updated global commit.');
  assert.equal(await commit.inputValue(), 'Updated global commit.'); assert.equal(await branch.inputValue(), 'Use fix/ for branch names.');
  await page.evaluate(() => window.draftScopeTest.emit({ type: 'settings-changed', projectDrafts: { repositoryPath: '/project/b', overrides: { branchPrompt: 'Wrong project' } } }));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await branch.inputValue(), 'Use fix/ for branch names.');
  await page.locator('[data-action="branch-name"]').getByRole('button', { name: 'Restore defaults', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#draft-branchPrompt').value === 'Updated global branch.');
  assert.deepEqual(await page.evaluate(() => window.draftScopeTest.get().project), {});
  await page.evaluate(() => { window.draftScopeTest.delay = true; });
  await branch.fill('Delayed project prompt.'); await page.getByRole('heading').click();
  await scope('branch-name', 'Global').click();
  await page.evaluate(() => { window.draftScopeTest.global({ branchPrompt: 'Newest global prompt.' }); window.draftScopeTest.delay = false; window.draftScopeTest.release(); });
  await page.waitForFunction(() => document.querySelector('#draft-branchPrompt').value === 'Newest global prompt.');
  await scope('branch-name', 'Project').click();
  await page.waitForFunction(() => document.querySelector('#draft-branchPrompt').value === 'Delayed project prompt.');
  assert.equal(await branch.inputValue(), 'Delayed project prompt.');
  await scope('explanation', 'Project').click();
  await explanation.fill('Explain cancellation and cleanup for this project.'); await page.getByRole('heading').click();
  await page.waitForFunction(() => window.draftScopeTest.get().project.explanationPrompt === 'Explain cancellation and cleanup for this project.');
  await page.evaluate(() => window.draftScopeTest.global({ explanationPrompt: 'Use concise global explanations.' }));
  assert.equal(await explanation.inputValue(), 'Explain cancellation and cleanup for this project.');
  await page.locator('[data-action="explanation"]').getByRole('button', { name: 'Restore defaults', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#draft-explanationPrompt').value === 'Use concise global explanations.');
  await scope('explanation', 'Global').click();
  await page.locator('[data-action="explanation"]').getByRole('button', { name: 'Restore defaults', exact: true }).click();
  await page.waitForFunction(defaultValue => document.querySelector('#draft-explanationPrompt').value === defaultValue, DEFAULT_DRAFT_SETTINGS.explanationPrompt);
  const reset = action => row(action).getByRole('button', { name: 'Restore defaults', exact: true });
  const tier = (action, name) => row(action).getByRole('button', { name, exact: true });
  assert.equal(await page.getByRole('button', { name: 'Restore defaults', exact: true }).count(), 7);
  const before = await page.evaluate(() => window.draftScopeTest.sidecar());
  await tier('pr-description', 'Smart model').click();
  await row('pr-description').getByRole('checkbox').uncheck();
  const writesBefore = await page.evaluate(() => window.draftScopeTest.draftWrites.length);
  await page.locator('#draft-prPrompt').fill('An unsaved custom PR prompt.');
  await reset('pr-description').click();
  await page.waitForFunction(() => window.draftScopeTest.sidecar().codex.assignments['pr-description'] === 'quick' && window.draftScopeTest.sidecar().codex.automatic['pr-description']);
  assert.equal(await page.locator('#draft-prPrompt').inputValue(), DEFAULT_DRAFT_SETTINGS.prPrompt);
  assert.deepEqual(await page.evaluate(count => window.draftScopeTest.draftWrites.slice(count), writesBefore), [{ prPrompt: DEFAULT_DRAFT_SETTINGS.prPrompt }], 'Reset must not first save the unsaved prompt on blur.');
  const after = await page.evaluate(() => window.draftScopeTest.sidecar());
  assert.deepEqual(after.claude, before.claude);
  assert.deepEqual(after.codex.smart, before.codex.smart); assert.deepEqual(after.codex.quick, before.codex.quick);
  assert.equal(after.codex.automatic['branch-name'], before.codex.automatic['branch-name']);
  for (const action of Object.keys(before.codex.assignments)) if (action !== 'pr-description') assert.equal(after.codex.assignments[action], before.codex.assignments[action]);

  await tier('explanation', 'Simple model').click(); await row('explanation').getByRole('checkbox').uncheck();
  await reset('explanation').click();
  await page.waitForFunction(() => window.draftScopeTest.sidecar().codex.assignments.explanation === 'smart' && window.draftScopeTest.sidecar().codex.automatic.explanation);
  for (const action of ['step-review', 'step-summary', 'conversation-title']) {
    await tier(action, 'Smart model').click();
    if (action !== 'step-review') await row(action).getByRole('checkbox').uncheck();
    await reset(action).click();
    await page.waitForFunction(action => window.draftScopeTest.sidecar().codex.assignments[action] === 'quick', action);
    if (action !== 'step-review') assert.equal(await row(action).getByRole('checkbox').isChecked(), true);
  }
  assert.equal(await row('step-review').getByRole('checkbox').count(), 0);

  await tier('pr-description', 'Smart model').click();
  await page.evaluate(() => { window.draftScopeTest.failSidecar = true; });
  await reset('pr-description').click();
  await row('pr-description').getByRole('alert').getByText('Some settings could not be restored.', { exact: false }).waitFor();
  assert.equal(await tier('pr-description', 'Smart model').getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => { window.draftScopeTest.failSidecar = false; });
  await reset('pr-description').click();
  await row('pr-description').getByRole('alert').waitFor({ state: 'hidden' });

  await scope('pr-description', 'Project').click();
  await page.waitForFunction(() => document.querySelector('#draft-branchPrompt').value === 'Delayed project prompt.');
  await page.evaluate(() => { window.draftScopeTest.failProject = true; });
  await reset('branch-name').click();
  await row('branch-name').getByText('Project reset failed.', { exact: false }).waitFor();
  await page.evaluate(() => { window.draftScopeTest.failProject = false; });
  await row('branch-name').getByRole('button', { name: 'Retry', exact: true }).click();
  await page.waitForFunction(() => !Object.hasOwn(window.draftScopeTest.get().project, 'branchPrompt'));
  assert.equal(await branch.inputValue(), 'Newest global prompt.');
  await reset('branch-name').click();
  await row('branch-name').getByRole('alert').waitFor({ state: 'hidden' });
  await tier('pr-description', 'Smart model').click(); await row('pr-description').getByRole('checkbox').uncheck();
  await reset('pr-description').click();
  await page.waitForFunction(() => window.draftScopeTest.sidecar().codex.assignments['pr-description'] === 'quick' && window.draftScopeTest.sidecar().codex.automatic['pr-description']);
  assert.equal(await scope('pr-description', 'Project').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => Object.hasOwn(window.draftScopeTest.get().project, 'prPrompt')), false, 'A Project reset also restores the model and automatic execution when the prompt already follows Global.');
  const settingsBeforeSwitch = await page.evaluate(() => window.draftScopeTest.sidecar());
  await commit.fill('A project-only commit prompt.');
  await scope('commit-message', 'Global').click();
  await page.waitForFunction(() => window.draftScopeTest.get().project.commitPrompt === 'A project-only commit prompt.');
  assert.equal(await commit.inputValue(), 'Updated global commit.');
  assert.equal(await scope('pr-description', 'Project').getAttribute('aria-pressed'), 'true');
  await commit.fill('A global-only commit prompt.'); await scope('commit-message', 'Project').click();
  await page.waitForFunction(() => window.draftScopeTest.get().global.commitPrompt === 'A global-only commit prompt.');
  assert.equal(await commit.inputValue(), 'A project-only commit prompt.');
  await commit.fill(''); await scope('commit-message', 'Global').click();
  assert.equal(await commit.inputValue(), 'A global-only commit prompt.');
  await scope('commit-message', 'Project').click();
  assert.equal(await commit.inputValue(), '', 'Switching scope preserves an unsaved invalid draft.');
  await row('commit-message').getByRole('alert').getByText('Enter a prompt of at most 12,000 characters without null bytes.', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => window.draftScopeTest.get().project.commitPrompt), 'A project-only commit prompt.');
  assert.deepEqual(await page.evaluate(() => window.draftScopeTest.sidecar()), settingsBeforeSwitch, 'Prompt scope switches do not change model tiers or automatic execution.');
  assert.deepEqual(errors, []); assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({ ok: true, mockedOnly: true, projectOverrides: true, globalInheritance: true, restoreGlobal: true, crossProjectEvents: true, pendingScopeChange: true, independentPromptScopes: true, scopeWriteIsolation: true, invalidDraftPreserved: true, wholeFunctionReset: true, isolatedDefaults: true, partialFailureAndRetry: true }));
} finally { await browser.close(); }

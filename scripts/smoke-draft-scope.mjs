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
    const listeners = new Set();
    const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
    const state = () => structuredClone({ global, project, effective: { ...global, ...project }, repositoryPath: '/project/a' });
    window.draftScopeTest = { delay: false, get: state, release: () => { deferred?.(); deferred = undefined; }, emit, global: update => { global = { ...global, ...update }; emit({ type: 'settings-changed', drafts: global }); } };
    window.desktop = {
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }), onAgentEvent: callback => { listeners.add(callback); return () => listeners.delete(callback); },
      agentModels: async () => [], sidecar: { read: async () => ({ codex: { smart: {}, quick: {} }, claude: { smart: {}, quick: {} } }) },
      getDraftSettingsState: async () => state(), getDraftSettings: async () => global,
      setDraftSettings: async update => { global = { ...global, ...update }; emit({ type: 'settings-changed', drafts: global }); return structuredClone(global); },
      setProjectDraftSettings: async (path, update) => {
        assertPath(path);
        for (const [key, value] of Object.entries(update)) { if (value === null) delete project[key]; else project[key] = value; }
        emit({ type: 'settings-changed', projectDrafts: { repositoryPath: path, overrides: project } });
        const result = state(); if (window.draftScopeTest.delay) await new Promise(resolve => { deferred = resolve; }); return result;
      },
    };
    function assertPath(path) { if (path !== '/project/a') throw new Error('Wrong project'); }
  }, DEFAULT_DRAFT_SETTINGS);
  await page.addScriptTag({ content: code.outputFiles[0].text });
  const commit = page.locator('#draft-commitPrompt'), branch = page.locator('#draft-branchPrompt');
  await commit.waitFor(); assert.equal(await commit.inputValue(), DEFAULT_DRAFT_SETTINGS.commitPrompt);
  await page.getByRole('button', { name: 'Project', exact: true }).click();
  await branch.fill('Use fix/ for branch names.'); await page.getByRole('heading').click();
  await page.waitForFunction(() => document.querySelector('#draft-branchPrompt').disabled === false);
  assert.equal(await page.evaluate(() => window.draftScopeTest.get().project.branchPrompt), 'Use fix/ for branch names.');
  await page.evaluate(() => window.draftScopeTest.global({ commitPrompt: 'Updated global commit.', branchPrompt: 'Updated global branch.' }));
  await page.waitForFunction(() => document.querySelector('#draft-commitPrompt').value === 'Updated global commit.');
  assert.equal(await commit.inputValue(), 'Updated global commit.'); assert.equal(await branch.inputValue(), 'Use fix/ for branch names.');
  await page.evaluate(() => window.draftScopeTest.emit({ type: 'settings-changed', projectDrafts: { repositoryPath: '/project/b', overrides: { branchPrompt: 'Wrong project' } } }));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await branch.inputValue(), 'Use fix/ for branch names.');
  await page.getByRole('button', { name: 'Use Global', exact: true }).nth(2).click();
  await page.waitForFunction(() => document.querySelector('#draft-branchPrompt').value === 'Updated global branch.');
  assert.deepEqual(await page.evaluate(() => window.draftScopeTest.get().project), {});
  await page.evaluate(() => { window.draftScopeTest.delay = true; });
  await branch.fill('Delayed project prompt.'); await page.getByRole('heading').click();
  await page.getByRole('button', { name: 'Global', exact: true }).click();
  await page.evaluate(() => { window.draftScopeTest.global({ branchPrompt: 'Newest global prompt.' }); window.draftScopeTest.delay = false; window.draftScopeTest.release(); });
  await page.waitForFunction(() => document.querySelector('#draft-branchPrompt').value === 'Newest global prompt.');
  await page.getByRole('button', { name: 'Project', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#draft-branchPrompt').value === 'Delayed project prompt.');
  assert.equal(await branch.inputValue(), 'Delayed project prompt.');
  assert.deepEqual(errors, []); assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({ ok: true, mockedOnly: true, projectOverrides: true, globalInheritance: true, restoreGlobal: true, crossProjectEvents: true, pendingScopeChange: true }));
} finally { await browser.close(); }

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { DEFAULT_DRAFT_SETTINGS } from '../src/shared/draft-settings.ts';

const root = resolve('dist/renderer');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const file = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
  try { const bytes = await readFile(file); response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }).end(bytes); }
  catch { response.writeHead(404).end(); }
});
let browser, page;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  page = await browser.newPage({ viewport: { width: 1280, height: 950 } });
  page.setDefaultTimeout(15000);
  const errors = [], requests = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
  await page.route('**/*', route => { const url = new URL(route.request().url()); if (url.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(url.protocol)) return route.continue(); requests.push(url.href); return route.abort(); });
  await page.addInitScript(defaultDraftSettings => {
    const listeners = new Set();
    const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
    const efforts = values => values.map(reasoningEffort => ({ reasoningEffort, description: `${reasoningEffort} effort` }));
    const model = (name, isDefault, values) => ({ id: name, model: name, displayName: name, description: `${name} description`, isDefault, defaultReasoningEffort: values[0], supportedReasoningEfforts: efforts(values) });
    const catalogs = { codex: [model('Codex default', true, ['medium', 'high']), model('Codex fast', false, ['low', 'medium'])], claude: [model('Claude default', true, ['high', 'max']), model('Claude quick', false, ['low', 'medium'])] };
    const actions = ['explanation', 'step-review', 'step-summary', 'conversation-title', 'commit-message', 'pr-description', 'branch-name'];
    let settings = JSON.parse(localStorage.getItem('sidecar-fixture') ?? '{"codex":{"smart":{},"quick":{}},"claude":{"smart":{},"quick":{}}}');
    for (const profiles of Object.values(settings)) profiles.automatic ??= Object.fromEntries(actions.filter(action => action !== 'step-review').map(action => [action, true]));
    const persist = () => localStorage.setItem('sidecar-fixture', JSON.stringify(settings));
    const state = window.sidecarTest = { emit, writes: [], catalogs: [], mainWrites: [], fail: false, failRead: false, failCatalog: '', delayed: '', releases: [], delayWrite: false, releaseWrite: null, delayRead: false, releaseRead: null, delayResponse: false, releaseResponse: null, external(next) { settings = structuredClone(next); persist(); emit({ type: 'settings-changed', sidecar: settings }); } };
    window.desktop = {
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }), getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      getDraftSettings: async () => structuredClone(defaultDraftSettings),
      getDraftSettingsState: async repositoryPath => ({ global: structuredClone(defaultDraftSettings), project: {}, effective: structuredClone(defaultDraftSettings), repositoryPath }),
      getCommitSigning: async () => ({ enabled: false, format: 'openpgp', key: '', program: '' }),
      getTheme: async () => ({ mode: 'light', customCss: '' }), getCaffeine: async () => false,
      agentState: async () => ({ phase: 'idle', canSteer: false, queue: [] }),
      listConversations: async () => [], currentConversation: async () => null, conversationScope: async () => 'draft:sidecar',
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [{ id: 'codex', installed: true, authenticated: true }, { id: 'claude', installed: true, authenticated: true }], github: { installed: false, authenticated: false }, recentPaths: [], profile: { path: '/sidecar-profile', explicit: false } }),
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      agentModels: async harness => { state.catalogs.push(harness); const result = structuredClone(catalogs[harness]); if (state.delayed === harness) await new Promise(resolve => state.releases.push(resolve)); if (state.failCatalog === harness) throw new Error('Catalog fixture failed'); return result; },
      setAgentSelection: async (...args) => { state.mainWrites.push(args); throw new Error('Sidecars must not write the main agent selection.'); },
      secrets: { list: async () => [] },
      approvals: {
        read: async () => null,
        readDefaults: async () => ({ defaultMode: 'default' }),
        setDefaultMode: async mode => ({ defaultMode: mode }),
      },
      sidecar: {
        read: async () => { const result = structuredClone(settings); if (state.delayRead) await new Promise(resolve => { state.releaseRead = resolve; }); if (state.failRead) throw new Error('Settings fixture failed'); return result; },
        write: async (harness, tier, update) => {
          state.writes.push({ harness, tier, update: structuredClone(update) });
          if (state.delayWrite) await new Promise(resolve => { state.releaseWrite = resolve; });
          if (state.fail) throw new Error('Sidecar save fixture failed');
          const { actions: selected, automatic, inherit, ...profile } = update;
          const prior = settings[harness];
          settings = { ...settings, [harness]: { ...prior, [tier]: { ...(tier === 'guardrail' ? prior.guardrail ?? prior.smart : prior[tier]), ...profile }, ...(selected ? { assignments: Object.fromEntries(actions.map(action => [action, selected.includes(action) ? tier : tier === 'smart' ? 'quick' : 'smart'])) } : {}), ...(automatic ? { automatic: { ...prior.automatic, ...automatic } } : {}) } };
          if (inherit) delete settings[harness].guardrail;
          persist();
          const result = structuredClone(settings); emit({ type: 'settings-changed', sidecar: settings });
          if (state.delayResponse) await new Promise(resolve => { state.releaseResponse = resolve; });
          return result;
        },
      },
    };
  }, DEFAULT_DRAFT_SETTINGS);
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const dialog = page.getByRole('dialog'), tab = dialog.getByRole('tab', { name: 'Sidecar agent', exact: true });
  await dialog.getByRole('tab', { name: 'General', exact: true }).focus(); await page.keyboard.press('End');
  assert.equal(await dialog.getByRole('tab', { name: 'Data profile', exact: true }).getAttribute('aria-selected'), 'true');
  await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft');
  assert.equal(await tab.getAttribute('aria-selected'), 'true');
  assert.equal(await tab.evaluate(node => node === document.activeElement), true);
  const smart = dialog.locator('[data-part="sidecar-smart"]'), quick = dialog.locator('[data-part="sidecar-quick"]'), guardrail = dialog.locator('[data-part="sidecar-guardrail"]');
  const sidecarPanel = dialog.locator('#settings-sidecar'), approvalsPanel = dialog.locator('#settings-approvals');
  const approvalsTab = dialog.locator('#settings-approvals-tab');
  const codexTab = sidecarPanel.getByRole('tab', { name: 'Codex', exact: true }), claudeTab = sidecarPanel.getByRole('tab', { name: 'Claude Code', exact: true });
  const guardrailCodexTab = approvalsPanel.getByRole('tab', { name: 'Codex', exact: true }), guardrailClaudeTab = approvalsPanel.getByRole('tab', { name: 'Claude Code', exact: true });
  const model = card => card.getByRole('button', { name: 'Model', exact: true });
  const effort = card => card.getByRole('button', { name: 'Thinking effort', exact: true });
  const chooseModel = async (card, name) => { await model(card).click(); await dialog.getByRole('option', { name, exact: true }).click(); await model(card).getByText(name, { exact: true }).waitFor(); };
  const chooseEffort = async (card, name) => { await effort(card).click(); await dialog.getByRole('option', { name, exact: true }).click(); await effort(card).getByText(name, { exact: true }).waitFor(); };
  const external = settings => page.evaluate(settings => window.sidecarTest.external(settings), settings);
  const configured = { codex: { smart: { model: 'Codex default', effort: 'high' }, quick: { model: 'Codex fast', effort: 'medium' } }, claude: { smart: { model: 'Claude default', effort: 'max' }, quick: { model: 'Claude quick', effort: 'medium' } } };
  const defaultAutomatic = Object.fromEntries(['explanation', 'step-summary', 'conversation-title', 'commit-message', 'pr-description', 'branch-name'].map(action => [action, true]));
  configured.codex.automatic = { ...defaultAutomatic }; configured.claude.automatic = { ...defaultAutomatic };
  await model(smart).getByText('Agent default', { exact: true }).waitFor(); await model(quick).getByText('Agent default', { exact: true }).waitFor();
  assert.equal(await codexTab.getAttribute('aria-selected'), 'true');
  assert.equal(await page.evaluate(() => window.sidecarTest.writes.length), 0);
  assert.equal(await dialog.locator('[data-part="sidecar-settings"] select').count(), 0);
  const functions = dialog.locator('[data-part="sidecar-functions"]');
  const functionRow = action => functions.locator(`[data-action="${action}"]`);
  assert.equal(await sidecarPanel.locator('[data-part="sidecar-guardrail"]').count(), 0, 'Guardrail is configured in the Approvals settings tab.');
  assert.equal(await functionRow('explanation').getByRole('button', { name: 'Smart model', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await functions.locator('[data-action]').count(), 7);
  assert.equal(await functionRow('branch-name').getByRole('button', { name: 'Simple model', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await functionRow('branch-name').getByRole('checkbox', { name: 'Automatic', exact: true }).isChecked(), true);
  await quick.getByText('Simple model', { exact: true }).waitFor();
  await model(smart).click();
  const menu = dialog.getByRole('listbox', { name: 'Model', exact: true }); await menu.waitFor();
  assert.equal(await menu.evaluate(node => node.closest('dialog')?.open), true, 'The popup must be inside the modal top layer.');
  await page.keyboard.press('Home'); await page.keyboard.press('Enter');
  await model(smart).getByText('Codex default', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.sidecarTest.writes[0]), { harness: 'codex', tier: 'smart', update: { model: 'Codex default', effort: 'medium' } });
  await chooseEffort(smart, 'High'); await chooseModel(quick, 'Codex fast'); await chooseEffort(quick, 'Medium');
  const writesBeforeTab = await page.evaluate(() => window.sidecarTest.writes.length);
  await claudeTab.click(); await model(smart).getByText('Agent default', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.sidecarTest.writes.length), writesBeforeTab, 'Changing provider tabs only chooses which settings to edit.');
  await chooseModel(smart, 'Claude default'); await chooseEffort(smart, 'Maximum');
  await chooseModel(quick, 'Claude quick'); await chooseEffort(quick, 'Medium');
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('sidecar-fixture'))), configured);
  await codexTab.click(); await model(smart).getByText('Codex default', { exact: true }).waitFor(); await model(quick).getByText('Codex fast', { exact: true }).waitFor();
  assert.equal(await effort(smart).innerText(), 'High'); assert.equal(await effort(quick).innerText(), 'Medium');
  assert.deepEqual(await page.evaluate(() => window.sidecarTest.mainWrites), []);

  await model(smart).click(); await page.keyboard.press('Escape'); await menu.waitFor({ state: 'hidden' });
  assert.equal(await dialog.isVisible(), true, 'Escape closes the model popup before the settings dialog.');
  await model(smart).click(); await dialog.getByRole('heading', { name: 'Settings', exact: true }).click(); await menu.waitFor({ state: 'hidden' });
  await page.evaluate(() => { window.sidecarTest.fail = true; });
  await model(smart).click(); await dialog.getByRole('option', { name: 'Codex fast', exact: true }).click();
  await smart.getByRole('alert').getByText('Sidecar save fixture failed').waitFor();
  assert.equal(await model(smart).innerText(), 'Codex default');
  await page.evaluate(() => { window.sidecarTest.fail = false; });
  await chooseModel(smart, 'Codex fast'); await smart.getByRole('alert').waitFor({ state: 'hidden' });
  await external(configured); await model(smart).getByText('Codex default', { exact: true }).waitFor();

  await claudeTab.click(); await model(smart).getByText('Claude default', { exact: true }).waitFor();
  await page.evaluate(() => { window.sidecarTest.delayed = 'codex'; });
  await codexTab.click(); await page.waitForFunction(() => window.sidecarTest.releases.length > 0);
  await claudeTab.click(); await model(smart).getByText('Claude default', { exact: true }).waitFor();
  await page.evaluate(() => { window.sidecarTest.delayed = ''; window.sidecarTest.releases.splice(0).forEach(resolve => resolve()); });
  assert.equal(await model(smart).innerText(), 'Claude default', 'Late catalogs must not replace the selected provider.');
  assert.equal(await model(quick).innerText(), 'Claude quick');

  await page.evaluate(() => { window.sidecarTest.failCatalog = 'claude'; });
  await smart.getByRole('button', { name: 'Refresh models', exact: true }).click(); await smart.getByRole('alert').getByText('Catalog fixture failed').waitFor();
  await page.evaluate(() => { window.sidecarTest.failCatalog = ''; });
  await smart.getByRole('button', { name: 'Refresh models', exact: true }).click(); await model(smart).getByText('Claude default', { exact: true }).waitFor();
  await external({ ...configured, claude: { ...configured.claude, smart: { model: 'Retired model', effort: 'max' } } });
  await model(smart).getByText('Retired model', { exact: true }).waitFor();
  await smart.getByRole('alert').getByText('The saved model is no longer in this agent’s catalog. Choose an available model.').waitFor();
  await chooseModel(smart, 'Claude quick'); await smart.getByRole('alert').waitFor({ state: 'hidden' });
  await external({ ...configured, claude: { ...configured.claude, smart: { model: 'Claude quick', effort: 'max' } } });
  await effort(smart).getByText('max', { exact: true }).waitFor();
  await smart.getByRole('alert').getByText('The saved reasoning effort is unavailable for this model. Choose an available effort.').waitFor();
  await chooseEffort(smart, 'Medium');

  await dialog.getByRole('tab', { name: 'General', exact: true }).click();
  await page.evaluate(() => { window.sidecarTest.failRead = true; });
  await tab.click(); await dialog.getByRole('alert').getByText('Settings fixture failed').waitFor();
  await page.evaluate(() => { window.sidecarTest.failRead = false; });
  await dialog.getByRole('button', { name: 'Retry', exact: true }).click(); await model(smart).getByText('Codex default', { exact: true }).waitFor();

  await dialog.getByRole('tab', { name: 'General', exact: true }).click();
  await page.evaluate(() => { window.sidecarTest.delayRead = true; });
  await tab.click(); await page.waitForFunction(() => !!window.sidecarTest.releaseRead);
  await external({ ...configured, codex: { ...configured.codex, smart: { model: 'Codex fast', effort: 'low' } } });
  await page.evaluate(() => { window.sidecarTest.delayRead = false; window.sidecarTest.releaseRead(); window.sidecarTest.releaseRead = null; });
  await model(smart).getByText('Codex fast', { exact: true }).waitFor();
  assert.equal(await effort(smart).innerText(), 'Low', 'A late settings read must not overwrite external settings.');
  await external(configured);

  const beforeSave = await dialog.boundingBox();
  const catalogsBeforeSave = await page.evaluate(() => window.sidecarTest.catalogs.length);
  await smart.evaluate(node => { window.sidecarCardBeforeSave = node; window.sidecarModelBeforeSave = node.querySelector('[data-kind="model"]'); });
  await page.evaluate(() => { window.sidecarTest.delayWrite = true; });
  await functionRow('step-review').getByRole('button', { name: 'Smart model', exact: true }).click();
  await page.waitForFunction(() => !!window.sidecarTest.releaseWrite);
  assert.equal(await functionRow('step-review').getByRole('button', { name: 'Smart model', exact: true }).getAttribute('aria-pressed'), 'true');
  await functionRow('step-summary').getByRole('button', { name: 'Smart model', exact: true }).click();
  assert.ok(await model(smart).isEnabled()); assert.ok(await model(quick).isEnabled());
  assert.equal(await smart.evaluate(node => node === window.sidecarCardBeforeSave && node.querySelector('[data-kind="model"]') === window.sidecarModelBeforeSave), true);
  assert.equal(await page.evaluate(() => window.sidecarTest.catalogs.length), catalogsBeforeSave);
  const duringSave = await dialog.boundingBox(); assert.equal(duringSave.height, beforeSave.height); assert.equal(duringSave.y, beforeSave.y);
  await page.evaluate(() => { window.sidecarTest.delayWrite = false; window.sidecarTest.releaseWrite(); window.sidecarTest.releaseWrite = null; });
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.assignments?.['step-summary'] === 'smart');
  await smart.locator('.sidecar-saving').waitFor({ state: 'hidden' });
  await functionRow('step-review').getByRole('button', { name: 'Simple model', exact: true }).click();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.assignments?.['step-review'] === 'quick');
  await page.evaluate(() => { window.sidecarTest.fail = true; });
  await functionRow('pr-description').getByRole('button', { name: 'Smart model', exact: true }).click();
  await smart.getByRole('alert').getByText('Sidecar save fixture failed').waitFor();
  assert.equal(await functionRow('pr-description').getByRole('button', { name: 'Simple model', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => { window.sidecarTest.fail = false; });
  await functionRow('step-summary').getByRole('button', { name: 'Simple model', exact: true }).click();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.assignments?.['step-summary'] === 'quick');
  await external(configured);

  await approvalsTab.click();
  assert.equal(await guardrail.getByRole('checkbox').count(), 0, 'Guardrail review is controlled by the conversation approval mode.');
  await guardrail.getByText('Currently follows the Smart model.', { exact: false }).waitFor();
  await model(guardrail).getByText('Codex default', { exact: true }).waitFor();
  await model(guardrail).click();
  const guardrailMenu = dialog.getByRole('listbox', { name: 'Model', exact: true });
  await guardrailMenu.waitFor();
  assert.equal(await guardrailMenu.evaluate(node => node.closest('dialog')?.open), true, 'Guardrail models remain in the modal top layer.');
  await guardrailMenu.getByRole('option', { name: 'Codex fast', exact: true }).click();
  await chooseEffort(guardrail, 'Medium');
  await guardrail.getByText('Uses its own model settings for approval reviews.', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.smart), configured.codex.smart);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.guardrail), { model: 'Codex fast', effort: 'medium' });
  await guardrail.getByRole('button', { name: 'Use agent default', exact: true }).click();
  await model(guardrail).getByText('Agent default', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.guardrail), {});
  await guardrail.getByRole('button', { name: 'Follow Smart model', exact: true }).click();
  await model(guardrail).getByText('Codex default', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.guardrail), undefined);
  await chooseModel(guardrail, 'Codex fast'); await chooseEffort(guardrail, 'Medium');
  configured.codex.guardrail = { model: 'Codex fast', effort: 'medium' };
  await guardrailClaudeTab.click(); await model(guardrail).getByText('Claude default', { exact: true }).waitFor();
  await chooseModel(guardrail, 'Claude quick'); await chooseEffort(guardrail, 'Low');
  configured.claude.guardrail = { model: 'Claude quick', effort: 'low' };
  await guardrailCodexTab.click(); await model(guardrail).getByText('Codex fast', { exact: true }).waitFor();
  assert.equal(await effort(guardrail).innerText(), 'Medium');

  await tab.click();

  await page.evaluate(() => { window.sidecarTest.delayWrite = true; });
  await chooseModel(smart, 'Codex fast');
  await page.waitForFunction(() => !!window.sidecarTest.releaseWrite);
  await chooseEffort(smart, 'Medium');
  await page.evaluate(() => { window.sidecarTest.delayWrite = false; window.sidecarTest.releaseWrite(); window.sidecarTest.releaseWrite = null; });
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.smart.effort === 'medium');
  await smart.locator('.sidecar-saving').waitFor({ state: 'hidden' });
  assert.equal(await model(smart).innerText(), 'Codex fast');
  assert.equal(await effort(smart).innerText(), 'Medium', 'Edits made during a save are persisted in order.');
  await external(configured);
  await page.evaluate(() => { window.sidecarTest.delayResponse = true; });
  await chooseModel(smart, 'Codex fast'); await page.waitForFunction(() => !!window.sidecarTest.releaseResponse);
  await external({ ...configured, codex: { ...configured.codex, smart: { model: 'Codex default', effort: 'medium' } } });
  await page.evaluate(() => { window.sidecarTest.delayResponse = false; window.sidecarTest.releaseResponse(); window.sidecarTest.releaseResponse = null; });
  await smart.locator('.sidecar-saving').waitFor({ state: 'hidden' });
  assert.equal(await model(smart).innerText(), 'Codex default', 'A late save response must not overwrite a newer external update.');
  assert.equal(await effort(smart).innerText(), 'Medium');
  configured.codex.assignments = { 'explanation': 'smart', 'step-review': 'quick', 'step-summary': 'quick', 'conversation-title': 'quick', 'commit-message': 'quick', 'pr-description': 'quick', 'branch-name': 'quick' };
  await external(configured);

  const branchAutomatic = functionRow('branch-name').getByRole('checkbox', { name: 'Automatic', exact: true });
  await functionRow('branch-name').getByRole('button', { name: 'Smart model', exact: true }).click();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.assignments['branch-name'] === 'smart');
  await branchAutomatic.uncheck();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.automatic['branch-name'] === false);
  assert.equal(await page.evaluate(() => window.sidecarTest.writes.at(-1).update.automatic['branch-name']), false, 'Disabling automatic branch names writes an explicit false value.');
  await branchAutomatic.check();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.automatic['branch-name'] === true);
  await branchAutomatic.uncheck();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.automatic['branch-name'] === false);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('sidecar-fixture')).codex.automatic['commit-message']), true, 'Disabling branch names preserves other automatic functions.');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('sidecar-fixture')).claude.automatic['branch-name']), true, 'Automatic branch names remain independent between providers.');
  configured.codex.assignments['branch-name'] = 'smart'; configured.codex.automatic['branch-name'] = false;

  const conversation = harness => page.evaluate(harness => {
    window.sidecarTest.emit({ type: 'repository', repository: { path: `/sidecar-${harness}`, repositoryPath: '/sidecar', name: 'Sidecar fixture', branch: 'main', harness, head: '', ahead: 0, behind: 0, files: [], filePaths: [], branches: [], commits: [], steps: [] } });
    window.sidecarTest.emit({ type: 'conversation', history: null, scopeId: `draft:sidecar-${harness}` });
  }, harness);
  await conversation('claude'); await claudeTab.waitFor();
  await page.waitForFunction(() => document.querySelector('#settings-sidecar [role=tab][id$="-claude"]')?.getAttribute('aria-selected') === 'true');
  await model(smart).getByText('Claude default', { exact: true }).waitFor(); await model(quick).getByText('Claude quick', { exact: true }).waitFor();
  await codexTab.click(); await model(smart).getByText('Codex default', { exact: true }).waitFor();
  await conversation('codex'); await page.waitForFunction(() => document.querySelector('[data-part="statusbar"]')?.textContent.includes('/sidecar-codex')); await page.waitForFunction(() => document.querySelector('#settings-sidecar [role=tab][id$="-codex"]')?.getAttribute('aria-selected') === 'true');
  await conversation('claude'); await page.waitForFunction(() => document.querySelector('[data-part="statusbar"]')?.textContent.includes('/sidecar-claude')); await page.waitForFunction(() => document.querySelector('#settings-sidecar [role=tab][id$="-claude"]')?.getAttribute('aria-selected') === 'true');
  await model(smart).getByText('Claude default', { exact: true }).waitFor();
  await tab.focus(); await page.keyboard.press('Home'); assert.equal(await dialog.getByRole('tab', { name: 'General', exact: true }).getAttribute('aria-selected'), 'true');
  await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await model(smart).getByText('Claude default', { exact: true }).waitFor();
  await codexTab.focus(); await page.keyboard.press('End'); assert.equal(await claudeTab.getAttribute('aria-selected'), 'true');
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await page.reload(); await page.getByRole('button', { name: 'Settings', exact: true }).click(); await tab.click();
  await model(smart).getByText('Codex default', { exact: true }).waitFor(); await model(quick).getByText('Codex fast', { exact: true }).waitFor();
  assert.equal(await functionRow('explanation').getByRole('button', { name: 'Smart model', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await functionRow('branch-name').getByRole('button', { name: 'Smart model', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await branchAutomatic.isChecked(), false, 'Explicitly disabled automatic branch naming survives reload.');
  await claudeTab.click(); await model(smart).getByText('Claude default', { exact: true }).waitFor(); await model(quick).getByText('Claude quick', { exact: true }).waitFor();
  assert.equal(await branchAutomatic.isChecked(), true);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('sidecar-fixture'))), configured);
  assert.deepEqual(await page.evaluate(() => window.sidecarTest.mainWrites), []);
  await mkdir('artifacts', { recursive: true }); await page.screenshot({ path: 'artifacts/sidecar-settings.png' });
  await model(smart).click(); await page.screenshot({ path: 'artifacts/sidecar-model-menu.png' }); await page.keyboard.press('Escape');
  await approvalsTab.click(); await guardrailCodexTab.click(); await model(guardrail).getByText('Codex fast', { exact: true }).waitFor();
  assert.equal(await effort(guardrail).innerText(), 'Medium');
  await guardrailClaudeTab.click(); await model(guardrail).getByText('Claude quick', { exact: true }).waitFor();
  assert.equal(await effort(guardrail).innerText(), 'Low');
  await guardrail.scrollIntoViewIfNeeded(); await page.screenshot({ path: 'artifacts/guardrail-settings.png' });
  await page.setViewportSize({ width: 980, height: 650 });
  await model(guardrail).click();
  const compactGuardrailMenu = dialog.getByRole('listbox', { name: 'Model', exact: true });
  await compactGuardrailMenu.waitFor();
  assert.ok(await compactGuardrailMenu.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    return bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
  }), 'Guardrail models are visible in a compact window.');
  await page.keyboard.press('Escape');
  assert.equal(await model(guardrail).evaluate(node => node === document.activeElement), true);
  await page.screenshot({ path: 'artifacts/guardrail-settings-compact.png' });
  assert.deepEqual(errors, []); assert.deepEqual(requests, []);
  console.log(JSON.stringify({ ok: true, mockedOnly: true, withoutRepository: true, sixProfiles: true, guardrailApprovalSettings: true, branchNamingAssignment: true, automaticBranchNaming: true, independentGuardrail: true, guardrailInheritance: true, explicitHarnessWrites: true, conversationHarnessFollow: true, independentMainAgent: true, providerDefaults: true, modelAndEffort: true, modalPortal: true, keyboardTabs: true, saveFailure: true, exclusiveAssignments: true, optimisticQueuedSaves: true, stableDialogDuringSave: true, externalUpdates: true, staleCatalogs: true, catalogRetry: true, persistedSettings: true }));
} catch (error) {
  await mkdir('artifacts', { recursive: true }); await page?.screenshot({ path: 'artifacts/smoke-sidecar-failure.png' });
  console.error(await page?.evaluate(() => ({ body: document.body.innerText.slice(0, 3500) })));
  throw error;
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }

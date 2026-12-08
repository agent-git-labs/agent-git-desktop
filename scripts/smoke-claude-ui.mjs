import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const root = resolve('dist/renderer');
const mimeTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const path = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!path.startsWith(root + sep)) { response.writeHead(403).end(); return; }
  try { response.writeHead(200, { 'Content-Type': mimeTypes[extname(path)] ?? 'application/octet-stream' }).end(await readFile(path)); }
  catch { response.writeHead(404).end(); }
});

let browser;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  page.setDefaultTimeout(15000);
  const errors = [], externalRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    externalRequests.push(url.origin); return route.abort();
  });
  await page.addInitScript(() => {
    const now = '2026-12-04T12:00:00Z', repositoryPath = '/claude-ui/repository';
    const baseRepository = { name: 'Harness UI test', repositoryPath, branch: 'agent-git/conversation-test', logicalBranch: 'main', head: 'abc123', ahead: 0, behind: 0, files: [], filePaths: [], branches: [{ name: 'main', current: true, remote: false }], commits: [], steps: [] };
    const efforts = values => values.map(reasoningEffort => ({ reasoningEffort, description: `${reasoningEffort} effort` }));
    const catalogs = Object.fromEntries(['codex', 'claude'].map(harness => [harness, [
      { id: `${harness}-a`, model: `${harness}-a`, displayName: `${harness === 'codex' ? 'Codex' : 'Claude'} A`, description: `${harness} first model`, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: efforts(['low', 'medium', 'high']) },
      { id: `${harness}-b`, model: `${harness}-b`, displayName: `${harness === 'codex' ? 'Codex' : 'Claude'} B`, description: `${harness} second model`, isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: efforts(['high', 'xhigh']) },
    ]]));
    const selections = { codex: { model: 'codex-b', effort: 'xhigh' }, claude: { model: 'claude-a', effort: 'medium' } };
    const histories = {};
    function history(id, title, harness, messages = []) {
      const localId = id.startsWith('draft:') ? id : `draft:${id}`;
      return { thread: { id, localId, threadId: id.startsWith('draft:') ? undefined : id, title, preview: title, cwd: `/claude-ui/${localId.replace(':', '-')}`, repositoryPath, branch: 'main', harness, createdAt: now, updatedAt: now, source: id.startsWith('draft:') ? 'local' : harness === 'codex' ? 'appServer' : 'claude' }, messages, notifications: [] };
    }
    histories['draft:new'] = history('draft:new', 'New conversation', 'codex');
    for (const harness of ['codex', 'claude']) {
      const id = `${harness}-saved`;
      histories[id] = history(id, `Saved ${harness === 'codex' ? 'Codex' : 'Claude'} discussion`, harness, [{ id: `${id}-reply`, role: 'assistant', text: `Restored ${harness} response.`, createdAt: now }]);
    }
    let current = 'draft:new', ordinal = 0, state = { phase: 'idle', queue: [], canSteer: false };
    const calls = [], listeners = new Set();
    const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
    const repository = () => ({ ...baseRepository, path: histories[current].thread.cwd, harness: histories[current].thread.harness, localConversationId: histories[current].thread.localId, conversationId: current });
    const update = changes => { state = { ...state, ...changes }; emit({ type: 'state', state }); };
    const activate = () => { emit({ type: 'repository', repository: repository() }); emit({ type: 'conversation', history: histories[current], scopeId: current }); };
    const record = (method, input) => calls.push({ method, input: structuredClone(input) });
    window.claudeUiTest = {
      calls, selections, histories, emit, update, catalogs, deferCatalog: '', catalogReleases: [],
      finish: () => {
        const message = { id: `assistant-${++ordinal}`, role: 'assistant', text: 'Claude completed the local test.', createdAt: now };
        histories[current].messages.push(message); emit({ type: 'message', message });
        update({ phase: 'idle', canSteer: false, queue: [] }); emit({ type: 'finished', outcome: 'completed' });
      },
    };
    window.desktop = {
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }),
      getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: ['codex', 'claude'].map(id => ({ id, installed: true, authenticated: true })), github: { installed: false, authenticated: false }, recentPaths: [] }),
      getTheme: async () => ({ mode: 'light', customCss: '' }),
      getCaffeine: async () => false,
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      openRepository: async () => repository(),
      refresh: async () => repository(),
      reportView: async () => {},
      agentState: async () => structuredClone(state),
      agentModels: async harness => {
        record('models', harness);
        if (!catalogs[harness]) throw new Error('Choose an explicit harness for model discovery.');
        if (window.claudeUiTest.deferCatalog === harness) await new Promise(resolve => window.claudeUiTest.catalogReleases.push(resolve));
        return structuredClone(catalogs[harness]);
      },
      getAgentSelection: async harness => { record('selection.read', harness); return structuredClone(selections[harness]); },
      setAgentSelection: async (selection, harness) => {
        record('selection.write', { selection, harness });
        if (!catalogs[harness]?.some(model => model.model === selection.model && model.supportedReasoningEfforts.some(effort => effort.reasoningEffort === selection.effort))) throw new Error('Model selection belongs to a different harness.');
        selections[harness] = structuredClone(selection);
        emit({ type: 'settings-changed', agent: selection, harness }); return structuredClone(selection);
      },
      setConversationHarness: async harness => {
        record('harness', harness);
        if (!current.startsWith('draft:') || histories[current].messages.length) throw new Error('The conversation has already started.');
        histories[current].thread.harness = harness;
        activate(); return repository();
      },
      listConversations: async () => Object.values(histories).map(value => structuredClone(value.thread)),
      currentConversation: async () => structuredClone(histories[current]),
      conversationScope: async () => current,
      selectConversation: async id => {
        if (state.phase !== 'idle' || state.queue.length) throw new Error('Stop the turn before switching conversations.');
        if (!id) {
          const harness = histories[current].thread.harness;
          id = `draft:new-${++ordinal}`; histories[id] = history(id, 'New conversation', harness);
        }
        if (!histories[id]) throw new Error('Unknown local test conversation.');
        current = id; record('conversation', id); activate(); return structuredClone(histories[current]);
      },
      searchConversations: async () => [],
      startAgent: async input => {
        record('start', input);
        if (input.harness !== histories[current].thread.harness) throw new Error('The task has the wrong harness.');
        const previous = histories[current];
        if (current.startsWith('draft:')) {
          delete histories[current]; current = `claude-started-${++ordinal}`;
          histories[current] = { ...previous, thread: { ...previous.thread, id: current, threadId: current, title: 'Started Claude task', source: 'claude' } };
          emit({ type: 'repository', repository: repository() }); emit({ type: 'thread', threadId: current });
        }
        const message = { id: `user-${++ordinal}`, role: 'user', text: input.prompt, createdAt: now };
        histories[current].messages.push(message); emit({ type: 'message', message });
        update({ phase: 'running', canSteer: true });
      },
      queueAgent: async request => { record('queue', request); update({ queue: [...state.queue, { id: `queue-${++ordinal}`, request, createdAt: now }] }); },
      removeQueuedAgent: async id => update({ queue: state.queue.filter(item => item.id !== id) }),
      cancelAgent: async () => update({ phase: 'idle', canSteer: false }),
    };
  });

  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-part="welcome-open"]').click().catch(async error => { console.error(await page.locator('body').innerText()); throw error; });
  const composer = page.locator('[data-part="composer"]');
  const model = composer.getByRole('button', { name: 'Model', exact: true });
  const effort = composer.getByRole('button', { name: 'Thinking effort', exact: true });
  const prompt = page.getByRole('textbox', { name: 'Task for the agent', exact: true });
  const selector = page.getByRole('combobox', { name: 'Select agent harness', exact: true });
  await model.getByText('Codex B', { exact: true }).waitFor();
  await effort.getByText('Extra high', { exact: true }).waitFor();
  assert.equal(await selector.inputValue(), 'codex');
  assert.equal(await selector.locator('option[value="claude"]').isDisabled(), false);
  await selector.selectOption('claude');
  await model.getByText('Claude A', { exact: true }).waitFor();
  await effort.getByText('Medium', { exact: true }).waitFor();
  assert.equal(await selector.inputValue(), 'claude');
  assert.deepEqual(await page.evaluate(() => window.claudeUiTest.calls.filter(call => call.method === 'harness').map(call => call.input)), ['claude']);

  await model.click();
  const modelMenu = page.getByRole('listbox', { name: 'Model', exact: true });
  assert.deepEqual(await modelMenu.getByRole('option').evaluateAll(items => items.map(item => item.dataset.value)), ['claude-a', 'claude-b']);
  await modelMenu.getByRole('option', { name: 'Claude B', exact: true }).click();
  await model.getByText('Claude B', { exact: true }).waitFor();
  await effort.click();
  await page.getByRole('listbox', { name: 'Thinking effort', exact: true }).getByRole('option', { name: 'Extra high', exact: true }).click();
  await effort.getByText('Extra high', { exact: true }).waitFor();
  await page.waitForFunction(() => window.claudeUiTest.selections.claude.model === 'claude-b' && window.claudeUiTest.selections.claude.effort === 'xhigh');
  assert.deepEqual(await page.evaluate(() => window.claudeUiTest.selections.codex), { model: 'codex-b', effort: 'xhigh' });

  await prompt.fill('Implement this task with Claude.');
  await page.getByRole('button', { name: 'Send task', exact: true }).click();
  await page.getByRole('button', { name: 'Send after this turn', exact: true }).waitFor();
  assert.equal(await selector.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.claudeUiTest.calls.find(call => call.method === 'start').input), { prompt: 'Implement this task with Claude.', harness: 'claude', model: 'claude-b', effort: 'xhigh', attachments: [] });
  await prompt.fill('Follow up in the same Claude conversation.');
  await page.getByRole('button', { name: 'Send after this turn', exact: true }).click();
  await page.locator('[data-part="pending-agent-message"]').getByText('Follow up in the same Claude conversation.', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.claudeUiTest.calls.find(call => call.method === 'queue').input), { prompt: 'Follow up in the same Claude conversation.', harness: 'claude', model: 'claude-b', effort: 'xhigh', attachments: [] });
  await page.evaluate(() => window.claudeUiTest.emit({ type: 'settings-changed', harness: 'codex', agent: { model: 'codex-a', effort: 'low' } }));
  await model.getByText('Claude B', { exact: true }).waitFor();
  await effort.getByText('Extra high', { exact: true }).waitFor();
  await page.locator('[data-part="pending-agent-message"]').getByRole('button', { name: 'Delete queued message', exact: true }).click();
  await page.evaluate(() => window.claudeUiTest.finish());
  await page.getByText('Claude completed the local test.', { exact: true }).waitFor();

  const selectConversation = async title => {
    await page.getByRole('button', { name: 'Conversations', exact: true }).click();
    await page.locator('[data-part="conversation-list"]').getByRole('button', { name: new RegExp(title) }).click();
  };
  await selectConversation('Saved Codex discussion');
  await page.getByText('Restored codex response.', { exact: true }).waitFor();
  await model.getByText('Codex B', { exact: true }).waitFor();
  assert.equal(await selector.count(), 0);
  await selectConversation('Saved Claude discussion');
  await page.getByText('Restored claude response.', { exact: true }).waitFor();
  await model.getByText('Claude B', { exact: true }).waitFor();
  await effort.getByText('Extra high', { exact: true }).waitFor();
  assert.equal(await selector.count(), 0);
  assert.equal(await page.locator('.message-assistant .message-meta strong').textContent(), 'Claude Code');

  await selectConversation('Saved Codex discussion');
  await model.getByText('Codex B', { exact: true }).waitFor();
  await page.evaluate(() => { window.claudeUiTest.deferCatalog = 'claude'; });
  await selectConversation('Saved Claude discussion');
  await page.waitForFunction(() => window.claudeUiTest.catalogReleases.length > 0);
  await selectConversation('Saved Codex discussion');
  await model.getByText('Codex B', { exact: true }).waitFor();
  await page.evaluate(() => { window.claudeUiTest.deferCatalog = ''; for (const release of window.claudeUiTest.catalogReleases.splice(0)) release(); });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await model.getByText('Codex B', { exact: true }).waitFor();
  await effort.getByText('Extra high', { exact: true }).waitFor();
  assert.equal(await page.locator('.message-assistant .message-meta strong').textContent(), 'Codex');
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('agent-git-model-selection-claude'))), { model: 'claude-b', effort: 'xhigh' });
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('agent-git-model-selection'))), { model: 'codex-b', effort: 'xhigh' });

  await selectConversation('Saved Claude discussion');
  await model.getByText('Claude B', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await selector.waitFor();
  assert.equal(await selector.inputValue(), 'claude');
  await selector.selectOption('codex');
  await model.getByText('Codex B', { exact: true }).waitFor();
  assert.equal(await selector.inputValue(), 'codex');
  await mkdir('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/claude-harness-workflow.png' });
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, mockedOnly: true, harnessSelection: true, separateModelsAndEfforts: true, claudeStartAndQueue: true, immutableStartedHarness: true, restoredHarness: true, staleCatalogIgnored: true, settingsIsolation: true }));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}

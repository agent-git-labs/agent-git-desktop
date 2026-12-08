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
  try { const bytes = await readFile(path); response.writeHead(200, { 'Content-Type': mimeTypes[extname(path)] ?? 'application/octet-stream' }).end(bytes); }
  catch { response.writeHead(404).end(); }
});
let browser;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
  await page.addInitScript(() => {
    const repository = { path: '/test', name: 'Chat test', branch: 'main', head: '', ahead: 0, behind: 0, files: [], filePaths: [], branches: [], commits: [], steps: [] };
    const efforts = values => values.map(reasoningEffort => ({ reasoningEffort, description: `${reasoningEffort} effort` }));
    const models = [
      { id: 'model-a', model: 'model-a', displayName: 'Model A', description: 'First model', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: efforts(['low', 'medium', 'high']) },
      { id: 'model-b', model: 'model-b', displayName: 'Model B', description: 'Second model', isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: efforts(['high', 'xhigh']) },
    ];
    const listeners = new Set();
    let state = { phase: 'idle', canSteer: false, queue: [] };
    let ordinal = 0;
    const calls = [];
    const emit = event => { for (const listener of listeners) listener(event); };
    const update = changes => { state = { ...state, ...changes }; emit({ type: 'state', state }); };
    const savedThreads = [
      { id: 'thread-saved', title: 'Saved workspace discussion', preview: 'Review the workspace design.', cwd: '/test', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-03T10:00:00Z', source: 'appServer' },
      { id: 'thread-earlier', title: 'Earlier implementation', preview: 'Explain the earlier approach.', cwd: '/test', createdAt: '2026-11-30T10:00:00Z', updatedAt: '2026-12-02T10:00:00Z', source: 'appServer' },
    ];
    const histories = Object.fromEntries(savedThreads.map(thread => [thread.id, { thread, messages: [{ id: `${thread.id}-message`, role: 'assistant', text: `${thread.title} was restored.`, createdAt: thread.createdAt }], notifications: [{ id: `${thread.id}-notification`, kind: 'plan', title: 'Saved plan', text: 'The previous plan is available.', status: 'completed', createdAt: thread.createdAt }] }]));
    const selectedThread = () => JSON.parse(localStorage.getItem('smoke-current-conversation') ?? 'null');
    window.chatTest = { calls, emit, update, get state() { return structuredClone(state); }, caffeineCalls: [], modelsFail: false, steerFail: false, modelsCalls: 0, deferInputSave: false, historyFail: false, listFail: false, selectFail: false, histories, repository };
    window.desktop = {
      sidecar: { read: async () => ({ codex: { smart: {}, quick: {} }, claude: { smart: {}, quick: {} } }) },
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }),
      getInputSettings: async () => { if (localStorage.getItem('smoke-defer-input-load')) await new Promise(resolve => { window.chatTest.releaseInputLoad = resolve; }); return JSON.parse(localStorage.getItem('smoke-input-settings') ?? '{"sendShortcut":"mod-enter"}'); },
      getCommitSigning: async () => ({ enabled: false, format: 'openpgp', key: '', program: '' }),
      setInputSettings: async settings => { if (window.chatTest.deferInputSave) await new Promise(resolve => { window.chatTest.releaseInputSave = resolve; }); localStorage.setItem('smoke-input-settings', JSON.stringify(settings)); return settings; },
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [{ id: 'codex', installed: true, authenticated: true }], github: { installed: false, authenticated: false }, recentPaths: [] }),
      getTheme: async () => JSON.parse(localStorage.getItem('smoke-theme') ?? '{"mode":"light","customCss":""}'),
      setTheme: async settings => { localStorage.setItem('smoke-theme', JSON.stringify(settings)); return settings; },
      getCaffeine: async () => false,
      setCaffeine: async enabled => { window.chatTest.caffeineCalls.push(enabled); emit({ type: 'caffeine', enabled }); return enabled; },
      approvals: {
        read: async () => undefined,
        readDefaults: async () => ({ defaultMode: 'default' }),
        setDefaultMode: async mode => ({ defaultMode: mode }),
      },
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      openRepository: async () => repository,
      agentState: async () => state,
      agentModels: async () => { window.chatTest.modelsCalls++; if (window.chatTest.modelsFail) throw new Error('Model service unavailable'); return models; },
      listConversations: async () => { if (window.chatTest.listFail) throw new Error('Conversation list unavailable'); return savedThreads; },
      currentConversation: async () => {
        const history = histories[selectedThread()] ?? null;
        if (localStorage.getItem('smoke-defer-conversation-load')) await new Promise(resolve => { window.chatTest.releaseHistory = resolve; });
        if (window.chatTest.historyFail) throw new Error('Conversation history unavailable');
        return history;
      },
      conversationScope: async () => selectedThread() ?? 'draft:chat-smoke',
      selectConversation: async id => {
        if (window.chatTest.selectFail) throw new Error('Conversation selection failed');
        if (state.phase !== 'idle' || state.queue.length) throw new Error('Conversations cannot switch during a turn.');
        localStorage.setItem('smoke-current-conversation', JSON.stringify(id));
        return histories[id] ?? null;
      },
      startAgent: async input => { calls.push({ method: 'start', input }); update({ phase: 'running', canSteer: true }); emit({ type: 'message', message: { id: `user-${++ordinal}`, role: 'user', text: input.prompt, createdAt: new Date().toISOString() } }); },
      baseStatus: async () => {
        window.chatTest.baseStatusCalls = (window.chatTest.baseStatusCalls ?? 0) + 1;
        const status = window.chatTest.baseStatus ?? null;
        if (window.chatTest.deferBaseStatus) await new Promise(resolve => { window.chatTest.releaseBaseStatus = resolve; });
        return status;
      },
      gitOperation: async operation => {
        if (operation !== 'pull') throw new Error(`Unexpected Git operation: ${operation}`);
        const step = { id: 'manual-pull', title: 'Pull origin/main', actor: 'human', source: 'manual', conversationId: selectedThread() ?? 'draft:chat-smoke', createdAt: new Date().toISOString(), beforeTree: 'before', afterTree: 'after', baseHead: repository.head, files: [], outcome: 'completed', pull: { remote: 'origin', branch: 'main', head: window.chatTest.baseStatus.head } };
        repository.steps.push(step); repository.behind = 0;
        window.chatTest.baseStatus = null;
        emit({ type: 'repository', repository: structuredClone(repository) });
        return structuredClone(repository);
      },
      queueAgent: async request => { calls.push({ method: 'queue', input: request }); update({ queue: [...state.queue, { id: `queue-${++ordinal}`, request, createdAt: new Date().toISOString() }] }); },
      addAttachment: async ({ name, dataUrl }) => {
        if (window.chatTest.deferAttachment) await new Promise(resolve => { window.chatTest.releaseAttachment = resolve; });
        return { id: `image-${++ordinal}`, name, path: `/test/${name}`, kind: 'image', size: dataUrl.length, dataUrl };
      },
      holdQueuedAgent: async (id, editing) => {
        calls.push({ method: 'hold', id, editing });
        if (window.chatTest.holdFail) throw new Error('Queued message is no longer available');
        const entry = state.queue.find(item => item.id === id);
        if (!entry || entry.sending) throw new Error('Queued message is no longer available');
        update({ queue: state.queue.map(item => item.id === id ? { ...item, editing } : item) });
        return structuredClone({ ...entry, editing });
      },
      saveQueuedAgentEdit: async (id, content) => {
        calls.push({ method: 'save-edit', id, content: structuredClone(content) });
        if (window.chatTest.deferEdit) await new Promise(resolve => { window.chatTest.releaseEdit = resolve; });
        if (window.chatTest.editFail) throw new Error('Message edit could not be saved');
        if (!state.queue.some(item => item.id === id && item.editing && !item.sending)) throw new Error('Queued message is no longer available');
        update({ queue: state.queue.map(item => item.id === id ? { ...item, request: { ...item.request, ...structuredClone(content) }, editing: false } : item) });
      },
      steerAgent: async (prompt, queuedId, workspacePath, extras) => {
        calls.push({ method: 'steer', prompt, queuedId, workspacePath, ...(extras && Object.keys(extras).length ? { extras } : {}) });
        const entry = state.queue.find(item => item.id === queuedId), canSteer = state.canSteer;
        update({ canSteer: false, queue: state.queue.map(item => item.id === queuedId ? { ...item, sending: true } : item) });
        try {
          if (window.chatTest.deferSteer) await new Promise((resolve, reject) => { window.chatTest.releaseSteer = resolve; window.chatTest.rejectSteer = reject; });
          if (window.chatTest.steerFail) {
            update({ queue: state.queue.map(item => item.id === queuedId ? { ...item, deliveryUnconfirmed: true } : item) });
            throw new Error('Steer was rejected');
          }
          update({ queue: state.queue.filter(item => item.id !== queuedId) });
          if (entry) emit({ type: 'message', message: { id: `steered-${++ordinal}`, role: 'user', text: entry.request.prompt, attachments: entry.request.attachments, snippets: entry.request.snippets, createdAt: new Date().toISOString() } });
        } finally { update({ canSteer, queue: state.queue.map(item => item.id === queuedId ? { ...item, sending: false } : item) }); }
      },
      removeQueuedAgent: async id => { calls.push({ method: 'remove', id }); update({ queue: state.queue.filter(item => item.id !== id) }); },
      moveQueuedAgent: async (id, beforeId) => {
        calls.push({ method: 'move', id, beforeId });
        if (window.chatTest.moveFail) throw new Error('Queue order could not be saved');
        const entry = state.queue.find(item => item.id === id);
        if (!entry || (beforeId !== null && !state.queue.some(item => item.id === beforeId))) throw new Error('Queued message is no longer available');
        if (id === beforeId) return;
        const queue = state.queue.filter(item => item.id !== id);
        queue.splice(beforeId === null ? queue.length : queue.findIndex(item => item.id === beforeId), 0, entry);
        update({ queue });
      },
      cancelAgent: async () => { calls.push({ method: 'cancel' }); update({ phase: 'stopping', canSteer: false }); },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  assert.deepEqual(errors, [], 'The mocked application must initialize without page errors.');
  await page.locator('[data-part="welcome-open"]').click();
  const composer = page.locator('[data-part="composer"]');
  const model = composer.getByRole('button', { name: 'Model', exact: true });
  const effort = composer.getByRole('button', { name: 'Thinking effort', exact: true });
  const modelMenu = page.getByRole('listbox', { name: 'Model', exact: true });
  const effortMenu = page.getByRole('listbox', { name: 'Thinking effort', exact: true });
  const prompt = page.getByRole('textbox', { name: 'Task for the agent' });
  await model.getByText('Model A', { exact: true }).waitFor();
  assert.equal(await page.locator('.composer-area').getByText('Chat test', { exact: true }).count(), 0);
  assert.equal(await page.locator('[data-part="chat"]').getByRole('button', { name: 'Keep app awake', exact: true }).count(), 0);
  const caffeine = page.locator('[data-part="toolbar"]').getByRole('button', { name: 'Keep app awake', exact: true });
  assert.equal(await caffeine.getAttribute('aria-pressed'), 'false');
  await caffeine.click();
  await page.waitForFunction(() => document.querySelector('[data-part="toolbar"] [aria-label="Keep app awake"]')?.getAttribute('aria-pressed') === 'true');
  await caffeine.click();
  await page.waitForFunction(() => document.querySelector('[data-part="toolbar"] [aria-label="Keep app awake"]')?.getAttribute('aria-pressed') === 'false');
  assert.deepEqual(await page.evaluate(() => window.chatTest.caffeineCalls), [true, false]);

  await model.click();
  assert.equal(await modelMenu.getByRole('option', { name: 'Model A', exact: true }).getAttribute('aria-selected'), 'true');
  await page.keyboard.press('Escape');
  await modelMenu.waitFor({ state: 'hidden' });
  assert.equal(await model.evaluate(element => element === document.activeElement), true);
  await model.click();
  await page.locator('[data-part="editor-pane"]').click({ position: { x: 20, y: 70 } });
  await modelMenu.waitFor({ state: 'hidden' });
  await model.focus();
  await page.keyboard.press('ArrowDown');
  await modelMenu.waitFor();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await model.getByText('Model B', { exact: true }).waitFor();
  await modelMenu.waitFor({ state: 'hidden' });
  await effort.click();
  assert.deepEqual(await effortMenu.getByRole('option').evaluateAll(items => items.map(item => item.dataset.value)), ['high', 'xhigh']);
  assert.equal(await effortMenu.getByRole('option', { name: 'High', exact: true }).getAttribute('aria-selected'), 'true');
  await effortMenu.getByRole('option', { name: 'Extra high', exact: true }).click();
  await effort.getByText('Extra high', { exact: true }).waitFor();
  await effortMenu.waitFor({ state: 'hidden' });
  await model.click();
  await effort.click();
  await modelMenu.waitFor({ state: 'hidden' });
  assert.equal(await effortMenu.getByRole('option', { name: 'Extra high', exact: true }).getAttribute('aria-selected'), 'true');
  await page.keyboard.press('Tab');
  await effortMenu.waitFor({ state: 'hidden' });
  // A new turn behind the remote default branch first asks whether to sync it. The check runs while
  // typing (throttled), so sending answers from it instead of waiting on git.
  const behindMain = { remote: 'origin', branch: 'main', behind: 3, head: 'a'.repeat(40) };
  await page.evaluate(status => { window.chatTest.baseStatus = status; window.chatTest.baseStatusCalls = 0; }, behindMain);
  await prompt.fill('Implement the first task');
  await page.waitForFunction(() => window.chatTest.baseStatusCalls === 1);
  await prompt.press('Enter');
  assert.equal(await page.evaluate(() => window.chatTest.calls.length), 0);
  assert.equal(await prompt.inputValue(), 'Implement the first task\n');
  await prompt.press('ControlOrMeta+Enter');
  const syncSheet = page.getByRole('dialog').filter({ hasText: 'Sync with main first?' });
  await syncSheet.getByText('3 commit(s) behind origin/main', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => window.chatTest.calls.length), 0, 'Nothing starts until the user chooses.');
  assert.equal(await page.evaluate(() => window.chatTest.baseStatusCalls), 1, 'Typing more and sending within 30 s reuse one check.');
  await syncSheet.getByRole('button', { name: 'Sync and continue', exact: true }).click();
  await page.getByRole('button', { name: 'Send after this turn', exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.chatTest.calls[0].input), { prompt: 'Implement the first task', harness: 'codex', model: 'model-b', effort: 'xhigh', attachments: [], syncBase: { remote: 'origin', branch: 'main', head: 'a'.repeat(40) } });
  await page.evaluate(() => { window.chatTest.baseStatus = null; });
  assert.equal(await prompt.isEnabled(), true);

  await page.evaluate(() => {
    const now = new Date().toISOString();
    window.chatTest.emit({ type: 'notification', notification: { id: 'reasoning-1', kind: 'reasoning', title: 'Thinking', text: 'Checking the input validation.', status: 'running', createdAt: now } });
    window.chatTest.emit({ type: 'notification', notification: { id: 'reasoning-1', kind: 'reasoning', title: 'Thinking', text: 'Checking the input validation. The parser needs a guard.', status: 'completed', createdAt: now } });
    window.chatTest.emit({ type: 'notification', notification: { id: 'command-1', kind: 'command', title: 'npm run typecheck', text: 'Type checking passed.', status: 'completed', createdAt: now } });
    window.chatTest.emit({ type: 'notification', notification: { id: 'tool-1', kind: 'tool', title: 'Search · source', text: 'Found the implementation.', status: 'running', createdAt: now } });
  });
  await page.getByRole('button', { name: /Reasoning/ }).click();
  await page.getByText('Checking the input validation. The parser needs a guard.', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-part="agent-notification"]').count(), 3);
  await page.getByRole('button', { name: 'npm run typecheck' }).click();
  await page.locator('.notification-details').getByText('Type checking passed.', { exact: true }).waitFor();

  await prompt.fill('Run the second task');
  await prompt.press('Enter');
  assert.equal(await prompt.inputValue(), '');
  const pending = page.locator('[data-part="pending-agent-message"]');
  await pending.getByText('Run the second task', { exact: true }).waitFor();
  assert.equal(await composer.locator('[data-part="queued-messages"]').isVisible(), true);
  assert.equal(await page.locator('.conversation [data-part="pending-agent-message"]').count(), 0);
  assert.equal(await pending.getByRole('button', { name: 'Steer', exact: true }).isEnabled(), true);
  assert.equal(await pending.locator('.lucide-corner-down-left').count(), 1);
  assert.equal(await page.locator('.composer-hint').count(), 0);
  const queueBox = await composer.locator('[data-part="queued-messages"]').boundingBox(), inputBox = await composer.locator('.composer').boundingBox();
  assert.ok(Math.abs(queueBox.y + queueBox.height - inputBox.y) < 1, 'The queue sits against the top edge of the input box.');
  assert.ok(queueBox.height <= 38, 'One queued message occupies a single compact row.');
  assert.equal(await composer.locator('.queued-messages-heading').count(), 0);
  assert.equal(await pending.getByRole('button', { name: 'Edit pending message', exact: true }).isEnabled(), true);

  for (const text of ['Third queued task', 'Fourth queued task']) { await prompt.fill(text); await prompt.press('Enter'); }
  const second = pending.filter({ hasText: 'Run the second task' }), third = pending.filter({ hasText: 'Third queued task' }), fourth = pending.filter({ hasText: 'Fourth queued task' });
  const secondId = await second.getAttribute('data-queue-id'), thirdId = await third.getAttribute('data-queue-id'), fourthId = await fourth.getAttribute('data-queue-id');
  const queueIds = () => pending.evaluateAll(items => items.map(item => item.dataset.queueId));
  await fourth.getByRole('button', { name: 'Reorder queued message', exact: true }).dragTo(second, { targetPosition: { x: 30, y: 3 } });
  await page.waitForFunction(id => document.querySelector('[data-part="pending-agent-message"]')?.getAttribute('data-queue-id') === id, fourthId);
  assert.deepEqual(await queueIds(), [fourthId, secondId, thirdId]);
  assert.deepEqual(await page.evaluate(() => window.chatTest.calls.at(-1)), { method: 'move', id: fourthId, beforeId: secondId });
  const thirdBounds = await third.boundingBox();
  await fourth.getByRole('button', { name: 'Reorder queued message', exact: true }).dragTo(third, { targetPosition: { x: 30, y: thirdBounds.height - 3 } });
  await page.waitForFunction(id => [...document.querySelectorAll('[data-part="pending-agent-message"]')].at(-1)?.getAttribute('data-queue-id') === id, fourthId);
  assert.deepEqual(await queueIds(), [secondId, thirdId, fourthId]);
  await third.getByRole('button', { name: 'Reorder queued message', exact: true }).focus();
  await page.keyboard.press('ArrowUp');
  await page.waitForFunction(id => document.querySelector('[data-part="pending-agent-message"]')?.getAttribute('data-queue-id') === id, thirdId);
  assert.deepEqual(await queueIds(), [thirdId, secondId, fourthId]);
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(id => document.querySelector('[data-part="pending-agent-message"]')?.getAttribute('data-queue-id') === id, secondId);

  await page.evaluate(() => { window.chatTest.moveFail = true; });
  await fourth.getByRole('button', { name: 'Reorder queued message', exact: true }).focus();
  await page.keyboard.press('ArrowUp');
  await page.getByText('Queue order could not be saved', { exact: true }).waitFor();
  assert.deepEqual(await queueIds(), [secondId, thirdId, fourthId]);
  await page.evaluate(() => { window.chatTest.moveFail = false; });

  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF7sAAAAASUVORK5CYII=', 'base64');
  const upload = name => composer.locator('input[type="file"]').setInputFiles({ name, mimeType: 'image/png', buffer: imageBytes });
  await prompt.fill('Keep this unsent draft');
  await upload('draft.png');
  await composer.locator('.composer-attachments').getByText('draft.png', { exact: true }).waitFor();
  await page.evaluate(id => {
    const attachment = { id: 'queued-image', name: 'queued.png', path: '/test/queued.png', kind: 'image', size: 12 };
    const snippet = { id: 'queued-snippet', path: 'queue.ts', side: 'file', startLine: 1, startColumn: 1, endLine: 1, endColumn: 18, text: 'const queue = [];', question: 'Keep the original order?', stepIds: [] };
    window.chatTest.update({ queue: window.chatTest.state.queue.map(entry => entry.id === id ? { ...entry, request: { ...entry.request, attachments: [attachment], snippets: [snippet] } } : entry) });
    window.chatTest.holdFail = true;
  }, secondId);
  await second.getByRole('button', { name: 'Edit pending message', exact: true }).click();
  await page.getByText('Queued message is no longer available', { exact: true }).waitFor();
  assert.equal(await prompt.inputValue(), 'Keep this unsent draft');
  assert.equal(await composer.locator('.composer-attachments').getByText('draft.png', { exact: true }).count(), 1);
  await page.evaluate(() => { window.chatTest.holdFail = false; });
  await second.getByRole('button', { name: 'Edit pending message', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-part="composer"] textarea')?.value === 'Run the second task');
  assert.equal(await prompt.evaluate(element => element === document.activeElement), true);
  assert.equal(await second.getAttribute('data-editing'), 'true');
  assert.equal(await second.getByRole('button', { name: 'Steer', exact: true }).isDisabled(), true);
  assert.equal(await second.getByRole('button', { name: 'Reorder queued message', exact: true }).isDisabled(), true);
  assert.equal(await composer.locator('.composer-attachments').getByText('queued.png', { exact: true }).count(), 1);
  assert.equal(await composer.locator('.composer [data-snippet-id="queued-snippet"]').count(), 1);
  await prompt.fill('Run the edited second task');
  const callsBeforeEdit = await page.evaluate(() => window.chatTest.calls.length);
  await prompt.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  await prompt.dispatchEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true });
  await prompt.dispatchEvent('keydown', { key: 'Enter', repeat: true, bubbles: true });
  await prompt.press('Shift+Enter');
  assert.equal(await prompt.inputValue(), 'Run the edited second task\n');
  assert.equal(await page.evaluate(() => window.chatTest.calls.length), callsBeforeEdit);
  await prompt.fill('Run the edited second task');
  await composer.locator('.composer-attachment').getByRole('button', { name: 'Delete queued message', exact: true }).click();
  await page.evaluate(() => { window.chatTest.deferAttachment = true; });
  await upload('replacement.png');
  await page.waitForFunction(() => !!window.chatTest.releaseAttachment);
  assert.equal(await composer.getByRole('button', { name: 'Save message', exact: true }).isDisabled(), true);
  await prompt.press('Enter');
  assert.equal(await page.evaluate(() => window.chatTest.calls.length), callsBeforeEdit);
  await page.evaluate(() => { window.chatTest.deferAttachment = false; window.chatTest.releaseAttachment(); });
  await composer.locator('.composer-attachments').getByText('replacement.png', { exact: true }).waitFor();
  await page.evaluate(() => { window.chatTest.editFail = true; });
  await prompt.press('Enter');
  await page.getByText('Message edit could not be saved', { exact: true }).waitFor();
  assert.equal(await prompt.inputValue(), 'Run the edited second task');
  assert.equal(await second.getAttribute('data-editing'), 'true');
  assert.deepEqual(await queueIds(), [secondId, thirdId, fourthId]);
  assert.equal(await page.evaluate(id => window.chatTest.state.queue.find(entry => entry.id === id).request.prompt, secondId), 'Run the second task');
  await page.evaluate(() => { window.chatTest.editFail = false; window.chatTest.deferEdit = true; });
  await prompt.press('Enter');
  await page.waitForFunction(() => !!window.chatTest.releaseEdit);
  assert.equal(await prompt.isDisabled(), true);
  assert.equal(await composer.locator('[data-part="code-attachment-edit"]').isDisabled(), true);
  await page.evaluate(() => { window.chatTest.deferEdit = false; window.chatTest.releaseEdit(); });
  await page.waitForFunction(() => document.querySelector('[data-part="composer"] textarea')?.value === 'Keep this unsent draft');
  const editedSecond = page.locator(`[data-part="pending-agent-message"][data-queue-id="${secondId}"]`);
  assert.deepEqual(await queueIds(), [secondId, thirdId, fourthId]);
  assert.equal(await composer.locator('.composer-attachments').getByText('draft.png', { exact: true }).count(), 1);
  assert.equal(await composer.locator('.composer [data-part="code-attachment"]').count(), 0);
  const savedEdit = await page.evaluate(() => window.chatTest.calls.findLast(call => call.method === 'save-edit'));
  assert.equal(savedEdit.id, secondId);
  assert.equal(savedEdit.content.attachments[0].name, 'replacement.png');
  assert.equal(savedEdit.content.snippets[0].id, 'queued-snippet');

  await third.getByRole('button', { name: 'Edit pending message', exact: true }).click();
  await prompt.fill('Do not keep this change');
  await composer.getByRole('button', { name: 'Cancel message edit', exact: true }).click();
  assert.equal(await prompt.inputValue(), 'Keep this unsent draft');
  assert.equal(await third.getAttribute('data-editing'), null);
  await third.getByRole('button', { name: 'Edit pending message', exact: true }).click();
  await page.evaluate(() => window.chatTest.update({ phase: 'idle', canSteer: false }));
  await prompt.fill('Third queued task updated while idle');
  await prompt.press('Enter');
  await pending.getByText('Third queued task updated while idle', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.chatTest.calls.at(-1).method), 'save-edit');
  assert.deepEqual(await queueIds(), [secondId, thirdId, fourthId]);
  assert.equal(await prompt.inputValue(), 'Keep this unsent draft');
  await page.evaluate(() => window.chatTest.update({ phase: 'running', canSteer: true }));
  await composer.locator('.composer-attachment').getByRole('button', { name: 'Delete queued message', exact: true }).click();
  await prompt.fill('');
  await mkdir('artifacts', { recursive: true });
  await composer.screenshot({ path: 'artifacts/chat-queue.png' });
  await editedSecond.getByRole('button', { name: 'Edit pending message', exact: true }).click();
  await composer.screenshot({ path: 'artifacts/chat-queue-edit.png' });
  await composer.getByRole('button', { name: 'Cancel message edit', exact: true }).click();

  await page.evaluate(() => { window.chatTest.steerFail = true; });
  await fourth.getByRole('button', { name: 'Steer', exact: true }).click();
  await page.getByText('Steer was rejected', { exact: true }).waitFor();
  assert.deepEqual(await queueIds(), [secondId, thirdId, fourthId]);
  assert.equal(await fourth.getByRole('button', { name: 'Steer', exact: true }).isEnabled(), true);
  await fourth.getByRole('img', { name: /Delivery could not be confirmed/ }).waitFor();
  await page.evaluate(() => { window.chatTest.steerFail = false; window.chatTest.deferSteer = true; });
  await fourth.getByRole('button', { name: 'Steer', exact: true }).click();
  await page.waitForFunction(() => !!window.chatTest.releaseSteer);
  assert.equal(await fourth.getByRole('button', { name: 'Steer', exact: true }).isDisabled(), true);
  assert.equal(await fourth.getByRole('button', { name: 'Delete queued message', exact: true }).isDisabled(), true);
  assert.equal(await fourth.getByRole('button', { name: 'Reorder queued message', exact: true }).getAttribute('draggable'), 'false');
  await page.evaluate(() => { window.chatTest.deferSteer = false; window.chatTest.releaseSteer(); });
  await fourth.waitFor({ state: 'detached' });
  await page.locator('[data-part="message"]').getByText('Fourth queued task', { exact: true }).waitFor();
  await third.getByRole('button', { name: 'Delete queued message', exact: true }).click();
  await third.waitFor({ state: 'detached' });

  await prompt.fill('Guidance from the keyboard');
  await prompt.press('ControlOrMeta+Shift+Enter');
  await page.waitForFunction(() => document.querySelector('[data-part="composer"] textarea')?.value === '');
  assert.deepEqual(await page.evaluate(() => window.chatTest.calls.at(-1)), { method: 'steer', prompt: 'Guidance from the keyboard', queuedId: undefined, workspacePath: '/test' });

  // A screenshot pasted into the composer is an attachment, and steers the active turn with its text.
  await prompt.fill('Look at this screenshot');
  await prompt.focus();
  await page.evaluate(bytes => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(bytes), char => char.charCodeAt(0))], 'pasted.png', { type: 'image/png' }));
    document.querySelector('[data-part="composer"] textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, imageBytes.toString('base64'));
  await composer.locator('.composer-attachments').getByText('pasted.png', { exact: true }).waitFor();
  // The upload finishes after the preview appears; the queue button re-enables once it settles.
  await composer.getByRole('button', { name: 'Send after this turn', exact: true }).and(page.locator(':enabled')).waitFor();
  await prompt.press('ControlOrMeta+Shift+Enter');
  await page.waitForFunction(() => window.chatTest.calls.at(-1)?.extras?.attachments?.length === 1);
  const pastedSteer = await page.evaluate(() => window.chatTest.calls.at(-1));
  assert.equal(pastedSteer.prompt, 'Look at this screenshot'); assert.equal(pastedSteer.extras.attachments[0].name, 'pasted.png');
  await composer.locator('.composer-attachments').waitFor({ state: 'detached' });
  assert.equal(await prompt.inputValue(), '');

  await prompt.fill('Delete this queued task');
  await page.getByRole('button', { name: 'Send after this turn', exact: true }).click();
  const deleted = pending.filter({ hasText: 'Delete this queued task' });
  await prompt.fill('Draft survives deleting the edited item');
  await deleted.getByRole('button', { name: 'Edit pending message', exact: true }).click();
  await deleted.getByRole('button', { name: 'Delete queued message', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-part="composer"] textarea')?.value === 'Draft survives deleting the edited item');
  assert.equal(await composer.getByRole('button', { name: 'Save message', exact: true }).count(), 0);
  await prompt.fill('');
  assert.equal(await page.locator('[data-part="pending-agent-message"]').count(), 1);
  await prompt.fill('Retain this text while steering is unavailable');
  for (const phase of ['starting', 'saving', 'stopping']) {
    await page.evaluate(phase => window.chatTest.update({ phase, canSteer: false }), phase);
    // Wait for React to render the phase before asserting; reading immediately races the update.
    await page.waitForFunction(() => document.querySelector('[data-part="pending-agent-message"] button[aria-label="Steer"]')?.disabled === true);
    assert.equal(await pending.getByRole('button', { name: 'Steer', exact: true }).isDisabled(), true);
    const before = await page.evaluate(() => window.chatTest.calls.length);
    await prompt.press('ControlOrMeta+Shift+Enter');
    assert.equal(await page.evaluate(() => window.chatTest.calls.length), before);
    assert.equal(await prompt.inputValue(), 'Retain this text while steering is unavailable');
    assert.equal(await page.locator('.composer-hint').count(), 0);
  }
  await prompt.fill('');
  await page.evaluate(() => { window.chatTest.update({ phase: 'saving', canSteer: false }); });
  await page.waitForFunction(() => document.querySelector('[data-part="pending-agent-message"] [aria-label="Steer"]')?.disabled);
  assert.equal(await pending.getByRole('button', { name: 'Steer', exact: true }).isDisabled(), true);
  await page.evaluate(() => { window.chatTest.update({ phase: 'idle', canSteer: false }); });
  await pending.getByRole('button', { name: 'Send now', exact: true }).waitFor();
  assert.equal(await pending.getByRole('button', { name: 'Send now', exact: true }).isEnabled(), true);
  await page.evaluate(() => { window.chatTest.update({ phase: 'saving', canSteer: false }); });
  await page.evaluate(() => { window.chatTest.emit({ type: 'finished', outcome: 'completed' }); });
  assert.equal(await page.getByRole('button', { name: 'Send task', exact: true }).count(), 0);
  await page.evaluate(() => {
    const queued = window.chatTest.calls.find(item => item.method === 'queue').input;
    window.chatTest.update({ phase: 'starting', canSteer: false, queue: [] });
    window.chatTest.calls.push({ method: 'start', input: queued });
  });
  await page.waitForFunction(() => window.chatTest.calls.at(-1).method === 'start');
  assert.equal(await page.evaluate(() => window.chatTest.calls.at(-1).input.prompt), 'Run the second task');
  assert.equal(await page.locator('[data-part="agent-notification"]').count(), 3);

  const settings = page.locator('[data-part="settings-open"]');
  assert.equal(await settings.count(), 1);
  assert.equal(await page.locator('.titlebar [data-part="settings-open"]').count(), 0);
  assert.equal(await page.locator('.titlebar .lucide-paintbrush').count(), 0);
  await settings.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Appearance', exact: true }).click();
  assert.equal(await dialog.getByRole('tab', { name: /CSS/ }).count(), 0);
  const css = ':root { --color-accent: #8765ab; }';
  await dialog.locator('#custom-css').fill(css);
  await page.keyboard.press('ControlOrMeta+,');
  assert.equal(await dialog.locator('#custom-css').inputValue(), css);
  await dialog.getByRole('button', { name: 'Apply appearance', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#custom-user-css')?.textContent?.includes('#8765ab'));
  await settings.click();
  await dialog.locator('[data-part="send-shortcut-select"]').selectOption('enter');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('smoke-input-settings')).sendShortcut === 'enter');
  await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
  const callsBeforeEnter = await page.evaluate(() => window.chatTest.calls.length);
  await prompt.fill('Chinese input method selection');
  await prompt.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true });
  await prompt.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, bubbles: true });
  assert.equal(await page.evaluate(() => window.chatTest.calls.length), callsBeforeEnter);
  await prompt.fill('First line');
  await prompt.press('Shift+Enter');
  assert.equal(await prompt.inputValue(), 'First line\n');
  assert.equal(await page.evaluate(() => window.chatTest.calls.length), callsBeforeEnter);
  await prompt.press('Enter');
  await page.waitForFunction(count => window.chatTest.calls.length === count + 1, callsBeforeEnter);
  assert.equal(await page.evaluate(() => window.chatTest.calls.at(-1).method), 'queue');
  await prompt.fill('Queued by Enter');
  await prompt.press('Enter');
  await page.locator('[data-part="pending-agent-message"]').getByText('Queued by Enter', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.chatTest.calls.at(-1).method), 'queue');
  await prompt.fill('Second message by shortcut');
  await prompt.press('ControlOrMeta+Shift+Enter');
  assert.equal(await prompt.inputValue(), 'Second message by shortcut');

  await page.evaluate(() => localStorage.setItem('smoke-defer-input-load', '1'));
  await page.reload();
  await page.locator('[data-part="welcome-open"]').click();
  await model.getByText('Model B', { exact: true }).waitFor();
  await effort.getByText('Extra high', { exact: true }).waitFor();
  assert.equal(await prompt.isDisabled(), true);
  await page.evaluate(() => { localStorage.removeItem('smoke-defer-input-load'); window.chatTest.releaseInputLoad(); });
  await page.waitForFunction(() => !document.querySelector('[data-part="composer"] textarea')?.disabled);
  await settings.click();
  assert.equal(await dialog.locator('[data-part="send-shortcut-select"]').inputValue(), 'enter');
  await page.evaluate(() => { window.chatTest.deferInputSave = true; });
  await dialog.locator('[data-part="send-shortcut-select"]').selectOption('mod-enter');
  await page.waitForFunction(() => !!window.chatTest.releaseInputSave);
  await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
  assert.equal(await prompt.isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Send task', exact: true }).isDisabled(), true);
  await page.evaluate(() => window.chatTest.releaseInputSave());
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('smoke-input-settings')).sendShortcut === 'mod-enter');
  await prompt.fill('Modifier shortcut restored');
  await prompt.press('Enter');
  assert.equal(await page.evaluate(() => window.chatTest.calls.length), 0);
  await prompt.press('ControlOrMeta+Enter');
  await page.waitForFunction(() => window.chatTest.calls.length === 1);
  assert.equal(await page.evaluate(() => window.chatTest.calls[0].method), 'start');
  assert.equal(await page.getByRole('button', { name: 'New conversation', exact: true }).isEnabled(), true);
  await page.evaluate(() => window.chatTest.update({ phase: 'idle', canSteer: false, queue: [] }));
  const conversationToggle = page.getByRole('button', { name: 'Conversations', exact: true });
  await conversationToggle.click();
  await page.locator('[data-part="conversation-list"]').getByRole('button', { name: /Saved workspace discussion/ }).click();
  await page.getByText('Saved workspace discussion was restored.', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-part="agent-notification"]').count(), 1);
  assert.equal(await page.locator('.turn-activity-heading').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('[data-part="agent-notification"]:visible').count(), 0, 'Restored history also starts with activity collapsed.');
  await page.locator('.turn-activity-heading').click();
  await page.getByText('The previous plan is available.', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-part="message"]').count(), 1);
  await conversationToggle.click();
  assert.equal(await page.locator('[data-part="conversation-list"] [aria-current="true"]').count(), 1);
  await page.locator('[data-part="conversation-list"]').getByRole('button', { name: /Earlier implementation/ }).click();
  await page.getByText('Earlier implementation was restored.', { exact: true }).waitFor();
  assert.equal(await page.getByText('Saved workspace discussion was restored.', { exact: true }).count(), 0);

  await page.evaluate(() => { localStorage.removeItem('smoke-defer-input-load'); localStorage.setItem('smoke-defer-conversation-load', '1'); });
  await page.reload();
  await page.locator('[data-part="welcome-open"]').click();
  await page.waitForFunction(() => !!window.chatTest.releaseHistory);
  assert.equal(await prompt.isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Send task', exact: true }).isDisabled(), true);
  await page.evaluate(() => {
    window.chatTest.emit({ type: 'delta', messageId: 'live-during-restore', text: 'A live update arrived during restoration.' });
    window.chatTest.releaseHistory(); localStorage.removeItem('smoke-defer-conversation-load');
  });
  await page.getByText('Earlier implementation was restored.', { exact: true }).waitFor();
  await page.getByText('A live update arrived during restoration.', { exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-part="composer"] textarea')?.disabled);

  await prompt.fill('Keep this draft if selection fails');
  await page.evaluate(() => { window.chatTest.selectFail = true; });
  await conversationToggle.click();
  await page.locator('[data-part="conversation-list"]').getByRole('button', { name: /Saved workspace discussion/ }).click();
  await page.getByText('Conversation selection failed', { exact: true }).waitFor();
  assert.equal(await prompt.inputValue(), 'Keep this draft if selection fails');
  assert.equal(await prompt.isDisabled(), true);
  await page.evaluate(() => { window.chatTest.selectFail = false; });
  await page.locator('[data-part="conversation-picker"]').getByRole('button', { name: 'Retry', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-part="composer"] textarea')?.disabled);
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-part="message"]').length === 0);
  assert.equal(await page.locator('[data-part="agent-notification"]').count(), 0);
  assert.equal(await prompt.inputValue(), 'Keep this draft if selection fails');
  await page.evaluate(() => { window.chatTest.listFail = true; });
  await conversationToggle.click();
  await page.getByRole('button', { name: 'Refresh conversations', exact: true }).click();
  await page.getByText('Conversation list unavailable', { exact: true }).waitFor();
  await page.evaluate(() => { window.chatTest.listFail = false; });
  await page.locator('[data-part="conversation-list"]').getByRole('button', { name: 'Retry', exact: true }).click();
  await page.getByText('Conversation list unavailable', { exact: true }).waitFor({ state: 'detached' });
  await page.evaluate(() => window.chatTest.update({ queue: [{ id: 'paused-message', request: { prompt: 'Keep the queued task in this conversation', harness: 'codex' }, createdAt: new Date().toISOString() }] }));
  await page.locator('[data-queue-id="paused-message"]').waitFor();
  assert.equal(await page.locator('.conversation-option').first().isEnabled(), true);
  assert.equal(await page.getByRole('button', { name: 'New conversation', exact: true }).isEnabled(), true);
  await page.evaluate(() => window.chatTest.update({ queue: [] }));
  await conversationToggle.click();
  await page.locator('.repository-switcher').click();
  await page.waitForFunction(() => !document.querySelector('[data-part="composer"] textarea')?.disabled);
  await prompt.fill('The same workspace can reopen without blocking the composer');
  assert.equal(await page.getByRole('button', { name: 'Send task', exact: true }).isEnabled(), true);

  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-part="message"]').length === 0);
  await prompt.fill('');
  await page.evaluate(() => {
    window.chatTest.update({ phase: 'running', canSteer: true, queue: [] });
    const createdAt = offset => new Date(Date.UTC(2026, 11, 3, 10, 15, offset)).toISOString();
    const cwd = '/Users/example/agent-git-desktop';
    const command = `rg -n 'notification|commandExecution|fileChange|collabAgentToolCall' ${cwd}/src/main/harness.ts ${cwd}/src/renderer/AgentNotificationCard.tsx ${cwd}/src/shared/types.ts`;
    const fixtures = [
      { id: 'activity-read', kind: 'command', category: 'read', title: 'Read package.json', command: 'cat package.json', cwd, text: '{ "name": "agent-git-desktop", "version": "0.1.0" }', status: 'completed', createdAt: createdAt(1) },
      { id: 'activity-search', kind: 'command', category: 'command', title: command, command, cwd, text: 'src/main/harness.ts:211: commandExecution\nsrc/renderer/AgentNotificationCard.tsx:12: AgentNotificationCard', exitCode: 0, status: 'completed', createdAt: createdAt(2) },
      { id: 'activity-empty-reasoning', kind: 'reasoning', title: 'Codex is thinking…', text: '', status: 'completed', createdAt: createdAt(3) },
      { id: 'activity-edit', kind: 'status', category: 'edit', title: `Edit ${cwd}/src/renderer/AgentNotificationCard.tsx`, files: [`${cwd}/src/renderer/AgentNotificationCard.tsx`], changes: [{ path: `${cwd}/src/renderer/AgentNotificationCard.tsx`, additions: 1, deletions: 1, diff: '@@ -12,1 +12,1 @@\n- overflow-wrap: anywhere;\n+ white-space: nowrap;' }], text: '@@ -12,1 +12,1 @@\n- overflow-wrap: anywhere;\n+ white-space: nowrap;', status: 'running', createdAt: createdAt(4) },
      { id: 'activity-tool', kind: 'tool', category: 'tool', title: 'Inspect component references', input: '{ "symbol": "AgentNotificationCard", "includeReferences": true }', text: 'AgentNotificationCard is rendered by AgentActivityGroup.', status: 'running', createdAt: createdAt(5) },
      { id: 'activity-agent', kind: 'tool', category: 'agent', title: 'Review activity grouping', input: 'Check that grouped events retain their chronological order.', text: 'The event order and message boundaries are preserved.', status: 'completed', createdAt: createdAt(6) },
      { id: 'activity-failed', kind: 'command', category: 'command', title: 'npm run typecheck', command: 'npm run typecheck', cwd, text: 'src/renderer/AgentNotificationCard.tsx: Property category is missing from AgentNotification.', exitCode: 2, status: 'failed', createdAt: createdAt(8) },
    ];
    window.chatTest.activityFixtures = Object.fromEntries(fixtures.map(item => [item.id, item]));
    window.chatTest.emit({ type: 'message', message: { id: 'activity-request', role: 'user', text: 'Make tool activity easier to read and expand.', createdAt: createdAt(0) } });
    fixtures.forEach(notification => window.chatTest.emit({ type: 'notification', notification }));
    window.chatTest.emit({ type: 'message', message: { id: 'activity-progress', role: 'assistant', text: 'The activity groups are in place. I am checking the compact layout and error details.', createdAt: createdAt(7) } });
    document.documentElement.style.setProperty('--chat-width', '280px');
  });
  const activity = id => page.locator(`[data-notification-id="${id}"]`);
  const groupFor = id => page.locator('[data-part="agent-activity-group"]').filter({ has: activity(id) });
  const firstGroup = groupFor('activity-read');
  const liveGroup = groupFor('activity-edit');
  const agentGroup = groupFor('activity-agent');
  const failedGroup = groupFor('activity-failed');
  await firstGroup.waitFor();
  assert.equal(await page.locator('[data-part="agent-activity-group"]').count(), 4);
  assert.equal(await firstGroup.locator('.activity-group-count').textContent(), '2');
  assert.equal(await firstGroup.locator('.activity-group-heading').getAttribute('aria-expanded'), 'false');
  assert.equal(await liveGroup.locator('.activity-group-heading').getAttribute('aria-expanded'), 'true');
  assert.equal(await agentGroup.locator('.activity-group-heading').getAttribute('aria-expanded'), 'false');
  assert.equal(await failedGroup.locator('.activity-group-heading').getAttribute('aria-expanded'), 'true');
  assert.equal(await failedGroup.locator('.activity-group-failed').textContent(), '1 failed');
  assert.equal(await failedGroup.locator('.notification-details').isVisible(), true);
  assert.equal(await activity('activity-empty-reasoning').locator('button').count(), 0);
  assert.equal(await page.getByText('Waiting for details…', { exact: true }).count(), 0);

  const firstToggle = firstGroup.locator('.activity-group-heading');
  await firstToggle.focus();
  await page.keyboard.press('Enter');
  assert.equal(await firstToggle.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Space');
  assert.equal(await firstToggle.getAttribute('aria-expanded'), 'false');
  await page.keyboard.press('Enter');
  await activity('activity-search').locator('.notification-heading').click();
  const commandDetails = activity('activity-search').locator('.notification-details');
  await commandDetails.waitFor();
  assert.deepEqual(await commandDetails.locator('h5').allTextContents(), ['Command', 'Working directory', 'Output']);
  assert.equal(await commandDetails.getByText('Exit code 0', { exact: true }).isVisible(), true);
  assert.equal(await commandDetails.locator('pre').first().textContent(), await page.evaluate(() => window.chatTest.activityFixtures['activity-search'].command));
  await activity('activity-tool').locator('.notification-heading').click();
  await activity('activity-tool').locator('.notification-details').waitFor();
  assert.deepEqual(await activity('activity-tool').locator('.notification-details h5').allTextContents(), ['Input', 'Output']);
  await activity('activity-edit').locator('.notification-heading').click();
  await activity('activity-edit').locator('.notification-details').waitFor();
  assert.deepEqual(await activity('activity-edit').locator('.notification-details h5').allTextContents(), ['Changed files']);
  assert.equal(await activity('activity-edit').locator('[data-part="file-patch-preview"]').count(), 1);
  assert.match((await activity('activity-edit').locator('.file-patch-heading').textContent()) ?? '', /AgentNotificationCard\.tsx\+1-1$/);

  const assertCompactHeadings = async () => {
    const measurements = await page.locator('.notification-heading:visible, .activity-group-heading:visible').evaluateAll(headings => headings.map(heading => {
      const label = heading.querySelector('.notification-label, .activity-group-label');
      const bounds = heading.getBoundingClientRect();
      const chat = heading.closest('[data-part="chat"]').getBoundingClientRect();
      return { text: label.textContent, height: bounds.height, labelHeight: label.getBoundingClientRect().height, scrollWidth: heading.scrollWidth, width: heading.clientWidth, left: bounds.left - chat.left, right: chat.right - bounds.right };
    }));
    assert.ok(measurements.length > 4);
    for (const sample of measurements) {
      assert.ok(sample.height <= 34 && sample.labelHeight <= 21, `Heading must stay on one line: ${JSON.stringify(sample)}`);
      assert.ok(sample.scrollWidth <= sample.width + 1 && sample.left >= 0 && sample.right >= 0, `Heading must fit the chat pane: ${JSON.stringify(sample)}`);
    }
    const overflow = await page.locator('[data-part="conversation"]').evaluate(element => element.scrollWidth - element.clientWidth);
    assert.ok(overflow <= 1, `Conversation overflowed horizontally by ${overflow}px`);
  };
  await assertCompactHeadings();
  assert.equal(Math.round((await page.locator('[data-part="chat"]').boundingBox()).width), 280);
  await model.click();
  const modelBounds = await modelMenu.boundingBox();
  const viewport = page.viewportSize();
  assert.ok(modelBounds && modelBounds.width > 0 && modelBounds.height > 0 && modelBounds.x >= 0 && modelBounds.y >= 0 && modelBounds.x + modelBounds.width <= viewport.width + 1 && modelBounds.y + modelBounds.height <= viewport.height + 1, 'The model menu must stay inside the viewport in a narrow conversation pane.');
  await page.keyboard.press('Escape');

  await activity('activity-tool').locator('.notification-heading').click();
  await liveGroup.locator('.activity-group-heading').click();
  await page.evaluate(() => {
    for (const id of ['activity-edit', 'activity-tool']) {
      const notification = window.chatTest.activityFixtures[id];
      notification.status = 'completed';
      notification.text += '\nCompleted successfully.';
      window.chatTest.emit({ type: 'notification', notification: { ...notification } });
    }
    const read = window.chatTest.activityFixtures['activity-read'];
    window.chatTest.emit({ type: 'notification', notification: { ...read, text: `${read.text}\nRead complete.` } });
  });
  await activity('activity-edit').filter({ has: page.locator('.notification-footer').getByText('Completed', { exact: true }) }).waitFor({ state: 'attached' });
  assert.equal(await liveGroup.locator('.activity-group-heading').getAttribute('aria-expanded'), 'false');
  assert.equal(await firstToggle.getAttribute('aria-expanded'), 'true');
  await liveGroup.locator('.activity-group-heading').click();
  assert.equal(await activity('activity-edit').locator('.notification-heading').getAttribute('aria-expanded'), 'true');
  assert.equal(await activity('activity-tool').locator('.notification-heading').getAttribute('aria-expanded'), 'false');
  assert.equal(await activity('activity-search').locator('.notification-heading').getAttribute('aria-expanded'), 'true');
  await page.evaluate(() => {
    const tool = window.chatTest.activityFixtures['activity-tool'];
    window.chatTest.emit({ type: 'notification', notification: { ...tool, text: `${tool.text}\nReferences verified.` } });
    window.chatTest.emit({ type: 'notification', notification: { id: 'activity-additional', kind: 'command', category: 'command', title: 'git diff --stat', command: 'git diff --stat', text: '2 files changed, 54 insertions(+), 19 deletions(-)', status: 'completed', createdAt: new Date(Date.UTC(2026, 11, 3, 10, 15, 5, 500)).toISOString() } });
  });
  await activity('activity-additional').waitFor();
  assert.equal(await liveGroup.locator('.activity-group-heading').getAttribute('aria-expanded'), 'true');
  assert.equal(await liveGroup.locator('.activity-group-count').textContent(), '3');
  assert.equal(await activity('activity-tool').locator('.notification-heading').getAttribute('aria-expanded'), 'false');
  await failedGroup.locator('.activity-group-heading').click();
  assert.equal(await failedGroup.locator('.activity-group-failed').isVisible(), true);
  assert.equal(await failedGroup.locator('.activity-group-heading').getAttribute('aria-expanded'), 'false');

  await activity('activity-search').locator('.notification-heading').click();
  await agentGroup.locator('.activity-group-heading').click();
  await page.setViewportSize({ width: 1400, height: 1280 });
  await page.evaluate(() => {
    window.chatTest.emit({ type: 'notification', notification: { ...window.chatTest.activityFixtures['activity-search'], category: 'search', title: 'Search notification handlers in src' } });
    window.chatTest.emit({ type: 'notification', notification: { ...window.chatTest.activityFixtures['activity-edit'], title: 'Edit AgentNotificationCard.tsx' } });
    document.documentElement.style.setProperty('--chat-width', '420px');
  });
  await activity('activity-edit').getByText('Edit AgentNotificationCard.tsx', { exact: true }).waitFor();
  await page.evaluate(() => {
    document.querySelector('[data-part="conversation"]').scrollTop = 0;
  });
  await mkdir('artifacts', { recursive: true });
  await page.locator('[data-part="chat"]').screenshot({ path: 'artifacts/tool-activity-light.png' });
  await settings.click();
  await dialog.getByRole('tab', { name: 'Appearance', exact: true }).click();
  await dialog.getByRole('button', { name: 'Dark', exact: true }).click();
  await dialog.getByRole('button', { name: 'Apply appearance', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.locator('[data-part="chat"]').screenshot({ path: 'artifacts/tool-activity-dark.png' });
  await page.evaluate(() => {
    window.chatTest.emit({ type: 'message', message: { id: 'auto-collapse-boundary', role: 'assistant', text: 'Checking automatic completion behavior.', createdAt: '2026-12-03T10:16:00.000Z' } });
    window.chatTest.emit({ type: 'notification', notification: { id: 'automatic-completion', kind: 'command', title: 'npm test', command: 'npm test', text: 'Tests running.', status: 'running', createdAt: '2026-12-03T10:16:01.000Z' } });
  });
  const automaticGroup = groupFor('automatic-completion');
  await automaticGroup.locator('.activity-group-heading[aria-expanded="true"]').waitFor();
  await page.evaluate(() => window.chatTest.emit({ type: 'notification', notification: { id: 'automatic-completion', kind: 'command', title: 'npm test', command: 'npm test', text: 'All tests passed.', status: 'completed', createdAt: '2026-12-03T10:16:01.000Z' } }));
  await automaticGroup.locator('.activity-group-heading[aria-expanded="false"]').waitFor();
  await page.evaluate(() => {
    window.chatTest.emit({ type: 'message', message: { id: 'manual-expand-boundary', role: 'assistant', text: 'Inspect the next command while it finishes.', createdAt: '2026-12-03T10:16:02.000Z' } });
    window.chatTest.emit({ type: 'notification', notification: { id: 'manual-completion', kind: 'command', title: 'npm run build', command: 'npm run build', text: 'Building.', status: 'running', createdAt: '2026-12-03T10:16:03.000Z' } });
  });
  const manualGroup = groupFor('manual-completion');
  await activity('manual-completion').locator('.notification-heading').click();
  await activity('manual-completion').locator('.notification-details').waitFor();
  await page.evaluate(() => window.chatTest.emit({ type: 'notification', notification: { id: 'manual-completion', kind: 'command', title: 'npm run build', command: 'npm run build', text: 'Build completed.', status: 'completed', createdAt: '2026-12-03T10:16:03.000Z' } }));
  await activity('manual-completion').locator('.notification-details').getByText('Build completed.', { exact: true }).waitFor();
  assert.equal(await manualGroup.locator('.activity-group-heading').getAttribute('aria-expanded'), 'true');
  await page.locator('[data-part="conversation"]').evaluate(element => { element.scrollTop = 0; element.dispatchEvent(new Event('scroll')); });
  await page.evaluate(() => window.chatTest.emit({ type: 'notification', notification: { id: 'manual-completion', kind: 'command', title: 'npm run build', command: 'npm run build', text: 'Build completed. Assets verified.', status: 'completed', createdAt: '2026-12-03T10:16:03.000Z' } }));
  await page.waitForFunction(() => document.querySelector('[data-notification-id="manual-completion"] .notification-details')?.textContent.includes('Assets verified.'));
  assert.equal(await page.locator('[data-part="conversation"]').evaluate(element => element.scrollTop), 0);
  await page.locator('[data-part="conversation"]').evaluate(element => { element.scrollTop = element.scrollHeight; element.dispatchEvent(new Event('scroll')); });
  await page.evaluate(() => window.chatTest.emit({ type: 'message', message: { id: 'follow-latest', role: 'assistant', text: 'The latest activity stays visible when following the conversation.', createdAt: '2026-12-03T10:16:04.000Z' } }));
  await page.getByText('The latest activity stays visible when following the conversation.', { exact: true }).waitFor();
  await page.waitForFunction(() => { const element = document.querySelector('[data-part="conversation"]'); return element.scrollHeight - element.scrollTop - element.clientHeight < 2; });
  assert.equal(await page.locator('[data-part="turn-activity"]').count(), 0, 'Running activity stays live until the turn finishes.');
  await page.evaluate(() => window.chatTest.update({ phase: 'idle', canSteer: false, queue: [] }));
  const turn = page.locator('[data-part="turn-activity"]');
  const turnToggle = turn.locator('.turn-activity-heading');
  await turnToggle.waitFor();
  assert.equal(await turn.count(), 1, 'Reasoning and all tool groups share one completed-turn disclosure.');
  assert.equal(await turnToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await turnToggle.locator('.activity-group-count').textContent(), '10');
  assert.equal(await turnToggle.locator('.activity-group-failed').textContent(), '1 failed');
  assert.equal(await page.locator('[data-part="agent-notification"]:visible').count(), 0);
  assert.equal(await page.getByText('The latest activity stays visible when following the conversation.', { exact: true }).isVisible(), true);
  await page.locator('[data-part="chat"]').screenshot({ path: 'artifacts/completed-turn-collapsed.png' });
  await turnToggle.focus(); await page.keyboard.press('Enter');
  assert.equal(await turnToggle.getAttribute('aria-expanded'), 'true');
  await activity('activity-empty-reasoning').waitFor();
  await activity('activity-failed').locator('.notification-details').waitFor();
  await page.keyboard.press('Space');
  assert.equal(await turnToggle.getAttribute('aria-expanded'), 'false');
  await turnToggle.click();
  await page.evaluate(() => window.chatTest.emit({ type: 'notification', notification: { ...window.chatTest.activityFixtures['activity-failed'], text: 'Late diagnostic update.' } }));
  await activity('activity-failed').getByText('Late diagnostic update.', { exact: true }).waitFor();
  assert.equal(await turnToggle.getAttribute('aria-expanded'), 'true', 'New details do not override the user expansion choice.');
  await turnToggle.click();
  await page.evaluate(() => {
    window.chatTest.update({ phase: 'running', canSteer: true, queue: [] });
    window.chatTest.emit({ type: 'message', message: { id: 'second-activity-request', role: 'user', text: 'Check one more thing.', createdAt: '2026-12-03T10:17:00.000Z' } });
    window.chatTest.emit({ type: 'notification', notification: { id: 'second-turn-tool', kind: 'command', title: 'git status', status: 'running', command: 'git status', text: '', createdAt: '2026-12-03T10:17:01.000Z' } });
  });
  await activity('second-turn-tool').waitFor();
  assert.equal(await turnToggle.getAttribute('aria-expanded'), 'false', 'Previous turn remains collapsed while the next turn runs.');
  await page.evaluate(() => { window.chatTest.emit({ type: 'finished', outcome: 'interrupted' }); window.chatTest.update({ phase: 'idle', canSteer: false, queue: [] }); });
  await page.waitForFunction(() => document.querySelectorAll('[data-part="turn-activity"]').length === 2);
  assert.equal(await page.locator('[data-part="agent-notification"]:visible').count(), 0, 'Interrupted turns also retain their activity behind a collapsed summary.');
  assert.equal(await page.locator('.turn-activity-heading[aria-expanded="false"]').count(), 2);

  await page.evaluate(() => { window.chatTest.deferSteer = true; window.chatTest.update({ phase: 'running', canSteer: true, queue: [] }); });
  await prompt.fill('Guidance for the original worktree');
  await prompt.press('ControlOrMeta+Shift+Enter');
  await page.waitForFunction(() => !!window.chatTest.rejectSteer);
  assert.equal(await page.evaluate(() => window.chatTest.calls.at(-1).workspacePath), '/test');
  await page.evaluate(() => {
    const workspacePath = '/test/other-worktree', conversationId = 'other-conversation';
    window.chatTest.emit({ type: 'repository', repository: { ...window.chatTest.repository, repositoryPath: '/test', path: workspacePath, localConversationId: conversationId }, workspacePath, conversationId, selected: true });
    window.chatTest.emit({ type: 'conversation', history: null, scopeId: conversationId, workspacePath, conversationId });
    window.chatTest.emit({ type: 'state', state: { phase: 'running', canSteer: true, queue: [] }, workspacePath, conversationId });
  });
  await page.waitForFunction(() => !document.querySelector('[data-part="composer"] textarea')?.disabled);
  await prompt.fill('Keep the draft in the selected worktree');
  await page.evaluate(() => { window.chatTest.deferSteer = false; window.chatTest.rejectSteer(new Error('Late failure from the original worktree')); });
  await page.waitForFunction(() => !document.querySelector('[data-part="composer"] .send-button:not(.stop)')?.disabled);
  assert.equal(await page.getByText('Late failure from the original worktree', { exact: true }).count(), 0);
  assert.equal(await prompt.inputValue(), 'Keep the draft in the selected worktree');
  // A completed or still-running prefetch must not ask to sync changes already pulled into a Step.
  for (const inFlight of [false, true]) {
    await page.reload();
    await page.locator('[data-part="welcome-open"]').click();
    await prompt.waitFor();
    await page.evaluate(({ status, inFlight }) => {
      const test = window.chatTest;
      test.baseStatus = status; test.baseStatusCalls = 0; test.deferBaseStatus = inFlight;
      Object.assign(test.repository, { head: 'base', remote: 'https://example.invalid/repo.git', upstream: 'refs/remotes/origin/main', behind: 3, gitAvailability: { fetch: true, pull: true, push: true } });
      test.emit({ type: 'repository', repository: structuredClone(test.repository) });
    }, { status: behindMain, inFlight });
    const task = `Continue after manual Pull (${inFlight ? 'in flight' : 'cached'})`;
    await prompt.fill(task);
    await page.waitForFunction(() => window.chatTest.baseStatusCalls === 1);
    await page.locator('[data-part="toolbar"]').getByRole('button', { name: 'Pull 3', exact: true }).click();
    const pulled = page.locator('[data-part="toolbar"]').getByRole('button', { name: 'Pulled · Uncommitted', exact: true });
    await pulled.waitFor();
    assert.equal(await pulled.isDisabled(), true);
    assert.equal(await pulled.locator('small').count(), 0);
    if (inFlight) await page.evaluate(() => window.chatTest.releaseBaseStatus());
    await page.getByRole('button', { name: 'Send task', exact: true }).click();
    await page.waitForFunction(() => window.chatTest.calls.some(call => call.method === 'start'));
    assert.equal(await syncSheet.count(), 0, 'A pending Pull never opens another sync prompt.');
    assert.equal(await page.evaluate(() => window.chatTest.calls.at(-1).input.syncBase), undefined);
    assert.equal(await page.evaluate(() => window.chatTest.baseStatusCalls), 1, 'Sending with a pending Pull does not issue another base check.');
    await page.evaluate(status => {
      const test = window.chatTest;
      test.update({ phase: 'idle', canSteer: false, queue: [] });
      test.deferBaseStatus = false; test.baseStatus = status;
      test.repository.head = 'committed'; test.repository.steps[0].commitSha = 'committed'; test.repository.behind = 1;
      test.emit({ type: 'repository', repository: structuredClone(test.repository) });
    }, { ...behindMain, behind: 1, head: 'b'.repeat(40) });
    await prompt.fill('Check newer updates after committing');
    await page.waitForFunction(() => window.chatTest.baseStatusCalls === 2);
    await page.getByRole('button', { name: 'Send task', exact: true }).click();
    await syncSheet.getByText('1 commit(s) behind origin/main', { exact: false }).waitFor();
    assert.equal(await page.evaluate(() => window.chatTest.calls.filter(call => call.method === 'start').length), 1);
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, notifications: true, dynamicModels: true, effort: true, modelMenus: true, modelMenuKeyboard: true, modelMenuDismissal: true, globalCaffeine: true, composerRepositoryRemoved: true, queue: true, steer: true, steerShortcut: true, uncertainGuidanceManualResend: true, deletedEditUnlocksQueue: true, nonTextGuidancePreserved: true, lateSteerErrorIsolated: true, delete: true, rejectedSteerRetainsPrompt: true, savingPhaseLocked: true, settings: true, cssPreserved: true, sendShortcuts: true, inputMethodSafe: true, settingsRestored: true, conversationHistory: true, conversationSwitching: true, conversationReload: true, liveUpdatesDuringRestore: true, activityGroups: true, compactLongHeadings: true, structuredDetails: true, emptyReasoning: true, failureSummary: true, preservedExpansion: true, keyboardDisclosure: true, activityScreenshots: true, completedTurnCollapse: true, restoredTurnCollapse: true, liveTurnPreserved: true, turnFailureCount: true, interruptedTurnCollapse: true }));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}

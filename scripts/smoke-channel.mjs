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
    const statuses = [{ id: 'd1', provider: 'discord', name: 'Reviews', channelName: 'agent-git', channelUrl: 'https://discord.com/channels/1/2', workspacePath: '/test', conversationId: 'CONVERSATION', configured: true, connection: 'disconnected', gateway: 'disconnected', blocked: 0, pendingApprovals: 0, autoSync: true, approvalRelay: true }];
    window.channelTest = { consent: false, granted: 0, listens: [], statuses };
    window.desktop = {
      secrets: { list: async () => [], set: async () => ({}), remove: async () => true, consent: async () => window.channelTest.consent, grantConsent: async () => { window.channelTest.consent = true; window.channelTest.granted++; return true; } },
      bridges: { list: async () => [], statuses: async () => [],
        setListening: async (id, listening) => { if (listening && !window.channelTest.consent) throw new Error('Allow Agent Git to use the keychain before connecting. Open the channel button or Settings to continue.'); window.channelTest.listens.push({ id, listening }); return window.channelTest.statuses.map(item => ({ ...item, conversationId: window.__conversationId, workspacePath: '/test/channel-worktree', connection: listening ? 'connected' : 'disconnected', gateway: listening ? 'connected' : 'disconnected' })); } },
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
      baseStatus: async () => window.chatTest.baseStatus ?? null,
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
  await page.locator('[data-part="welcome-open"]').click();
  const composer = page.locator('[data-part="composer"]');
  await composer.waitFor();
  assert.equal(await composer.locator('.composer-channel-trigger[data-provider="discord"]').count(), 1, 'Discord is visible before the conversation has any channel binding.');
  // Select a conversation-bound worktree, the same way the chat smoke switches worktrees.
  const conversationId = 'channel-conversation', workspacePath = '/test/channel-worktree';
  await page.evaluate(([workspacePath, conversationId]) => {
    window.__conversationId = conversationId;
    window.chatTest.emit({ type: 'repository', repository: { ...window.chatTest.repository, repositoryPath: '/test', path: workspacePath, localConversationId: conversationId }, workspacePath, conversationId, selected: true });
    window.chatTest.emit({ type: 'conversation', history: null, scopeId: conversationId, workspacePath, conversationId });
  }, [workspacePath, conversationId]);
  const bind = async patch => page.evaluate(([patch, id, path]) => {
    window.chatTest.emit({ type: 'bridge-status', statuses: window.channelTest.statuses.map(item => ({ ...item, ...patch, conversationId: id, workspacePath: path })) });
  }, [patch, conversationId, workspacePath]);
  const control = composer.locator('[data-part="channel-control"] button').first();
  const stateOf = () => control.getAttribute('data-state');

  await bind({ connection: 'disconnected' });
  await control.waitFor();
  assert.equal(await control.getAttribute('data-provider'), 'discord');
  assert.equal(await stateOf(), 'disconnected', 'Not listening shows the outline icon.');
  await bind({ connection: 'connected' });
  await page.waitForFunction(() => document.querySelector('[data-part="channel-control"] button')?.getAttribute('data-state') === 'connected');
  await bind({ connection: 'connected', latestInboundAt: '2099-01-01T00:00:00.000Z' });
  await page.waitForFunction(() => document.querySelector('[data-part="channel-control"] button')?.getAttribute('data-state') === 'unread');
  assert.equal(await control.locator('svg').evaluate(node => getComputedStyle(node).animationName), 'channel-pulse');
  await bind({ connection: 'connected', blocked: 1, pendingApprovals: 1 });
  await page.waitForFunction(() => document.querySelector('[data-part="channel-control"] button')?.getAttribute('data-state') === 'blocked');
  assert.equal(await composer.locator('.composer-channel-badge[data-kind="blocked"]').count(), 1, 'Blocked shows the yellow badge.');
  await bind({ connection: 'connected', error: 'Discord rejected the bot token.' });
  await page.waitForFunction(() => document.querySelector('[data-part="channel-control"] button')?.getAttribute('data-state') === 'error');
  assert.equal(await composer.locator('.composer-channel-badge[data-kind="error"]').count(), 1, 'Errors show the red badge.');
  assert.match(await control.getAttribute('aria-label'), /rejected the bot token/);

  await bind({ connection: 'disconnected' });
  await page.waitForFunction(() => document.querySelector('[data-part="channel-control"] button')?.getAttribute('data-state') === 'disconnected');
  await control.click();
  const menu = page.locator('[data-part="channel-menu"]');
  await menu.getByRole('menuitem', { name: 'Connect', exact: true }).click();
  const consent = page.locator('[data-part="keychain-consent"]');
  await consent.waitFor();
  assert.match(await consent.innerText(), /DISCORD_BOT_TOKEN/);
  assert.match(await consent.innerText(), /Always Allow/);
  assert.deepEqual(await page.evaluate(() => window.channelTest.listens), [], 'Nothing connects before consent.');
  await consent.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.waitForFunction(() => window.channelTest.listens.length === 1);
  assert.deepEqual(await page.evaluate(() => ({ granted: window.channelTest.granted, listens: window.channelTest.listens })), { granted: 1, listens: [{ id: 'd1', listening: true }] });
  await page.waitForFunction(() => document.querySelector('[data-part="channel-control"] button')?.getAttribute('data-state') === 'connected');

  await page.evaluate(id => {
    const two = [...window.channelTest.statuses, { ...window.channelTest.statuses[0], id: 's1', provider: 'slack', name: 'Team', channelName: 'team', channelUrl: undefined }];
    window.chatTest.emit({ type: 'bridge-status', statuses: two.map(item => ({ ...item, conversationId: id, workspacePath: '/test/channel-worktree', connection: 'connected' })) });
  }, conversationId);
  await control.click();
  assert.equal(await composer.locator('.composer-channel-trigger[data-provider="slack"]').count(), 1, 'Slack keeps its own connection button.');
  assert.equal(await control.getAttribute('data-provider'), 'discord', 'Another provider never hides the Discord entry point.');
  await page.mouse.click(5, 5);
  await composer.screenshot({ path: 'artifacts/composer-channel.png' }).catch(() => {});
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, channelIcon: true, outline: true, colored: true, unreadPulse: true, blockedBadge: true, errorBadge: true, consentBeforeConnect: true, multiChannelPicker: true }));
} finally {
  await browser?.close();
  server.close();
}

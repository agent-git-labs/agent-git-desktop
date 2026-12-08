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
    window.channelTest = { consent: false, granted: 0, listens: [], statuses, secretNames: [] };
    window.desktop = {
      secrets: { list: async () => window.channelTest.secretNames.map(name => ({ name, updatedAt: '2026-12-06T12:00:00Z' })), set: async name => { window.channelTest.secretNames.push(name); return {}; }, remove: async () => true, consent: async () => window.channelTest.consent, grantConsent: async () => { window.channelTest.consent = true; window.channelTest.granted++; return true; } },
      bridges: { list: async () => [], statuses: async () => [],
        discordSettings: async () => window.channelTest.settings ?? { credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '', mode: 'channel', includeHistory: true },
        saveDiscordSettings: async settings => { window.channelTest.settings = settings; return settings; },
        discordGuilds: async () => [{ id: '1000', name: 'Development' }],
        discordChannels: async () => ({ channels: [{ id: '2000', name: 'agent-git', position: 0 }], permissions: {} }),
        connectDiscordConversation: async expected => {
          if (!window.channelTest.consent) throw new Error('Allow Agent Git to use the keychain');
          window.channelTest.connects = [...(window.channelTest.connects ?? []), expected]; if (window.channelTest.deferConnect) await new Promise(resolve => { window.channelTest.releaseConnect = resolve; });
          return [{ ...window.channelTest.statuses[0], ...expected, managed: true, uploadState: 'pending', connection: 'connected', blocked: 0, pendingApprovals: 0 }];
        },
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

  const control = composer.locator('[data-provider="discord"]');
  assert.equal(await control.count(), 1, 'Discord stays visible without a binding or conversation.');
  await control.click();
  assert.match(await page.locator('[data-part="channel-menu"]').innerText(), /Open a conversation/);
  await page.mouse.click(5, 5);
  const conversationId = 'channel-conversation', workspacePath = '/test/channel-worktree';
  await page.evaluate(([workspacePath, conversationId]) => {
    window.__conversationId = conversationId;
    window.chatTest.emit({ type: 'repository', repository: { ...window.chatTest.repository, repositoryPath: '/test', path: workspacePath, localConversationId: conversationId }, workspacePath, conversationId, selected: true });
    window.chatTest.emit({ type: 'conversation', history: null, scopeId: conversationId, workspacePath, conversationId });
  }, [workspacePath, conversationId]);
  await control.click();
  const bridges = page.locator('[data-part="bridge-panel"]');
  await bridges.locator('[data-part="discord-settings"]').waitFor();
  assert.equal(await bridges.getByRole('tab', { name: 'Discord', exact: true }).getAttribute('aria-selected'), 'true');
  assert.equal(await bridges.getByRole('button', { name: 'Add connection', exact: true }).count(), 0);
  assert.equal(await bridges.getByRole('textbox', { name: 'Channel ID', exact: true }).count(), 0);
  assert.equal(await bridges.getByRole('combobox', { name: 'Scope', exact: true }).count(), 0);
  const credential = bridges.locator('[data-part="keychain-save"]');
  await credential.waitFor();
  const tokenInput = credential.locator('input[type="password"]');
  await tokenInput.fill('mock-discord-token');
  await credential.getByRole('button', { name: 'Save', exact: true }).click();
  await bridges.locator('[data-part="keychain-stored"]').waitFor();
  assert.deepEqual(await page.evaluate(() => window.channelTest.secretNames), ['DISCORD_BOT_TOKEN']);
  assert.equal(await tokenInput.count(), 0, 'A saved token is no longer shown in the form.');
  await page.getByRole('button', { name: 'Load servers', exact: true }).click();
  await page.locator('#discord-server option[value="1000"]').waitFor({ state: 'attached' });
  await page.locator('#discord-server').selectOption('1000');
  await page.locator('#discord-mode').selectOption('compact');
  await page.getByRole('button', { name: 'Load channels', exact: true }).click();
  await page.locator('#discord-shared-channel option[value="2000"]').waitFor({ state: 'attached' });
  await page.locator('#discord-shared-channel').selectOption('2000');
  await page.getByRole('button', { name: 'Save Discord settings', exact: true }).click();
  await page.getByText('Discord settings saved.', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.channelTest.settings), { credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '1000', mode: 'compact', channelId: '2000', includeHistory: true });
  await page.locator('[data-part="sheet"]').screenshot({ path: 'artifacts/discord-settings-compact.png' });
  await page.keyboard.press('Escape');
  await bridges.waitFor({ state: 'hidden' });
  await control.click();
  const consent = page.locator('[data-part="keychain-consent"]');
  await consent.waitFor();
  await consent.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-provider="discord"]')?.getAttribute('data-state') === 'pending');
  assert.match(await page.locator('[data-part="channel-menu"]').innerText(), /confirm whether to upload/);
  assert.deepEqual(await page.evaluate(() => window.channelTest.connects), [{ workspacePath, conversationId }]);
  const pendingAnimation = await control.locator('.composer-channel-dot').evaluate(el => getComputedStyle(el).animationName);
  assert.equal(pendingAnimation, 'channel-pulse');
  await page.locator('[data-part="channel-menu"]').getByRole('menuitem', { name: 'Discord settings', exact: true }).click();
  await bridges.locator('[data-part="discord-settings"]').waitFor();
  assert.equal(await bridges.getByRole('tab', { name: 'Discord', exact: true }).getAttribute('aria-selected'), 'true');
  await page.waitForFunction(() => document.querySelector('#discord-mode')?.value === 'compact');
  assert.equal(await bridges.locator('#discord-shared-channel').inputValue(), '2000');
  await page.keyboard.press('Escape');
  await bridges.waitFor({ state: 'hidden' });
  const bind = async patch => page.evaluate(([patch, id, path]) => {
    window.chatTest.emit({ type: 'bridge-status', statuses: [{ ...window.channelTest.statuses[0], ...patch, managed: true, conversationId: id, workspacePath: path }] });
  }, [patch, conversationId, workspacePath]);
  await bind({ uploadState: 'enabled', connection: 'connected', uploading: true });
  await page.waitForFunction(() => document.querySelector('[data-provider="discord"]')?.getAttribute('data-state') === 'uploading');
  assert.equal(await control.locator('svg').evaluate(el => getComputedStyle(el).animationName), 'channel-pulse');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await control.locator('svg').evaluate(el => getComputedStyle(el).animationName), 'none');
  assert.equal(await control.locator('.composer-channel-dot').evaluate(el => getComputedStyle(el).display), 'block');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await bind({ uploadState: 'enabled', connection: 'connected', error: 'Chat service rate limit reached. Wait before retrying.', rateLimited: true, retryAt: '2099-01-01T12:00:00.000Z' });
  await page.waitForFunction(() => document.querySelector('[data-provider="discord"]')?.getAttribute('data-state') === 'retrying');
  assert.equal(await control.locator('.composer-channel-badge[data-kind="error"]').count(), 0);
  assert.equal(await control.locator('.composer-channel-dot[data-kind="retrying"]').count(), 1);
  await control.click();
  assert.match(await page.locator('[data-part="channel-menu"]').innerText(), /Uploads will retry automatically/);
  await page.mouse.click(5, 5);
  await bind({ uploadState: 'enabled', connection: 'connected', error: 'Chat authentication or channel permission failed.' });
  await page.waitForFunction(() => document.querySelector('[data-provider="discord"]')?.getAttribute('data-state') === 'error');
  await control.click();
  assert.match(await page.locator('[data-part="channel-menu"]').getByRole('alert').innerText(), /channel permission failed/);
  await page.mouse.click(5, 5);
  await bind({ uploadState: 'paused', connection: 'disconnected' });
  await page.waitForFunction(() => document.querySelector('[data-provider="discord"]')?.getAttribute('data-state') === 'disconnected');
  assert.equal(await control.locator('svg').evaluate(el => getComputedStyle(el).fill), 'none');
  await control.click();
  await page.locator('[data-part="channel-menu"]').getByRole('menuitem', { name: 'Reconnect Discord', exact: true }).click();
  await page.waitForFunction(() => window.channelTest.connects.length === 2);
  await page.mouse.click(5, 5);
  await composer.screenshot({ path: 'artifacts/discord-composer-pending.png' });
  await bind({ uploadState: 'enabled', connection: 'connected' });
  await control.click();
  await page.evaluate(() => { window.channelTest.deferConnect = true; });
  await page.locator('[data-part="channel-menu"]').getByRole('menuitem', { name: 'Reconnect Discord', exact: true }).click();
  await page.waitForFunction(() => !!window.channelTest.releaseConnect);
  await page.evaluate(() => {
    const path = '/test/another-worktree', id = 'another-conversation';
    window.chatTest.emit({ type: 'repository', repository: { ...window.chatTest.repository, repositoryPath: '/test', path, localConversationId: id }, workspacePath: path, conversationId: id, selected: true });
    window.chatTest.emit({ type: 'conversation', history: null, scopeId: id, workspacePath: path, conversationId: id });
  });
  await page.waitForFunction(() => !document.querySelector('[data-part="channel-menu"]'));
  await page.evaluate(() => { window.channelTest.releaseConnect(); });
  await page.waitForTimeout(50);
  assert.equal(await page.locator('[data-part="channel-menu"]').count(), 0, 'Late responses do not reopen another conversation menu.');
  assert.equal(await control.getAttribute('data-state'), 'disconnected');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, alwaysVisible: true, settingsRedirect: true, unifiedBridgeEntry: true, inlineCredential: true, settingsReopen: true, compactSettings: true, consent: true, remoteConfirmation: true, pendingAnimation: true, uploadAnimation: true, reducedMotion: true, reconnect: true }));
} finally { await browser?.close(); server.close(); }

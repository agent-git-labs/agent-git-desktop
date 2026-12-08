import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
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
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const repository = { path: '/conversation-test', name: 'Conversation test', branch: 'main', head: '', ahead: 0, behind: 0, files: [], filePaths: ['notes.txt'], branches: [], commits: [], steps: [] };
    const threads = ['A', 'B'].map((letter, index) => ({
      id: `thread-${letter}`, title: `Conversation ${letter}`, preview: `Workspace discussion ${letter}`,
      localId: `local-${letter}`, cwd: `${repository.path}/worktrees/thread-${letter}`, repositoryPath: repository.path, createdAt: `2026-12-0${2 - index}T10:00:00Z`, updatedAt: `2026-12-0${3 - index}T10:00:00Z`,
      originator: 'agent_git_desktop', source: 'appServer',
    }));
    const histories = Object.fromEntries(threads.map((thread, index) => {
      const letter = index === 0 ? 'A' : 'B';
      return [thread.id, {
        thread,
        messages: [
          { id: `${thread.id}-user`, role: 'user', text: `Saved user request ${letter}.`, createdAt: thread.createdAt },
          { id: `${thread.id}-assistant`, role: 'assistant', text: `Saved assistant response ${letter}.`, createdAt: thread.updatedAt },
        ],
        notifications: [{ id: `${thread.id}-plan`, kind: 'plan', title: `Saved plan ${letter}`, text: `Plan details for conversation ${letter}.`, status: 'completed', createdAt: thread.createdAt }],
      }];
    }));
    const storageKey = 'conversation-smoke-selection';
    const selected = () => localStorage.getItem(storageKey) === null ? 'thread-A' : JSON.parse(localStorage.getItem(storageKey));
    const listeners = new Set();
    const workspaceRepository = (id = selected()) => ({ ...repository, path: `${repository.path}/worktrees/${id ?? 'draft'}`, repositoryPath: repository.path, localConversationId: id ? histories[id].thread.localId : 'draft:conversation-smoke', conversationId: id ?? 'draft:conversation-smoke' });
    const runtimes = new Map(['thread-A', 'thread-B', null].map(id => [id, {
      workspacePath: workspaceRepository(id).path, conversationId: workspaceRepository(id).localConversationId,
      state: { phase: 'idle', canSteer: false, queue: [] }, approval: null, activity: '',
    }]));
    const currentRuntime = () => runtimes.get(selected());
    if (localStorage.getItem('conversation-smoke-running-reload') === '1') {
      const runtime = currentRuntime();
      runtime.state = { phase: 'running', canSteer: true, queue: [] };
      runtime.approval = { id: 'approval-reload', kind: 'approval', title: 'Restore a running conversation', detail: 'This request was pending before the renderer reloaded.', choices: ['accept', 'decline'], context: { repositoryPath: repository.path, workspacePath: runtime.workspacePath, conversationId: runtime.conversationId } };
    }
    const emit = event => {
      const runtime = event.workspacePath ? [...runtimes.values()].find(value => value.workspacePath === event.workspacePath) : currentRuntime();
      if (runtime) {
        if (event.type === 'state') runtime.state = structuredClone(event.state);
        if (event.type === 'approval') runtime.approval = structuredClone(event.request);
        if (event.type === 'approval-resolved' && runtime.approval?.id === event.id) runtime.approval = null;
        if (event.type === 'finished') { runtime.approval = null; runtime.activity = ''; }
        if (event.type === 'activity') runtime.activity = event.text;
      }
      for (const listener of listeners) listener(event);
    };
    const update = (changes, id = selected()) => {
      const runtime = runtimes.get(id); runtime.state = { ...runtime.state, ...changes };
      emit({ type: 'state', state: runtime.state, workspacePath: runtime.workspacePath, conversationId: runtime.conversationId });
    };
    const controls = {
      calls: [], emit, update, histories, runtimes, workspaceRepository, historyFail: localStorage.getItem('conversation-smoke-history-fail') === '1',
      selectFail: false, listFail: false, projectOpened: false,
    };
    window.conversationTest = controls;
    const unexpected = method => async () => { controls.calls.push({ method }); throw new Error(`Unexpected agent operation: ${method}`); };
    window.desktop = {
      sidecar: { read: async () => undefined },
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }),
      getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [{ id: 'codex', installed: true, authenticated: true }], github: { installed: false, authenticated: false }, recentPaths: [repository.path, '/another-project'] }),
      getTheme: async () => ({ mode: 'light', customCss: '' }),
      openRepository: async () => { controls.projectOpened = true; return workspaceRepository(); },
      openProject: async path => {
        controls.calls.push({ method: 'project-open', path });
        if (controls.projectOpened) return { windowId: 2 };
        controls.projectOpened = true;
        return { windowId: 1, repository: workspaceRepository() };
      },
      cloneProject: async url => { controls.calls.push({ method: 'project-clone', url }); return { windowId: 3 }; },
      readFilePreview: async () => ({ kind: 'text', content: 'Original local editor text.\n' }),
      saveLiveFile: unexpected('save-live-file'),
      refresh: async () => workspaceRepository(),
      agentState: async () => structuredClone(currentRuntime().state),
      agentApproval: async () => structuredClone(currentRuntime().approval),
      conversationRuntimes: async () => {
        const snapshot = structuredClone([...runtimes.values()]);
        if (localStorage.getItem('conversation-smoke-defer-runtimes') === '1') await new Promise(resolve => { controls.releaseRuntimes = resolve; });
        return snapshot;
      },
      agentModels: async () => [{ id: 'test-model', model: 'test-model', displayName: 'Test model', description: 'Mock model', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium effort' }] }],
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      listConversations: async () => {
        controls.calls.push({ method: 'list' });
        if (controls.listFail) throw new Error('Conversation list unavailable');
        return structuredClone(threads);
      },
      currentConversation: async () => {
        const id = selected();
        controls.calls.push({ method: 'current', id });
        const history = structuredClone(id === null ? null : histories[id]);
        if (localStorage.getItem('conversation-smoke-defer-history') === '1') {
          await new Promise(resolve => { controls.releaseHistory = resolve; });
        }
        if (controls.historyFail) throw new Error('Conversation history unavailable');
        if (id !== null && !history) throw new Error('The selected conversation no longer exists');
        localStorage.setItem(storageKey, JSON.stringify(id));
        return history;
      },
      conversationScope: async () => selected() ?? 'draft:conversation-smoke',
      selectConversation: async id => {
        controls.calls.push({ method: 'select', id });
        if (controls.selectFail) throw new Error('Conversation selection failed');
        if (id !== null && !histories[id]) throw new Error('The selected conversation no longer exists');
        localStorage.setItem(storageKey, JSON.stringify(id));
        const history = structuredClone(id === null ? null : histories[id]), runtime = currentRuntime();
        const identity = { workspacePath: runtime.workspacePath, conversationId: runtime.conversationId, selected: true };
        emit({ type: 'repository', repository: workspaceRepository(), ...identity });
        emit({ type: 'conversation', history, scopeId: id ?? 'draft:conversation-smoke', ...identity });
        emit({ type: 'conversation-runtime', runtime: structuredClone(runtime) });
        return history;
      },
      approveAgent: async (id, choice) => {
        controls.calls.push({ method: 'approve', id, choice });
        const runtime = [...runtimes.values()].find(runtime => runtime.approval?.id === id);
        if (!runtime) throw new Error('Approval is no longer pending');
        emit({ type: 'approval-resolved', id, workspacePath: runtime.workspacePath, conversationId: runtime.conversationId });
      },
      startAgent: unexpected('start'), queueAgent: unexpected('queue'), steerAgent: unexpected('steer'), cancelAgent: unexpected('cancel'),
      removeQueuedAgent: async id => update({ queue: currentRuntime().state.queue.filter(entry => entry.id !== id) }),
    };
  });
  const prompt = page.getByRole('textbox', { name: 'Task for the agent', exact: true });
  const picker = page.locator('[data-part="conversation-picker"]');
  const toggle = picker.getByRole('button', { name: 'Conversations', exact: true });
  const newConversation = picker.getByRole('button', { name: 'New conversation', exact: true });
  const ready = () => page.waitForFunction(() => document.querySelector('[data-part="composer"] textarea')?.disabled === false);
  const openWorkspace = () => page.locator('[data-part="welcome-open"]').click();
  const openList = async () => { if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click(); };
  const select = async letter => {
    await openList();
    await page.locator('[data-part="conversation-list"]').getByRole('button', { name: new RegExp(`^Conversation ${letter}`) }).click();
    await ready();
    await page.getByText(`Saved assistant response ${letter}.`, { exact: true }).waitFor();
  };
  const savedSelection = () => page.evaluate(() => JSON.parse(localStorage.getItem('conversation-smoke-selection')));

  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await openWorkspace();
  await ready();
  await page.getByText('Saved user request A.', { exact: true }).waitFor();
  await page.getByText('Saved assistant response A.', { exact: true }).waitFor();
  await page.getByText('Plan details for conversation A.', { exact: true }).waitFor({ state: 'attached' });
  assert.equal(await page.locator('[data-part="message"]').count(), 2);
  assert.equal(await page.locator('[data-part="agent-notification"]').count(), 1);
  assert.equal(await savedSelection(), 'thread-A');
  assert.deepEqual(await page.evaluate(() => window.conversationTest.calls.filter(call => call.method === 'project-open')), [{ method: 'project-open', path: undefined }], 'The welcome screen opens its first project through the project API.');

  const projectDraft = 'Keep the original project draft when another project opens.';
  await prompt.fill(projectDraft);
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await page.locator('[data-part="file-open"]').filter({ hasText: 'notes.txt' }).click();
  const editor = page.getByRole('textbox', { name: 'File contents', exact: true });
  await editor.waitFor();
  await editor.focus(); await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('Unsaved local editor text.\n');
  await page.locator('.dirty-dot').waitFor();
  const selectOtherProject = async () => {
    const switcher = page.locator('.repository-switcher');
    assert.equal(await switcher.isEnabled(), true);
    await switcher.click();
    await page.locator('.repository-popover > button').filter({ hasText: '/another-project' }).click();
    await page.waitForFunction(() => !document.querySelector('.repository-switcher')?.disabled);
  };
  const assertOriginalProject = async () => {
    assert.equal(await savedSelection(), 'thread-A');
    assert.equal(await prompt.inputValue(), projectDraft);
    await page.getByText('Saved assistant response A.', { exact: true }).waitFor();
    assert.match(await page.locator('[data-part="statusbar"]').innerText(), /conversation-test\/worktrees\/thread-A/);
    assert.equal(await page.locator('.dirty-dot').count(), 1, 'Opening another project must not save or discard the local editor buffer.');
    assert.match(await page.locator('.monaco-editor .view-lines').innerText(), /Unsaved/);
    assert.deepEqual(await page.evaluate(() => window.conversationTest.calls.filter(call => ['save-live-file', 'select', 'start', 'queue', 'steer', 'cancel'].includes(call.method))), []);
  };
  await selectOtherProject();
  await assertOriginalProject();
  await page.evaluate(() => window.conversationTest.update({ phase: 'running', canSteer: true }));
  await page.locator('.agent-activity').waitFor();
  await selectOtherProject();
  await assertOriginalProject();
  assert.deepEqual(await page.evaluate(() => window.conversationTest.calls.filter(call => call.method === 'project-open').map(call => call.path)), [undefined, '/another-project', '/another-project']);

  const openAddProject = async () => {
    await page.locator('.repository-switcher').click();
    await page.locator('.repository-popover').getByRole('button', { name: 'Add repository', exact: true }).click();
  };
  await openAddProject();
  await page.locator('.repository-add-option').click();
  await page.waitForFunction(() => window.conversationTest.calls.filter(call => call.method === 'project-open').length === 4);
  await assertOriginalProject();
  await openAddProject();
  await page.locator('#clone-url').fill('https://example.invalid/new-project.git');
  await page.locator('[data-part="sheet"]').getByRole('button', { name: 'Clone', exact: true }).click();
  await page.locator('[data-part="sheet"]').waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.conversationTest.calls.filter(call => call.method === 'project-clone')), [{ method: 'project-clone', url: 'https://example.invalid/new-project.git' }]);
  await assertOriginalProject();
  await page.evaluate(() => window.conversationTest.update({ phase: 'idle', canSteer: false }));
  await editor.focus(); await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('Original local editor text.\n');
  await page.locator('.dirty-dot').waitFor({ state: 'detached' });

  await page.evaluate(() => {
    const runtime = window.conversationTest.runtimes.get('thread-A');
    window.conversationTest.emit({ type: 'finished', outcome: 'failed', error: 'Conversation A failed', workspacePath: runtime.workspacePath, conversationId: runtime.conversationId });
  });
  await page.getByText('Conversation A failed', { exact: true }).waitFor();

  const draft = 'Keep this unfinished draft while changing conversations.';
  await prompt.fill(draft);
  await page.evaluate(() => {
    const controls = window.conversationTest, id = 'thread-B', runtime = controls.runtimes.get(id);
    localStorage.setItem('conversation-smoke-selection', JSON.stringify(id));
    const identity = { workspacePath: runtime.workspacePath, conversationId: runtime.conversationId, selected: true };
    controls.emit({ type: 'repository', repository: controls.workspaceRepository(id), ...identity });
    controls.emit({ type: 'conversation', history: structuredClone(controls.histories[id]), scopeId: controls.histories[id].thread.localId, ...identity });
    controls.emit({ type: 'conversation-runtime', runtime: structuredClone(runtime) });
  });
  await page.getByText('Saved assistant response B.', { exact: true }).waitFor();
  assert.equal(await page.getByText('Conversation A failed', { exact: true }).count(), 0, 'A selected MCP context change clears the previous error banner.');
  await page.evaluate(() => {
    const runtime = window.conversationTest.runtimes.get('thread-A');
    window.conversationTest.emit({ type: 'finished', outcome: 'failed', error: 'Late Conversation A failure', workspacePath: runtime.workspacePath, conversationId: runtime.conversationId });
  });
  await page.waitForTimeout(0);
  assert.equal(await page.getByText('Late Conversation A failure', { exact: true }).count(), 0, 'A late identified event cannot overwrite the selected workspace.');
  assert.equal(await prompt.inputValue(), draft);
  assert.equal(await page.getByText('Saved assistant response A.', { exact: true }).count(), 0);
  await page.getByText('Plan details for conversation B.', { exact: true }).waitFor({ state: 'attached' });
  await select('A');
  assert.equal(await prompt.inputValue(), draft);
  await openList();
  assert.equal(await page.locator('[data-part="conversation-list"] [aria-current="true"]').count(), 1);
  assert.match(await page.locator('[data-part="conversation-list"] [aria-current="true"]').textContent(), /Conversation A/);
  await select('B');
  assert.equal(await savedSelection(), 'thread-B');
  await page.evaluate(() => {
    const controls = window.conversationTest;
    controls.histories['thread-A'].thread.title = 'Conversation A updated in another window';
    controls.emit({ type: 'conversations-changed', repositoryPath: '/conversation-test' });
  });
  await openList();
  await picker.getByText('Conversation A updated in another window', { exact: true }).waitFor();
  assert.equal(await savedSelection(), 'thread-B', 'A shared list update must not navigate another window.');
  await picker.getByRole('button', { name: 'Conversations', exact: true }).click();
  await page.evaluate(() => {
    const controls = window.conversationTest;
    controls.histories['thread-A'].thread.title = 'Conversation A';
    controls.emit({ type: 'conversations-changed', repositoryPath: '/conversation-test' });
    const history = structuredClone(controls.histories['thread-B']);
    history.messages[1].text += ' Updated in another window.';
    const runtime = controls.runtimes.get('thread-B');
    const notification = { id: 'shared-request', kind: 'status', title: 'Shared approval result', text: '', status: 'running', request: { kind: 'approval', state: 'pending' }, createdAt: new Date().toISOString() };
    controls.emit({ type: 'notification', notification, workspacePath: runtime.workspacePath, conversationId: runtime.conversationId });
    history.notifications.push({ ...notification, status: 'completed', request: { kind: 'approval', state: 'resolved' } });
    controls.emit({ type: 'conversation', history, scopeId: history.thread.localId, workspacePath: runtime.workspacePath, conversationId: runtime.conversationId });
  });
  await page.getByText('Saved assistant response B. Updated in another window.', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-part="message"]').count(), 2, 'A newer shared snapshot must not duplicate the cached message prefix.');
  await page.locator('[data-notification-id="shared-request"].notification-completed').waitFor({ state: 'attached' });
  await page.reload();
  await openWorkspace();
  await ready();
  await page.getByText('Saved assistant response B.', { exact: true }).waitFor();
  assert.equal(await savedSelection(), 'thread-B');

  await prompt.fill(draft);
  await newConversation.click();
  await ready();
  assert.equal(await page.locator('[data-part="message"]').count(), 0);
  assert.equal(await page.locator('[data-part="agent-notification"]').count(), 0);
  assert.equal(await prompt.inputValue(), draft);
  assert.equal(await savedSelection(), null);
  await page.reload();
  await openWorkspace();
  await ready();
  assert.equal(await page.locator('[data-part="message"]').count(), 0);
  assert.equal(await page.locator('[data-part="agent-notification"]').count(), 0);
  assert.equal(await savedSelection(), null);
  await openList();
  assert.equal(await page.locator('.conversation-option').count(), 2);
  assert.equal(await page.locator('[data-part="conversation-list"] [aria-current="true"]').count(), 0);
  await select('B');

  await prompt.fill(draft);
  await page.evaluate(() => { window.conversationTest.selectFail = true; });
  await openList();
  await page.locator('[data-part="conversation-list"]').getByRole('button', { name: /^Conversation A/ }).click();
  await picker.getByText('Conversation selection failed', { exact: true }).waitFor();
  assert.equal(await prompt.inputValue(), draft);
  assert.equal(await prompt.isDisabled(), true);
  assert.equal(await savedSelection(), 'thread-B');
  await page.evaluate(() => { window.conversationTest.selectFail = false; });
  await picker.getByRole('button', { name: 'Retry', exact: true }).click();
  await ready();
  await page.getByText('Saved assistant response B.', { exact: true }).waitFor();
  assert.equal(await prompt.inputValue(), draft);

  await page.evaluate(() => localStorage.setItem('conversation-smoke-history-fail', '1'));
  await page.reload();
  await openWorkspace();
  await picker.getByText('Conversation history unavailable', { exact: true }).waitFor();
  assert.equal(await prompt.isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Send task', exact: true }).isDisabled(), true);
  assert.equal(await savedSelection(), 'thread-B');
  await page.evaluate(() => { window.conversationTest.historyFail = false; localStorage.removeItem('conversation-smoke-history-fail'); });
  await picker.getByRole('button', { name: 'Retry', exact: true }).click();
  await ready();
  await page.getByText('Saved assistant response B.', { exact: true }).waitFor();

  await page.evaluate(() => { window.conversationTest.listFail = true; });
  await openList();
  await picker.getByRole('button', { name: 'Refresh conversations', exact: true }).click();
  await picker.getByText('Conversation list unavailable', { exact: true }).waitFor();
  await page.evaluate(() => { window.conversationTest.listFail = false; });
  await page.locator('[data-part="conversation-list"]').getByRole('button', { name: 'Retry', exact: true }).click();
  await picker.getByText('Conversation list unavailable', { exact: true }).waitFor({ state: 'detached' });

  for (const phase of ['starting', 'running', 'saving', 'stopping']) {
    await page.evaluate(phase => window.conversationTest.update({ phase, canSteer: phase === 'running' }), phase);
    await openList();
    await page.locator('.conversation-option').filter({ hasText: 'Conversation B' }).locator('[data-status="running"]').waitFor();
    assert.equal(await newConversation.isEnabled(), true, phase);
    assert.equal(await page.locator('.conversation-option:disabled').count(), 0, phase);
    await select('A');
    assert.equal(await page.locator('.agent-activity').count(), 0, 'Background activity must not change the selected conversation state.');
    await select('B');
    await page.locator('.agent-activity').waitFor();
  }
  await page.evaluate(() => window.conversationTest.update({ phase: 'idle', canSteer: false, queue: [{ id: 'queued-task', request: { prompt: 'Pending work in this conversation', harness: 'codex' }, createdAt: new Date().toISOString() }] }));
  await page.locator('[data-part="pending-agent-message"]').waitFor();
  assert.equal(await newConversation.isEnabled(), true);
  await select('A');
  assert.equal(await page.locator('[data-part="pending-agent-message"]').count(), 0);
  await openList();
  await page.locator('.conversation-option').filter({ hasText: 'Conversation B' }).locator('[data-status="queued"]').waitFor();
  assert.equal(await page.locator('.conversation-option-row').filter({ hasText: 'Conversation B' }).getByRole('button', { name: 'Delete conversation', exact: true }).isDisabled(), true);
  await select('B');
  await page.locator('[data-part="pending-agent-message"]').waitFor();
  await page.evaluate(() => window.conversationTest.update({ queue: [], phase: 'running', canSteer: true }));
  await newConversation.click();
  await ready();
  assert.equal(await savedSelection(), null);
  assert.equal(await page.locator('.agent-activity').count(), 0);
  await openList();
  await page.locator('.conversation-option').filter({ hasText: 'Conversation B' }).locator('[data-status="running"]').waitFor();
  await select('A');

  await page.evaluate(() => {
    const controls = window.conversationTest, runtime = controls.runtimes.get('thread-B');
    const identity = { workspacePath: runtime.workspacePath, conversationId: runtime.conversationId };
    controls.emit({ type: 'delta', messageId: 'background-answer', text: 'Background B response must stay in B.', ...identity });
    controls.emit({ type: 'notification', notification: { id: 'background-plan', kind: 'plan', title: 'Background plan B', status: 'running', createdAt: new Date().toISOString() }, ...identity });
    controls.emit({ type: 'repository', repository: controls.workspaceRepository('thread-B'), ...identity });
    controls.emit({ type: 'thread', threadId: 'thread-B', ...identity });
    controls.emit({ type: 'activity', text: 'Background task B is busy.', ...identity });
    controls.emit({ type: 'approval', request: { id: 'approval-B', kind: 'approval', title: 'Task B approval', detail: 'Review this background command.', choices: ['accept', 'decline'] }, ...identity });
  });
  assert.equal(await savedSelection(), 'thread-A');
  assert.equal(await page.getByText('Background B response must stay in B.', { exact: true }).count(), 0);
  assert.equal(await page.getByText('Background plan B', { exact: true }).count(), 0);
  assert.equal(await page.locator('[data-part="approval-dialog"]').count(), 0);
  await page.getByText('Saved assistant response A.', { exact: true }).waitFor();
  assert.match(await page.locator('[data-part="statusbar"]').innerText(), /thread-A/);
  await openList();
  const backgroundRow = page.locator('.conversation-option-row').filter({ hasText: 'Conversation B' });
  await backgroundRow.locator('[data-status="approval"]').waitFor();
  assert.equal(await backgroundRow.getByRole('button', { name: 'Delete conversation', exact: true }).isDisabled(), true);
  await select('B');
  const approvalDialog = page.locator('[data-part="approval-dialog"]');
  await approvalDialog.getByRole('heading', { name: 'Task B approval', exact: true }).waitFor();
  await approvalDialog.getByRole('button', { name: 'Review later', exact: true }).click();
  await approvalDialog.waitFor({ state: 'hidden' });
  await picker.getByRole('button', { name: 'Review pending request', exact: true }).click();
  await approvalDialog.waitFor();
  await page.keyboard.press('Escape');
  await approvalDialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.conversationTest.calls.filter(call => call.method === 'approve').length), 0);
  await select('A');
  await select('B');
  await approvalDialog.getByRole('button', { name: 'Allow once', exact: true }).click();
  await approvalDialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.conversationTest.calls.filter(call => call.method === 'approve')), [{ method: 'approve', id: 'approval-B', choice: 'accept' }]);
  await select('A');
  await page.evaluate(() => {
    const controls = window.conversationTest, runtime = controls.runtimes.get('thread-B');
    controls.emit({ type: 'finished', outcome: 'completed', workspacePath: runtime.workspacePath, conversationId: runtime.conversationId });
    controls.update({ phase: 'idle', canSteer: false }, 'thread-B');
  });
  await openList();
  assert.equal(await backgroundRow.locator('[data-part="conversation-runtime-status"]').count(), 0);
  assert.equal(await backgroundRow.getByRole('button', { name: 'Delete conversation', exact: true }).isEnabled(), true);
  await select('B');

  await page.evaluate(() => localStorage.setItem('conversation-smoke-running-reload', '1'));
  await page.reload();
  await ready();
  await approvalDialog.getByRole('heading', { name: 'Restore a running conversation', exact: true }).waitFor();
  await approvalDialog.getByRole('button', { name: 'Allow once', exact: true }).click();
  await approvalDialog.waitFor({ state: 'hidden' });
  await picker.locator('[data-status="running"]').waitFor();
  await page.evaluate(() => {
    localStorage.removeItem('conversation-smoke-running-reload');
    window.conversationTest.update({ phase: 'idle', canSteer: false });
  });

  await page.evaluate(() => localStorage.setItem('conversation-smoke-defer-runtimes', '1'));
  await page.reload();
  await openWorkspace();
  await ready();
  await page.waitForFunction(() => !!window.conversationTest.releaseRuntimes);
  await page.evaluate(() => {
    const controls = window.conversationTest;
    controls.update({ phase: 'running', canSteer: true });
    const runtime = controls.runtimes.get('thread-A');
    controls.emit({ type: 'approval', request: { id: 'approval-hydration', kind: 'approval', title: 'Keep the newer background approval', choices: ['accept', 'decline'] }, workspacePath: runtime.workspacePath, conversationId: runtime.conversationId });
    localStorage.removeItem('conversation-smoke-defer-runtimes');
    controls.releaseRuntimes();
  });
  await picker.locator('[data-status="running"]').waitFor();
  await openList();
  await page.locator('.conversation-option-row').filter({ hasText: 'Conversation A' }).locator('[data-status="approval"]').waitFor();
  await page.evaluate(() => {
    const controls = window.conversationTest, runtime = controls.runtimes.get('thread-A');
    controls.emit({ type: 'approval-resolved', id: 'approval-hydration', workspacePath: runtime.workspacePath, conversationId: runtime.conversationId });
  });
  await select('A');
  await openList();
  await backgroundRow.locator('[data-status="running"]').waitFor();
  await select('B');
  await page.locator('.agent-activity').waitFor();
  await page.evaluate(() => window.conversationTest.update({ phase: 'idle', canSteer: false }));

  await page.evaluate(() => localStorage.setItem('conversation-smoke-defer-history', '1'));
  await page.reload();
  await openWorkspace();
  await page.waitForFunction(() => !!window.conversationTest.releaseHistory);
  assert.equal(await prompt.isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Send task', exact: true }).isDisabled(), true);
  await page.evaluate(() => {
    const controls = window.conversationTest;
    const now = new Date().toISOString();
    controls.update({ phase: 'running', canSteer: true });
    controls.emit({ type: 'thread', threadId: 'thread-B' });
    controls.emit({ type: 'delta', messageId: 'thread-B-assistant', text: ' Continued during restoration.' });
    controls.emit({ type: 'delta', messageId: 'live-message', text: 'A live response ' });
    controls.emit({ type: 'delta', messageId: 'live-message', text: 'arrived before history.' });
    controls.emit({ type: 'notification', notification: { id: 'live-plan', kind: 'plan', title: 'Live plan', text: 'Preserve live notifications during restoration.', status: 'completed', createdAt: now } });
    localStorage.removeItem('conversation-smoke-defer-history');
    controls.releaseHistory();
  });
  await ready();
  await page.getByText('Saved user request B.', { exact: true }).waitFor();
  await page.getByText('Saved assistant response B. Continued during restoration.', { exact: true }).waitFor();
  await page.getByText('A live response arrived before history.', { exact: true }).waitFor();
  await page.getByText('Preserve live notifications during restoration.', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-part="message"]').count(), 3);
  assert.equal(await page.locator('[data-part="agent-notification"]').count(), 2);
  await page.evaluate(() => window.conversationTest.emit({ type: 'delta', messageId: 'live-message', text: ' Streaming continues.' }));
  await page.getByText('A live response arrived before history. Streaming continues.', { exact: true }).waitFor();
  await page.evaluate(() => window.conversationTest.update({ phase: 'idle', canSteer: false }));
  await prompt.fill(draft);
  await select('A');
  assert.equal(await prompt.inputValue(), draft);
  assert.equal(await page.getByText('A live response arrived before history. Streaming continues.', { exact: true }).count(), 0);
  await page.evaluate(() => localStorage.setItem('conversation-smoke-window-cache', JSON.stringify({
    workspacePath: '/conversation-test/worktrees/thread-B', prompt: 'Recovered draft belongs only to this window.', attachments: [], snippets: [],
    view: { workspacePath: '/conversation-test/worktrees/thread-B', stepIds: [], path: '', mode: 'diff', tab: 'history', dirty: false },
  })));
  await page.addInitScript(() => {
    const raw = localStorage.getItem('conversation-smoke-window-cache');
    if (!raw) return;
    const controls = window.conversationTest;
    controls.cacheWrites = [];
    window.desktop.readWindowCache = async () => {
      await new Promise(resolve => { controls.releaseCache = resolve; });
      return JSON.parse(raw);
    };
    window.desktop.updateWindowCache = async cache => {
      if (controls.deferCacheWrite) { controls.deferCacheWrite = false; await new Promise(resolve => { controls.releaseCacheWrite = resolve; }); }
      if (controls.failCacheWrite) throw new Error('The window cache could not be saved.');
      controls.cacheWrites.push(structuredClone(cache)); localStorage.setItem('conversation-smoke-window-cache', JSON.stringify(cache));
    };
    window.desktop.newWindow = async () => { controls.calls.push({ method: 'new-window' }); };
    window.desktop.openRepository = async path => {
      const history = Object.values(controls.histories).find(item => item.thread.cwd === path);
      if (!history) throw new Error('Unknown cached workspace');
      localStorage.setItem('conversation-smoke-selection', JSON.stringify(history.thread.id));
      return controls.workspaceRepository(history.thread.id);
    };
    window.desktop.reportView = async view => { controls.view = structuredClone(view); };
    window.desktop.completeViewCommand = async (id, error) => { controls.calls.push({ method: 'view-complete', id, error }); };
  });
  await page.reload();
  await page.waitForFunction(() => !!window.conversationTest.releaseCache);
  await page.waitForTimeout(200);
  assert.deepEqual(await page.evaluate(() => window.conversationTest.cacheWrites), [], 'The initial empty renderer must not overwrite its saved window cache.');
  await page.evaluate(() => window.conversationTest.releaseCache());
  await ready();
  await page.getByText('Saved assistant response B.', { exact: true }).waitFor();
  assert.equal(await prompt.inputValue(), 'Recovered draft belongs only to this window.');
  assert.equal(await page.locator('.nav-item.selected').innerText(), 'Commit history');
  await prompt.fill('Flush the latest local draft before closing.');
  await page.evaluate(() => {
    window.conversationTest.deferCacheWrite = true;
    window.conversationTest.emit({ type: 'view-command', id: 'close-window', command: { action: 'flush' } });
    window.conversationTest.emit({ type: 'view-command', id: 'close-window-concurrent', command: { action: 'flush' } });
  });
  await page.waitForFunction(() => !!window.conversationTest.releaseCacheWrite);
  assert.equal(await page.evaluate(() => window.conversationTest.calls.filter(call => call.method === 'view-complete' && call.id.startsWith('close-window')).length), 0, 'Concurrent closes must wait for the same pending flush.');
  await page.evaluate(() => { window.conversationTest.deferCacheWrite = false; window.conversationTest.releaseCacheWrite(); });
  await page.waitForFunction(() => window.conversationTest.calls.some(call => call.method === 'view-complete' && call.id === 'close-window'));
  assert.deepEqual(await page.evaluate(() => window.conversationTest.calls.find(call => call.method === 'view-complete' && call.id === 'close-window')), { method: 'view-complete', id: 'close-window', error: undefined });
  await page.waitForFunction(() => window.conversationTest.calls.some(call => call.method === 'view-complete' && call.id === 'close-window-concurrent'));
  assert.deepEqual(await page.evaluate(() => window.conversationTest.calls.find(call => call.method === 'view-complete' && call.id === 'close-window-concurrent')), { method: 'view-complete', id: 'close-window-concurrent', error: undefined });
  assert.equal(await page.evaluate(() => window.conversationTest.cacheWrites.at(-1).prompt), 'Flush the latest local draft before closing.');
  await page.waitForFunction(() => document.querySelector('[data-part="app"]')?.inert === true);
  const frozenWrites = await page.evaluate(() => window.conversationTest.cacheWrites.length);
  await page.evaluate(() => window.conversationTest.emit({ type: 'view-command', id: 'close-window-again', command: { action: 'flush' } }));
  await page.waitForFunction(() => window.conversationTest.calls.some(call => call.method === 'view-complete' && call.id === 'close-window-again'));
  assert.equal(await page.evaluate(() => window.conversationTest.cacheWrites.length), frozenWrites, 'An already flushed window must acknowledge without rewriting its cache.');
  assert.equal(await page.evaluate(() => document.querySelector('[data-part="app"]').inert), true, 'Successful flush stays frozen until main releases it.');
  await page.evaluate(() => window.conversationTest.emit({ type: 'view-command', id: 'release-window', command: { action: 'flush-release' } }));
  await page.waitForFunction(() => document.querySelector('[data-part="app"]')?.inert === false);
  await prompt.fill('Editing resumes when global quit is cancelled.');
  await page.evaluate(() => { window.conversationTest.failCacheWrite = true; window.conversationTest.emit({ type: 'view-command', id: 'close-window-failure', command: { action: 'flush' } }); });
  await page.waitForFunction(() => window.conversationTest.calls.some(call => call.method === 'view-complete' && call.id === 'close-window-failure' && call.error));
  await page.waitForFunction(() => document.querySelector('[data-part="app"]')?.inert === false);
  assert.equal(await prompt.inputValue(), 'Editing resumes when global quit is cancelled.');
  await page.evaluate(() => { window.conversationTest.failCacheWrite = false; });
  assert.deepEqual(await page.evaluate(() => window.conversationTest.calls.filter(call => ['start', 'queue', 'steer', 'cancel'].includes(call.method))), []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, initialHistory: true, historicalNotifications: true, firstProjectInWelcomeWindow: true, projectSelectionPreservesOriginalWindow: true, projectOpenDuringAgentTurn: true, projectClonePreservesDraftAndEditor: true, switching: true, restoredSelection: true, persistentNewConversation: true, failureRetry: true, switchingDuringEveryRunPhase: true, queuedConversationSwitching: true, backgroundEventIsolation: true, approvalIndicatorsAndRestoration: true, deferredApproval: true, runningWorkspaceRestored: true, staleRuntimeSnapshotIgnored: true, liveUpdatesDuringRestore: true, draftPreserved: true, sharedListUpdate: true, sharedSnapshotMerge: true, windowCacheRestore: true, windowCloseFlush: true, windowFlushFreezeAndRelease: true, concurrentWindowFlush: true, windowFlushFailureRecovery: true, mockedAgentOnly: true }));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}

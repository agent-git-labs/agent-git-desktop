import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const root = resolve('dist/renderer');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const file = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
  try { const content = await readFile(file); response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }).end(content); }
  catch { response.writeHead(404).end(); }
});
let browser, page;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  page = await browser.newPage({ viewport: { width: 1600, height: 1050 } });
  page.setDefaultTimeout(15000);
  const errors = [], external = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    external.push(url.href); return route.abort();
  });
  await page.addInitScript(() => {
    const now = '2026-12-04T12:00:00Z';
    const before = Array.from({ length: 14 }, (_, i) => `const value${i + 1} = ${i + 1};`);
    const after = [...before]; after[2] = 'const value3 = 300;'; after.splice(7, 1);
    const files = { 'src/app.ts': after.join('\n') + '\n', 'src/config.ts': 'export const retryLimit = 3;\nexport const retryDelay = 500;\n' };
    const repository = { path: '/code-comments/worktree-one', repositoryPath: '/code-comments', conversationId: 'thread-one', name: 'Code comments', branch: 'agent-git/conversation-one', logicalBranch: 'main', harness: 'codex', head: 'base', ahead: 0, behind: 0, files: [{ path: 'src/app.ts', status: 'M', additions: 1, deletions: 2 }], filePaths: Object.keys(files), branches: [], commits: [], steps: [{ id: 'step-one', title: 'Update values', actor: 'codex', source: 'agent', conversationId: 'thread-one', createdAt: now, beforeTree: 'before', afterTree: 'after', baseHead: 'base', files: [{ path: 'src/app.ts', status: 'M', additions: 1, deletions: 2 }] }] };
    const thread = { id: 'thread-one', title: 'Value cleanup', preview: '', cwd: repository.path, repositoryPath: repository.repositoryPath, branch: 'main', createdAt: now, updatedAt: now, source: 'appServer' };
    const listeners = new Set(), calls = [], messages = [];
    let state = { phase: 'idle', canSteer: false, queue: [] };
    const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
    const update = value => { state = { ...state, ...value }; emit({ type: 'state', state }); };
    const test = window.codeCommentTest = { calls, files, before, after, repository, thread, messages, emit, update, failStart: true, holdStart: false };
    window.desktop = {
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }), getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      getTheme: async () => ({ mode: 'light', customCss: '' }), getCaffeine: async () => false,
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [{ id: 'codex', installed: true, authenticated: true }], github: { installed: false, authenticated: false }, recentPaths: [] }),
      openRepository: async () => structuredClone(repository), refresh: async () => structuredClone(repository),
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      agentState: async () => structuredClone(state), agentApproval: async () => null,
      agentModels: async () => [{ id: 'test', model: 'test', displayName: 'Test', isDefault: true, supportedReasoningEfforts: [], defaultReasoningEffort: '' }],
      getAgentSelection: async () => ({ model: 'test' }), sidecar: { read: async () => ({}) },
      listConversations: async () => [structuredClone(thread)], currentConversation: async () => ({ thread: structuredClone(thread), messages: structuredClone(messages), notifications: [] }), conversationScope: async () => thread.id,
      diff: async (_ids, path) => ({ path, before: before.join('\n') + '\n', after: after.join('\n') + '\n', binary: false, additions: 1, deletions: 2 }),
      readFilePreview: async path => ({ kind: 'text', content: files[path] }),
      reportView: async view => { test.view = view; },
      ai: { explanations: async () => [], explain: async () => { calls.push({ method: 'explain' }); throw new Error('Code comments must not request an explanation.'); } },
      startAgent: async input => {
        calls.push({ method: 'start', input: structuredClone(input) });
        if (test.failStart) throw new Error('The model is temporarily unavailable.');
        if (test.holdStart) await new Promise(resolve => { test.releaseStart = resolve; });
        const message = { id: 'user-snippets', role: 'user', text: input.prompt, snippets: structuredClone(input.snippets), createdAt: now };
        messages.push(message); emit({ type: 'message', message }); update({ phase: 'running', canSteer: true });
      },
      queueAgent: async input => {
        calls.push({ method: 'queue', input: structuredClone(input) });
        update({ queue: [...state.queue, { id: 'queued-snippets', request: structuredClone(input), createdAt: now }] });
      },
      cancelAgent: async () => update({ phase: 'idle', canSteer: false, queue: [] }),
      selectConversation: async () => {
        repository.path = '/code-comments/worktree-two'; repository.conversationId = 'thread-two'; repository.steps = [];
        thread.id = 'thread-two'; thread.cwd = repository.path; thread.title = 'Fresh conversation'; messages.length = 0;
        emit({ type: 'repository', repository });
        const history = { thread, messages: [], notifications: [] }; emit({ type: 'conversation', history, scopeId: thread.id });
        return structuredClone(history);
      },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-part="welcome-open"]').click();
  await page.getByRole('textbox', { name: 'Modified file contents', exact: true }).waitFor();
  assert.equal(await page.locator('[data-part="explain-hunk"], [data-part="explain-selection"], [data-part="explanation-panel"]').count(), 0);
  assert.equal(await page.getByRole('button', { name: /^(Explain|Explain selection|Explanation)$/ }).count(), 0);

  const composer = page.locator('[data-part="composer"]');
  const cards = composer.locator('[data-part="code-attachment"]');
  const dialog = page.getByRole('dialog');
  const question = dialog.getByRole('textbox', { name: 'Comment or question', exact: true });
  const attach = dialog.getByRole('button', { name: 'Attach to conversation', exact: true });
  const editorTopShortcut = process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home';
  const selectLines = async (label, line, count = 1) => {
    const editor = page.getByRole('textbox', { name: label, exact: true });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await editor.focus(); await page.keyboard.press(editorTopShortcut);
    for (let i = 1; i < line; i++) await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Home');
    for (let i = 0; i < count; i++) await page.keyboard.press('Shift+ArrowDown');
  };
  const openSelection = async side => {
    const button = page.locator(`[data-part="comment-selection"][data-side="${side}"]:visible`);
    await button.waitFor();
    const bounds = await button.evaluate(node => {
      const action = node.getBoundingClientRect(), numbers = node.closest('.monaco-editor').querySelector('.line-numbers').getBoundingClientRect();
      return { width: action.width, right: action.right, numbersLeft: numbers.left, label: node.getAttribute('aria-label') };
    });
    assert.ok(bounds.width <= 21 && bounds.right <= bounds.numbersLeft, 'Comment actions stay in the gutter without covering line numbers or code.');
    assert.ok(bounds.label, 'Comment actions retain an accessible name.');
    await button.click(); await question.waitFor();
  };
  const addComment = async text => { await question.fill(text); await attach.click(); await dialog.waitFor({ state: 'hidden' }); };
  const snapshot = async index => {
    await cards.nth(index).locator('[data-part="code-attachment-edit"]').click();
    const value = await question.inputValue();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    return value;
  };

  await selectLines('Modified file contents', 3, 2);
  await openSelection('after');
  assert.ok(await attach.isDisabled(), 'A code comment must be entered before attaching the selection.');
  await question.fill('This cancelled comment must stay out of the conversation.');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await cards.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.codeCommentTest.calls), []);

  await selectLines('Original file contents', 3, 2);
  await openSelection('before');
  await question.fill('Why was the original value changed?');
  await mkdir('artifacts', { recursive: true }); await page.screenshot({ path: 'artifacts/code-comment-dialog.png' });
  await attach.click(); await dialog.waitFor({ state: 'hidden' });
  assert.equal(await cards.count(), 1);
  await selectLines('Modified file contents', 3, 2);
  await openSelection('after');
  await addComment('Keep the new value explicit.');
  assert.equal(await cards.count(), 2);
  await cards.first().locator('[data-part="code-attachment-edit"]').click();
  await question.fill('Compare the old value with the updated one.');
  await dialog.getByRole('button', { name: 'Save message', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await cards.count(), 2, 'Editing updates the existing attachment instead of adding a duplicate.');
  assert.equal(await snapshot(0), 'Compare the old value with the updated one.');

  await selectLines('Modified file contents', 6);
  await openSelection('after'); await addComment('Remove this extra selection.');
  assert.equal(await cards.count(), 3);
  await cards.last().locator('[data-part="code-attachment-remove"]').click();
  assert.equal(await cards.count(), 2);

  await page.keyboard.press('ControlOrMeta+p');
  await page.getByRole('combobox', { name: 'Quick open file', exact: true }).fill('config.ts');
  await page.getByRole('option', { name: 'config.ts src/config.ts', exact: true }).click();
  await page.locator('.monaco-host[data-file="src/config.ts"][data-mode="edit"]').waitFor();
  await selectLines('File contents', 1);
  await page.keyboard.press('Shift+F10');
  const commentMenuItem = page.getByRole('menuitem', { name: 'Add comment or question', exact: true });
  // Monaco enables context-menu mouse-up actions 100 ms after rendering.
  await commentMenuItem.waitFor(); await commentMenuItem.click({ delay: 150 });
  await addComment('Should this retry limit be configurable?');
  assert.equal(await cards.count(), 3);

  await page.getByRole('tab', { name: 'src/app.ts', exact: true }).click();
  await page.getByRole('button', { name: 'Unified', exact: true }).click();
  await selectLines('Modified file contents', 3);
  await openSelection('after'); await addComment('Check the changed line in the unified diff.');
  assert.equal(await cards.count(), 4);
  const deletedLine = page.locator('.line-delete-selectable .view-line').filter({ hasText: 'const value8' });
  await deletedLine.waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await deletedLine.evaluate(row => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT), nodes = [];
    while (walker.nextNode()) if (walker.currentNode.textContent.length) nodes.push(walker.currentNode);
    const range = document.createRange(); range.setStart(nodes[0], 0); range.setEnd(nodes.at(-1), nodes.at(-1).textContent.length);
    const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
  });
  await openSelection('before'); await addComment('Explain the reason for removing this declaration.');
  assert.equal(await cards.count(), 5);
  assert.deepEqual(await page.evaluate(() => window.codeCommentTest.calls), [], 'Selecting, commenting, and editing attachments must never start an agent or an explanation.');
  await mkdir('artifacts', { recursive: true }); await page.screenshot({ path: 'artifacts/code-comment-attachments.png' });

  const send = composer.getByRole('button', { name: 'Send task', exact: true });
  const prompt = composer.getByRole('textbox', { name: 'Task for the agent', exact: true });
  assert.equal(await prompt.inputValue(), '');
  assert.ok(await send.isEnabled(), 'Code comments can be sent without a separate top-level prompt.');
  await send.click();
  await page.locator('.error-banner').getByText('The model is temporarily unavailable.', { exact: true }).waitFor();
  assert.equal(await cards.count(), 5, 'A failed send retains every code attachment.');
  const failed = await page.evaluate(() => window.codeCommentTest.calls[0].input);
  assert.equal(failed.prompt, '');
  assert.equal(failed.snippets.length, 5); assert.equal(new Set(failed.snippets.map(snippet => snippet.id)).size, 5);
  const expected = [
    { side: 'before', startLine: 3, endLine: 5, text: 'const value3 = 3;\nconst value4 = 4;\n', question: 'Compare the old value with the updated one.', stepIds: ['step-one'] },
    { side: 'after', startLine: 3, endLine: 5, text: 'const value3 = 300;\nconst value4 = 4;\n', question: 'Keep the new value explicit.', stepIds: ['step-one'] },
    { path: 'src/config.ts', side: 'file', startLine: 1, endLine: 2, text: 'export const retryLimit = 3;\n', question: 'Should this retry limit be configurable?', stepIds: [] },
    { side: 'after', startLine: 3, endLine: 4, text: 'const value3 = 300;\n', question: 'Check the changed line in the unified diff.', stepIds: ['step-one'] },
    { side: 'before', startLine: 8, endLine: 8, endColumn: 'const value8 = 8;'.length + 1, text: 'const value8 = 8;', question: 'Explain the reason for removing this declaration.', stepIds: ['step-one'] },
  ];
  assert.deepEqual(failed.snippets.map(({ id, ...snippet }) => snippet), expected.map(snippet => ({ path: 'src/app.ts', startColumn: 1, endColumn: 1, ...snippet })));

  await page.evaluate(() => { window.codeCommentTest.failStart = false; window.codeCommentTest.holdStart = true; });
  await send.click(); await page.waitForFunction(() => !!window.codeCommentTest.releaseStart);
  assert.ok(await send.isDisabled());
  assert.equal(await page.evaluate(() => window.codeCommentTest.calls.filter(call => call.method === 'start').length), 2, 'One successful send is added after the failed attempt.');
  await page.evaluate(() => window.codeCommentTest.releaseStart());
  await cards.first().waitFor({ state: 'hidden' });
  await page.locator('[data-part="message"] [data-part="code-attachment"]').nth(4).waitFor();
  assert.deepEqual(await page.evaluate(() => window.codeCommentTest.calls[1].input), failed);
  assert.equal(await page.locator('[data-part="message"] [data-part="code-attachment-edit"]').count(), 0);

  await page.getByRole('button', { name: 'Split', exact: true }).click();
  await selectLines('Original file contents', 8);
  await openSelection('before'); await addComment('Should this deleted declaration be restored?');
  await composer.getByRole('button', { name: 'Send after this turn', exact: true }).click();
  await page.locator('[data-part="pending-agent-message"] [data-part="code-attachment"]').waitFor();
  assert.equal(await cards.count(), 0);
  const queued = await page.evaluate(() => window.codeCommentTest.calls.find(call => call.method === 'queue').input);
  assert.equal(queued.prompt, '');
  assert.deepEqual(queued.snippets.map(({ id, ...snippet }) => snippet), [{ path: 'src/app.ts', side: 'before', startLine: 8, startColumn: 1, endLine: 9, endColumn: 1, text: 'const value8 = 8;\n', stepIds: ['step-one'], question: 'Should this deleted declaration be restored?' }]);
  await page.evaluate(() => window.codeCommentTest.update({ phase: 'idle', canSteer: false, queue: [] }));

  await selectLines('Modified file contents', 2);
  await openSelection('after'); await addComment('This belongs only to the current conversation.');
  assert.equal(await cards.count(), 1);
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-part="statusbar"]')?.textContent?.includes('/code-comments/worktree-two'));
  assert.equal(await cards.count(), 0);
  assert.equal(await dialog.count(), 0);
  assert.equal(await page.locator('[data-part="message"] [data-part="code-attachment"]').count(), 0);
  assert.equal(await page.evaluate(() => window.codeCommentTest.calls.filter(call => call.method === 'explain').length), 0);
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
  console.log(JSON.stringify({ ok: true, mockedOnly: true, noExplanationActions: true, selectionComments: true, cancelledComments: true, multipleAttachments: true, crossFileAttachments: true, editableAttachments: true, removableAttachments: true, emptyPrompt: true, sendFailurePreservesAttachments: true, successfulSendClearsAttachments: true, queuedAttachments: true, beforeAfterAndFileSnapshots: true, splitAndUnified: true, unifiedDeletedSelection: true, workspaceIsolation: true }));
} catch (error) {
  await mkdir('artifacts', { recursive: true });
  await page?.screenshot({ path: 'artifacts/code-comment-attachments-failure.png' });
  throw error;
} finally {
  await browser?.close(); if (server.listening) await new Promise(resolve => server.close(resolve));
}

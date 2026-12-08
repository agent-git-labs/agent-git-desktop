import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const root = resolve('dist/renderer');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const file = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
  try { const data = await readFile(file); response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }).end(data); }
  catch { response.writeHead(404).end(); }
});

let browser;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15000);
  const errors = [], externalRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    externalRequests.push(url.href); return route.abort();
  });
  await page.addInitScript(() => {
    const createdAt = '2026-12-04T10:30:00Z', conversationId = 'progress-source';
    const makeStep = (id, title, actor = 'codex') => ({ id, title, actor, conversationId, source: actor === 'human' ? 'editor' : 'agent', createdAt, beforeTree: `before-${id}`, afterTree: `after-${id}`, baseHead: 'head', outcome: 'completed', files: [{ path: 'src/first.ts', status: 'M', additions: 4, deletions: 2 }] });
    const child = { ...makeStep('child-step', 'Review the selected earlier Step', 'human'), commitSha: '1111111111111111111111111111111111111111' };
    const commit = { ...makeStep('commit-step', 'Group the earlier changes', 'human'), kind: 'commit', commitSha: child.commitSha, childStepIds: [child.id] };
    const ordinary = makeStep('ordinary-step', 'Keep the latest change available for retry');
    let repository = { path: '/fork-progress/source', repositoryPath: '/fork-progress/repository', localConversationId: 'source-local', conversationId, name: 'Fork progress fixture', branch: 'feature/progress', harness: 'codex', head: commit.commitSha, ahead: 0, behind: 0, files: [], filePaths: ['src/first.ts'], branches: [], commits: [], steps: [child, commit, ordinary] };
    let thread = { id: conversationId, localId: 'source-local', threadId: conversationId, title: 'Review fork progress', preview: '', cwd: repository.path, repositoryPath: repository.repositoryPath, branch: repository.branch, harness: 'codex', source: 'appServer', createdAt, updatedAt: createdAt };
    const listeners = new Set(), calls = [], pending = [], saves = [];
    let fileContent = 'const original = true;\n';
    const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
    const history = () => ({ thread: structuredClone(thread), messages: [], notifications: [] });
    window.forkProgressTest = {
      calls, pending, saves, emit, view: null,
      finishSave: () => { const save = saves.shift(); if (!save) throw new Error('No pending save.'); fileContent = save.content; save.resolve(structuredClone(repository)); },
      failSave: () => { const save = saves.shift(); if (!save) throw new Error('No pending save.'); save.reject(new Error('The fixture detected conflicting file contents.')); },
      phase: phase => { const request = pending[0]; if (!request) throw new Error('No pending fork.'); emit({ type: 'conversation-fork-progress', workspacePath: request.workspacePath, stepId: request.stepId, phase }); },
      fail: () => { const request = pending.shift(); if (!request) throw new Error('No pending fork.'); request.reject(new Error('The fixture could not create its worktree.')); },
      finish: () => {
        const request = pending.shift(); if (!request) throw new Error('No pending fork.');
        const id = `fork-${calls.length}`, path = `/fork-progress/${id}`;
        repository = { ...repository, path, localConversationId: id, conversationId: id, steps: repository.steps.map(step => ({ ...step, conversationId: id })) };
        thread = { ...thread, id, localId: id, threadId: undefined, title: 'New forked conversation', cwd: path };
        emit({ type: 'repository', repository });
        const value = history(); emit({ type: 'conversation', history: value, scopeId: id });
        request.resolve(value);
      },
    };
    window.desktop = {
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }), getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      getTheme: async () => ({ mode: 'light', customCss: '' }), getCaffeine: async () => false,
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [], github: { installed: false, authenticated: false }, recentPaths: [] }),
      openRepository: async () => structuredClone(repository), refresh: async () => structuredClone(repository),
      agentModels: async () => [], agentState: async () => ({ phase: 'idle', canSteer: false, queue: [] }),
      sidecar: { read: async () => ({}) },
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      listConversations: async () => [structuredClone(thread)], currentConversation: async () => history(), conversationScope: async () => thread.id,
      reportView: async view => { window.forkProgressTest.view = structuredClone(view); },
      diff: async (_ids, path) => ({ path, before: '', after: '', binary: true, additions: 4, deletions: 2 }),
      readFilePreview: async () => ({ kind: 'text', content: fileContent }),
      saveLiveFile: (path, content, expectedContent, workspacePath) => new Promise((resolve, reject) => saves.push({ path, content, expectedContent, workspacePath, resolve, reject })),
      forkConversation: stepId => {
        calls.push({ method: 'fork', stepId, workspacePath: repository.path });
        return new Promise((resolve, reject) => pending.push({ stepId, workspacePath: repository.path, resolve, reject }));
      },
      ai: { explanations: async () => [], generate: async () => { throw new Error('The fixture must not start an AI request.'); } },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-part="welcome-open"]').click();
  const card = id => page.locator(`[data-part="step-card"][data-step-id="${id}"]`);
  const forkLabel = 'Start a new conversation from this Step';
  const forkButton = id => card(id).getByRole('button', { name: forkLabel, exact: true });
  const progress = page.locator('[data-part="fork-progress"]');
  const success = page.locator('[data-part="fork-success"]');
  const busyButton = () => page.locator('[data-part="step-card"] button[aria-busy="true"]');
  await card('commit-step').waitFor(); await card('ordinary-step').waitFor();
  await card('commit-step').getByRole('button', { name: 'Expand committed Steps', exact: true }).click();
  await card('child-step').waitFor();

  const summary = card('child-step').getByRole('button', { name: 'Summarize Step', exact: true });
  const tooltip = page.getByRole('tooltip');
  await summary.hover(); await tooltip.waitFor();
  assert.match(await tooltip.innerText(), /from the Step diff/);
  assert.equal(await summary.getAttribute('aria-describedby'), await tooltip.getAttribute('id'));
  await page.keyboard.press('Escape'); await tooltip.waitFor({ state: 'hidden' });

  // Deliver two clicks in one task to exercise the synchronous duplicate guard.
  await forkButton('child-step').evaluate(button => { button.click(); button.click(); });
  await progress.waitFor({ timeout: 1000 });
  assert.equal(await progress.getByRole('status').count(), 1);
  await progress.getByText('Preparing the chat history for this Step…', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.forkProgressTest.calls.length), 1);
  assert.equal(await busyButton().count(), 1);
  assert.equal(await busyButton().isDisabled(), true);
  assert.equal(await busyButton().locator('svg.spin').count(), 1);
  assert.equal(await forkButton('ordinary-step').isDisabled(), true);
  assert.equal(await forkButton('commit-step').isDisabled(), true);
  await forkButton('ordinary-step').evaluate(button => button.click());
  assert.equal(await page.evaluate(() => window.forkProgressTest.calls.length), 1);

  await page.evaluate(() => {
    const fixture = window.forkProgressTest, request = fixture.pending[0];
    fixture.emit({ type: 'conversation-fork-progress', workspacePath: '/unrelated/worktree', stepId: request.stepId, phase: 'activate' });
    fixture.emit({ type: 'conversation-fork-progress', workspacePath: request.workspacePath, stepId: 'unrelated-step', phase: 'restore' });
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.match(await progress.innerText(), /Preparing the chat history for this Step/);
  assert.doesNotMatch(await progress.innerText(), /Opening the new conversation|Restoring code and chat history/);
  for (const [phase, text] of [['workspace', 'Creating the new conversation workspace…'], ['restore', 'Restoring code and chat history…'], ['activate', 'Opening the new conversation…']]) {
    await page.evaluate(phase => window.forkProgressTest.phase(phase), phase);
    await progress.getByText(text, { exact: true }).waitFor();
  }
  await page.waitForFunction(() => {
    const text = document.querySelector('[data-part="fork-progress"]')?.textContent ?? '';
    return /taking|longer|still|large/i.test(text) && /\d/.test(text);
  }, null, { timeout: 12000 });
  await mkdir('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/fork-progress-pending.png' });
  await page.evaluate(() => window.forkProgressTest.finish());
  await success.waitFor();
  assert.match(await success.innerText(), /Opened a new conversation from/);
  await progress.waitFor({ state: 'hidden' });
  assert.equal(await busyButton().count(), 0);
  assert.equal(await forkButton('ordinary-step').isDisabled(), false);
  await success.getByRole('button').click(); await success.waitFor({ state: 'hidden' });

  // A rejected operation must unlock the source Step and allow an explicit retry.
  await forkButton('ordinary-step').click(); await progress.waitFor();
  assert.equal(await page.evaluate(() => window.forkProgressTest.calls.length), 2);
  await page.evaluate(() => window.forkProgressTest.fail());
  await page.getByRole('alert').filter({ hasText: 'The fixture could not create its worktree.' }).waitFor();
  assert.match(await page.getByRole('alert').innerText(), /fixture could not create its worktree/);
  await progress.waitFor({ state: 'hidden' });
  assert.equal(await busyButton().count(), 0);
  assert.equal(await forkButton('ordinary-step').isDisabled(), false);
  await page.screenshot({ path: 'artifacts/fork-progress-failed.png' });
  await forkButton('ordinary-step').click(); await progress.waitFor();
  assert.equal(await page.evaluate(() => window.forkProgressTest.calls.length), 3);
  assert.equal(await page.getByRole('alert').count(), 0);
  await page.evaluate(() => window.forkProgressTest.finish());
  await success.waitFor();
  assert.match(await success.innerText(), /Opened a new conversation from/);
  await progress.waitFor({ state: 'hidden' });
  assert.equal(await busyButton().count(), 0);
  assert.equal(await forkButton('ordinary-step').isDisabled(), false);
  await page.screenshot({ path: 'artifacts/fork-progress-completed.png' });

  await success.getByRole('button').click(); await success.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const editor = page.getByRole('textbox', { name: 'File contents', exact: true });
  await editor.waitFor(); await editor.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('const unsavedMarker = true;\n');
  await page.locator('.dirty-dot').waitFor();
  await forkButton('ordinary-step').evaluate(button => { button.click(); button.click(); });
  await progress.waitFor({ timeout: 1000 });
  assert.equal(await progress.getAttribute('data-phase'), 'saving');
  await progress.getByText('Saving your current edits…', { exact: true }).waitFor();
  assert.equal(await busyButton().isDisabled(), true);
  assert.equal(await page.evaluate(() => window.forkProgressTest.calls.length), 3, 'The fork waits for the editor save.');
  assert.equal(await page.evaluate(() => window.forkProgressTest.saves.length), 1, 'Duplicate clicks do not duplicate saves.');
  await page.screenshot({ path: 'artifacts/fork-progress-saving.png' });
  await page.evaluate(() => window.forkProgressTest.failSave());
  await progress.waitFor({ state: 'hidden' });
  await page.getByRole('alert').filter({ hasText: 'The fixture detected conflicting file contents.' }).waitFor();
  assert.equal(await page.evaluate(() => window.forkProgressTest.calls.length), 3);
  assert.equal(await forkButton('ordinary-step').isDisabled(), false);
  assert.equal(await page.locator('.dirty-dot').count(), 1);
  assert.match(await page.locator('[data-mode="edit"] .view-lines').innerText(), /unsavedMarker/);
  await forkButton('ordinary-step').click(); await progress.waitFor();
  assert.equal(await progress.getAttribute('data-phase'), 'saving');
  await page.evaluate(() => window.forkProgressTest.finishSave());
  await progress.getByText('Preparing the chat history for this Step…', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.forkProgressTest.calls.length), 4);
  assert.equal(await page.locator('.dirty-dot').count(), 0);
  await page.evaluate(() => window.forkProgressTest.finish());
  await success.waitFor(); await progress.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []); assert.deepEqual(externalRequests, []);
  const result = { ok: true, mockedOnly: true, immediateProgress: true, phaseEvents: true, unrelatedEventsIgnored: true, spinnerAndDisabledActions: true, duplicateClicksSuppressed: true, longWaitFeedback: true, commitChildAndOrdinaryStep: true, summaryTooltipPreserved: true, successDismissal: true, failureRecoveryAndRetry: true, deferredEditorSave: true, saveFailurePreservesEdits: true, forkStartsOnlyAfterSave: true };
  await writeFile('artifacts/fork-progress-result.json', `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

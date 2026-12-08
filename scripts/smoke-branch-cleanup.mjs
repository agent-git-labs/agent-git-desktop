import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { branchCleanupPrompt } from '../src/shared/branch-cleanup-prompt.ts';

const root = resolve('dist/renderer');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const file = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
  try { const bytes = await readFile(file); response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }).end(bytes); }
  catch { response.writeHead(404).end(); }
});
let browser;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  for (const harness of ['codex', 'claude']) {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const prompt = branchCleanupPrompt({ repositoryPath: '/cleanup', path: '/cleanup/source', branch: 'agent-git/conversation-source', logicalBranch: 'feature/current', logicalBranchRef: 'refs/heads/feature/current' });
    await page.addInitScript(({ harness, prompt }) => {
      const now = '2026-12-06T12:00:00Z';
      let repository = {
        path: '/cleanup/source', repositoryPath: '/cleanup', name: 'Branch cleanup', branch: 'agent-git/conversation-source', logicalBranch: 'feature/current', logicalBranchRef: 'refs/heads/feature/current',
        harness, conversationId: 'source', localConversationId: 'source', head: 'head', ahead: 0, behind: 0,
        files: [], filePaths: ['notes.txt'], commits: [], steps: [],
        branches: [{ name: 'main', ref: 'refs/heads/main', current: false, remote: false }, { name: 'feature/current', ref: 'refs/heads/feature/current', current: false, remote: false }, { name: 'origin/old', ref: 'refs/remotes/origin/old', current: false, remote: true }],
      };
      let history = { thread: { id: 'source', localId: 'source', title: 'Original conversation', cwd: repository.path, repositoryPath: '/cleanup', harness, branch: 'feature/current', preview: '', source: 'local', createdAt: now, updatedAt: now }, messages: [], notifications: [] };
      const histories = [history], listeners = new Set(), calls = [];
      const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
      const state = { phase: 'idle', canSteer: false, queue: [] };
      window.cleanupTest = { calls, histories, emit, content: 'Original notes\n', failSave: true, failStart: true, release: null, reject: null };
      window.desktop = {
        getLanguage: async () => ({ preference: 'en', resolved: 'en' }), getInputSettings: async () => ({ sendShortcut: 'mod-enter' }), getTheme: async () => ({ mode: 'light', customCss: '' }), getCaffeine: async () => false,
        info: async () => ({ version: 'test', platform: 'darwin', harnesses: [{ id: harness, installed: true, authenticated: true }], github: { installed: false, authenticated: false }, recentPaths: [] }),
        sidecar: { read: async () => undefined }, ai: { explanations: async () => [] },
        agentState: async () => state, agentApproval: async () => null,
        agentModels: async () => [{ id: `${harness}-model`, model: `${harness}-model`, displayName: 'Selected model', description: '', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }] }],
        onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
        openRepository: async () => structuredClone(repository), refresh: async () => structuredClone(repository), reportView: async () => {},
        listConversations: async () => histories.map(value => structuredClone(value.thread)), currentConversation: async () => structuredClone(history), conversationScope: async () => history.thread.id,
        readFilePreview: async () => ({ kind: 'text', content: window.cleanupTest.content }),
        saveLiveFile: async (path, content, _previous, workspacePath) => {
          calls.push({ method: 'save', path, content, workspacePath });
          if (window.cleanupTest.failSave) throw new Error('Save failed');
          window.cleanupTest.content = content;
          return structuredClone(repository);
        },
        startBranchCleanup: async (selection, workspacePath) => {
          calls.push({ method: 'cleanup', selection, workspacePath });
          if (window.cleanupTest.failStart) throw new Error('Unable to create cleanup conversation');
          await new Promise((resolve, reject) => { window.cleanupTest.release = resolve; window.cleanupTest.reject = reject; });
          repository = { ...repository, path: '/cleanup/new', conversationId: 'cleanup', localConversationId: 'cleanup', logicalBranch: 'main', logicalBranchRef: 'refs/heads/main' };
          history = { thread: { ...history.thread, id: 'cleanup', localId: 'cleanup', cwd: repository.path, branch: 'main', title: 'Clean up branches' }, messages: [{ id: 'cleanup-task', role: 'user', text: prompt, createdAt: now }], notifications: [] };
          histories.push(history);
          emit({ type: 'repository', repository, workspacePath: repository.path, selected: true });
          emit({ type: 'conversation', history, scopeId: 'cleanup', workspacePath: repository.path, selected: true });
          return structuredClone(repository);
        },
      };
    }, { harness, prompt });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.locator('[data-part="welcome-open"]').click();
    await page.getByRole('button', { name: 'Files', exact: true }).click();
    await page.locator('.file-row').filter({ hasText: 'notes.txt' }).click();
    const editor = page.getByRole('textbox', { name: 'File contents', exact: true });
    await editor.focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('Keep my edited notes\n');
    await page.locator('.branch-button').click();
    const cleanup = page.getByRole('button', { name: 'Clean up branches with AI', exact: true });
    await cleanup.hover();
    await page.getByRole('tooltip').getByText(/obsolete local and remote branches/).waitFor();
    if (harness === 'codex') {
      await mkdir('artifacts', { recursive: true });
      await page.screenshot({ path: 'artifacts/branch-cleanup.png' });
    }
    await cleanup.click();
    await page.locator('.error-banner').getByText('Save failed', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.cleanupTest.calls.filter(call => call.method === 'cleanup').length), 0, 'A failed save must not open a new conversation.');

    await page.evaluate(() => { window.cleanupTest.failSave = false; });
    await cleanup.click();
    await page.locator('.error-banner').getByText('Unable to create cleanup conversation', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.cleanupTest.content), 'Keep my edited notes\n');
    await page.evaluate(() => { window.cleanupTest.failStart = false; });
    await page.locator('.branch-button').click();
    await cleanup.evaluate(button => { button.click(); button.click(); });
    await page.waitForFunction(() => window.cleanupTest.release !== null);
    const calls = await page.evaluate(() => window.cleanupTest.calls.filter(call => call.method === 'cleanup'));
    assert.equal(calls.length, 2, 'The total includes one failed request and one retry; repeated clicks must not add a third request.');
    assert.deepEqual(calls[1], { method: 'cleanup', selection: { harness, model: `${harness}-model`, effort: 'high' }, workspacePath: '/cleanup/source' });
    assert.equal(await page.locator('.branch-button').isDisabled(), true, 'Navigation is locked while cleanup opens.');
    await page.evaluate(() => window.cleanupTest.release());
    await page.getByText('Help me clean up obsolete local and remote branches in this repository.', { exact: true }).waitFor();
    assert.equal(await page.locator('.branch-button .branch-name').innerText(), 'main');
    const histories = await page.evaluate(() => window.cleanupTest.histories);
    assert.equal(histories.length, 2);
    assert.equal(histories[0].thread.id, 'source');
    assert.equal(histories[0].messages.length, 0, 'The original conversation does not receive the cleanup task.');
    assert.equal(histories[1].messages[0].text, prompt);

    // A late failure from the previous workspace must not appear in the newly selected repository.
    await page.evaluate(() => { window.cleanupTest.release = null; window.cleanupTest.reject = null; });
    await page.locator('.branch-button').click();
    await cleanup.click();
    await page.waitForFunction(() => window.cleanupTest.reject !== null);
    await page.evaluate(() => {
      const test = window.cleanupTest;
      const repository = { path: '/other/worktree', repositoryPath: '/other', name: 'Other repository', branch: 'other', logicalBranch: 'other', conversationId: 'other', localConversationId: 'other', head: 'other-head', ahead: 0, behind: 0, files: [], filePaths: [], commits: [], steps: [], branches: [] };
      test.emit({ type: 'repository', repository, workspacePath: repository.path, selected: true });
    });
    await page.waitForFunction(() => document.querySelector('.branch-button .branch-name')?.textContent === 'other');
    await page.evaluate(() => window.cleanupTest.reject(new Error('Late cleanup failure from the previous workspace')));
    await page.waitForFunction(() => document.querySelector('.branch-button')?.disabled === false);
    assert.equal(await page.locator('.error-banner').count(), 0, 'A rejected cleanup from the previous workspace must not display an error in the selected repository.');
    assert.equal(await page.locator('.branch-button .branch-name').innerText(), 'other');
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(JSON.stringify({ ok: true, harnesses: ['codex', 'claude'], saveFailure: true, retry: true, duplicateClicks: true, newConversation: true, lateFailureIsolated: true }));
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

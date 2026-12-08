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
    const errors = [], external = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
      external.push(url.href); return route.abort();
    });
    await page.addInitScript(harness => {
      const now = '2026-12-04T12:00:00.000Z', conversationId = `pull-${harness}`;
      const pending = { id: 'pending', conversationId, title: 'Local pending changes', actor: 'human', source: 'manual', createdAt: now, beforeTree: 'base', afterTree: 'local', baseHead: 'head', files: [{ path: 'notes.txt', status: 'M', additions: 1, deletions: 0 }], outcome: 'completed' };
      const conflict = { id: 'pull-conflict', conversationId, title: 'Pull origin/main', actor: 'human', source: 'manual', createdAt: now, beforeTree: 'local', afterTree: 'conflict', baseHead: 'head', files: [{ path: 'src/conflict.txt', status: 'U', additions: 3, deletions: 1 }], conflict: true, conflictFiles: ['src/conflict.txt'], pull: { remote: 'origin', branch: 'main', head: 'upstream' }, outcome: 'failed' };
      const repository = { path: '/pull/worktree', repositoryPath: '/pull/repository', name: 'Pull fixture', branch: `agent-git/conversation-${harness}`, logicalBranch: 'feature/local', conversationId, localConversationId: `local-${harness}`, harness, head: 'head', ahead: 1, behind: 11, remote: 'git@github.example.com:team/repo.git', upstream: 'refs/remotes/origin/main', files: [], filePaths: ['notes.txt', 'src/conflict.txt'], branches: [{ name: 'feature/local', current: false, remote: false, upstream: 'origin/main' }, { name: `agent-git/conversation-${harness}`, current: true, remote: false }, { name: 'origin/main', current: false, remote: true }], commits: [], steps: [] };
      const thread = { id: conversationId, localId: `local-${harness}`, threadId: conversationId, title: 'Resolve incoming changes', preview: '', cwd: repository.path, repositoryPath: repository.repositoryPath, harness, branch: repository.logicalBranch, source: harness === 'claude' ? 'claude' : 'appServer', createdAt: now, updatedAt: now };
      const calls = [], listeners = new Set();
      const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
      let state = { phase: 'idle', canSteer: false, queue: [] };
      const update = value => { state = { ...state, ...value }; emit({ type: 'state', state }); };
      window.pullTest = { calls, emit, update, repository, pending, failPull: true, failSave: false, deferSave: false, pendingView: null, resolutionStarted: false };
      window.desktop = {
        getLanguage: async () => ({ preference: 'en', resolved: 'en' }), getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
        getTheme: async () => ({ mode: 'light', customCss: '' }), getCaffeine: async () => false,
        info: async () => ({ version: 'test', platform: 'darwin', harnesses: ['codex', 'claude'].map(id => ({ id, installed: true, authenticated: true })), github: { installed: true, authenticated: true }, recentPaths: [] }),
        openRepository: async () => structuredClone(repository), refresh: async () => structuredClone(repository),
        agentState: async () => structuredClone(state), agentApproval: async () => null,
        agentModels: async value => [{ id: `${value}-model`, model: `${value}-model`, displayName: `${value} selected model`, description: '', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High effort' }] }],
        onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
        listConversations: async () => [structuredClone(thread)], currentConversation: async () => ({ thread: structuredClone(thread), messages: [], notifications: [] }), conversationScope: async () => conversationId,
        reportView: async view => { window.pullTest.pendingView = structuredClone(view); }, ai: { explanations: async () => [] }, sidecar: { read: async () => ({}) },
        readFilePreview: async path => ({ kind: 'text', content: path === 'notes.txt' ? 'Original notes\n' : 'Conflict text\n' }),
        diff: async (ids, path) => { calls.push({ method: 'diff', ids, path }); return { path, before: 'Original notes\n', after: path === 'notes.txt' ? 'Local notes\n' : '<<<<<<< local\nLocal default\n=======\nIncoming default\n>>>>>>> incoming\n', binary: false, additions: 3, deletions: 1 }; },
        saveLiveFile: async (path, content, previous, workspacePath) => {
          calls.push({ method: 'save', path, content, previous, workspacePath });
          if (window.pullTest.failSave) throw new Error("Error invoking remote method 'repo:save-live-file': Error: The file changed on disk.");
          if (window.pullTest.deferSave) await new Promise(resolve => { window.pullTest.releaseSave = resolve; });
          return structuredClone(repository);
        },
        gitOperation: async operation => {
          calls.push({ method: 'git', operation });
          if (window.pullTest.failPull) { window.pullTest.failPull = false; throw new Error("Error invoking remote method 'repo:git-operation': Error: The remote branch is unavailable."); }
          repository.steps.push(structuredClone(conflict)); repository.behind = 0;
          emit({ type: 'repository', repository }); return structuredClone(repository);
        },
        startAgent: async input => {
          calls.push({ method: 'start', input }); window.pullTest.resolutionStarted = true; update({ phase: 'running', canSteer: true });
          emit({ type: 'approval', request: { id: 'resolution-question', kind: 'question', title: 'Choose the intended behavior', detail: 'Both branches changed the default. Which behavior should remain?', choices: ['Keep local behavior', 'Use incoming behavior'], questionOptions: [{ label: 'Keep local behavior', description: 'Preserve the customization already used by this project.' }, { label: 'Use incoming behavior', description: 'Adopt the remote branch default.' }] } });
        },
        approveAgent: async (id, answer) => { calls.push({ method: 'answer', id, answer }); emit({ type: 'approval-resolved', id }); update({ phase: 'idle', canSteer: false }); },
        cancelAgent: async () => update({ phase: 'idle', canSteer: false }),
      };
    }, harness);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.locator('[data-part="welcome-open"]').click();
    await page.locator('.steps-empty').waitFor();
    const pull = page.locator('[data-part="toolbar"]').getByRole('button', { name: /^Pull(?: \d+)?$/ });
    const push = page.locator('[data-part="toolbar"]').getByRole('button', { name: /^Push(?: \d+)?$/ });
    assert.equal(await page.locator('[data-step-id]').count(), 0);
    assert.equal(await pull.locator('small').innerText(), '11');
    await pull.click();
    await page.locator('.error-banner').getByText('The remote branch is unavailable.', { exact: true }).waitFor();
    assert.ok(!(await page.locator('.error-banner').innerText()).includes('Error invoking remote method'));
    assert.deepEqual(await page.evaluate(() => window.pullTest.calls.filter(call => call.method === 'git').map(call => call.operation)), ['pull'], 'An empty Step list does not prevent pulling the logical upstream.');
    assert.equal(await page.getByRole('dialog').count(), 0, 'Pull errors do not open a precommit or rebase modal.');
    await page.evaluate(() => {
      const { repository, emit } = window.pullTest;
      delete repository.upstream; repository.behind = 0;
      emit({ type: 'repository', repository });
    });
    await page.waitForFunction(() => document.querySelector('[data-part="toolbar"] button[title^="Pull is unavailable"]')?.disabled);
    assert.ok(await pull.isDisabled(), 'Pull remains disabled when its logical upstream is missing.');
    assert.equal(await pull.locator('small').count(), 0);
    assert.ok(await push.isEnabled(), 'An unpublished branch can still be pushed to its configured remote.');
    await page.evaluate(() => {
      const { repository, emit } = window.pullTest;
      repository.gitAvailability = { fetch: true, pull: true, push: false };
      repository.behind = 3; repository.ahead = 8;
      emit({ type: 'repository', repository });
    });
    await page.waitForFunction(() => [...document.querySelectorAll('.toolbar-button')].find(button => button.textContent === 'Push')?.disabled);
    assert.ok(await pull.isEnabled(), 'A valid pull remote does not enable a missing push remote.');
    assert.equal(await pull.locator('small').innerText(), '3');
    assert.equal(await push.locator('small').count(), 0, 'Unavailable operations hide stale counts.');
    await page.evaluate(() => {
      const { repository, emit } = window.pullTest;
      repository.gitAvailability = { fetch: false, pull: false, push: false };
      emit({ type: 'repository', repository });
    });
    await page.waitForFunction(() => [...document.querySelectorAll('.toolbar-button')].every(button => button.disabled));
    assert.equal(await pull.locator('small').count(), 0);
    await page.evaluate(() => {
      const { repository, emit } = window.pullTest;
      repository.gitAvailability = { fetch: true, pull: true, push: true };
      repository.ahead = 2; repository.behind = 4;
      emit({ type: 'repository', repository });
    });
    await page.waitForFunction(() => [...document.querySelectorAll('.toolbar-button')].some(button => button.textContent === 'Push2' && !button.disabled));
    assert.equal(await push.locator('small').innerText(), '2');
    assert.equal(await pull.locator('small').innerText(), '4');
    await page.evaluate(() => {
      const { repository, emit } = window.pullTest;
      repository.ahead = 0; repository.behind = 0;
      emit({ type: 'repository', repository });
    });
    await page.waitForFunction(() => !document.querySelector('.toolbar-button small'));
    await page.evaluate(() => {
      const { repository, emit, pending } = window.pullTest;
      repository.upstream = 'refs/remotes/origin/main'; repository.behind = 11;
      repository.steps.push(structuredClone(pending));
      emit({ type: 'repository', repository });
    });
    await page.locator('[data-step-id="pending"]').waitFor();
    await pull.click();
    const card = page.locator('[data-step-id="pull-conflict"]');
    const resolveButton = card.getByRole('button', { name: 'AI Resolve', exact: true });
    await resolveButton.waitFor();
    await card.getByText('Pull conflict · origin/main', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-step-id="pending"]').count(), 1, 'The pending Step remains available.');
    assert.equal(await page.getByRole('dialog').count(), 0, 'A conflict is represented by a Step, not a precommit dialog.');
    await card.locator('.step-title-button').click();
    const details = page.locator('[data-part="step-details"]');
    await details.getByText('src/conflict.txt', { exact: true }).first().waitFor();
    await details.getByText('AI can resolve the recorded conflict using the current conversation’s agent. Review the resulting Step before committing.', { exact: true }).waitFor();
    await page.keyboard.press('Escape'); await details.waitFor({ state: 'hidden' });
    await card.locator('.step-card-meta').click();
    await mkdir('artifacts', { recursive: true }); await page.screenshot({ path: `artifacts/pull-conflict-step-${harness}.png` });

    await page.locator('[data-step-id="pending"] .step-card-meta').click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'File contents', exact: true }); await editor.waitFor();
    await editor.focus(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.insertText('Preserve this unsaved edit\n');
    await page.waitForFunction(() => !!document.querySelector('.dirty-dot'));
    await page.evaluate(() => { window.pullTest.failSave = true; });
    await resolveButton.click();
    await page.locator('.error-banner').getByText('The file changed on disk.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.pullTest.calls.filter(call => call.method === 'start').length), 0, 'AI resolution never starts after a failed editor save.');
    await page.evaluate(() => { window.pullTest.failSave = false; window.pullTest.deferSave = true; });
    await resolveButton.click();
    await page.waitForFunction(() => !!window.pullTest.releaseSave);
    assert.ok(await resolveButton.isDisabled());
    assert.equal(await page.evaluate(() => window.pullTest.calls.filter(call => call.method === 'start').length), 0);
    await page.evaluate(() => { window.pullTest.deferSave = false; window.pullTest.releaseSave(); });
    const question = page.locator('[data-part="approval-dialog"]');
    await question.waitFor();
    await question.getByText('Adopt the remote branch default.', { exact: true }).waitFor();
    const started = await page.evaluate(() => window.pullTest.calls.find(call => call.method === 'start').input);
    assert.equal(started.harness, harness); assert.equal(started.model, `${harness}-model`); assert.equal(started.effort, 'high');
    assert.equal(started.resolveStepId, 'pull-conflict'); assert.equal(started.rebase, undefined);
    assert.match(started.prompt, /pull-conflict/); assert.match(started.prompt, /agent_git\.ask_user/); assert.match(started.prompt, /Do not commit, push, reset, or rebase/);
    assert.equal(await page.evaluate(() => window.pullTest.calls.filter(call => call.method === 'start').length), 1);
    await page.waitForFunction(() => document.querySelector('[data-step-id="pull-conflict"]')?.classList.contains('selected') && document.querySelector('[data-part="file-list"] button')?.title === 'src/conflict.txt');
    assert.ok(await resolveButton.isDisabled());
    await mkdir('artifacts', { recursive: true }); await page.screenshot({ path: `artifacts/pull-conflict-${harness}.png` });
    await question.getByRole('button', { name: 'Keep local behavior', exact: true }).click(); await question.waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => window.pullTest.calls.find(call => call.method === 'answer')), { method: 'answer', id: 'resolution-question', answer: 'Keep local behavior' });
    assert.deepEqual(await page.evaluate(() => window.pullTest.calls.filter(call => call.method === 'git').map(call => call.operation)), ['pull', 'pull']);
    assert.deepEqual(errors, []); assert.deepEqual(external, []); await page.close();
  }
  console.log(JSON.stringify({ ok: true, mockedOnly: true, pullWithoutSteps: true, missingUpstreamDisabled: true, cleanPullErrors: true, conflictStep: true, noPrecommitModal: true, recordedContext: true, saveBeforeResolve: true, failedSaveBlocksStart: true, bothHarnesses: true, selectedConflictDiff: true, interactiveQuestion: true }));
} finally {
  await browser?.close(); if (server.listening) await new Promise(resolve => server.close(resolve));
}

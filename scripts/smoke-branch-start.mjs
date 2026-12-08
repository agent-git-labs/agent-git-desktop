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
  try { response.writeHead(200, { 'Content-Type': mimeTypes[extname(path)] ?? 'application/octet-stream' }).end(await readFile(path)); }
  catch { response.writeHead(404).end(); }
});
let browser;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1040 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const createdAt = '2026-12-08T10:00:00Z';
    const repository = {
      path: '/branch-flow/main-worktree', repositoryPath: '/branch-flow/repository', name: 'Branch flow',
      branch: 'agent-git/conversation-main', logicalBranch: 'origin/main', logicalBranchRef: 'refs/remotes/origin/main',
      localConversationId: 'source', conversationId: 'source', harness: 'codex', head: 'head', ahead: 0, behind: 0,
      files: [], filePaths: [], commits: [], steps: [],
      branches: [{ name: 'main', ref: 'refs/heads/main', current: false, remote: false }, { name: 'origin/main', ref: 'refs/remotes/origin/main', current: false, remote: true }],
    };
    const listeners = new Set(), calls = [], pending = [];
    const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
    const history = () => ({ thread: { id: repository.localConversationId, localId: repository.localConversationId, title: 'Branch flow', cwd: repository.path, repositoryPath: repository.repositoryPath, branch: repository.logicalBranch, harness: 'codex', source: 'appServer', createdAt, updatedAt: createdAt }, messages: [], notifications: [] });
    const activate = (next, deferConversation = false) => {
      Object.assign(repository, next);
      emit({ type: 'repository', workspacePath: repository.path, selected: true, repository });
      const ready = { type: 'conversation', workspacePath: repository.path, history: history(), scopeId: repository.localConversationId };
      if (deferConversation) window.branchFlow.pendingConversation = ready;
      else emit(ready);
    };
    const sidecar = () => ({ codex: { smart: {}, quick: {}, automatic: { 'branch-name': window.branchFlow.automatic } }, claude: { smart: {}, quick: {} } });
    window.branchFlow = {
      calls, pending, automatic: true, generateError: '', createError: '', startError: '', defer: false, deferConversation: false, pendingConversation: null,
      ready: () => { const ready = window.branchFlow.pendingConversation; if (!ready) throw new Error('No pending conversation.'); window.branchFlow.pendingConversation = null; emit(ready); },
      reactivate: () => activate({}),
      setAutomatic: value => { window.branchFlow.automatic = value; emit({ type: 'settings-changed', sidecar: sidecar() }); },
      release: branchName => { const next = pending.shift(); if (!next) throw new Error('No pending name request.'); next.resolve({ branchName }); },
      reset: (ref = 'refs/remotes/origin/main') => activate({ path: '/branch-flow/main-worktree', localConversationId: 'source', conversationId: 'source', branch: 'agent-git/conversation-main', logicalBranch: ref === 'refs/heads/main' ? 'main' : 'origin/main', logicalBranchRef: ref }),
      switchAway: () => activate({ path: '/branch-flow/other-worktree', localConversationId: 'other', conversationId: 'other', branch: 'agent-git/conversation-other', logicalBranch: 'other', logicalBranchRef: 'refs/heads/other' }),
    };
    window.desktop = {
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }), getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      getTheme: async () => ({ mode: 'light', customCss: '' }), getCaffeine: async () => false,
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [{ id: 'codex', installed: true, authenticated: true }], github: { installed: false, authenticated: false }, recentPaths: [] }),
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      openRepository: async () => structuredClone(repository), refresh: async () => structuredClone(repository),
      readWindowCache: async () => ({ workspacePath: repository.path, prompt: '', attachments: [], snippets: [{ id: 'source-snippet', path: 'src/validation.ts', side: 'file', startLine: 1, startColumn: 1, endLine: 1, endColumn: 26, text: 'export const valid = true;', question: 'Preserve this code context.' }] }),
      agentState: async () => ({ phase: 'idle', canSteer: false, queue: [] }),
      agentModels: async () => [{ id: 'model-test', model: 'model-test', displayName: 'Test model', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }] }],
      listConversations: async () => [history().thread], currentConversation: async () => history(), conversationScope: async () => repository.localConversationId,
      reportView: async () => {}, baseStatus: async () => null,
      addAttachment: async input => ({ id: 'source-image', name: input.name, path: '/source/tmp/source-image.png', kind: 'image', size: 68, dataUrl: input.dataUrl }),
      startAgent: async (input, workspacePath, conversationId) => { calls.push({ method: 'start', input: structuredClone(input), branch: repository.logicalBranch, workspacePath, conversationId }); if (window.branchFlow.startError) throw new Error(window.branchFlow.startError); },
      createBranchFromDraft: async (name, draft, workspacePath) => {
        calls.push({ method: 'create', name, draft: structuredClone(draft), workspacePath });
        if (window.branchFlow.createError) throw new Error(window.branchFlow.createError);
        const transferred = { ...draft, attachments: draft.attachments?.map(file => ({ ...file, id: 'target-image', path: '/target/tmp/target-image.png' })) };
        activate({ path: '/branch-flow/target-worktree', branch: 'agent-git/conversation-target', logicalBranch: name, logicalBranchRef: `refs/heads/${name}`, localConversationId: 'target', conversationId: 'target' }, window.branchFlow.deferConversation);
        return { repository: structuredClone(repository), draft: structuredClone(transferred) };
      },
      sidecar: { read: async () => sidecar() },
      ai: {
        explanations: async () => [],
        generate: async input => {
          calls.push({ method: 'generate', input: structuredClone(input) });
          if (window.branchFlow.defer) return new Promise(resolve => pending.push({ resolve }));
          if (window.branchFlow.generateError) throw new Error(window.branchFlow.generateError);
          return { branchName: 'feat/improve-validation' };
        },
        cancel: async () => { calls.push({ method: 'cancel' }); },
      },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-part="workspace"]').waitFor();
  const composer = page.locator('[data-part="composer"] textarea');
  const send = () => page.locator('[data-part="composer"] .send-button').click();
  const dialog = page.getByRole('dialog');
  const create = () => dialog.getByRole('button', { name: 'Create branch', exact: true }).click();
  const calls = method => page.evaluate(method => window.branchFlow.calls.filter(call => call.method === method), method);
  const fillAndAsk = async text => { await composer.fill(text); await send(); await dialog.getByText('Create a branch before starting?', { exact: true }).waitFor(); };

  const original = '  Improve request validation.\nKeep the existing API.  ';
  await fillAndAsk(original);
  assert.equal((await calls('generate')).length, 0);
  assert.equal((await calls('start')).length, 0);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await composer.inputValue(), original);

  // Uploaded images must be replaced with the attachment belonging to the target conversation.
  await page.locator('[data-part="composer"] input[type="file"]').setInputFiles({ name: 'example.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2foAAAAASUVORK5CYII=', 'base64') });
  await page.locator('.composer-attachment').getByText('example.png').waitFor();
  await send(); await create();
  await page.waitForFunction(() => document.querySelector('.branch-button')?.textContent.includes('feat/improve-validation'));
  await page.waitForFunction(() => window.branchFlow.calls.filter(call => call.method === 'start').length === 1);
  await page.waitForFunction(() => document.querySelector('[data-part="composer"] textarea').value === '');
  assert.deepEqual((await calls('generate'))[0].input, { kind: 'branch-name', workspacePath: '/branch-flow/main-worktree', utterance: original });
  assert.equal((await calls('create'))[0].draft.attachments[0].path, '/source/tmp/source-image.png');
  assert.equal((await calls('start'))[0].input.prompt, original);
  assert.deepEqual({ harness: (await calls('start'))[0].input.harness, model: (await calls('start'))[0].input.model, effort: (await calls('start'))[0].input.effort }, { harness: 'codex', model: 'model-test', effort: 'medium' });
  assert.equal((await calls('start'))[0].workspacePath, '/branch-flow/target-worktree');
  assert.equal((await calls('start'))[0].conversationId, 'target');
  assert.equal((await calls('start'))[0].input.attachments[0].path, '/target/tmp/target-image.png');
  assert.equal((await calls('start'))[0].branch, 'feat/improve-validation');
  assert.equal((await calls('create'))[0].draft.snippets[0].id, 'source-snippet');
  assert.deepEqual((await calls('start'))[0].input.snippets, (await calls('create'))[0].draft.snippets);
  assert.equal(await page.locator('[data-part="composer"] [data-part="code-attachment"]').count(), 0);

  // Disabling automatic naming keeps branch creation available with manual input and a manual AI action.
  await page.evaluate(() => { window.branchFlow.reset('refs/heads/main'); window.branchFlow.setAutomatic(false); });
  await fillAndAsk('Add a manual branch.');
  const generatedBefore = (await calls('generate')).length;
  await create();
  await page.locator('#branch-name').waitFor();
  assert.equal((await calls('generate')).length, generatedBefore);
  assert.equal(await page.locator('#branch-name').inputValue(), '');
  await dialog.getByRole('button', { name: 'Generate branch name', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#branch-name')?.value === 'feat/improve-validation');
  assert.equal((await calls('create')).length, 1, 'Manual naming must wait for the Create branch button.');
  await page.locator('#branch-name').fill('feat/manual');
  await page.evaluate(() => { window.branchFlow.createError = 'Cannot create this branch.'; });
  await create();
  await dialog.getByRole('alert').getByText('Cannot create this branch.').waitFor();
  assert.equal(await composer.inputValue(), 'Add a manual branch.');
  await page.evaluate(() => { window.branchFlow.createError = ''; window.branchFlow.startError = 'The agent could not start.'; });
  await create();
  await page.waitForFunction(() => document.querySelector('.branch-button')?.textContent.includes('feat/manual'));
  await page.getByRole('alert').getByText('The agent could not start.').waitFor();
  assert.equal(await composer.inputValue(), 'Add a manual branch.');
  assert.equal((await calls('start')).length, 2, 'Failed automatic sending must leave the draft without retrying.');
  await page.evaluate(() => { window.branchFlow.startError = ''; });

  // A failed automatic name leaves an editable form and preserves the original request on cancellation.
  await page.evaluate(() => { window.branchFlow.reset(); window.branchFlow.setAutomatic(true); window.branchFlow.generateError = 'Name generation failed.'; });
  await fillAndAsk('Keep this request after failure.');
  await create();
  await dialog.getByRole('alert').getByText('Name generation failed.').waitFor();
  await page.locator('#branch-name').fill('feat/fallback');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await composer.inputValue(), 'Keep this request after failure.');

  // Responses after cancellation or a workspace change must never create a branch.
  await page.evaluate(() => { window.branchFlow.generateError = ''; window.branchFlow.defer = true; });
  await send(); await create();
  await page.waitForFunction(() => window.branchFlow.pending.length === 1);
  const createdBefore = (await calls('create')).length;
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.evaluate(() => window.branchFlow.release('feat/cancelled'));
  await page.waitForFunction(() => window.branchFlow.calls.some(call => call.method === 'cancel'));
  assert.equal((await calls('create')).length, createdBefore);
  assert.equal(await composer.inputValue(), 'Keep this request after failure.');
  await send(); await create();
  await page.waitForFunction(() => window.branchFlow.pending.length === 1);
  await page.evaluate(() => { window.branchFlow.switchAway(); window.branchFlow.release('feat/stale'); });
  await page.waitForFunction(() => document.querySelector('.branch-button')?.textContent.includes('other'));
  assert.equal((await calls('create')).length, createdBefore);
  assert.equal(await dialog.count(), 0);

  // Continuing on main runs the original send flow once, without creating another branch.
  await page.evaluate(() => { window.branchFlow.reset(); window.branchFlow.defer = false; });
  await fillAndAsk('Explain this repository.');
  await dialog.getByRole('button', { name: 'Continue on main', exact: true }).click();
  await page.waitForFunction(() => window.branchFlow.calls.filter(call => call.method === 'start').length === 3);
  assert.equal((await calls('create')).length, createdBefore);
  assert.equal((await calls('start'))[2].branch, 'origin/main');
  // A long request is clipped only for naming. Sending waits until the new history is ready.
  await page.evaluate(() => { window.branchFlow.reset(); window.branchFlow.deferConversation = true; });
  const longRequest = 'Implement the complete requested workflow. '.repeat(400);
  await fillAndAsk(longRequest);
  const startsBeforeReady = (await calls('start')).length;
  await create();
  await page.waitForFunction(() => window.branchFlow.pendingConversation !== null);
  await page.waitForFunction(() => !document.querySelector('dialog'));
  assert.equal((await calls('start')).length, startsBeforeReady);
  assert.equal(await composer.inputValue(), longRequest);
  assert.equal((await calls('generate')).at(-1).input.utterance, longRequest.slice(0, 12_000));
  assert.equal((await calls('create')).at(-1).draft.prompt, longRequest);
  assert.equal(await page.locator('[data-part="composer"] .send-button').isDisabled(), true);
  await page.evaluate(() => window.branchFlow.ready());
  await page.waitForFunction(count => window.branchFlow.calls.filter(call => call.method === 'start').length === count + 1, startsBeforeReady);
  assert.equal((await calls('start')).at(-1).input.prompt, longRequest);
  await page.evaluate(() => { window.branchFlow.reactivate(); window.branchFlow.reactivate(); });
  await page.waitForFunction(() => document.querySelector('[data-part="composer"] textarea').value === '');
  assert.equal((await calls('start')).length, startsBeforeReady + 1, 'Duplicate activation events cannot resend the request.');

  // Navigating away before readiness cancels the pending send, including a late history event.
  await page.evaluate(() => window.branchFlow.reset());
  await fillAndAsk('Do not send this request into another conversation.');
  await create();
  await page.waitForFunction(() => window.branchFlow.pendingConversation !== null);
  await page.waitForFunction(() => !document.querySelector('dialog'));
  await page.evaluate(() => { window.branchFlow.switchAway(); window.branchFlow.ready(); });
  await page.waitForFunction(() => document.querySelector('.branch-button')?.textContent.includes('other'));
  assert.equal((await calls('start')).length, startsBeforeReady + 1);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, mainConfirmation: true, automaticName: true, manualName: true, sendAfterSwitch: true, transferredAttachment: true, failureRetainsDraft: true, cancellation: true, staleResponse: true, continueOnMain: true, waitForReady: true, longRequest: true, noDuplicateSend: true, staleReady: true }));
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

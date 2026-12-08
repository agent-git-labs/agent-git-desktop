import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { DEFAULT_DRAFT_SETTINGS } from '../src/shared/draft-settings.ts';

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
  const errors = [], externalRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    externalRequests.push(url.href); return route.abort();
  });
  await page.addInitScript(defaultDraftSettings => {
    const createdAt = '2026-12-04T12:00:00Z';
    const file = { path: 'src/validation.ts', status: 'M', additions: 1, deletions: 1 };
    const step = { id: 'step-1', conversationId: 'thread-1', title: 'Original Step title', actor: 'codex', source: 'agent', createdAt, beforeTree: 'before-tree', afterTree: 'after-tree', baseHead: 'head', files: [file] };
    const repository = JSON.parse(localStorage.getItem('ai-draft-repository') ?? 'null') ?? {
      path: '/ai-draft/worktree', repositoryPath: '/ai-draft/repository', conversationId: 'thread-1', localConversationId: 'conversation-1', name: 'AI draft test', branch: 'agent-git/conversation-1', logicalBranch: 'feature/drafts', harness: 'codex', head: 'head', remote: 'https://example.invalid/owner/repo.git', ahead: 1, behind: 0,
      files: [file], filePaths: ['src/validation.ts'], branches: [{ name: 'feature/drafts', current: true, remote: false }], commits: [], steps: [step],
    };
    const thread = JSON.parse(localStorage.getItem('ai-draft-conversation') ?? 'null') ?? { id: 'thread-1', localId: 'conversation-1', threadId: 'thread-1', title: 'Original conversation title', preview: 'Improve validation.', cwd: repository.path, repositoryPath: repository.repositoryPath, branch: 'feature/drafts', harness: 'codex', source: 'appServer', createdAt, updatedAt: createdAt };
    const messages = [{ id: 'message-1', role: 'user', text: 'Improve validation.', createdAt }];
    const listeners = new Set(), calls = [], pending = [];
    const save = () => { localStorage.setItem('ai-draft-repository', JSON.stringify(repository)); localStorage.setItem('ai-draft-conversation', JSON.stringify(thread)); };
    const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
    const history = () => ({ thread: structuredClone(thread), messages: structuredClone(messages), notifications: [] });
    const apply = (input, result) => {
      if (input.kind === 'step-summary') { Object.assign(repository.steps[0], { title: result.title, summary: result.summary }); save(); emit({ type: 'repository', repository }); }
      if (input.kind === 'conversation-title') { thread.title = result.title; save(); emit({ type: 'conversation', history: history(), scopeId: 'thread-1' }); }
      return structuredClone(result);
    };
    let draftSettings = JSON.parse(localStorage.getItem('draft-settings-fixture') ?? 'null') ?? defaultDraftSettings;
    window.aiDraftTest = {
      failDraftSave: false, draftWrites: [], delayDraftResponse: false, releaseDraftResponse: null,
      externalDrafts: next => { draftSettings = { ...draftSettings, ...next }; localStorage.setItem('draft-settings-fixture', JSON.stringify(draftSettings)); emit({ type: 'settings-changed', drafts: draftSettings }); },
      calls, pending, repository, thread, view: null, defer: false, automatic: {}, emit, generateError: '', publishError: '', deferPublish: false,
      release: result => { const operation = pending.shift(); if (!operation) throw new Error('No deferred AI draft.'); operation.resolve(apply(operation.input, result)); },
      reject: message => { const operation = pending.shift(); if (!operation) throw new Error('No deferred AI draft.'); operation.reject(new Error(message)); },
    };
    window.desktop = {
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }),
      getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      getDraftSettings: async () => structuredClone(draftSettings),
      setDraftSettings: async update => {
        window.aiDraftTest.draftWrites.push(update);
        if (window.aiDraftTest.failDraftSave) throw new Error('Draft settings save failed.');
        draftSettings = { ...draftSettings, ...update };
        localStorage.setItem('draft-settings-fixture', JSON.stringify(draftSettings));
        emit({ type: 'settings-changed', drafts: draftSettings });
        const response = structuredClone(draftSettings);
        if (window.aiDraftTest.delayDraftResponse) await new Promise(resolve => { window.aiDraftTest.releaseDraftResponse = resolve; });
        return response;
      },
      approvals: { readDefaults: async () => ({ defaultMode: 'default' }) },
      getCommitSigning: async () => ({ enabled: false, format: 'openpgp', key: '', program: '', hasDefaultKeyCommand: false }),
      getTheme: async () => ({ mode: 'light', customCss: '' }), getCaffeine: async () => false,
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [{ id: 'codex', installed: true, authenticated: true }], github: { installed: true, authenticated: true }, recentPaths: [] }),
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      openRepository: async () => structuredClone(repository), refresh: async () => structuredClone(repository),
      agentState: async () => ({ phase: 'idle', canSteer: false, queue: [] }),
      agentModels: async () => [{ id: 'model-test', model: 'model-test', displayName: 'Test model', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }] }],
      listConversations: async () => [structuredClone(thread)], currentConversation: async () => history(), conversationScope: async () => 'thread-1',
      reportView: async view => { window.aiDraftTest.view = structuredClone(view); },
      diff: async (_ids, path) => ({ path, before: 'export const valid = false;\n', after: 'export const valid = true;\n', binary: false, additions: 1, deletions: 1 }),
      readFilePreview: async () => ({ kind: 'text', content: 'export const valid = true;\n' }),
      pullRequests: async () => [],
      github: { githubAccounts: async () => ({ installed: true, accounts: [], currentHost: 'github.com' }), pullRequests: async () => [] },
      commitSteps: async (...args) => { calls.push({ method: 'commit', args }); throw new Error('Unexpected commit.'); },
      createPullRequest: async input => {
        calls.push({ method: 'publish', input });
        if (window.aiDraftTest.deferPublish) return new Promise((_resolve, reject) => { window.aiDraftTest.rejectPublish = message => reject(new Error(message)); });
        throw new Error(window.aiDraftTest.publishError || 'Unexpected pull request publication.');
      },
      startAgent: async input => { calls.push({ method: 'main-chat', input }); throw new Error('Unexpected main chat turn.'); },
      ai: {
        generate: async input => {
          calls.push({ method: 'generate', input: structuredClone(input) });
          if (window.aiDraftTest.defer) return new Promise((resolve, reject) => pending.push({ input: structuredClone(input), resolve, reject }));
          if (window.aiDraftTest.generateError) throw new Error(window.aiDraftTest.generateError);
          const result = {
            'step-summary': { title: 'Validate incoming requests', summary: 'Reject **invalid requests** before processing them.' },
            'conversation-title': { title: 'Request validation design' },
            'commit-message': { message: 'Validate incoming requests\n\nReject invalid requests before processing.' },
            'pr-description': { title: 'Improve request validation', body: 'Reject invalid requests before processing.\n\n## Validation\nNot run.' },
          }[input.kind];
          return apply(input, result);
        },
        cancel: async () => { calls.push({ method: 'cancel' }); },
        explanations: async () => [],
      },
      // Startup reads automatic draft settings; the fixture exposes them so the App can mount
      // and so the auto-generate-on-open behavior can be exercised.
      sidecar: {
        read: async () => ({ codex: { smart: {}, quick: {}, automatic: window.aiDraftTest.automatic }, claude: { smart: {}, quick: {} } }),
        write: async (harness, tier, update) => {
          if (update.automatic) window.aiDraftTest.automatic = update.automatic;
          const sidecar = await window.desktop.sidecar.read();
          if (update.actions) sidecar[harness].assignments = Object.fromEntries(['explanation', 'step-review', 'step-summary', 'conversation-title', 'commit-message', 'pr-description', 'branch-name'].map(action => [action, update.actions.includes(action) ? tier : tier === 'smart' ? 'quick' : 'smart']));
          emit({ type: 'settings-changed', sidecar }); return sidecar;
        },
      },
    };
  }, DEFAULT_DRAFT_SETTINGS);

  const open = async () => { await page.goto(`http://127.0.0.1:${server.address().port}`); await page.locator('[data-part="welcome-open"]').click(); await page.locator('[data-step-id="step-1"].selected').waitFor(); };
  await open();
  const step = page.locator('[data-step-id="step-1"]');
  await step.getByRole('button', { name: 'Summarize Step', exact: true }).click();
  await step.getByText('Validate incoming requests', { exact: true }).waitFor();
  await step.getByRole('button', { name: 'Explanation', exact: true }).click();
  await step.locator('.step-ai-summary strong').getByText('invalid requests', { exact: true }).waitFor();
  await step.locator('dialog').getByRole('button', { name: 'Close', exact: true }).last().click();
  assert.deepEqual(await page.evaluate(() => window.aiDraftTest.calls[0].input), { kind: 'step-summary', workspacePath: '/ai-draft/worktree', stepIds: ['step-1'] });
  await page.getByRole('button', { name: 'Generate conversation title', exact: true }).click();
  await page.locator('[data-part="conversation-picker"] .conversation-picker-heading strong').getByText('Request validation design', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.aiDraftTest.calls[1].input), { kind: 'conversation-title', workspacePath: '/ai-draft/worktree' });

  await open();
  await step.getByText('Validate incoming requests', { exact: true }).waitFor();
  await step.getByRole('button', { name: 'Explanation', exact: true }).click();
  await step.locator('.step-ai-summary strong').getByText('invalid requests', { exact: true }).waitFor();
  await step.locator('dialog').getByRole('button', { name: 'Close', exact: true }).last().click();
  await page.locator('[data-part="conversation-picker"] .conversation-picker-heading strong').getByText('Request validation design', { exact: true }).waitFor();

  // Selecting one later Step commits the pending prefix, so both drafting paths need that prefix.
  await page.evaluate(() => {
    const repository = window.aiDraftTest.repository, first = repository.steps[0];
    repository.steps.unshift({ ...first, id: 'committed-step', title: 'Already committed', kind: 'commit', commitSha: 'previous-commit', childStepIds: [] });
    repository.steps.push({ ...first, id: 'step-2', title: 'Add request tracing', beforeTree: first.afterTree, afterTree: 'after-second' });
    repository.steps.push({ ...first, id: 'step-3', title: 'Improve retry handling', beforeTree: 'after-second', afterTree: 'after-third' });
    window.aiDraftTest.emit({ type: 'repository', repository });
  });
  await page.locator('[data-step-id="step-2"] .step-card-meta').click();
  await page.locator('[data-step-id="step-2"].selected').waitFor();
  const openCommit = async () => { await page.locator('.step-footer').getByRole('button', { name: /^Commit/ }).click(); await page.locator('#commit-message').waitFor(); };
  const dialog = page.getByRole('dialog');
  const closeDialog = async () => { await dialog.getByRole('button', { name: 'Cancel', exact: true }).click(); await dialog.waitFor({ state: 'hidden' }); };
  const generationDone = async () => { await page.waitForFunction(() => { const button = document.querySelector('dialog .field-ai-action button'); return button && button.getAttribute('aria-label') !== 'Stop' && !button.disabled; }); };
  await openCommit();
  await dialog.getByRole('button', { name: 'Generate commit message', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#commit-message')?.value.startsWith('Validate incoming requests'));
  assert.equal(await page.locator('#commit-message').inputValue(), 'Validate incoming requests\n\nReject invalid requests before processing.');
  assert.deepEqual(await page.evaluate(() => window.aiDraftTest.calls.at(-1).input), { kind: 'commit-message', workspacePath: '/ai-draft/worktree', stepIds: ['step-1', 'step-2'] });
  assert.equal(await dialog.locator('.commit-step-list > div').count(), 2);
  assert.equal(await page.evaluate(() => window.aiDraftTest.calls.filter(call => call.method === 'commit').length), 0);

  await page.evaluate(() => { window.aiDraftTest.defer = true; });
  await dialog.getByRole('button', { name: 'Generate commit message', exact: true }).click();
  await page.waitForFunction(() => window.aiDraftTest.pending.length === 1);
  assert.equal(await page.locator('#commit-message').isEnabled(), true);
  await page.locator('#commit-message').fill('Human commit message');
  await page.evaluate(() => window.aiDraftTest.release({ message: 'Late AI commit message' }));
  await generationDone();
  assert.equal(await page.locator('#commit-message').inputValue(), 'Human commit message');

  await dialog.getByRole('button', { name: 'Generate commit message', exact: true }).click();
  await page.waitForFunction(() => window.aiDraftTest.pending.length === 1);
  await closeDialog(); await openCommit();
  assert.equal(await page.locator('#commit-message').inputValue(), '');
  await page.evaluate(() => window.aiDraftTest.release({ message: 'Draft from a closed dialog' }));
  await generationDone();
  assert.equal(await page.locator('#commit-message').inputValue(), '');
  await closeDialog();

  // Auto-generation on open: with the automatic flag set, opening the commit dialog drafts the
  // message without an explicit click. This is the regression where the draftScope reset that
  // fires on modal change used to invalidate the request started in the same handler.
  await page.locator('[data-step-id="step-3"] .step-card-meta').click();
  await page.locator('[data-step-id="step-3"].selected').waitFor();
  await page.evaluate(() => { window.aiDraftTest.defer = false; window.aiDraftTest.automatic = { 'commit-message': true }; window.aiDraftTest.emit({ type: 'settings-changed', sidecar: { codex: { automatic: { 'commit-message': true } } } }); });
  await openCommit();
  await page.waitForFunction(() => document.querySelector('#commit-message')?.value.startsWith('Validate incoming requests'));
  assert.deepEqual(await page.evaluate(() => window.aiDraftTest.calls.at(-1).input), { kind: 'commit-message', workspacePath: '/ai-draft/worktree', stepIds: ['step-1', 'step-2', 'step-3'] });
  assert.equal(await dialog.locator('.commit-step-list > div').count(), 3);
  await closeDialog();
  await page.evaluate(() => { window.aiDraftTest.automatic = {}; window.aiDraftTest.emit({ type: 'settings-changed', sidecar: { codex: { automatic: {} } } }); });

  await page.getByRole('button', { name: 'Pull Requests', exact: true }).click();
  const openPr = async () => { await page.getByRole('button', { name: 'Create PR', exact: true }).click(); await page.locator('#pr-title').waitFor(); };
  const noChanges = 'There are no committed changes relative to this pull request base. Commit the intended Steps first or choose another base.';
  const draftFailure = `Error invoking remote method 'ai:generate': Error: ${noChanges}`;
  const assertPrError = async message => {
    await dialog.getByRole('alert').getByText(message, { exact: true }).waitFor();
    assert.equal(await page.locator('.error-banner').count(), 0, 'PR failures stay inside the dialog.');
  };
  await page.evaluate(message => {
    window.aiDraftTest.generateError = message;
    window.aiDraftTest.emit({ type: 'settings-changed', sidecar: { codex: { automatic: { 'pr-description': true } } } });
  }, draftFailure);
  await openPr();
  await assertPrError(noChanges);
  assert.equal(await page.locator('#pr-title').inputValue(), '');
  await mkdir('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/pr-draft-error.png' });
  await closeDialog();
  assert.equal(await page.locator('.error-banner').count(), 0);
  await page.evaluate(() => { window.aiDraftTest.emit({ type: 'settings-changed', sidecar: { codex: { automatic: {} } } }); });
  await openPr();
  assert.equal(await dialog.getByRole('alert').count(), 0, 'Reopening clears the previous PR error.');
  await dialog.getByRole('button', { name: 'Generate PR title and description', exact: true }).click();
  await assertPrError(noChanges);
  await page.evaluate(() => { window.aiDraftTest.defer = true; window.aiDraftTest.generateError = ''; });
  await dialog.getByRole('button', { name: 'Generate PR title and description', exact: true }).click();
  await page.waitForFunction(() => window.aiDraftTest.pending.length === 1);
  assert.equal(await dialog.getByRole('alert').count(), 0, 'Retrying clears the previous PR error while generating.');
  await closeDialog(); await openPr();
  await page.evaluate(message => window.aiDraftTest.reject(message), draftFailure);
  await generationDone();
  assert.equal(await dialog.getByRole('alert').count(), 0, 'A closed dialog cannot report a late failure in a new dialog.');
  assert.equal(await page.locator('.error-banner').count(), 0);
  await page.evaluate(() => { window.aiDraftTest.defer = false; });
  await page.locator('#pr-base').fill('release/2026');
  await dialog.getByRole('button', { name: 'Generate PR title and description', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#pr-title')?.value === 'Improve request validation');
  assert.equal(await page.locator('#pr-body').inputValue(), 'Reject invalid requests before processing.\n\n## Validation\nNot run.');
  assert.deepEqual(await page.evaluate(() => window.aiDraftTest.calls.at(-1).input), { kind: 'pr-description', workspacePath: '/ai-draft/worktree', base: 'release/2026' });
  assert.equal(await page.evaluate(() => window.aiDraftTest.calls.filter(call => call.method === 'publish').length), 0);

  await page.evaluate(() => { window.aiDraftTest.defer = true; });
  await dialog.getByRole('button', { name: 'Generate PR title and description', exact: true }).click();
  await page.waitForFunction(() => window.aiDraftTest.pending.length === 1);
  await page.locator('#pr-title').fill('Human PR title'); await page.locator('#pr-body').fill('Human PR description');
  await page.evaluate(() => window.aiDraftTest.release({ title: 'Late generated title', body: 'Late generated body' }));
  await generationDone();
  assert.equal(await page.locator('#pr-title').inputValue(), 'Human PR title'); assert.equal(await page.locator('#pr-body').inputValue(), 'Human PR description');

  await dialog.getByRole('button', { name: 'Generate PR title and description', exact: true }).click();
  await page.waitForFunction(() => window.aiDraftTest.pending.length === 1);
  await page.locator('#pr-base').fill('release/2027');
  await page.evaluate(() => window.aiDraftTest.release({ title: 'Title for the old base', body: 'Description for the old base' }));
  await generationDone();
  assert.equal(await page.locator('#pr-title').inputValue(), 'Human PR title'); assert.equal(await page.locator('#pr-body').inputValue(), 'Human PR description');

  await dialog.getByRole('button', { name: 'Generate PR title and description', exact: true }).click();
  await page.waitForFunction(() => window.aiDraftTest.pending.length === 1);
  await closeDialog(); await openPr();
  await page.evaluate(() => window.aiDraftTest.release({ title: 'Title from a closed dialog', body: 'Body from a closed dialog' }));
  await generationDone();
  assert.equal(await page.locator('#pr-title').inputValue(), 'Human PR title'); assert.equal(await page.locator('#pr-body').inputValue(), 'Human PR description');
  assert.equal(await page.locator('#pr-base').inputValue(), 'release/2027');

  await page.screenshot({ path: 'artifacts/ai-drafts-workflow.png' });
  assert.deepEqual(await page.evaluate(() => window.aiDraftTest.calls.filter(call => ['commit', 'publish', 'main-chat'].includes(call.method))), []);

  const publishMessage = 'Pull request creation failed: No commits between main and feature/drafts.';
  const publishFailure = `Error invoking remote method 'github:create-pr': Error: ${publishMessage}`;
  await page.evaluate(message => { window.aiDraftTest.publishError = message; }, publishFailure);
  await dialog.getByRole('button', { name: 'Create draft PR', exact: true }).click();
  await assertPrError(publishMessage);
  assert.equal(await page.locator('#pr-title').inputValue(), 'Human PR title');
  assert.equal(await page.locator('#pr-body').inputValue(), 'Human PR description');
  assert.equal(await page.locator('#pr-base').inputValue(), 'release/2027');
  await page.evaluate(() => { window.aiDraftTest.deferPublish = true; });
  await dialog.getByRole('button', { name: 'Create draft PR', exact: true }).click();
  await page.waitForFunction(() => !!window.aiDraftTest.rejectPublish);
  assert.equal(await dialog.getByRole('alert').count(), 0, 'Retrying publication clears its previous error.');
  await closeDialog();
  await page.evaluate(message => window.aiDraftTest.rejectPublish(message), publishFailure);
  await openPr();
  assert.equal(await dialog.getByRole('alert').count(), 0);
  assert.equal(await page.locator('.error-banner').count(), 0);
  assert.equal(await page.evaluate(() => window.aiDraftTest.calls.filter(call => call.method === 'publish').length), 2);
  await closeDialog();
  await page.locator('[data-part="settings-open"]').click();
  await dialog.getByRole('tab', { name: 'Sidecar agent', exact: true }).click();
  const writing = dialog.locator('[data-part="draft-settings"]');
  const commitPrompt = writing.getByRole('textbox', { name: 'Commit messages', exact: true });
  const prPrompt = writing.getByRole('textbox', { name: 'PR descriptions', exact: true });
  await commitPrompt.waitFor();
  assert.equal(await commitPrompt.inputValue(), DEFAULT_DRAFT_SETTINGS.commitPrompt);
  assert.equal(await prPrompt.inputValue(), DEFAULT_DRAFT_SETTINGS.prPrompt);
  await commitPrompt.fill('使用中文，首行简洁。'); await prPrompt.focus();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('draft-settings-fixture')).commitPrompt === '使用中文，首行简洁。');
  await prPrompt.fill('Write the PR title in Chinese and include a validation section.');
  await dialog.getByRole('heading', { name: 'Settings', exact: true }).click();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('draft-settings-fixture')).prPrompt.startsWith('Write the PR title in Chinese'));
  assert.equal(await page.evaluate(() => window.aiDraftTest.draftWrites.length), 2);
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await open();
  await page.locator('[data-part="settings-open"]').click();
  await dialog.getByRole('tab', { name: 'Sidecar agent', exact: true }).click();
  await commitPrompt.waitFor();
  assert.equal(await commitPrompt.inputValue(), '使用中文，首行简洁。');
  await page.evaluate(() => { window.aiDraftTest.failDraftSave = true; });
  await commitPrompt.fill('Write in German.'); await prPrompt.focus();
  await writing.getByRole('alert').getByText('Draft settings save failed.', { exact: false }).waitFor();
  assert.equal(await commitPrompt.inputValue(), 'Write in German.');
  await page.evaluate(() => { window.aiDraftTest.failDraftSave = false; });
  await writing.getByRole('button', { name: 'Retry', exact: true }).click();
  await writing.getByRole('alert').waitFor({ state: 'hidden' });
  await commitPrompt.fill(''); await prPrompt.focus();
  await writing.getByRole('alert').getByText('Enter a prompt of at most 12,000 characters without null bytes.').waitFor();
  await writing.locator('[data-action="commit-message"]').getByRole('button', { name: 'Restore defaults', exact: true }).click();
  await writing.getByRole('alert').waitFor({ state: 'hidden' });
  assert.equal(await commitPrompt.inputValue(), DEFAULT_DRAFT_SETTINGS.commitPrompt);
  assert.equal(await prPrompt.inputValue(), 'Write the PR title in Chinese and include a validation section.');
  await page.evaluate(() => { window.aiDraftTest.delayDraftResponse = true; });
  await commitPrompt.fill('Use concise subjects.'); await prPrompt.focus();
  await page.waitForFunction(() => !!window.aiDraftTest.releaseDraftResponse);
  await page.evaluate(() => {
    window.aiDraftTest.externalDrafts({ commitPrompt: 'Latest external commit prompt.', prPrompt: 'Latest external PR prompt.' });
    window.aiDraftTest.delayDraftResponse = false; window.aiDraftTest.releaseDraftResponse();
  });
  await page.waitForFunction(() => document.querySelector('#draft-commitPrompt').value === 'Latest external commit prompt.');
  assert.equal(await prPrompt.inputValue(), 'Latest external PR prompt.');
  await page.evaluate(() => window.aiDraftTest.emit({ type: 'settings-changed', language: { preference: 'zh-CN', resolved: 'zh-CN' } }));
  assert.equal(await writing.getByRole('group', { name: '提示词范围', exact: true }).count(), 4);
  assert.equal(await writing.getByRole('checkbox', { name: '自动执行', exact: true }).count(), 6);
  await page.evaluate(async () => {
    window.aiDraftTest.automatic = Object.fromEntries(['explanation', 'step-summary', 'conversation-title', 'commit-message', 'pr-description', 'branch-name'].map(action => [action, true]));
    window.aiDraftTest.emit({ type: 'settings-changed', sidecar: await window.desktop.sidecar.read() });
    window.aiDraftTest.externalDrafts({ commitPrompt: 'Write in formal English. Use a concise imperative subject, followed by an optional explanatory body.' });
  });
  const alignRow = locator => locator.evaluate(node => {
    const dialog = node.closest('dialog');
    dialog.scrollTop += node.getBoundingClientRect().top - dialog.getBoundingClientRect().top - 12;
  });
  await alignRow(writing.locator('[data-action="explanation"]'));
  await writing.locator('[data-action="explanation"]').screenshot({ path: 'artifacts/explanation-prompt-settings.png' });
  const prRow = writing.locator('[data-action="pr-description"]');
  await prRow.getByRole('button', { name: '恢复默认', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-action="pr-description"] input').checked);
  const tooltip = dialog.getByRole('tooltip');
  await prRow.getByRole('textbox').hover();
  await prRow.getByRole('button', { name: '恢复默认', exact: true }).hover();
  await tooltip.waitFor();
  assert.match(await tooltip.innerText(), /Simple model/); assert.match(await tooltip.innerText(), /开启自动执行/); assert.match(await tooltip.innerText(), /Global/);
  assert.equal(await tooltip.evaluate(node => node.closest('dialog')?.open), true);
  const scopeBounds = await prRow.locator('.draft-settings-scope').boundingBox(), editorBounds = await prRow.locator('.draft-settings-editor').boundingBox(), dialogBounds = await dialog.boundingBox();
  assert.ok(scopeBounds.x >= editorBounds.x && scopeBounds.x + scopeBounds.width <= editorBounds.x + editorBounds.width && scopeBounds.y >= editorBounds.y, 'The scope toggle is inside the prompt editor.');
  assert.equal(await prRow.getByRole('button', { name: 'Global', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await writing.locator('.draft-settings-toolbar').count(), 0, 'There is no shared scope toolbar above the functions.');
  const tooltipBounds = await tooltip.boundingBox();
  assert.ok(tooltipBounds.x >= dialogBounds.x && tooltipBounds.x + tooltipBounds.width <= dialogBounds.x + dialogBounds.width, 'Hover help fits inside the dialog.');
  await alignRow(writing.locator('[data-action="commit-message"]'));
  await dialog.screenshot({ path: 'artifacts/prompt-inline-scope-global.png' });
  await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), true, 'Escape dismisses the tooltip before the dialog.');
  await prRow.getByRole('button', { name: 'Project', exact: true }).click();
  await prRow.getByRole('textbox').waitFor();
  await prRow.getByRole('button', { name: '恢复默认', exact: true }).hover(); await tooltip.waitFor();
  assert.match(await tooltip.innerText(), /取消 Project 提示词覆盖/);
  assert.equal(await prRow.getByRole('button', { name: 'Project', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await writing.locator('[data-action="commit-message"]').getByRole('button', { name: 'Global', exact: true }).getAttribute('aria-pressed'), 'true');
  await alignRow(writing.locator('[data-action="commit-message"]'));
  await dialog.screenshot({ path: 'artifacts/prompt-inline-scope-project.png' });
  await page.keyboard.press('Escape');
  await prRow.screenshot({ path: 'artifacts/pr-prompt-inline-scope.png' });
  await page.screenshot({ path: 'artifacts/draft-writing-settings.png' });
  assert.deepEqual(errors, []); assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({ ok: true, mockedOnly: true, stepSummaryAndTitle: true, conversationTitle: true, persistedMetadata: true, commitDraftOnly: true, prDraftOnly: true, explicitPrBase: true, humanEditsPreserved: true, lateClosedDialogDraftsDiscarded: true, changedPrBaseDiscardsDraft: true, prErrorsInDialog: true, transportErrorsCleaned: true, prErrorRetryAndReopen: true, noMainChatTurn: true, configurableWritingPrompts: true, persistedDraftSettings: true, draftSettingsRetryAndReset: true, lateSettingsResponsesDiscarded: true }));
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

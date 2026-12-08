import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const root = resolve('dist/renderer');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const path = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!path.startsWith(root + sep)) { response.writeHead(403).end(); return; }
  try { const bytes = await readFile(path); response.writeHead(200, { 'Content-Type': mime[extname(path)] ?? 'application/octet-stream' }).end(bytes); }
  catch { response.writeHead(404).end(); }
});
let browser;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const makeStep = (id, conversationId, path, comment) => ({
      id, conversationId, title: `Change ${id}`, actor: 'codex', source: 'agent', createdAt: '2026-12-03T12:00:00Z',
      beforeTree: `before-${id}`, afterTree: `after-${id}`, baseHead: 'base', outcome: 'completed',
      files: [{ path, status: 'M', additions: 1, deletions: 0, ...(comment ? { comment, commentSource: 'model' } : {}) }],
    });
    const repository = { path: '/step-test', name: 'Step test', branch: 'main', head: 'base', ahead: 0, behind: 0, files: [],
      filePaths: ['alpha.txt', 'beta.txt', 'gamma.txt'], branches: [], commits: [],
      steps: [makeStep('a-one', 'thread-a', 'alpha.txt', 'Alpha gains input validation.'), makeStep('a-two', 'thread-a', 'beta.txt'), makeStep('b-one', 'thread-b', 'gamma.txt')],
    };
    const threads = ['a', 'b'].map(letter => ({ id: `thread-${letter}`, title: `Conversation ${letter}`, preview: '', cwd: repository.path, createdAt: '2026-12-03T12:00:00Z', updatedAt: '2026-12-03T12:00:00Z', source: 'appServer' }));
    const listeners = new Set(), calls = [];
    const files = { 'alpha.txt': 'Validated alpha input.\n', 'beta.txt': 'Current beta content.\n', 'gamma.txt': 'Current gamma content.\n' };
    const emit = event => { for (const listener of listeners) listener(event); };
    let selected = localStorage.getItem('step-smoke-selected') ?? 'thread-a';
    const history = () => selected.startsWith('draft:') ? null : { thread: threads.find(thread => thread.id === selected), messages: [], notifications: [] };
    window.stepTest = { calls, repository, files, threads, emit, view: null, complete: null, failSave: false,
      signing: { enabled: true, format: 'ssh', key: '', program: 'ssh-keygen', hasDefaultKeyCommand: false }, failSigningRead: false, deferSigningRead: false,
      addExternal: () => {
      const step = makeStep('external', selected, 'outside.txt'); step.source = 'external'; step.actor = 'human'; step.title = 'External file changes';
      repository.steps.push(step); repository.filePaths.push('outside.txt'); emit({ type: 'repository', repository: structuredClone(repository) });
    } };
    window.desktop = {
      sidecar: { read: async () => undefined },
      approvals: { read: async () => undefined, readDefaults: async () => ({ defaultMode: 'default' }) },
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }), getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      getTheme: async () => ({ mode: 'light', customCss: '' }),
      getCommitSigning: async () => {
        if (window.stepTest.deferSigningRead) await new Promise(resolve => { window.stepTest.releaseSigningRead = resolve; });
        if (window.stepTest.failSigningRead) throw new Error('Could not read signing settings');
        return structuredClone(window.stepTest.signing);
      },
      setCommitSigning: async settings => {
        calls.push({ method: 'signing.save', settings });
        window.stepTest.signing = structuredClone(settings);
        return structuredClone(settings);
      },
      undoStep: async (request, workspacePath) => {
        calls.push({ method: 'undo', request, workspacePath });
        if (window.stepTest.failUndo) throw new Error('Later changes conflict with this Step');
        const original = repository.steps.find(step => step.id === request.stepId);
        if (request.action === 'discard') repository.steps = repository.steps.filter(step => step.id !== request.stepId);
        else repository.steps.push({ ...original, id: 'reversal', actor: 'human', source: 'manual', title: `Revert: ${original.title}`, beforeTree: original.afterTree, afterTree: original.beforeTree, commitSha: undefined });
        return structuredClone(repository);
      },
      commitSteps: async (ids, message, workspacePath, sign) => { calls.push({ method: 'commit', ids, message, sign, workspacePath }); return structuredClone(repository); },
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [], github: { installed: false, authenticated: false }, recentPaths: [] }),
      openRepository: async () => structuredClone(repository), refresh: async () => structuredClone(repository),
      agentModels: async () => [], agentState: async () => ({ phase: 'idle', canSteer: false, queue: [] }),
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      listConversations: async () => threads, currentConversation: async () => history(), conversationScope: async () => selected,
      selectConversation: async id => { selected = id ?? 'draft:new'; localStorage.setItem('step-smoke-selected', selected); return history(); },
      diff: async (ids, path) => { calls.push({ method: 'diff', ids, path }); return { path, before: '', after: files[path] ?? '', binary: false, additions: 1, deletions: 0 }; },
      readFilePreview: async path => ({ kind: 'text', content: files[path] ?? '' }),
      saveLiveFile: async (path, content, expected) => {
        calls.push({ method: 'save', path });
        if (window.stepTest.failSave) throw new Error('Save failed');
        if (files[path] !== expected) throw new Error('Stale file contents');
        files[path] = content;
        return structuredClone(repository);
      },
      reportView: async view => { window.stepTest.view = view; },
      completeViewCommand: async (id, error) => { window.stepTest.complete = { id, error }; },
      commentSteps: async ids => {
        calls.push({ method: 'explain', ids });
        await new Promise(resolve => setTimeout(resolve, 100));
        for (const step of repository.steps.filter(step => ids.includes(step.id))) for (const file of step.files) { file.comment = 'Beta prevents duplicate requests.'; file.commentSource = 'model'; }
        return structuredClone(repository);
      },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-part="welcome-open"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-part="step-card"]').length === 2);
  const timelineStyle = await page.addStyleTag({ content: '.step-timeline { flex: 0 0 200px !important; width: 200px !important; }' });
  const timeline = page.locator('.step-timeline');
  await page.waitForFunction(() => { const element = document.querySelector('.step-timeline'); return element.scrollWidth > element.clientWidth; });
  const nextCardDistance = await timeline.locator('[data-part="step-card"]').evaluateAll(cards => cards[1].getBoundingClientRect().left - cards[0].getBoundingClientRect().left);
  const filePaths = () => page.locator('[data-part="file-open"]').evaluateAll(items => items.map(item => item.title));
  const selectedStepIds = () => page.locator('[data-step-id].selected').evaluateAll(cards => cards.map(card => card.dataset.stepId));
  // The initial default selection is the latest step and is decoupled from scroll position.
  await page.waitForFunction(() => document.querySelector('[data-part="file-open"]')?.title === 'beta.txt');
  assert.deepEqual(await filePaths(), ['beta.txt']);
  assert.deepEqual(await selectedStepIds(), ['a-two']);
  // Wheel scrolling must only move the list; the previously selected Step, file and diff stay put.
  await timeline.dispatchEvent('wheel', { deltaY: nextCardDistance, cancelable: true, bubbles: true });
  await page.waitForFunction(() => document.querySelector('.step-timeline').scrollLeft > 0);
  await page.waitForTimeout(200);
  assert.deepEqual(await selectedStepIds(), ['a-two']);
  assert.deepEqual(await filePaths(), ['beta.txt']);
  // A programmatic scroll (scrollbar drag or reveal) back to the start likewise must not change selection.
  await timeline.evaluate(element => { element.scrollLeft = 0; });
  await page.waitForFunction(() => document.querySelector('.step-timeline').scrollLeft === 0);
  await page.waitForTimeout(200);
  assert.deepEqual(await selectedStepIds(), ['a-two']);
  const fileButton = path => page.locator('[data-part="file-open"]').filter({ hasText: path });
  const commentButton = path => page.getByRole('button', { name: `View AI comment for ${path}`, exact: true });
  const comment = page.locator('[data-part="diff-comment"]');
  const waitForCommentFocus = path => page.waitForFunction(path => document.activeElement?.matches('[data-part="diff-comment"]') && document.activeElement.getAttribute('data-path') === path, path);
  const selectView = async (stepIds, path, mode = 'diff') => {
    const id = `select-${Date.now()}`;
    await page.evaluate(({ id, stepIds, path, mode }) => window.stepTest.emit({ type: 'view-command', id, command: { action: 'select', workspacePath: '/step-test', stepIds, path, mode, tab: 'changes' } }), { id, stepIds, path, mode });
    await page.waitForFunction(id => window.stepTest.complete?.id === id, id);
    assert.equal(await page.evaluate(() => window.stepTest.complete.error), undefined);
    await page.locator(`.monaco-host[data-file="${path}"][data-mode="${mode}"]`).waitFor();
  };
  await page.waitForFunction(() => document.querySelector('[data-part="file-open"]')?.title === 'beta.txt');
  assert.deepEqual(await filePaths(), ['beta.txt']);
  assert.equal(await page.locator('[data-part="diff-comment"]').count(), 0);
  assert.equal(await page.locator('[data-part="file-comment"]').count(), 0);
  assert.equal(await page.getByText('Diff explanation', { exact: true }).count(), 0);
  const first = page.locator('[data-step-id="a-one"]'), second = page.locator('[data-step-id="a-two"]');
  // An explicit click selects that Step, and scrolling afterwards keeps the click-selected Step.
  await first.locator('.step-card-meta').click();
  assert.deepEqual(await filePaths(), ['alpha.txt']);
  await comment.getByText('Alpha gains input validation.', { exact: true }).waitFor();
  await commentButton('alpha.txt').click();
  await waitForCommentFocus('alpha.txt');
  assert.deepEqual(await page.evaluate(() => window.stepTest.view.stepIds), ['a-one']);
  assert.deepEqual(await selectedStepIds(), ['a-one']);
  await timeline.dispatchEvent('wheel', { deltaY: nextCardDistance, cancelable: true, bubbles: true });
  await page.waitForFunction(() => document.querySelector('.step-timeline').scrollLeft > 0);
  await page.waitForTimeout(200);
  assert.deepEqual(await selectedStepIds(), ['a-one']);
  assert.deepEqual(await filePaths(), ['alpha.txt']);
  assert.equal(await page.locator('[data-part="step-explain"]').count(), 0);
  assert.equal(await page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'explain').length), 0);
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  assert.deepEqual(await filePaths(), ['alpha.txt']);
  await second.locator('.step-card-meta').click({ modifiers: ['Meta'] });
  assert.deepEqual(await filePaths(), ['alpha.txt', 'beta.txt']);
  assert.deepEqual((await selectedStepIds()).sort(), ['a-one', 'a-two']);
  await fileButton('beta.txt').click();
  await page.waitForFunction(() => window.stepTest.view?.path === 'beta.txt');
  assert.equal(await comment.count(), 0);
  assert.equal(await commentButton('beta.txt').count(), 0);
  await commentButton('alpha.txt').focus();
  await page.keyboard.press('Enter');
  await waitForCommentFocus('alpha.txt');
  assert.deepEqual(await page.evaluate(() => window.stepTest.view.stepIds), ['a-one', 'a-two']);
  assert.deepEqual(await page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'diff').at(-1)), { method: 'diff', ids: ['a-one', 'a-two'], path: 'alpha.txt' });

  await selectView([], 'beta.txt', 'edit');
  assert.deepEqual(await filePaths(), ['alpha.txt', 'beta.txt']);
  assert.equal(await comment.count(), 0);
  const editor = page.getByRole('textbox', { name: 'File contents', exact: true });
  await editor.waitFor();
  await editor.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('Edited beta content.\n');
  await page.waitForFunction(() => window.stepTest.view?.dirty);
  await page.evaluate(() => { window.stepTest.failSave = true; });
  await commentButton('alpha.txt').click();
  await page.getByRole('alert').getByText('Save failed', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.stepTest.view.path), 'beta.txt');
  assert.equal(await page.evaluate(() => window.stepTest.view.dirty), true);
  assert.equal(await comment.count(), 0);
  await page.evaluate(() => { window.stepTest.failSave = false; });
  await commentButton('alpha.txt').click();
  await waitForCommentFocus('alpha.txt');
  assert.deepEqual(await page.evaluate(() => window.stepTest.view.stepIds), ['a-one']);
  assert.equal(await page.evaluate(() => window.stepTest.files['beta.txt']), 'Edited beta content.\n');
  assert.equal(await page.evaluate(() => window.stepTest.view.dirty), false);
  await page.getByRole('button', { name: 'Dismiss error', exact: true }).click();

  await second.locator('.step-card-meta').click();
  assert.equal(await page.locator('[data-part="file-comment"]').count(), 0);
  await page.evaluate(() => {
    const file = window.stepTest.repository.steps.find(step => step.id === 'a-two').files[0];
    file.comment = 'Beta prevents duplicate requests.'; file.commentSource = 'model';
    window.stepTest.emit({ type: 'repository', repository: structuredClone(window.stepTest.repository) });
  });
  await commentButton('beta.txt').click();
  await waitForCommentFocus('beta.txt');
  await comment.getByText('Beta prevents duplicate requests.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'explain').length), 0);

  await page.getByRole('button', { name: 'Conversations', exact: true }).click();
  await page.locator('[data-part="conversation-list"]').getByRole('button', { name: /^Conversation b/ }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-part="step-card"]').length === 1 && document.querySelector('[data-part="file-open"]')?.title === 'gamma.txt');
  assert.equal(await page.locator('[data-step-id="a-one"]').count(), 0);
  assert.equal(await page.locator('[data-part="file-comment"]').count(), 0);
  assert.equal(await comment.count(), 0);
  await page.evaluate(() => window.stepTest.addExternal());
  await page.locator('[data-step-id="external"]').getByText('External file changes', { exact: true }).waitFor();
  await page.locator('[data-step-id="external"] .step-card-meta').click();
  assert.deepEqual(await filePaths(), ['outside.txt']);
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-part="step-card"]').length === 0);
  assert.deepEqual(await filePaths(), []);
  assert.deepEqual(errors, []);
  await mkdir('artifacts', { recursive: true });
  await page.getByRole('button', { name: 'Conversations', exact: true }).click();
  await page.locator('[data-part="conversation-list"]').getByRole('button', { name: /^Conversation a/ }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-part="step-card"]').length === 2);
  await timelineStyle.evaluate(element => element.remove());
  await selectView(['a-one', 'a-two'], 'beta.txt');
  await commentButton('beta.txt').click();
  await waitForCommentFocus('beta.txt');
  await page.screenshot({ path: 'artifacts/step-conversations.png' });
  await page.evaluate(() => window.stepTest.emit({ type: 'settings-changed', theme: { mode: 'dark', customCss: '' } }));
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.screenshot({ path: 'artifacts/file-comments-dark.png' });
  await selectView([], 'beta.txt');
  const narrowSidebar = await page.addStyleTag({ content: ':root { --sidebar-width: 195px; }' });
  const commentLayout = await page.locator('.file-entry[data-path="alpha.txt"]').evaluate(entry => {
    const label = entry.querySelector('.file-label > span').getBoundingClientRect();
    const button = entry.querySelector('[data-part="file-comment"]').getBoundingClientRect();
    return { labelRight: label.right, buttonLeft: button.left, buttonRight: button.right, entryRight: entry.getBoundingClientRect().right };
  });
  assert.ok(commentLayout.labelRight <= commentLayout.buttonLeft, 'The file label must not overlap the comment button.');
  assert.ok(commentLayout.buttonRight <= commentLayout.entryRight, 'The comment button must fit within the file row.');
  await narrowSidebar.evaluate(element => element.remove());

  await selectView(['a-one', 'a-two'], 'beta.txt');
  const commitDialog = page.getByRole('dialog');
  const signCommit = commitDialog.getByRole('checkbox', { name: 'Sign commit', exact: true });
  const submitCommit = commitDialog.getByRole('button', { name: 'Commit', exact: true });
  const openCommit = async () => {
    await page.locator('.step-footer').getByRole('button', { name: /^Commit/ }).click();
    await signCommit.waitFor();
    await commitDialog.locator('#commit-message').fill('Verify commit signing controls');
  };
  const waitForSigningRead = () => page.waitForFunction(() => !document.querySelector('[role="dialog"] .sheet-footer .button.primary')?.disabled);
  await openCommit();
  await waitForSigningRead();
  assert.equal(await signCommit.isDisabled(), true);
  assert.equal(await signCommit.isChecked(), false);
  assert.match(await signCommit.locator('..').getAttribute('title'), /signing key/);
  await commitDialog.screenshot({ path: 'artifacts/commit-signing-unavailable.png' });
  await submitCommit.click();
  await commitDialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'commit').at(-1)), {
    method: 'commit', ids: ['a-one', 'a-two'], message: 'Verify commit signing controls', sign: false, workspacePath: '/step-test',
  });
  assert.equal(await page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'signing.save').length), 0);
  assert.equal(await page.evaluate(() => window.stepTest.signing.enabled), true);

  await page.evaluate(() => { window.stepTest.signing.key = '/keys/signing.pub'; });
  await openCommit(); await waitForSigningRead();
  assert.equal(await signCommit.isEnabled(), true);
  assert.equal(await signCommit.isChecked(), true);
  await signCommit.uncheck();
  await submitCommit.click(); await commitDialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'commit').at(-1).sign), false);
  await openCommit(); await waitForSigningRead();
  assert.equal(await signCommit.isChecked(), true);
  await submitCommit.click(); await commitDialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'commit').at(-1).sign), true);

  await page.evaluate(() => { window.stepTest.signing.key = ''; window.stepTest.signing.hasDefaultKeyCommand = true; });
  await openCommit(); await waitForSigningRead();
  assert.equal(await signCommit.isEnabled(), true);
  assert.equal(await signCommit.isChecked(), true);
  await page.keyboard.press('Escape'); await commitDialog.waitFor({ state: 'hidden' });
  await page.evaluate(() => { window.stepTest.signing = { enabled: false, format: 'openpgp', key: '', program: '', hasDefaultKeyCommand: false }; });
  await openCommit(); await waitForSigningRead();
  assert.equal(await signCommit.isEnabled(), true);
  assert.equal(await signCommit.isChecked(), false);
  await page.keyboard.press('Escape'); await commitDialog.waitFor({ state: 'hidden' });

  await page.evaluate(() => { window.stepTest.deferSigningRead = true; });
  await openCommit();
  await page.waitForFunction(() => !!window.stepTest.releaseSigningRead);
  assert.equal(await signCommit.isDisabled(), true);
  assert.equal(await submitCommit.isDisabled(), true);
  await page.evaluate(() => { window.stepTest.deferSigningRead = false; window.stepTest.releaseSigningRead(); });
  await waitForSigningRead();
  await page.keyboard.press('Escape'); await commitDialog.waitFor({ state: 'hidden' });
  await page.evaluate(() => { window.stepTest.failSigningRead = true; });
  await openCommit();
  await page.getByRole('alert').getByText('Could not read signing settings', { exact: true }).waitFor();
  assert.equal(await signCommit.isDisabled(), true);
  assert.equal(await submitCommit.isDisabled(), true);
  await page.keyboard.press('Escape'); await commitDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Dismiss error', exact: true }).click();
  await page.evaluate(() => { window.stepTest.failSigningRead = false; window.stepTest.signing = { enabled: true, format: 'ssh', key: '', program: 'ssh-keygen', hasDefaultKeyCommand: false }; });
  await page.locator('[data-part="settings-open"]').click();
  const signing = page.locator('[data-part="commit-signing-settings"]');
  const signByDefault = signing.getByRole('checkbox', { name: 'Sign commits', exact: true });
  await signByDefault.waitFor();
  assert.equal(await signByDefault.isDisabled(), true);
  assert.equal(await signByDefault.isChecked(), false);
  await signing.getByRole('textbox', { name: 'Signing key', exact: true }).fill('/keys/signing.pub');
  assert.equal(await signByDefault.isEnabled(), true);
  await signByDefault.check();
  await signing.getByRole('textbox', { name: 'Signing key', exact: true }).fill('   ');
  assert.equal(await signByDefault.isDisabled(), true);
  assert.equal(await signByDefault.isChecked(), false);
  await signing.getByRole('textbox', { name: 'Signing key', exact: true }).fill('/keys/signing.pub');
  await signByDefault.check();
  await signing.getByRole('button', { name: 'Save signing settings', exact: true }).click();
  await signing.getByRole('status').getByText('Signing settings saved.', { exact: true }).waitFor();
  await page.keyboard.press('Escape'); await commitDialog.waitFor({ state: 'hidden' });
  await openCommit(); await waitForSigningRead();
  assert.equal(await signCommit.isEnabled(), true);
  assert.equal(await signCommit.isChecked(), true);
  await page.keyboard.press('Escape'); await commitDialog.waitFor({ state: 'hidden' });

  // Committed Steps still contribute to the overview count when the working tree is clean.
  await page.evaluate(() => {
    const repository = window.stepTest.repository;
    const children = repository.steps.filter(step => step.conversationId === 'thread-a');
    for (const step of children) step.commitSha = 'committed-a';
    repository.steps.push({ ...children[0], id: 'commit:committed-a', kind: 'commit', title: 'Commit conversation changes',
      files: children.flatMap(step => step.files), childStepIds: children.map(step => step.id), afterTree: children.at(-1).afterTree });
    repository.files = [];
    window.stepTest.emit({ type: 'repository', repository: structuredClone(repository) });
  });
  await page.locator('[data-step-id="commit:committed-a"]').waitFor();
  const closeAllFiles = async () => {
    await page.getByRole('button', { name: 'File tab actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Close all files', exact: true }).click();
    await page.locator('.workspace-intro').waitFor();
  };
  const viewChanges = page.getByRole('button', { name: 'View changed files: 2', exact: true });
  await closeAllFiles();
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search files', exact: true }).fill('no-matching-file');
  await page.getByRole('button', { name: 'Commit history', exact: true }).click();
  await viewChanges.click();
  await page.waitForFunction(() => window.stepTest.view?.path === 'alpha.txt' && window.stepTest.view?.tab === 'changes', undefined, { timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => window.stepTest.view.stepIds), ['commit:committed-a']);
  assert.deepEqual(await filePaths(), ['alpha.txt', 'beta.txt']);
  assert.equal(await page.getByRole('textbox', { name: 'Search files', exact: true }).inputValue(), '');
  await page.locator('.monaco-host[data-file="alpha.txt"][data-mode="diff"]').waitFor();
  assert.deepEqual(await page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'diff').at(-1)), {
    method: 'diff', ids: ['commit:committed-a'], path: 'alpha.txt',
  });
  await page.screenshot({ path: 'artifacts/view-changes-committed.png' });

  // A pending Step must be included with the commit, without selecting another conversation's Steps.
  await page.evaluate(() => {
    const repository = window.stepTest.repository;
    const previous = repository.steps.find(step => step.id === 'a-two');
    repository.steps.push({ ...previous, id: 'a-three', title: 'Update beta after commit', commitSha: undefined,
      beforeTree: previous.afterTree, afterTree: 'after-a-three' });
    repository.files = previous.files;
    window.stepTest.emit({ type: 'repository', repository: structuredClone(repository) });
  });
  await page.locator('[data-step-id="a-three"]').waitFor();
  await closeAllFiles();
  await viewChanges.click();
  await page.waitForFunction(() => window.stepTest.view?.path === 'alpha.txt' && window.stepTest.view?.stepIds.includes('a-three'));
  assert.deepEqual(await page.evaluate(() => window.stepTest.view.stepIds), ['commit:committed-a', 'a-three']);
  assert.deepEqual(await filePaths(), ['alpha.txt', 'beta.txt']);
  await page.locator('.monaco-host[data-file="alpha.txt"][data-mode="diff"]').waitFor();
  assert.deepEqual(await page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'diff').at(-1)), {
    method: 'diff', ids: ['commit:committed-a', 'a-three'], path: 'alpha.txt',
  });

  // Step undo actions preserve the distinction between AI, human, and committed Steps.
  const aiStep = page.locator('[data-step-id="a-three"]');
  await aiStep.locator('[data-part="step-revert"]').waitFor();
  assert.equal(await aiStep.locator('[data-part="step-discard"]').count(), 0);
  assert.equal(await page.locator('[data-step-id="commit:committed-a"] [data-part="step-discard"]').count(), 0);
  const undoCalls = () => page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'undo'));
  await page.evaluate(() => window.stepTest.emit({ type: 'state', state: { phase: 'running', canSteer: true, queue: [] } }));
  await page.waitForFunction(() => document.querySelector('[data-step-id="a-three"] [data-part="step-revert"]').disabled);
  assert.equal(await aiStep.locator('[data-part="step-revert"]').isDisabled(), true);
  await page.evaluate(() => window.stepTest.emit({ type: 'state', state: { phase: 'idle', canSteer: false, queue: [{ id: 'queued', request: { prompt: 'Queued work' }, createdAt: new Date().toISOString() }] } }));
  await page.waitForFunction(() => document.querySelector('[data-step-id="a-three"] [data-part="step-revert"]').disabled);
  assert.equal(await aiStep.locator('[data-part="step-revert"]').isDisabled(), true);
  await page.evaluate(() => window.stepTest.emit({ type: 'state', state: { phase: 'idle', canSteer: false, queue: [] } }));

  await page.evaluate(() => { window.stepTest.failUndo = true; });
  await aiStep.locator('[data-part="step-revert"]').click();
  await page.getByRole('alert').getByText('Later changes conflict with this Step', { exact: true }).waitFor();
  assert.equal(await aiStep.count(), 1);
  await page.getByRole('button', { name: 'Dismiss error', exact: true }).click();
  await page.evaluate(() => { window.stepTest.failUndo = false; });
  await aiStep.locator('[data-part="step-revert"]').click();
  const reversal = page.locator('[data-step-id="reversal"]');
  await reversal.waitFor();
  await page.waitForFunction(() => window.stepTest.view?.stepIds.join(',') === 'reversal');
  assert.equal(await aiStep.count(), 1, 'Revert keeps the original Step.');
  assert.equal(await reversal.locator('[data-part="step-discard"]').count(), 1);
  assert.equal((await undoCalls()).at(-1).workspacePath, '/step-test');
  assert.equal((await undoCalls()).at(-1).request.action, 'revert');
  await reversal.locator('[data-part="step-discard"]').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal((await undoCalls()).length, 2, 'Cancelling does not discard.');
  await reversal.locator('[data-part="step-discard"]').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Discard', exact: true }).click();
  await reversal.waitFor({ state: 'hidden' });
  assert.equal((await undoCalls()).at(-1).request.action, 'discard');
  assert.equal(await aiStep.count(), 1);
  await page.evaluate(() => window.stepTest.addExternal());
  const externalStep = page.locator('[data-step-id="external"]').last();
  assert.equal(await externalStep.locator('[data-part="step-discard"]').count(), 1);
  const actionFits = await externalStep.locator('[data-part="step-discard"]').evaluate(button => {
    const bounds = button.getBoundingClientRect(), timeline = button.closest('.step-timeline').getBoundingClientRect();
    return bounds.bottom <= timeline.bottom;
  });
  assert.equal(actionFits, true, 'Undo actions must remain inside the visible timeline.');
  await page.screenshot({ path: 'artifacts/step-undo-actions.png' });

  // An archive event may reach an already open window; every mutation control must become read-only.
  await closeAllFiles();
  await page.evaluate(() => {
    const archive = { archivedAt: '2026-12-08T12:00:00Z', reason: 'head-changed', previousHead: 'base', currentHead: 'rewritten' };
    window.stepTest.repository.archived = archive;
    for (const thread of window.stepTest.threads) thread.archived = archive;
    window.desktop.ai = { generate: async () => { window.stepTest.calls.push({ method: 'ai.generate' }); return {}; } };
    window.stepTest.emit({ type: 'repository', repository: structuredClone(window.stepTest.repository) });
    window.stepTest.emit({ type: 'settings-changed', sidecar: { codex: { automatic: { 'step-summary': true, 'conversation-title': true } } } });
  });
  await page.locator('[data-part="archive-banner"]').getByText('Archived · Read only', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-part="commit-open"]').isDisabled(), true);
  assert.equal(await externalStep.locator('[data-part="step-revert"]').isDisabled(), true);
  assert.equal(await externalStep.locator('[data-part="step-discard"]').isDisabled(), true);
  assert.equal(await externalStep.locator('[data-part="step-fork"] button').isDisabled(), true);
  assert.equal(await externalStep.locator('.step-extra-actions button').first().isDisabled(), true);
  await externalStep.locator('.step-title-button').click();
  assert.equal(await page.getByRole('dialog').getByRole('button', { name: 'Rename Step', exact: true }).isDisabled(), true);
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).last().click();
  await aiStep.locator('.step-card-meta').click();
  await page.waitForFunction(() => window.stepTest.calls.some(call => call.method === 'diff' && call.ids.includes('a-three')));
  assert.equal(await page.getByRole('combobox', { name: 'Select agent harness', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('textbox', { name: 'Task for the agent', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Send task', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Rename conversation', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'New conversation', exact: true }).isEnabled(), true);
  assert.equal(await page.locator('.repository-switcher').isEnabled(), true);
  await page.getByRole('button', { name: 'Conversations', exact: true }).click();
  await page.locator('[data-part="conversation-list"]').getByText('Archived', { exact: true }).first().waitFor();
  assert.equal(await page.locator('[data-part="conversation-list"] .conversation-option').first().isEnabled(), true);
  await page.getByRole('button', { name: 'Conversations', exact: true }).click();
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await page.getByRole('textbox', { name: 'File contents', exact: true }).waitFor();
  const mutationsBeforeTyping = await page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'save').length);
  await page.getByRole('textbox', { name: 'File contents', exact: true }).focus();
  const archivedText = await page.locator('.monaco-host .view-lines').innerText();
  await page.keyboard.insertText('Must remain read only');
  assert.equal(await page.locator('.monaco-host .view-lines').innerText(), archivedText);
  assert.equal(await page.evaluate(() => window.stepTest.view.dirty), false);
  assert.equal(await page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'save').length), mutationsBeforeTyping);
  await page.evaluate(() => window.stepTest.emit({ type: 'state', state: { phase: 'running', canSteer: true, queue: [] } }));
  await page.waitForFunction(() => document.querySelector('[data-part="composer"] .send-button.stop'));
  await page.evaluate(() => window.stepTest.emit({ type: 'state', state: { phase: 'idle', canSteer: false, queue: [] } }));
  await page.waitForFunction(() => !document.querySelector('[data-part="composer"] .send-button.stop'));
  assert.equal(await page.evaluate(() => window.stepTest.calls.filter(call => call.method === 'ai.generate').length), 0, 'Archived conversations never run automatic Step or title drafts.');
  await page.screenshot({ path: 'artifacts/step-archive-read-only.png' });

  await closeAllFiles();
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-part="step-card"]').length === 0);
  await page.locator('.workspace-intro').waitFor();
  assert.equal(await page.locator('.workspace-intro button').count(), 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, conversationSteps: true, selectedStepFiles: true, fileCommentNavigation: true, commentKeyboardNavigation: true, combinedStepComments: true, saveBeforeCommentNavigation: true, liveComments: true, externalStep: true, newConversationIsolation: true, unavailableSigningDisabled: true, perCommitSigning: true, signingDefaultsPreserved: true, signingReadGuard: true, overviewCommittedChanges: true, overviewMixedChanges: true, overviewNavigation: true, stepRevert: true, stepDiscard: true, undoFailure: true, archiveReadOnly: true }));
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }

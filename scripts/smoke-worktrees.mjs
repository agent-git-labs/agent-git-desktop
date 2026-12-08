import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const root = resolve('dist/renderer');
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const path = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!path.startsWith(root + sep)) { response.writeHead(403).end(); return; }
  try { const bytes = await readFile(path); response.writeHead(200, { 'Content-Type': ({ '.html':'text/html', '.js':'text/javascript', '.css':'text/css' })[extname(path)] ?? 'application/octet-stream' }).end(bytes); }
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
    const root = '/workspace-repository', listeners = new Set();
    const emit = event => listeners.forEach(listener => listener(event));
    const makeThread = (id, branch) => ({ id, cwd: `/worktrees/${id}`, repositoryPath: root, branch, title: `Conversation ${id}`, preview: '', createdAt: '2026-12-04T10:00:00Z', updatedAt: '2026-12-04T10:00:00Z', source: 'local' });
    const threads = [makeThread('A', 'main'), makeThread('B', 'feature')];
    let selected = threads[0];
    const history = () => ({ thread: selected, messages: selected.id.startsWith('draft:') ? [] : [{ id: `message-${selected.id}`, role: 'assistant', text: `History ${selected.id}`, createdAt: selected.createdAt }], notifications: [] });
    const repository = () => ({ path: selected.cwd, repositoryPath: root, logicalBranch: selected.branch, conversationId: selected.id, name: 'Root repository', branch: `agent-git/conversation-${selected.id}`, head: 'base', ahead: 0, behind: 0, files: [], filePaths: ['same.txt'], branches: ['main', 'feature'].map(name => ({ name, current: false, remote: false })), commits: [], steps: [] });
    const controls = { emit, select: [], save: [], steer: [], starts: [], branches: [], branchFailure: false, branchPending: false, addSteps: () => {
      const repo = repository();
      repo.steps = ['first', 'second'].map(id => ({ id, conversationId: selected.id, title: `Step ${id}`, actor: 'codex', source: 'agent', createdAt: selected.createdAt, beforeTree: 'before', afterTree: 'after', baseHead: 'base', files: [{ path: `${id}.txt`, status: 'M', additions: 1, deletions: 0 }] }));
      emit({ type: 'repository', repository: repo });
    } };
    window.worktreeTest = controls;
    window.desktop = {
      sidecar: { read: async () => undefined },
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }), getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      getTheme: async () => ({ mode: 'light', customCss: '' }),
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [{ id:'codex', installed:true, authenticated:true }], github:{ installed:false, authenticated:false }, recentPaths:[root] }),
      agentModels: async () => [], agentState: async () => ({ phase:'idle', canSteer:false, queue:[] }),
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      openRepository: async () => repository(), listConversations: async () => structuredClone(threads), currentConversation: async () => structuredClone(history()), conversationScope: async () => selected.id,
      selectConversation: async id => { controls.select.push(id); if (id === null) { selected = makeThread('draft:new', selected.branch); threads.push(selected); } else selected = threads.find(thread => thread.id === id); emit({ type:'repository', repository:repository() }); await new Promise(resolve => setTimeout(resolve, 80)); const value = structuredClone(history()); emit({ type:'conversation', history:value, scopeId:selected.id }); return value; },
      diff: async (ids, path) => { await new Promise(resolve => setTimeout(resolve, 180)); return { path, before: 'Before\n', after: `After ${path}\n`, binary: false, additions: 1, deletions: 0 }; },
      readFilePreview: async path => ({ kind:'text', content:`Contents ${selected.id}: ${path}\n` }),
      saveFile: async (...args) => { controls.save.push(args); return repository(); },
      saveLiveFile: async (...args) => { controls.save.push(args); return repository(); },
      createBranch: async (name, options, workspacePath) => {
        controls.branches.push({ name, options, workspacePath, saves: controls.save.length });
        if (controls.branchFailure) throw new Error('The branch already exists.');
        if (controls.branchPending) await new Promise(resolve => { controls.releaseBranch = resolve; });
        selected = makeThread(`draft:branch-${controls.branches.length}`, name); threads.push(selected);
        const next = repository(); emit({ type: 'repository', repository: next });
        emit({ type: 'conversation', history: structuredClone(history()), scopeId: selected.id });
        return next;
      },
      steerAgent: async prompt => { controls.steer.push(prompt); },
      startAgent: async request => { controls.starts.push(request); },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-part="welcome-open"]').click();
  await page.getByText('History A', { exact: true }).waitFor();
  assert.match(await page.locator('.branch-button').innerText(), /^main/);
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await page.locator('[data-part="file-list"] button').click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('.monaco-editor').waitFor();
  await page.evaluate(() => window.worktreeTest.emit({ type: 'state', state: { phase: 'running', canSteer: true, queue: [] } }));
  await page.locator('.monaco-editor .view-lines').waitFor();
  await page.waitForFunction(() => document.querySelector('.monaco-editor .view-lines')?.textContent?.replace(/\u00a0/g, ' ').includes('Contents A: same.txt'));
  await page.locator('.monaco-editor .view-lines').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('Manual first edit');
  await page.waitForFunction(() => window.worktreeTest.save.length === 1, null, { timeout: 5000 });
  const firstSave = await page.evaluate(() => window.worktreeTest.save[0]);
  assert.equal(firstSave[0], 'same.txt');
  assert.equal(firstSave[3], '/worktrees/A');
  assert.match(firstSave[1], /Manual first edit/);
  assert.equal(firstSave[2], 'Contents A: same.txt\n');
  await page.keyboard.type(' plus second edit');
  await page.evaluate(() => window.worktreeTest.emit({ type: 'notification', notification: { id: 'edit-A', kind: 'activity', category: 'edit', title: 'Editing same file', status: 'running', createdAt: new Date().toISOString(), files: ['/worktrees/A/same.txt'] } }));
  await page.waitForFunction(() => window.worktreeTest.save.length === 2, null, { timeout: 1500 });
  const secondSave = await page.evaluate(() => window.worktreeTest.save[1]);
  assert.match(secondSave[1], /plus second edit/);
  assert.equal(secondSave[2], firstSave[1]);
  assert.equal(secondSave[3], '/worktrees/A');
  await page.waitForFunction(() => window.worktreeTest.steer.length === 2);
  await page.evaluate(() => window.worktreeTest.emit({ type: 'state', state: { phase: 'idle', canSteer: false, queue: [] } }));
  await page.getByRole('button', { name: 'Conversations', exact: true }).click();
  assert.equal(await page.locator('.conversation-option').count(), 2);
  assert.match(await page.locator('.conversation-option').nth(1).innerText(), /feature/);
  await page.locator('.conversation-option').filter({ hasText: 'Conversation B' }).click();
  await page.getByText('History B', { exact: true }).waitFor();
  assert.equal(await page.getByText('History A', { exact: true }).count(), 0);
  assert.match(await page.locator('.branch-button').innerText(), /^feature/);
  assert.equal(await page.locator('.monaco-editor').count(), 0);
  assert.match(await page.locator('[data-part="statusbar"]').innerText(), /\/worktrees\/B/);
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-part="composer"] textarea')?.disabled === false);
  assert.equal(await page.locator('[data-part="message"]').count(), 0);
  assert.equal(await page.locator('.monaco-editor').count(), 0);
  assert.match(await page.locator('[data-part="statusbar"]').innerText(), /\/worktrees\/draft:new/);
  await page.getByRole('button', { name: 'Conversations', exact: true }).click();
  assert.equal(await page.locator('.conversation-option').count(), 3);
  await page.locator('.conversation-option').filter({ hasText:'Conversation A' }).click();
  await page.getByText('History A', { exact:true }).waitFor();
  assert.match(await page.locator('.branch-button').innerText(), /^main/);
  assert.deepEqual(await page.evaluate(() => window.worktreeTest.select), ['B', null, 'A']);
  const rebaseEvent = { type: 'push-diverged', workspacePath: '/worktrees/A', remote: 'origin', branch: 'main' };
  await page.evaluate(event => window.worktreeTest.emit(event), rebaseEvent);
  const rebaseSheet = page.getByRole('dialog');
  await rebaseSheet.getByText('Let AI handle the rebase?', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.worktreeTest.starts.length), 0);
  await rebaseSheet.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await page.evaluate(() => window.worktreeTest.starts.length), 0);
  await page.evaluate(event => window.worktreeTest.emit(event), rebaseEvent);
  await rebaseSheet.getByRole('button', { name: 'Rebase with AI', exact: true }).click();
  await page.waitForFunction(() => window.worktreeTest.starts.length === 1);
  const rebase = await page.evaluate(() => window.worktreeTest.starts[0]);
  assert.equal(rebase.rebase, true);
  assert.match(rebase.prompt, /origin\/main/);
  assert.match(rebase.prompt, /Do not push or force-push/);
  await rebaseSheet.waitFor({ state: 'detached' });
  await page.evaluate(event => window.worktreeTest.emit(event), { ...rebaseEvent, workspacePath: '/worktrees/B' });
  assert.equal(await rebaseSheet.count(), 0);
  await page.evaluate(() => window.worktreeTest.addSteps());
  await page.locator('[data-step-id="second"] .step-card-meta').click();
  await page.waitForFunction(() => document.querySelector('.monaco-diff-editor')?.textContent?.replace(/\u00a0/g, ' ').includes('After second.txt'));
  assert.equal(await page.locator('.editor-loading').count(), 0);

  const openBranch = async () => {
    await page.locator('.branch-button').click();
    await page.getByRole('button', { name: 'New branch', exact: true }).click();
  };
  const branchDialog = page.getByRole('dialog');
  await openBranch();
  await branchDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await page.evaluate(() => window.worktreeTest.branches.length), 0);
  await page.locator('[data-step-id="second"] .step-card-meta').click({ modifiers: ['ControlOrMeta'] });
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await page.locator('[data-part="file-list"] button').click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.monaco-editor .view-lines')?.textContent?.replace(/\u00a0/g, ' ').includes('Contents A: same.txt'));
  await page.locator('.monaco-editor .view-lines').click();
  await page.keyboard.press('ControlOrMeta+End'); await page.keyboard.type('Save before creating the branch');
  const savedBeforeBranch = await page.evaluate(() => window.worktreeTest.save.length);
  let expectedWorkspace = '/worktrees/A';
  for (const base of ['current', 'main']) for (const carry of [true, false]) {
    await openBranch();
    const create = branchDialog.getByRole('button', { name: 'Create branch', exact: true });
    assert.equal(await branchDialog.getByLabel('Start from', { exact: true }).inputValue(), 'main');
    assert.equal(await branchDialog.getByLabel('Carry current changes?', { exact: true }).inputValue(), 'leave');
    assert.ok(await create.isDisabled(), 'A valid branch name is required with the default choices.');
    await branchDialog.getByLabel('Branch name', { exact: true }).fill(`manual-${base}-${carry}`);
    assert.ok(await create.isEnabled(), 'Default choices allow creation after entering a valid name.');
    if (base !== 'main') await branchDialog.getByLabel('Start from', { exact: true }).selectOption(base);
    if (carry) await branchDialog.getByLabel('Carry current changes?', { exact: true }).selectOption('carry');
    assert.ok(await create.isEnabled());
    if (base === 'current' && carry) {
      await page.evaluate(() => { window.worktreeTest.branchFailure = true; });
      await create.click(); await branchDialog.getByRole('alert').getByText('The branch already exists.', { exact: true }).waitFor();
      assert.equal(await branchDialog.getByLabel('Start from', { exact: true }).inputValue(), base);
      await page.evaluate(() => { window.worktreeTest.branchFailure = false; });
    }
    await page.evaluate(() => { window.worktreeTest.branchPending = true; delete window.worktreeTest.releaseBranch; });
    await create.click();
    await page.waitForFunction(() => !!window.worktreeTest.releaseBranch);
    assert.ok(await create.isDisabled());
    assert.ok(await branchDialog.getByRole('button', { name: 'Cancel', exact: true }).isDisabled());
    const call = await page.evaluate(() => window.worktreeTest.branches.at(-1));
    assert.deepEqual(call.options, { base, carry }); assert.equal(call.workspacePath, expectedWorkspace);
    assert.ok(call.saves > savedBeforeBranch, 'Unsaved editor content is saved in the source before creating a branch.');
    if (base === 'main' && carry) {
      await mkdir('artifacts', { recursive: true }); await branchDialog.screenshot({ path: 'artifacts/branch-creation.png' });
    }
    await page.evaluate(() => { window.worktreeTest.releaseBranch(); window.worktreeTest.branchPending = false; });
    await branchDialog.waitFor({ state: 'detached' });
    expectedWorkspace = `/worktrees/draft:branch-${await page.evaluate(() => window.worktreeTest.branches.length)}`;
    await page.waitForFunction(name => document.querySelector('.branch-button')?.textContent === name, call.name);
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok:true, allWorktreeConversations:true, logicalBranch:true, blankEditorOnSwitch:true, newConversation:true, rootRestored:true, liveSaveFreshContent:true, liveSaveScopedWorktree:true, forcedSameFileSave:true, rebaseRequiresConfirmation:true, staleRebaseIgnored:true, delayedInitialStepRead:true, defaultBranchBase:true, defaultNoCarry:true, branchChoiceCombinations:true, branchSavesEditor:true, branchErrorRetry:true, branchPendingGuard:true }));
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }

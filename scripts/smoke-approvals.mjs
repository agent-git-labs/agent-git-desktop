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
  try { response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file)); }
  catch { response.writeHead(404).end(); }
});

let browser, page;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(15000);
  const errors = [], external = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    external.push(url.href); return route.abort();
  });
  await page.addInitScript(() => {
    localStorage.setItem('agent-git-chat', '340');
    const createdAt = '2026-12-04T10:30:00.000Z';
    const context = { repositoryPath: '/approval/repository', workspacePath: '/approval/worktree', conversationId: 'approval-conversation' };
    const repository = { path: context.workspacePath, repositoryPath: context.repositoryPath, localConversationId: 'approval-local', conversationId: context.conversationId, harness: 'codex', name: 'Approval fixture', branch: 'main', head: '', ahead: 0, behind: 0, files: [], filePaths: [], branches: [], commits: [], steps: [] };
    const thread = { id: context.conversationId, threadId: context.conversationId, localId: 'approval-local', title: 'Approval conversation', preview: '', cwd: context.workspacePath, repositoryPath: context.repositoryPath, branch: 'main', harness: 'codex', source: 'appServer', createdAt, updatedAt: createdAt };
    const models = [{ id: 'model-a', model: 'model-a', displayName: 'A long real model catalog name', description: 'Main conversation model', isDefault: true, defaultReasoningEffort: 'xhigh', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh', description: 'Extra high effort' }, { reasoningEffort: 'high', description: 'High effort' }] }];
    const listeners = new Set(), calls = [];
    const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
    const settings = { context, mode: 'default', smartInstructions: 'Ask before publishing changes.', rules: [{ id: 'rule-a', scope: 'project', repositoryPath: context.repositoryPath, match: 'command', target: { kind: 'command', command: 'git status --short', cwd: context.workspacePath }, decision: 'allow', label: 'git status', createdAt }], history: [{ id: 'history-a', requestId: 'previous-a', repositoryPath: context.repositoryPath, conversationId: context.conversationId, target: { kind: 'mcp', server: 'repository', tool: 'read', arguments: { path: 'README.md' } }, title: 'Read repository documentation', decision: 'allow', source: 'smart', reason: 'Reads a file in the current repository.', createdAt }] };
    settings.history.push(...[
      { id: 'history-deny', target: { kind: 'command', command: 'git push origin main', cwd: context.workspacePath }, title: 'Publish current work', decision: 'deny', source: 'human' },
      { id: 'history-wrapped', target: { kind: 'command', command: "/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs'", cwd: context.workspacePath }, title: 'Run approval smoke', decision: 'allow', source: 'human' },
      { id: 'history-cancel', target: { kind: 'command', command: 'git status', cwd: context.workspacePath }, title: 'Cancelled inspection', decision: 'cancel', source: 'human' },
      { id: 'history-question', title: 'A prior question', decision: 'allow', source: 'human' },
    ].map(entry => ({ ...entry, requestId: entry.id, repositoryPath: context.repositoryPath, conversationId: context.conversationId, reason: '', createdAt })));
    window.approvalTest = { context, calls, emit, settings, deferAnswer: false, failAnswer: false, deferStop: false, failStop: false, modeDeferred: false, pending: null };
    window.desktop = {
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }), getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      getTheme: async () => ({ mode: 'light', customCss: '' }), getCaffeine: async () => false,
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [{ id: 'codex', installed: true, authenticated: true }], github: { installed: false, authenticated: false }, recentPaths: [], profile: { path: '/test/profile', explicit: false } }),
      openRepository: async () => structuredClone(repository), refresh: async () => structuredClone(repository),
      agentModels: async () => structuredClone(models), agentState: async () => ({ phase: 'idle', canSteer: false, queue: [] }), agentApproval: async () => null,
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      listConversations: async () => [structuredClone(thread)], currentConversation: async () => ({ thread: structuredClone(thread), messages: [], notifications: [] }), conversationScope: async () => context.conversationId,
      getAgentSelection: async () => ({ model: 'model-a', effort: 'xhigh' }), sidecar: { read: async () => ({ codex: { smart: {}, quick: {} }, claude: { smart: {}, quick: {} } }) },
      getCommitSigning: async () => ({ enabled: false, format: 'openpgp', key: '', program: '' }),
      secrets: (() => {
        const stored = new Map();
        return {
          list: async () => [...stored.keys()].sort().map(name => ({ name, updatedAt: createdAt })),
          set: async (name, value) => { calls.push({ method: 'secret', name, length: value.length }); stored.set(name, value); return { name, updatedAt: createdAt }; },
          remove: async name => stored.delete(name),
        };
      })(),
      reportView: async () => {}, ai: { explanations: async () => [] },
      approveAgent: async (id, choice, remember) => {
        calls.push({ method: 'answer', id, choice, ...(remember ? { remember } : {}) });
        if (window.approvalTest.failAnswer) { window.approvalTest.failAnswer = false; throw new Error('Decision transport failed.'); }
        if (window.approvalTest.deferAnswer) await new Promise(resolve => { window.approvalTest.releaseAnswer = resolve; });
        emit({ type: 'approval-resolved', id });
      },
      cancelAgent: async () => {
        const id = window.approvalTest.pending?.id;
        calls.push({ method: 'stop', id });
        if (window.approvalTest.failStop) { window.approvalTest.failStop = false; throw new Error('Stopping transport failed.'); }
        if (window.approvalTest.deferStop) await new Promise(resolve => { window.approvalTest.releaseStop = resolve; });
        emit({ type: 'approval-resolved', id });
      },
      approvals: {
        read: async () => structuredClone(settings),
        readDefaults: async () => ({ defaultMode: 'default' }),
        setMode: async (scope, mode) => { calls.push({ method: 'mode', context: scope, mode }); if (window.approvalTest.modeDeferred) await new Promise(resolve => { window.approvalTest.releaseMode = resolve; }); settings.mode = mode; emit({ type: 'approval-settings-changed' }); return structuredClone(settings); },
        setDefaultMode: async mode => ({ defaultMode: mode }),
        removeRule: async (scope, id) => { calls.push({ method: 'remove', context: scope, id }); settings.rules = settings.rules.filter(rule => rule.id !== id); return structuredClone(settings); },
        setInstructions: async (scope, value) => { calls.push({ method: 'instructions', context: scope, value }); settings.smartInstructions = value; return structuredClone(settings); },
        suggestHistoryRule: async (scope, id) => {
          calls.push({ method: 'history-suggest', context: scope, id });
          return { category: 'Repository read', risk: 'low', decision: 'allow', match: 'tool', scope: 'project', reason: 'Reading repository files is low risk.' };
        },
        saveHistoryRule: async (scope, id, remember) => {
          calls.push({ method: 'history-rule', context: scope, id, remember });
          if (window.approvalTest.failHistoryRule) { window.approvalTest.failHistoryRule = false; throw new Error('History rule fixture failed.'); }
          const entry = settings.history.find(entry => entry.id === id);
          settings.rules.push({ id: `saved-${id}`, target: structuredClone(entry.target), decision: entry.decision, label: entry.title, createdAt, ...remember, ...(remember.scope === 'global' ? {} : { repositoryPath: scope.repositoryPath }), ...(remember.scope === 'conversation' ? { conversationId: scope.conversationId } : {}) });
          return structuredClone(settings);
        },
      },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-part="welcome-open"]').click();
  const mode = page.getByRole('button', { name: 'Approval mode', exact: true });
  const prompt = page.getByRole('textbox', { name: 'Task for the agent' });
  const model = page.getByRole('button', { name: 'Model', exact: true });
  const menu = page.getByRole('menu', { name: 'Approval mode', exact: true });
  await page.waitForFunction(() => !document.querySelector('[data-part="approval-controls"] button')?.disabled);
  await prompt.fill('Keep this draft while changing the approval mode.');
  const row = await page.locator('.composer-settings-row').evaluate(node => {
    const row = node.getBoundingClientRect(), approval = node.querySelector('[data-part="approval-controls"]').getBoundingClientRect(), models = node.querySelector('[data-part="model-controls"]').getBoundingClientRect();
    return { width: row.width, approvalLeft: approval.left, approvalRight: approval.right, modelsLeft: models.left, modelsRight: models.right, rowRight: row.right, sameRow: Math.abs(approval.top - models.top) < 2, fits: node.scrollWidth <= node.clientWidth + 1 };
  });
  assert.ok(row.width < 340 && row.sameRow && row.fits && row.approvalRight <= row.modelsLeft && row.modelsRight <= row.rowRight + 1, 'Approval mode and model controls fit opposite sides of a 340px pane.');
  assert.equal(await model.innerText(), 'A long real model catalog name');
  await mode.focus(); await page.keyboard.press('ArrowDown'); await menu.waitFor();
  assert.equal(await menu.getByRole('menuitemradio', { checked: true }).innerText(), 'Default\nUse saved rules; ask when no rule matches.');
  await menu.getByRole('menuitemradio', { name: 'Full permission', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-part="approval-controls"] button')?.dataset.mode === 'approve-for-me');
  assert.equal(await prompt.inputValue(), 'Keep this draft while changing the approval mode.');
  await mode.click(); await page.keyboard.press('Escape'); await menu.waitFor({ state: 'hidden' });
  assert.ok(await mode.evaluate(node => node === document.activeElement), 'Escape restores focus to the approval trigger.');
  await mode.click(); await page.mouse.click(450, 80); await menu.waitFor({ state: 'hidden' });
  const before = await prompt.boundingBox();
  await page.evaluate(() => { window.approvalTest.modeDeferred = true; });
  await mode.click(); await menu.getByRole('menuitemradio', { name: 'Smart approve', exact: true }).click();
  await page.waitForFunction(() => !!window.approvalTest.releaseMode);
  assert.deepEqual(await prompt.boundingBox(), before, 'An in-flight mode save does not move or remount the input.');
  await page.evaluate(() => window.approvalTest.releaseMode());
  await page.waitForFunction(() => document.querySelector('[data-part="approval-controls"] button')?.dataset.mode === 'smart');

  const request = async (id, target, extra = {}) => page.evaluate(({ id, target, extra }) => {
    const value = { id, title: 'Approve repository operation', detail: 'Review the command and its arguments.', choices: ['accept', 'decline', 'cancel'], kind: 'approval', context: window.approvalTest.context, target, ...extra };
    window.approvalTest.pending = value; window.approvalTest.emit({ type: 'approval', request: value });
  }, { id, target, extra });
  const dialog = page.locator('[data-part="approval-dialog"]');
  await request('command-a', { kind: 'command', command: 'git status --short', cwd: '/approval/worktree' }, { reviewing: true, reviewReason: 'Checking the repository scope.' });
  await dialog.waitFor();
  assert.ok(await dialog.evaluate(node => node.matches(':modal')), 'Approvals are real modal dialogs.');
  await dialog.getByText('Smart approve is reviewing…', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('combobox', { name: 'Remember decision' }).inputValue(), 'once');
  await dialog.getByRole('combobox', { name: 'Remember decision' }).selectOption('project');
  const match = dialog.getByRole('combobox', { name: 'Match', exact: true });
  assert.equal(await match.inputValue(), 'exact');
  assert.deepEqual(await match.locator('option').evaluateAll(nodes => nodes.map(node => node.value)), ['command', 'prefix:3', 'glob', 'exact']);
  await match.selectOption('command');
  await dialog.getByLabel('Rule match preview').getByText('git status *', { exact: true }).waitFor();
  await page.evaluate(() => { window.approvalTest.deferAnswer = true; });
  await dialog.getByRole('button', { name: 'Allow', exact: true }).click();
  await page.waitForFunction(() => !!window.approvalTest.releaseAnswer);
  assert.ok(await dialog.getByRole('button', { name: 'Allow', exact: true }).isDisabled());
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => window.approvalTest.calls.filter(call => call.method === 'answer' && call.id === 'command-a').length), 1, 'A pending submission cannot be sent twice.');
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.find(call => call.id === 'command-a')), { method: 'answer', id: 'command-a', choice: 'accept', remember: { scope: 'project', match: 'command' } });
  await page.evaluate(() => { window.approvalTest.deferAnswer = false; window.approvalTest.releaseAnswer(); }); await dialog.waitFor({ state: 'hidden' });

  await request('compound-a', { kind: 'command', command: 'git status && rm -rf build', cwd: '/approval/worktree' });
  await dialog.waitFor(); await dialog.getByRole('combobox', { name: 'Remember decision' }).selectOption('global');
  assert.equal(await match.inputValue(), 'exact');
  assert.deepEqual(await match.locator('option').evaluateAll(nodes => nodes.map(node => node.value)), ['exact']);
  await dialog.getByText('This shell expression cannot be safely separated into one command. Only the complete request can be remembered.', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).last().click(); await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.find(call => call.id === 'compound-a')), { method: 'answer', id: 'compound-a', choice: 'cancel' });
  assert.equal(await page.evaluate(() => window.approvalTest.calls.filter(call => call.method === 'stop').length), 0, 'The provider Cancel choice does not stop the task.');

  await request('wrapped-script', { kind: 'command', command: "/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs'", cwd: '/approval/worktree' });
  await dialog.waitFor(); await dialog.getByRole('combobox', { name: 'Remember decision' }).selectOption('conversation');
  assert.equal(await match.inputValue(), 'exact');
  assert.equal(await page.evaluate(() => window.approvalTest.calls.filter(call => call.id === 'wrapped-script').length), 0, 'Selecting scope or match must not answer or save a rule.');
  assert.deepEqual(await match.locator('option').evaluateAll(nodes => nodes.map(node => node.value)), ['command', 'exact']);
  assert.deepEqual(await match.locator('option').evaluateAll(nodes => nodes.map(node => node.textContent)), ['Command or script + any later arguments: /bin/zsh -lc node scripts/smoke-mcp-approval.mjs *', 'Command and arguments']);
  await match.selectOption('command');
  const wrappedPreview = dialog.getByLabel('Rule match preview');
  await wrappedPreview.getByText('Wrapper: /bin/zsh -lc', { exact: true }).waitFor();
  await wrappedPreview.getByText('Script argv pattern: node scripts/smoke-mcp-approval.mjs *', { exact: true }).waitFor();
  await wrappedPreview.getByText('Working directory: /approval/worktree', { exact: true }).waitFor();
  await mkdir('/tmp/agent-git-dogfood-evidence', { recursive: true }); await dialog.screenshot({ path: '/tmp/agent-git-dogfood-evidence/df019-wrapped-script-rule.png' });
  assert.equal(await page.evaluate(() => window.approvalTest.calls.filter(call => call.id === 'wrapped-script').length), 0, 'Changing match must not answer or save a rule.');
  await dialog.getByRole('button', { name: 'Allow', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.find(call => call.id === 'wrapped-script')), { method: 'answer', id: 'wrapped-script', choice: 'accept', remember: { scope: 'conversation', match: 'command' } });

  await request('exact-only', { kind: 'command', command: 'node -e "process.exit()"' });
  await dialog.waitFor(); await dialog.getByRole('combobox', { name: 'Remember decision' }).selectOption('conversation');
  assert.deepEqual(await match.locator('option').evaluateAll(nodes => nodes.map(node => node.value)), ['exact']);
  await dialog.getByLabel('Rule match preview').getByText('node -e "process.exit()"\n/approval/worktree', { exact: true }).waitFor();
  await dialog.getByText('This shell expression cannot be safely separated into one command. Only the complete request can be remembered.', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).last().click(); await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.find(call => call.id === 'exact-only' && call.method === 'answer')), { method: 'answer', id: 'exact-only', choice: 'cancel' }, 'Cancel must not persist an exact-only rule.');

  await request('mcp-a', { kind: 'mcp', server: 'repository', tool: 'read', arguments: { path: 'README.md' } });
  await dialog.waitFor(); await dialog.getByRole('combobox', { name: 'Remember decision' }).selectOption('conversation');
  assert.deepEqual(await match.locator('option').evaluateAll(nodes => nodes.map(node => node.value)), ['tool', 'exact']);
  await match.selectOption('tool'); await page.evaluate(() => { window.approvalTest.failAnswer = true; });
  await dialog.getByRole('button', { name: 'Decline', exact: true }).click();
  await dialog.getByRole('alert').getByText('Decision transport failed.', { exact: true }).waitFor();
  assert.equal(await match.inputValue(), 'tool');
  await dialog.getByRole('button', { name: 'Decline', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });

  await request('question-a', undefined, { kind: 'question', title: 'Choose an approach', detail: 'Which output do you prefer?', choices: ['Compact', 'Detailed'] });
  await dialog.waitFor(); assert.equal(await dialog.getByRole('combobox').count(), 0);
  await dialog.getByRole('textbox', { name: 'Your answer', exact: true }).fill('Use a table with selected details.');
  await dialog.getByRole('button', { name: 'Send answer', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.find(call => call.id === 'question-a')), { method: 'answer', id: 'question-a', choice: 'Use a table with selected details.' });
  await request('question-b', undefined, { kind: 'question', title: 'Choose an approach', choices: ['Compact', 'Detailed'] });
  await dialog.waitFor(); await dialog.getByRole('button', { name: 'Detailed', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });

  await request('question-described', undefined, { kind: 'question', title: 'Choose conflict behavior', choices: ['Local', 'Incoming'], questionOptions: [{ label: 'Local', description: 'Preserve the current local implementation.' }, { label: 'Incoming', description: 'Use the behavior introduced by the remote branch.' }] });
  await dialog.waitFor();
  await dialog.getByText('Use the behavior introduced by the remote branch.', { exact: true }).waitFor();
  const incoming = dialog.getByRole('button', { name: 'Incoming', exact: true });
  assert.ok(await incoming.getAttribute('aria-describedby'));
  await incoming.click(); await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.find(call => call.id === 'question-described')), { method: 'answer', id: 'question-described', choice: 'Incoming' });

  await request('question-multiple', undefined, { kind: 'question', title: 'Choose validations', choices: ['Unit tests', 'UI smoke', 'Build'], multiSelect: true, questionOptions: [{ label: 'Unit tests', description: 'Run the affected repository tests.' }, { label: 'UI smoke', description: 'Check the conflict Step in the desktop UI.' }, { label: 'Build', description: 'Compile the application.' }] });
  await dialog.waitFor();
  assert.equal(await dialog.getByRole('combobox').count(), 0);
  assert.ok(await dialog.getByRole('button', { name: 'Send answer', exact: true }).isDisabled());
  await dialog.getByRole('checkbox', { name: 'Unit tests', exact: true }).check();
  await dialog.getByRole('checkbox', { name: 'UI smoke', exact: true }).check();
  await dialog.getByRole('checkbox', { name: 'Build', exact: true }).check();
  await dialog.getByRole('checkbox', { name: 'Build', exact: true }).uncheck();
  await dialog.getByRole('textbox', { name: 'Additional answer (optional)', exact: true }).fill('Also inspect the final diff.');
  await dialog.getByRole('button', { name: 'Send answer', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.find(call => call.id === 'question-multiple')), { method: 'answer', id: 'question-multiple', choice: ['Unit tests', 'UI smoke', 'Also inspect the final diff.'] });

  await request('question-secret', undefined, { kind: 'question', title: 'Enter the requested value', choices: [], isSecret: true });
  await dialog.waitFor(); const secret = dialog.locator('input[type="password"]');
  assert.equal(await secret.getAttribute('autocomplete'), 'off');
  assert.equal(await dialog.locator('textarea').count(), 0);
  await secret.fill('  smoke-only-value  ');
  assert.ok(!(await dialog.innerText()).includes('smoke-only-value'), 'Secret answers are not rendered as visible text.');
  await dialog.getByRole('button', { name: 'Send answer', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.find(call => call.id === 'question-secret')), { method: 'answer', id: 'question-secret', choice: '  smoke-only-value  ' });

  const stop = dialog.getByRole('button', { name: 'Stop task', exact: true });
  await request('question-stop', undefined, { kind: 'question', title: 'Provide an answer', choices: [] });
  await dialog.waitFor(); assert.ok(await stop.isEnabled(), 'Questions without choices retain a task stop action.');
  await stop.click(); await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.filter(call => call.id === 'question-stop')), [{ method: 'stop', id: 'question-stop' }]);

  await request('approval-stop', { kind: 'command', command: 'git status', cwd: '/approval/worktree' }, { choices: ['accept', 'decline'] });
  await dialog.waitFor(); assert.equal(await dialog.getByRole('button', { name: 'Cancel', exact: true }).count(), 0);
  await page.evaluate(() => { window.approvalTest.failStop = true; });
  await stop.click(); await dialog.getByRole('alert').getByText('Stopping transport failed.', { exact: true }).waitFor();
  assert.ok(await stop.isEnabled(), 'A failed stop can be retried.');
  assert.ok(await dialog.getByRole('button', { name: /^(Allow|Allow once)$/ }).isEnabled(), 'A failed stop restores the decision controls.');
  await page.evaluate(() => { window.approvalTest.deferStop = true; delete window.approvalTest.releaseStop; });
  await stop.evaluate(node => { node.click(); node.click(); });
  await page.waitForFunction(() => !!window.approvalTest.releaseStop);
  assert.ok(await stop.isDisabled());
  assert.ok(await dialog.getByRole('button', { name: /^(Allow|Allow once)$/ }).isDisabled());
  assert.ok(await dialog.getByRole('button', { name: 'Decline', exact: true }).isDisabled());
  assert.ok(await dialog.getByRole('combobox', { name: 'Remember decision' }).isDisabled());
  await dialog.getByText('Stopping task…', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.approvalTest.calls.filter(call => call.method === 'stop' && call.id === 'approval-stop').length), 2, 'The retry is submitted once even for two immediate clicks.');
  assert.equal(await page.evaluate(() => window.approvalTest.calls.filter(call => call.method === 'answer' && call.id === 'approval-stop').length), 0);
  await page.evaluate(() => { window.approvalTest.deferStop = false; window.approvalTest.releaseStop(); }); await dialog.waitFor({ state: 'hidden' });

  await request('review-stop', { kind: 'mcp', server: 'repository', tool: 'read', arguments: {} }, { reviewing: true, choices: ['accept', 'decline'] });
  await dialog.waitFor(); await dialog.getByText('Smart approve is reviewing…', { exact: true }).waitFor();
  assert.ok(await stop.isEnabled()); await stop.click(); await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.filter(call => call.id === 'review-stop')), [{ method: 'stop', id: 'review-stop' }]);

  await request('answer-stop', undefined, { kind: 'question', title: 'Answer before continuing', choices: ['Continue'] });
  await dialog.waitFor(); await page.evaluate(() => { window.approvalTest.deferAnswer = true; delete window.approvalTest.releaseAnswer; });
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.waitForFunction(() => !!window.approvalTest.releaseAnswer);
  assert.ok(await dialog.getByRole('button', { name: 'Continue', exact: true }).isDisabled());
  assert.ok(await stop.isEnabled(), 'Stopping remains available while the answer request is unresolved.');
  await stop.click(); await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.filter(call => call.id === 'answer-stop')), [{ method: 'answer', id: 'answer-stop', choice: 'Continue' }, { method: 'stop', id: 'answer-stop' }]);
  await page.evaluate(() => { window.approvalTest.deferAnswer = false; window.approvalTest.releaseAnswer(); });

  await mode.click(); await menu.getByRole('menuitem', { name: 'Rules and history…', exact: true }).click();
  const settingsDialog = page.locator('[data-part="sheet"]').filter({ has: page.getByRole('heading', { name: 'Settings', exact: true }) }); await settingsDialog.waitFor();
  const tabs = settingsDialog.locator('.settings-tabs').getByRole('tab');
  assert.equal(await settingsDialog.locator('[role="tabpanel"][aria-labelledby^="settings-"]:not([hidden])').count(), 1);
  assert.equal(await settingsDialog.locator('.sheet-footer').count(), 1);
  assert.equal(await tabs.nth(1).getAttribute('aria-selected'), 'true');
  assert.equal(await settingsDialog.locator('[data-part="settings-appearance"]').count(), 0);
  assert.deepEqual(await tabs.allTextContents(), ['General', 'Approval rules and history', 'Appearance', 'Sidecar agent', 'Secrets', 'Data profile']);
  // Secrets are entered in a password field and afterwards only their names are shown.
  await tabs.getByText('Secrets', { exact: true }).click();
  const secretsPanel = settingsDialog.locator('[data-part="secrets-settings"]'); await secretsPanel.waitFor();
  await secretsPanel.getByText('No secrets stored yet.', { exact: true }).waitFor();
  assert.equal(await secretsPanel.getByRole('button', { name: 'Save', exact: true }).isDisabled(), true);
  await secretsPanel.getByRole('textbox', { name: 'Variable name', exact: true }).fill('1BAD');
  await secretsPanel.getByText(/Use an environment variable name/).waitFor();
  await secretsPanel.getByRole('textbox', { name: 'Variable name', exact: true }).fill('DISCORD_BOT_TOKEN');
  assert.equal(await secretsPanel.getByLabel('Secret value', { exact: true }).getAttribute('type'), 'password');
  await secretsPanel.getByLabel('Secret value', { exact: true }).fill('smoke-secret-value');
  await secretsPanel.getByRole('button', { name: 'Save', exact: true }).click();
  await secretsPanel.locator('.secrets-list code').filter({ hasText: 'DISCORD_BOT_TOKEN' }).waitFor();
  assert.equal(await secretsPanel.getByLabel('Secret value', { exact: true }).inputValue(), '');
  assert.equal(await settingsDialog.evaluate(node => node.textContent.includes('smoke-secret-value')), false, 'a saved value is never rendered');
  await settingsDialog.screenshot({ path: 'artifacts/settings-secrets.png' });
  await secretsPanel.getByRole('textbox', { name: 'Variable name', exact: true }).fill('DISCORD_BOT_TOKEN');
  await secretsPanel.getByRole('button', { name: 'Replace', exact: true }).waitFor();
  await secretsPanel.getByRole('textbox', { name: 'Variable name', exact: true }).fill('');
  await secretsPanel.getByRole('button', { name: 'Remove DISCORD_BOT_TOKEN', exact: true }).click();
  await secretsPanel.getByText('No secrets stored yet.', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.filter(call => call.method === 'secret')), [{ method: 'secret', name: 'DISCORD_BOT_TOKEN', length: 18 }]);
  await tabs.nth(1).click();
  await tabs.nth(1).focus(); await page.keyboard.press('ArrowRight'); assert.ok(await tabs.nth(2).evaluate(node => node === document.activeElement));
  await page.keyboard.press('Home'); assert.ok(await tabs.nth(0).evaluate(node => node === document.activeElement));
  await page.keyboard.press('End'); assert.ok(await tabs.last().evaluate(node => node === document.activeElement));
  await tabs.nth(1).click();
  const settings = page.locator('[data-part="approval-settings"]'); await settings.waitFor();
  await settings.getByTitle('git status', { exact: true }).waitFor();
  await settings.getByText('Reads a file in the current repository.', { exact: false }).waitFor();
  await settings.getByRole('textbox', { name: 'Smart approve instructions', exact: true }).fill('Approve repository reads. Ask before writes.');
  await tabs.nth(2).click(); await tabs.nth(1).click();
  assert.equal(await settings.getByRole('textbox', { name: 'Smart approve instructions', exact: true }).inputValue(), 'Approve repository reads. Ask before writes.', 'Changing settings tabs preserves the unsaved instructions draft.');
  await settings.getByRole('button', { name: 'Save instructions', exact: true }).click();
  await settings.getByText('Instructions saved.', { exact: true }).waitFor();
  await settings.getByRole('button', { name: 'Remove rule: git status', exact: true }).click();
  await settings.getByText('No saved rules for this conversation or project.', { exact: true }).waitFor();
  const history = id => settings.locator(`[data-history-id="${id}"]`);
  const editor = settings.locator('[data-part="rule-editor"]');
  assert.equal(await history('history-cancel').locator('[data-part="history-save-rule"]').count(), 0);
  assert.equal(await history('history-question').locator('[data-part="history-save-rule"]').count(), 0);
  await history('history-a').getByRole('button', { name: 'Save as rule', exact: true }).click();
  assert.equal(await editor.getByRole('combobox', { name: 'Rule scope', exact: true }).inputValue(), 'conversation');
  assert.equal(await editor.getByRole('combobox', { name: 'Match', exact: true }).inputValue(), 'exact');
  // The history editor offers the same AI suggestion as the approval dialog and prefills only the controls.
  await editor.getByRole('button', { name: 'AI suggestion', exact: true }).click();
  await editor.getByText('Reading repository files is low risk.', { exact: true }).waitFor();
  assert.equal(await editor.getByRole('combobox', { name: 'Rule scope', exact: true }).inputValue(), 'project');
  assert.equal(await editor.getByRole('combobox', { name: 'Match', exact: true }).inputValue(), 'tool');
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.filter(call => call.method === 'history-suggest').map(call => call.id)), ['history-a']);
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await page.evaluate(() => window.approvalTest.calls.filter(call => call.method === 'history-rule').length), 0, 'A suggestion never saves a rule.');
  await history('history-a').getByRole('button', { name: 'Save as rule', exact: true }).click();
  await editor.getByRole('combobox', { name: 'Rule scope', exact: true }).selectOption('project');
  await editor.getByRole('combobox', { name: 'Match', exact: true }).selectOption('tool');
  await page.evaluate(() => { window.approvalTest.failHistoryRule = true; });
  await editor.getByRole('button', { name: 'Save rule', exact: true }).click();
  await editor.getByRole('alert').getByText('History rule fixture failed.', { exact: true }).waitFor();
  assert.equal(await editor.getByRole('combobox', { name: 'Match', exact: true }).inputValue(), 'tool');
  await editor.getByRole('button', { name: 'Save rule', exact: true }).click();
  await history('history-a').getByText('Rule saved.', { exact: true }).waitFor();
  assert.equal(await history('history-a').locator('[data-source]').getAttribute('data-source'), 'smart');
  await settings.locator('[data-rule="saved-history-a"]').waitFor();
  await history('history-wrapped').getByRole('button', { name: 'Save as rule', exact: true }).click();
  await editor.getByRole('combobox', { name: 'Rule scope', exact: true }).selectOption('project');
  await editor.getByRole('combobox', { name: 'Match', exact: true }).selectOption('command');
  const wrappedHistoryPreview = editor.locator('[data-part="history-rule-preview"]');
  await wrappedHistoryPreview.getByText('Wrapper: /bin/zsh -lc', { exact: true }).waitFor();
  await wrappedHistoryPreview.getByText('Script argv pattern: node scripts/smoke-mcp-approval.mjs *', { exact: true }).waitFor();
  await wrappedHistoryPreview.getByText('Working directory: /approval/worktree', { exact: true }).waitFor();
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await page.evaluate(() => window.approvalTest.calls.filter(call => call.method === 'history-rule' && call.id === 'history-wrapped').length), 0, 'Editing a wrapped historical rule does not save it before confirmation.');
  await history('history-deny').getByRole('button', { name: 'Save as rule', exact: true }).click();
  await editor.getByRole('combobox', { name: 'Rule scope', exact: true }).selectOption('global');
  await editor.getByRole('combobox', { name: 'Match', exact: true }).selectOption('prefix:3');
  assert.equal(await editor.locator('[data-part="history-rule-preview"]').innerText(), 'git push origin *');
  await editor.getByRole('button', { name: 'Save rule', exact: true }).scrollIntoViewIfNeeded();
  await mkdir('artifacts', { recursive: true }); await page.screenshot({ path: 'artifacts/approval-history-rule.png' });
  await editor.getByRole('button', { name: 'Save rule', exact: true }).click();
  await history('history-deny').getByText('Rule saved.', { exact: true }).waitFor();
  const savedRules = await page.evaluate(() => window.approvalTest.settings.rules);
  assert.equal(savedRules[0].decision, 'allow'); assert.equal(savedRules[0].scope, 'project'); assert.equal(savedRules[0].match, 'tool');
  assert.equal(savedRules[1].decision, 'deny'); assert.equal(savedRules[1].scope, 'global'); assert.equal(savedRules[1].match, 'prefix'); assert.equal(savedRules[1].prefix, 3);
  assert.deepEqual(await page.evaluate(() => window.approvalTest.calls.filter(call => call.method === 'history-rule').at(-1).remember), { scope: 'global', match: 'prefix', prefix: 3 });
  await page.keyboard.press('Escape'); await settingsDialog.waitFor({ state: 'hidden' });

  await page.setViewportSize({ width: 980, height: 650 });
  const longCwd = `/approval/${'nested-directory-'.repeat(16)}worktree`;
  const longCommand = `node scripts/${'long-script-segment-'.repeat(18)}smoke.mjs --${'argument-'.repeat(18)}value`;
  await request('long-a', { kind: 'command', command: longCommand, cwd: longCwd }, { detail: Array.from({ length: 70 }, (_, index) => `Change ${index + 1}: Review this line and preserve the complete approval context.`).join('\n') });
  await dialog.waitFor();
  assert.ok(await dialog.evaluate(node => { const r = node.getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight && r.width <= window.innerWidth; }));
  const details = dialog.locator('.approval-request-detail');
  assert.ok(await details.evaluate(node => node.scrollHeight > node.clientHeight));
  await details.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await dialog.getByRole('combobox', { name: 'Remember decision' }).selectOption('conversation');
  const preview = dialog.getByLabel('Rule match preview');
  assert.ok(await preview.evaluate(node => { const body = document.querySelector('[data-part="approval-dialog"] .approval-dialog-body'); if (!body) return false; const bodyBox = body.getBoundingClientRect(), box = node.getBoundingClientRect(); return box.left >= bodyBox.left - 1 && box.right <= bodyBox.right + 1 && box.width <= bodyBox.width + 1 && node.scrollWidth >= node.clientWidth; }), 'A long remembered preview stays within the dialog body.');
  assert.ok(await dialog.getByRole('button', { name: /^(Allow|Allow once)$/ }).isVisible(), 'Decision buttons remain reachable with a remembered preview.');
  await mkdir('artifacts', { recursive: true }); await page.screenshot({ path: 'artifacts/approvals-dialog.png' });
  await dialog.getByRole('button', { name: /^(Allow|Allow once)$/ }).click(); await dialog.waitFor({ state: 'hidden' });
  await mode.click(); await page.screenshot({ path: 'artifacts/approvals-menu.png' }); await page.keyboard.press('Escape');
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
  console.log(JSON.stringify({ ok: true, mockedOnly: true, narrowComposer: true, modeKeyboard: true, stableDraft: true, settingsTabs: true, approvalsEntryOpensTab: true, approvalDraftPreservedAcrossTabs: true, safeMatchChoices: true, noDuplicateAnswers: true, rememberedDecision: true, manualDuringReview: true, questions: true, questionDescriptions: true, multipleAnswers: true, maskedSecret: true, localErrors: true, taskStopForEveryRequest: true, stopDuringReviewAndAnswer: true, stopRetryAndDeduplication: true, providerCancelIndependent: true, settingsHistory: true, historyRules: true, historyRuleDefaults: true, historicalSourcePreserved: true, allowDenyRulePreview: true, longDetails: true }));
} catch (error) {
  await mkdir('artifacts', { recursive: true }); await page?.screenshot({ path: 'artifacts/smoke-approvals-failure.png' });
  console.error(await page?.evaluate(() => ({ body: document.body.innerText.slice(0, 3500) })));
  throw error;
} finally {
  await browser?.close(); if (server.listening) await new Promise(resolve => server.close(resolve));
}

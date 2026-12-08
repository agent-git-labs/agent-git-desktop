import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';
import { tsImport } from 'tsx/esm/api';

const { RepositoryService } = await tsImport('../src/main/repository.ts', import.meta.url);

// Capture the unmodified production renderer using the built-in sample workspace.
// The temporary profile isolates sample data. Codex is queried only for its real
// installed model catalog; no task or model turn is started by this script.
const temporary = await mkdtemp('/tmp/agent-git-website-');
const profile = join(temporary, 'profile');
const binaries = join(temporary, 'bin');
const output = resolve('website/assets/screenshots');
const explanationOnly = process.argv.includes('--explanation-only');
const captured = [];
await Promise.all([mkdir(profile), mkdir(binaries), mkdir(output, { recursive: true })]);
const automatic = Object.fromEntries(['explanation', 'step-review', 'step-summary', 'conversation-title', 'commit-message', 'pr-description'].map(action => [action, false]));
await writeFile(join(profile, 'preferences.json'), JSON.stringify({ language: 'en', theme: { mode: 'dark', customCss: '' }, sidecarSettings: { codex: { smart: {}, quick: {}, automatic }, claude: { smart: {}, quick: {}, automatic } } }));
for (const command of ['claude', 'gh']) {
  const path = join(binaries, command);
  await writeFile(path, '#!/bin/sh\nexit 1\n');
  await chmod(path, 0o700);
}
const env = { ...process.env, PATH: `${binaries}:${process.env.PATH ?? ''}`, AGENT_GIT_DATA_DIRECTORY: join(temporary, 'conversations') };
delete env.AGENT_GIT_DEV_URL;
delete env.ELECTRON_RUN_AS_NODE;
const launch = () => electron.launch({ args: ['.', `--user-data-dir=${profile}`], env, timeout: 30_000 });
let application = await launch();
try {
  let page = await application.firstWindow();
  page.setDefaultTimeout(30_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setContentSize(1500, 980);
    window.center();
  });
  await page.waitForSelector('[data-part="welcome-demo"]');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  assert.equal((await page.evaluate(() => window.desktop.getLanguage())).resolved, 'en');
  assert.equal((await page.evaluate(() => window.desktop.getTheme())).customCss, '');
  const accents = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return { accent: style.getPropertyValue('--color-accent').trim(), agent: style.getPropertyValue('--color-agent').trim() };
  });
  assert.deepEqual(accents, { accent: '#82a8ff', agent: '#b4a5ee' });
  await page.waitForTimeout(1_000);
  const capture = async (name, { keepPointer = false } = {}) => {
    if (explanationOnly && name !== 'explanation-dark.png') return;
    assert.equal(await page.locator('[data-part="guided-tour"]').count(), 0);
    const text = await page.locator('body').innerText();
    assert.equal(text.includes('Error invoking remote method'), false);
    assert.equal(text.includes('/Users/'), false);
    if (!keepPointer) await page.mouse.move(1490, 100);
    // Exclude the native footer containing the temporary local filesystem path.
    const footer = page.locator('[data-part="statusbar"]');
    const bounds = await footer.boundingBox();
    const size = page.viewportSize() ?? { width: 1500, height: 980 };
    const height = Math.min(931, Math.floor(bounds?.y ?? size.height));
    await page.screenshot({ path: join(output, name), clip: { x: 0, y: 0, width: size.width, height } });
    captured.push(name);
  };
  await capture('welcome-dark.png');
  await page.locator('[data-part="welcome-demo"]').click();
  await page.locator('[data-part="step-card"]').first().waitFor({ timeout: 60_000 });
  await page.locator('[data-part="guided-tour"]').waitFor();
  await page.getByRole('button', { name: 'Skip tour', exact: true }).last().click();
  await page.locator('[data-part="guided-tour"]').waitFor({ state: 'detached' });
  await page.waitForTimeout(500);
  await page.evaluate(async () => {
    const repository = await window.desktop.refresh();
    await window.desktop.renameConversation(repository.conversationId, 'Explore the sample workspace');
    await window.desktop.agentModels('codex');
  });
  // Seed a controlled explanation of the actual sample diff. This uses the
  // normal persisted format and renderer; it does not represent a model run.
  const repository = await page.evaluate(() => window.desktop.refresh());
  const sampleStep = repository.steps.find(step => step.files.some(file => file.path === 'src/App.tsx'));
  assert(sampleStep, 'The sample interaction Step must exist.');
  assert(repository.conversationDirectory && repository.localConversationId);
  const storage = await realpath(repository.conversationDirectory);
  const insideTemporary = relative(await realpath(temporary), storage);
  assert(insideTemporary && !insideTemporary.startsWith('..') && !insideTemporary.startsWith('/'));
  const diff = await page.evaluate(id => window.desktop.diff([id], 'src/App.tsx'), sampleStep.id);
  assert(diff.after.includes('setTasks([...tasks, "A new idea"])'));
  assert(!diff.before.includes('Add an idea'));
  const explanation = [
    '**File:** `src/App.tsx`',
    '**Component:** `App()` · **Handler:** the new button’s `onClick`',
    '### Before',
    'The workspace rendered its initial task list. There was no control for adding another idea.',
    '### After',
    'The **Add an idea** button calls `setTasks([...tasks, "A new idea"])`. It creates a new array, keeps the existing tasks, and appends one item. React then renders the updated list.',
    '### Why this change matters',
    'The workspace becomes interactive without leaving the page. The change stays inside `App()` and uses the component’s existing state; it does not add a service or a network request.',
    '### What to review',
    'This small example keeps ideas in memory, so a reload resets the list. Repeated clicks also reuse the same label and key; a production version should assign each idea a stable, unique ID.',
  ].join('\n\n');
  const now = new Date().toISOString();
  const target = { path: 'src/App.tsx', stepIds: [sampleStep.id], mode: 'diff', side: 'after', startLine: 1, endLine: diff.after.split('\n').length };
  const source = { target, beforeTree: sampleStep.beforeTree, afterTree: sampleStep.afterTree, before: diff.before, after: diff.after };
  const thread = { id: randomUUID(), conversationId: repository.localConversationId, workspacePath: repository.path, target, createdAt: now, updatedAt: now,
    source: { fingerprint: createHash('sha256').update(JSON.stringify(source)).digest('hex'), data: source },
    messages: [{ id: randomUUID(), role: 'assistant', text: explanation, createdAt: now }] };
  await application.close();

  // The sample's real Git snapshots become controlled Codex Step fixtures. Close
  // the app before updating its temporary store so no cached writer can race us.
  const stateFiles = await readdir(join(storage, 'steps'));
  let changedSteps = 0;
  for (const name of stateFiles.filter(name => name.endsWith('.json'))) {
    const file = join(storage, 'steps', name);
    const state = JSON.parse(await readFile(file, 'utf8'));
    if (state.repositoryPath !== repository.path || !Array.isArray(state.steps)) continue;
    for (const step of state.steps) {
      assert(repository.steps.some(existing => existing.id === step.id));
      step.actor = 'codex';
      step.source = 'agent';
      step.title = step.files.some(file => file.path === 'src/App.tsx')
        ? 'Add an idea without leaving the workspace'
        : 'Make the workspace easier to scan';
      changedSteps++;
    }
    await writeFile(file, JSON.stringify(state, null, 2));
  }
  assert.equal(changedSteps, repository.steps.length);
  await writeFile(join(storage, 'explanations.json'), JSON.stringify({ version: 1, threads: [thread] }, null, 2));
  application = await launch();
  page = await application.firstWindow();
  page.setDefaultTimeout(30_000);
  page.on('pageerror', error => errors.push(error.message));
  await application.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setContentSize(1500, 980);
  });
  await page.waitForFunction(() => !!window.desktop);
  await page.evaluate(path => window.desktop.openRepository(path), repository.repositoryPath);
  await page.locator('[data-part="step-card"]').first().waitFor();
  const loaded = await page.evaluate(() => window.desktop.refresh());
  assert(loaded.steps.length > 0 && loaded.steps.every(step => step.actor === 'codex' && step.source === 'agent'));
  assert.equal(await page.locator('[data-part="step-card"] .actor-codex').count(), loaded.steps.length);
  assert.equal((await page.evaluate(() => window.desktop.agentState())).phase, 'idle');
  const savedDiff = await page.evaluate(id => window.desktop.diff([id], 'src/App.tsx'), sampleStep.id);
  assert.equal(savedDiff.before, diff.before);
  assert.equal(savedDiff.after, diff.after);

  // Exercise the native channel renderer with an isolated status fixture. No
  // endpoint, credential, network connection, or upload is created.
  const showConnectedDiscord = async () => {
    await application.evaluate(({ BrowserWindow }, { workspacePath, conversationId }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('agent:event', {
        type: 'bridge-status',
        statuses: [{ id: 'website-discord-fixture', provider: 'discord', name: 'Workspace ideas', channelName: 'workspace-ideas', workspacePath, conversationId, configured: true, connection: 'connected', gateway: 'connected', blocked: 0, pendingApprovals: 0, autoSync: true, approvalRelay: true, managed: true, receiving: true, receiveState: 'ready', uploadState: 'enabled', uploading: false, mode: 'channel' }],
      });
    }, { workspacePath: loaded.path, conversationId: loaded.localConversationId });
    await page.locator('.composer-channel-trigger[data-provider="discord"][data-state="connected"]').waitFor();
  };

  const interaction = page.locator(`[data-step-id="${sampleStep.id}"]`);
  await interaction.locator('.step-card-meta').click();
  await page.waitForSelector('.monaco-diff-editor');
  await page.waitForFunction(() => document.querySelector('.monaco-diff-editor')?.textContent?.includes('return'));
  await page.waitForTimeout(500);
  const request = 'Improve the Add an idea button so repeated clicks create items with unique IDs.';
  const composer = page.getByRole('textbox', { name: 'Task for the agent', exact: true });
  await composer.fill(request);
  await showConnectedDiscord();
  assert.equal(await page.locator('[data-part="step-card"]').count(), 2);
  await capture('prompt-dark.png');
  await composer.fill('');
  const spacingStep = loaded.steps.find(step => step.files.some(file => file.path === 'src/theme.css'));
  assert(spacingStep);
  await page.locator(`[data-step-id="${spacingStep.id}"] .step-card-meta`).click();
  await page.waitForFunction(() => document.querySelector('.monaco-diff-editor')?.textContent?.includes('padding:'));
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.waitForSelector('[data-mode="edit"] .monaco-editor');
  await page.waitForFunction(() => !document.querySelector('.monaco-diff-editor'));
  await page.waitForTimeout(500);
  await capture('workspace-dark.png');

  // Record a third Codex Step through the repository's real snapshot service.
  // Stop Electron first to avoid the file watcher and persisted state racing the
  // fixture writer. All changes remain in the temporary sample worktree.
  await application.close();
  const worktree = await realpath(repository.path);
  const insideWorktree = relative(await realpath(temporary), worktree);
  assert(insideWorktree && !insideWorktree.startsWith('..') && !insideWorktree.startsWith('/'));
  const historyFile = join(storage, 'history.json');
  const history = JSON.parse(await readFile(historyFile, 'utf8'));
  const answer = 'Each idea now has its own stable ID. Repeated clicks append safely with a functional state update, and React uses the ID as the list key.';
  history.messages.push(
    { id: randomUUID(), role: 'user', text: request, userInput: true, createdAt: new Date().toISOString() },
    { id: randomUUID(), role: 'assistant', harness: 'codex', phase: 'final_answer', text: answer, createdAt: new Date().toISOString() },
  );
  await writeFile(historyFile, JSON.stringify(history, null, 2));
  const service = new RepositoryService(join(temporary, 'repositories'), undefined, undefined, join(storage, 'steps'), async () => ({ messageIds: history.messages.filter(message => !message.id.startsWith('conversation:')).map(message => message.id), notificationIds: [], messageTextLengths: Object.fromEntries(history.messages.map(message => [message.id, message.text.length])) }));
  const beforeChange = await service.open(worktree);
  assert.equal(beforeChange.steps.length, 2);
  await service.setConversation(repository.conversationId);
  const nextSource = [
    "import { useState } from 'react';",
    '',
    'export default function App() {',
    '  const [tasks, setTasks] = useState([',
    "    { id: 'welcome', text: 'Review the new workspace' },",
    '  ]);',
    '',
    '  const addIdea = () => {',
    '    const idea = { id: crypto.randomUUID(), text: "A new idea" };',
    '    setTasks(current => [...current, idea]);',
    '  };',
    '',
    '  return (',
    '    <main className="workspace">',
    '      <h1>A little room for your ideas.</h1>',
    '      <p>Make something thoughtful, one step at a time.</p>',
    '      <button onClick={addIdea}>Add an idea</button>',
    '      <ul>{tasks.map(task => <li key={task.id}>{task.text}</li>)}</ul>',
    '    </main>',
    '  );',
    '}',
    '',
  ].join('\n');
  await writeFile(join(worktree, 'src/App.tsx'), nextSource);
  const afterChange = await service.checkpoint('Give every new idea a unique ID', 'codex', 'completed', 'agent', { userRequest: request, finalAnswer: answer });
  assert.equal(afterChange.steps.length, 3);
  const latestStep = afterChange.steps.at(-1);
  assert(latestStep.actor === 'codex' && latestStep.source === 'agent');
  assert.equal(latestStep.beforeTree, beforeChange.steps.at(-1).afterTree);
  const latestDiff = await service.diff([latestStep.id], 'src/App.tsx');
  assert.equal(latestDiff.before, diff.after);
  assert.equal(latestDiff.after, nextSource);

  const updatedExplanation = [
    '**File:** `src/App.tsx`',
    '**Component:** `App()` · **Handler:** `addIdea()`',
    '### Before',
    'Tasks were plain strings. Every click added the same label, and React used that label as the key. Repeated clicks therefore created duplicate keys.',
    '### After',
    '`addIdea()` creates an object with a unique `crypto.randomUUID()` and its display text. `setTasks(current => [...current, idea])` appends it to the latest state. The list renders `task.text` and uses `task.id` as the stable key.',
    '### Why this change matters',
    'Ideas with the same label remain distinct. The functional update also preserves earlier additions when React batches updates, so each click adds one item.',
    '### What to review',
    'Try repeated clicks and confirm that every item remains visible without duplicate-key warnings. This sample still stores ideas only in memory; reloading resets the list.',
  ].join('\n\n');
  const updatedTarget = { ...target, stepIds: [latestStep.id], endLine: nextSource.split('\n').length };
  const updatedSource = { target: updatedTarget, beforeTree: latestStep.beforeTree, afterTree: latestStep.afterTree, before: latestDiff.before, after: latestDiff.after };
  const updatedThread = { ...thread, target: updatedTarget, source: { fingerprint: createHash('sha256').update(JSON.stringify(updatedSource)).digest('hex'), data: updatedSource }, messages: [{ id: randomUUID(), role: 'assistant', text: updatedExplanation, createdAt: new Date().toISOString() }] };
  await writeFile(join(storage, 'explanations.json'), JSON.stringify({ version: 1, threads: [updatedThread] }, null, 2));

  application = await launch();
  page = await application.firstWindow();
  page.setDefaultTimeout(30_000);
  page.on('pageerror', error => errors.push(error.message));
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1500, 980));
  await page.waitForFunction(() => !!window.desktop);
  await page.evaluate(path => window.desktop.openRepository(path), repository.repositoryPath);
  await page.locator('[data-part="step-card"]').nth(2).waitFor();
  const completed = await page.evaluate(() => window.desktop.refresh());
  assert.equal(completed.steps.length, 3);
  assert(completed.steps.every(step => step.actor === 'codex' && step.source === 'agent'));
  const completedDiff = await page.evaluate(id => window.desktop.diff([id], 'src/App.tsx'), latestStep.id);
  assert.equal(completedDiff.before, latestDiff.before);
  assert.equal(completedDiff.after, nextSource);
  await showConnectedDiscord();
  const latestCard = page.locator(`[data-step-id="${latestStep.id}"]`);
  await latestCard.locator('.step-card-meta').click();
  await page.waitForFunction(() => document.querySelector('.monaco-diff-editor')?.textContent?.includes('randomUUID'));
  await page.waitForTimeout(500);
  await capture('review-dark.png');

  const explainedStep = latestCard;
  await explainedStep.locator('.step-card-meta').click();
  await page.waitForSelector('.monaco-diff-editor');
  await explainedStep.locator('.step-title-button').click();
  const details = page.locator('[data-part="step-details"]');
  await details.getByRole('heading', { name: 'Why this change matters', exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Step details', exact: true }).count(), 1);
  assert.equal((await page.evaluate(path => window.desktop.ai.explanations(path), repository.path)).length, 1);
  assert(!/[\u4e00-\u9fff]/.test(await details.innerText()));
  await page.waitForTimeout(500);
  await capture('explanation-dark.png');

  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).last().click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const editor = page.getByRole('textbox', { name: 'Modified file contents', exact: true });
  await editor.focus();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home');
  const codeLines = nextSource.split('\n');
  const buttonLine = codeLines.findIndex(line => line.includes('const idea =')) + 1;
  assert(buttonLine > 0);
  const handler = 'const idea = { id: crypto.randomUUID(), text: "A new idea" };';
  const handlerColumn = codeLines[buttonLine - 1].indexOf(handler) + 1;
  assert(handlerColumn > 0);
  await page.keyboard.press('Control+g');
  const goToLine = page.locator('.quick-input-widget input');
  await goToLine.fill(`:${buttonLine}:${handlerColumn}`);
  await page.keyboard.press('Enter');
  await goToLine.waitFor({ state: 'hidden' });
  await editor.focus();
  await page.keyboard.down('Shift');
  for (let index = 0; index < handler.length; index++) await page.keyboard.press('ArrowRight');
  await page.keyboard.up('Shift');
  const comment = page.locator('[data-part="comment-selection"][data-side="after"]:visible');
  await comment.waitFor();
  assert.equal(await comment.getAttribute('aria-label'), 'Add comment or question');
  await comment.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('heading', { name: 'Add comment or question', exact: true }).waitFor();
  await dialog.getByRole('textbox', { name: 'Comment or question', exact: true }).fill('Let me name each idea before adding it. Keep the unique ID, trim the input, and reject empty titles.');
  assert.equal(await dialog.getByRole('button', { name: 'Attach to conversation', exact: true }).isEnabled(), true);
  const selectedText = await dialog.locator('[data-part="code-attachment"]').innerText();
  assert(selectedText.includes(handler), `Expected the complete selected handler in the question: ${selectedText}`);
  assert.equal((await page.evaluate(() => window.desktop.agentState())).phase, 'idle');
  await page.waitForTimeout(500);
  await capture('question-dark.png');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  const secondCard = page.locator('[data-part="step-card"]').nth(1);
  assert.equal(await secondCard.getAttribute('data-step-id'), spacingStep.id);
  await secondCard.locator('[data-part="step-fork"] button').hover();
  const forkTooltip = page.getByRole('tooltip');
  await forkTooltip.waitFor();
  assert((await forkTooltip.innerText()).includes('Open a new conversation with the code and chat history restored through this Step.'));
  assert.equal(await page.locator('[data-part="step-card"]').count(), 3);
  assert.equal((await page.evaluate(() => window.desktop.agentState())).phase, 'idle');
  await capture('what-if-dark.png', { keepPointer: true });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, output, language: 'en', theme: 'dark', customCss: false, realRenderer: true, builtInSample: true, controlledCodexSteps: true, realThirdStepSnapshot: true, controlledSampleExplanation: true, controlledDiscordStatus: true, unsentTask: true, unsentCodeQuestion: true, forkTooltipVisible: true, croppedStatusbar: true, screenshots: captured }));
} finally {
  await application.close();
}

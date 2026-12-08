import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { _electron as electron } from 'playwright-core';

// Exercise shared runtimes and independent renderer caches using local provider fixtures.
function fakeCodexMain() {
  const fs = require('node:fs'), path = require('node:path');
  if (process.argv.includes('--version')) { process.stdout.write('codex-cli background-smoke\n'); return; }
  if (process.argv[2] === 'login') { process.stdout.write('Authenticated for local smoke test.\n'); return; }
  if (process.argv[2] !== 'app-server') process.exit(2);
  const directory = process.env.AGENT_GIT_BACKGROUND_CONTROL;
  const configurations = new Map(), consumed = new Set(), clients = new Set(), nativeApprovals = new Map();
  const record = value => fs.appendFileSync(path.join(directory, 'protocol.jsonl'), `${JSON.stringify({ pid: process.pid, ...value })}\n`);
  const send = value => process.stdout.write(`${JSON.stringify(value)}\n`);
  const reply = (packet, result) => send({ id: packet.id, result });
  const save = thread => {
    const destination = path.join(directory, `thread-${thread.id}.json`), temporary = `${destination}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(thread)); fs.renameSync(temporary, destination);
  };
  const read = id => JSON.parse(fs.readFileSync(path.join(directory, `thread-${id}.json`), 'utf8'));
  let sequence = 0, turnSequence = 0, active;
  const finish = (status, text, file) => {
    if (!active) return;
    const { thread, turn } = active; active = undefined;
    if (status === 'completed' && file) fs.writeFileSync(path.join(thread.cwd, file.path), file.content);
    thread.status = { type: 'idle' }; turn.status = status;
    const item = { id: `answer-${turn.id}`, type: 'agentMessage', text: text ?? `Local turn ended: ${status}.` };
    turn.items.push(item); save(thread);
    send({ method: 'item/completed', params: { threadId: thread.id, turnId: turn.id, item } });
    send({ method: 'turn/completed', params: { threadId: thread.id, turn: { id: turn.id, status, error: null } } });
    record({ method: 'local/finished', cwd: thread.cwd, turnId: turn.id, status });
  };
  const execute = async (command, threadId) => {
    const client = connect(configurations.get(threadId)); clients.add(client);
    let output;
    try { await client.initialize(); output = { id: command.id, result: await client.call(command.tool, command.arguments) }; }
    catch (error) { output = { id: command.id, error: error.message }; }
    finally { client.close(); clients.delete(client); }
    record({ method: 'local/tool', ...output });
    const destination = path.join(directory, `result-${command.id}.json`);
    fs.writeFileSync(`${destination}.tmp`, JSON.stringify(output)); fs.renameSync(`${destination}.tmp`, destination);
  };
  const timer = setInterval(() => {
    if (!active) return;
    for (const name of fs.readdirSync(directory).filter(name => /^command-\d+\.json$/.test(name)).sort()) {
      if (consumed.has(name) || !active) continue;
      const command = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
      if (command.cwd !== active.thread.cwd) continue;
      consumed.add(name);
      if (command.kind === 'finish') { finish('completed', command.text, command.file); continue; }
      if (command.kind === 'native-approval') {
        const params = { threadId: active.thread.id, turnId: active.turn.id, itemId: command.id, command: command.command, cwd: active.thread.cwd, reason: command.reason };
        nativeApprovals.set(command.id, params);
        send({ id: command.id, method: 'item/commandExecution/requestApproval', params });
        record({ method: 'local/native-approval', id: command.id, params });
        continue;
      }
      if (command.kind === 'message') {
        const item = { id: command.id, type: 'agentMessage', text: command.text };
        active.turn.items.push(item); save(active.thread);
        send({ method: 'item/agentMessage/delta', params: { threadId: active.thread.id, turnId: active.turn.id, itemId: command.id, delta: command.text } });
        send({ method: 'item/completed', params: { threadId: active.thread.id, turnId: active.turn.id, item } });
        record({ method: 'local/message', id: command.id, cwd: active.thread.cwd });
        continue;
      }
      if (command.kind === 'tool') void execute(command, active.thread.id);
    }
  }, 20);
  const input = createInterface({ input: process.stdin });
  input.on('line', line => {
    const packet = JSON.parse(line), params = packet.params ?? {}; record(packet);
    if (packet.id === undefined) return;
    if (!packet.method) {
      const request = nativeApprovals.get(packet.id);
      if (request) {
        nativeApprovals.delete(packet.id);
        const output = { id: packet.id, cwd: request.cwd, ...(packet.error ? { error: packet.error } : { result: packet.result }) };
        const destination = path.join(directory, `result-${packet.id}.json`);
        fs.writeFileSync(`${destination}.tmp`, JSON.stringify(output)); fs.renameSync(`${destination}.tmp`, destination);
      }
      return;
    }
    if (packet.method === 'initialize') return reply(packet, {});
    if (packet.method === 'model/list') return reply(packet, { data: [{ id: 'local-fake', model: 'local-fake', displayName: 'Local fake model', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Local only' }] }], nextCursor: null });
    if (packet.method === 'thread/list') return reply(packet, { data: fs.readdirSync(directory).filter(name => /^thread-.*\.json$/.test(name)).map(name => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'))).filter(thread => thread.cwd === params.cwd), nextCursor: null });
    if (packet.method === 'thread/start') {
      const thread = { id: `background-${process.pid}-${++sequence}`, cwd: params.cwd, name: 'Local background test', preview: '', originator: 'agent_git_desktop', source: 'appServer', ephemeral: false, createdAt: 1796342400, updatedAt: 1796342400, status: { type: 'idle' }, turns: [] };
      save(thread); configurations.set(thread.id, params.config?.['mcp_servers.agent_git']); return reply(packet, { thread });
    }
    if (packet.method === 'thread/read' || packet.method === 'thread/resume') {
      try {
        const thread = read(params.threadId);
        if (params.config?.['mcp_servers.agent_git']) configurations.set(thread.id, params.config['mcp_servers.agent_git']);
        return reply(packet, { thread });
      } catch { return send({ id: packet.id, error: { code: -32000, message: 'Unknown local thread.' } }); }
    }
    if (packet.method === 'turn/start') {
      if (active) return send({ id: packet.id, error: { code: -32000, message: 'The local model already has an active turn.' } });
      const thread = read(params.threadId), id = `turn-${process.pid}-${++turnSequence}`;
      const turn = { id, status: 'inProgress', items: [{ id: `user-${id}`, type: 'userMessage', content: params.input }] };
      thread.turns.push(turn); thread.status = { type: 'active' }; active = { thread, turn }; save(thread);
      record({ method: 'local/started', cwd: thread.cwd, threadId: thread.id, turnId: id }); return reply(packet, { turn: { id } });
    }
    if (packet.method === 'turn/steer') return reply(packet, { turnId: active.turn.id });
    if (packet.method === 'turn/interrupt') { reply(packet, {}); finish('interrupted'); return; }
    if (packet.method === 'config/read') return reply(packet, { config: { mcp_servers: {} } });
    send({ id: packet.id, error: { code: -32601, message: `Unsupported local test method: ${packet.method}` } });
  });
  input.on('close', () => { clearInterval(timer); for (const client of clients) client.close(); process.exit(0); });
}

function connect(config) {
  if (!config) throw new Error('The desktop did not register its MCP server.');
  const child = spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map(); let sequence = 0, stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  const lines = createInterface({ input: child.stdout });
  const fail = error => { for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); } pending.clear(); };
  lines.on('line', line => {
    let packet; try { packet = JSON.parse(line); } catch { fail(new Error(`Invalid MCP stdout: ${line.slice(0, 200)}`)); return; }
    const request = pending.get(packet.id); if (!request) return;
    pending.delete(packet.id); clearTimeout(request.timer);
    if (packet.error) request.reject(new Error(packet.error.message)); else request.resolve(packet.result);
  });
  child.on('error', fail); child.on('exit', code => fail(new Error(`MCP exited (${code}): ${stderr}`)));
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}${params?.name ? ` (${params.name})` : ''}`)); }, 60_000);
    pending.set(id, { resolve, reject, timer }); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    async initialize() { await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'desktop-background-smoke', version: '1' } }); },
    async call(name, args = {}) {
      const result = await rpc('tools/call', { name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    close() { child.kill(); lines.close(); },
  };
}

async function until(work, predicate, label, timeout = 20_000) {
  const started = Date.now(); let result;
  while (Date.now() - started < timeout) {
    result = await work(); if (predicate(result)) return result;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(result)}`);
}

const temporary = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-multiwindow-')));
const userData = join(temporary, 'profile'), binaries = join(temporary, 'bin'), control = join(temporary, 'control');
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
const execute = promisify(execFile);
let application, client;
try {
  await Promise.all([mkdir(userData), mkdir(binaries), mkdir(control)]);
  const automatic = Object.fromEntries(['explanation', 'step-review', 'step-summary', 'conversation-title', 'commit-message', 'pr-description'].map(action => [action, false]));
  await writeFile(join(userData, 'preferences.json'), JSON.stringify({ language: 'en', sidecarSettings: { codex: { smart: {}, quick: {}, automatic }, claude: { smart: {}, quick: {}, automatic } } }));
  const fake = join(control, 'fake-codex.cjs');
  await writeFile(fake, `const { spawn } = require('node:child_process');\nconst { createInterface } = require('node:readline');\n${connect.toString()}\n${fakeCodexMain.toString()}\nfakeCodexMain();\n`);
  await writeFile(join(binaries, 'codex'), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fake)} "$@"\n`); await chmod(join(binaries, 'codex'), 0o700);
  for (const name of ['gh', 'claude']) { await writeFile(join(binaries, name), '#!/bin/sh\nexit 1\n'); await chmod(join(binaries, name), 0o700); }
  const env = { ...process.env, PATH: `${binaries}:${process.env.PATH ?? ''}`, AGENT_GIT_BACKGROUND_CONTROL: control, AGENT_GIT_DATA_DIRECTORY: join(userData, 'agent-git') };
  delete env.ELECTRON_RUN_AS_NODE; delete env.AGENT_GIT_DEV_URL;
  const executablePath = process.env.AGENT_GIT_EXECUTABLE;
  application = await electron.launch({ executablePath, args: [...(executablePath ? [] : ['.']), `--user-data-dir=${userData}`], env, timeout: 30_000 });
  const first = await application.firstWindow(), errors = [];
  first.on('pageerror', error => errors.push(error.message)); first.setDefaultTimeout(30_000);
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()), 'Agent Git');
  await first.locator('[data-part="welcome-demo"]').click();
  await first.locator('[data-part="step-card"]').first().waitFor({ timeout: 60_000 });
  await until(() => first.getByRole('button', { name: 'New conversation', exact: true }).isEnabled(), Boolean, 'first workspace');
  client = connect(JSON.parse(await readFile(join(userData, 'mcp', 'client.json'), 'utf8')).mcpServers.agent_git); await client.initialize();
  const firstId = (await client.call('desktop_windows'))[0].windowId;
  const original = await client.call('desktop_state', { windowId: firstId }), pathA = original.repository.path, idA = original.context.conversationId;
  const nativeTitle = id => application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).getTitle(), id);
  assert.equal(await nativeTitle(firstId), `${basename(original.context.repositoryPath)} — Agent Git`);
  await application.evaluate(({ shell }) => {
    globalThis.originalShowItemInFolder = shell.showItemInFolder;
    shell.showItemInFolder = path => { globalThis.revealedFile = path; };
  });
  try {
    await first.evaluate(workspacePath => window.desktop.revealFile('src/App.tsx', workspacePath), pathA);
    assert.equal(await application.evaluate(() => globalThis.revealedFile), join(pathA, 'src/App.tsx'));
    await assert.rejects(first.evaluate(() => window.desktop.revealFile('src/App.tsx', '/stale-workspace')));
    await assert.rejects(first.evaluate(workspacePath => window.desktop.revealFile('../outside.txt', workspacePath), pathA));
  } finally {
    await application.evaluate(({ shell }) => { shell.showItemInFolder = globalThis.originalShowItemInFolder; });
  }
  const launchPath = executablePath ?? (await import('electron')).default;
  const extraProcess = spawn(launchPath, [...(executablePath ? [] : ['.']), `--user-data-dir=${userData}`], { env, stdio: 'ignore' });
  await until(() => Promise.resolve(application.windows().length), count => count === 2, 'second launch creates a shared window');
  await until(() => Promise.resolve(extraProcess.exitCode), code => code !== null, 'secondary process exits after handoff');
  assert.equal(extraProcess.exitCode, 0);
  const second = application.windows().find(page => page !== first);
  second.on('pageerror', error => errors.push(error.message)); second.setDefaultTimeout(30_000);
  const secondId = (await client.call('desktop_windows')).find(item => item.windowId !== firstId).windowId;
  await until(() => client.call('desktop_state', { windowId: secondId }), state => state.context?.workspacePath === pathA, 'same conversation in second window');
  await second.locator('[data-part="step-card"]').first().waitFor();
  assert.equal((await second.evaluate(() => window.desktop.info())).profile.path, userData);
  assert.equal((await second.evaluate(() => window.desktop.conversationRuntimes())).length, 1);
  await first.evaluate(() => window.desktop.setTheme({ mode: 'dark', customCss: '' }));
  await second.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await first.evaluate(() => window.desktop.bridges.saveDiscordSettings({ credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '100000000000000001', mode: 'compact', includeHistory: true }));
  assert.equal((await second.evaluate(() => window.desktop.bridges.discordSettings())).mode, 'compact');
  await first.evaluate(id => window.desktop.renameConversation(id, 'Shared conversation'), idA);
  await until(() => second.evaluate(() => window.desktop.listConversations()), list => list.some(item => item.title === 'Shared conversation'), 'shared title');
  await first.getByRole('textbox', { name: 'Task for the agent' }).fill('First window private draft');
  const otherProject = join(temporary, 'another-project');
  await mkdir(otherProject);
  await execute('git', ['init', '-b', 'main', otherProject]);
  await writeFile(join(otherProject, 'README.md'), '# Another local project\n');
  await execute('git', ['-C', otherProject, 'add', 'README.md']);
  await execute('git', ['-C', otherProject, '-c', 'user.name=Window Smoke', '-c', 'user.email=smoke@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'Create a local project fixture']);
  await second.getByRole('textbox', { name: 'Task for the agent' }).fill('Second window private draft');
  await second.getByRole('button', { name: 'Send task', exact: true }).click();
  await until(() => first.evaluate(() => window.desktop.agentState()), state => state.phase === 'running', 'shared agent turn');
  assert.equal(await first.getByRole('textbox', { name: 'Task for the agent' }).inputValue(), 'First window private draft');
  await first.getByText('Second window private draft', { exact: true }).waitFor();
  const protocol = async () => (await readFile(join(control, 'protocol.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal((await protocol()).filter(item => item.method === 'turn/start').length, 1);
  const projectResult = await client.call('repository_open_project', { path: otherProject, windowId: firstId });
  await until(() => Promise.resolve(application.windows().length), count => count === 3, 'another project opens its own window during a turn');
  const projectWindow = application.windows().find(page => page !== first && page !== second);
  await until(() => client.call('desktop_state', { windowId: projectResult.windowId }), state => state.context?.repositoryPath === otherProject, 'new project selected in its own window');
  await projectWindow.getByRole('textbox', { name: 'Task for the agent' }).waitFor();
  assert.equal(await nativeTitle(secondId), `${basename(original.context.repositoryPath)} — Agent Git`);
  assert.equal(await nativeTitle(projectResult.windowId), 'another-project — Agent Git');
  await projectWindow.evaluate(() => { document.title = 'An unrelated page title'; });
  assert.equal(await nativeTitle(projectResult.windowId), 'another-project — Agent Git');
  assert.equal(await projectWindow.getByRole('textbox', { name: 'Task for the agent' }).inputValue(), '');
  assert.equal((await client.call('desktop_state', { windowId: firstId })).context.workspacePath, pathA);
  assert.equal((await client.call('desktop_state', { windowId: firstId })).agent.phase, 'running');
  assert.equal(await first.getByRole('textbox', { name: 'Task for the agent' }).inputValue(), 'First window private draft');
  const sameProject = await projectWindow.evaluate(path => window.desktop.openProject(path), otherProject);
  assert.equal(sameProject.windowId, projectResult.windowId);
  assert.equal(application.windows().length, 3);
  await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).minimize(), projectResult.windowId);
  const existingProject = await first.evaluate(path => window.desktop.openProject(path), otherProject);
  assert.equal(existingProject.windowId, projectResult.windowId, 'Opening a project from another window reuses its existing window.');
  assert.equal(await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isMinimized(), projectResult.windowId), false);
  assert.equal(application.windows().length, 3);
  if (process.platform === 'darwin') {
    const recentLabel = path => `${basename(path)} — ${dirname(path)}`;
    const dockItems = await application.evaluate(({ app }) => app.dock.getMenu().items.find(item => item.label === 'Open Recent').submenu.items.map(item => item.label));
    assert.deepEqual(dockItems, [recentLabel(otherProject), recentLabel(original.context.repositoryPath)]);
    await application.evaluate(({ app }, label) => {
      const item = app.dock.getMenu().items.find(item => item.label === 'Open Recent').submenu.items.find(item => item.label === label);
      item.click();
    }, recentLabel(original.context.repositoryPath));
    await until(() => client.call('desktop_windows'), list => list.some(item => item.focused && item.repositoryPath === original.context.repositoryPath), 'Dock focuses the existing project');
    assert.equal(application.windows().length, 3);
    assert.equal(await first.getByRole('textbox', { name: 'Task for the agent' }).inputValue(), 'First window private draft');
  }
  await application.evaluate(({ app }) => app.emit('activate', {}, true));
  assert.equal(application.windows().length, 3, 'Dock activation must only focus an existing window.');
  await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).close(), projectResult.windowId);
  await until(() => Promise.resolve(application.windows().length), count => count === 2, 'close the other project without stopping the original turn');
  if (process.platform === 'darwin') {
    await application.evaluate(({ app }, path) => {
      const item = app.dock.getMenu().items.find(item => item.label === 'Open Recent').submenu.items.find(item => item.label.endsWith(path));
      item.click();
    }, `${basename(otherProject)} — ${dirname(otherProject)}`);
    const reopened = await until(() => client.call('desktop_windows'), list => list.find(item => item.repositoryPath === otherProject), 'Dock reopens a closed project');
    const reopenedId = reopened.find(item => item.repositoryPath === otherProject).windowId;
    assert.equal(await nativeTitle(reopenedId), 'another-project — Agent Git');
    await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).close(), reopenedId);
    await until(() => Promise.resolve(application.windows().length), count => count === 2, 'close the reopened project');
    await client.call('repository_forget', { path: otherProject, windowId: firstId });
    const remaining = await application.evaluate(({ app }) => app.dock.getMenu().items.find(item => item.label === 'Open Recent').submenu.items.map(item => item.label));
    assert.deepEqual(remaining, [`${basename(original.context.repositoryPath)} — ${dirname(original.context.repositoryPath)}`]);
  }
  const command = async (sequence, value) => { const file = join(control, `command-${String(sequence).padStart(3, '0')}.json`); await writeFile(`${file}.tmp`, JSON.stringify(value)); await rename(`${file}.tmp`, file); };
  await command(1, { kind: 'message', cwd: pathA, id: 'shared-message', text: 'One live message reaches both windows.' });
  for (const page of [first, second]) await page.getByText('One live message reaches both windows.', { exact: true }).waitFor();
  await command(2, { kind: 'native-approval', cwd: pathA, id: 'shared-approval', command: 'printf shared-approval', reason: 'Verify shared approval.' });
  const approval = await until(() => first.evaluate(() => window.desktop.agentApproval()), value => value?.target?.command === 'printf shared-approval', 'shared approval');
  assert.equal((await second.evaluate(() => window.desktop.agentApproval())).id, approval.id);
  await second.evaluate(id => window.desktop.approveAgent(id, 'accept'), approval.id);
  await until(() => first.evaluate(() => window.desktop.agentApproval()), value => !value, 'approval resolved in both windows');
  await command(3, { kind: 'finish', cwd: pathA, text: 'The shared task completed.' });
  await until(() => first.evaluate(() => window.desktop.agentState()), state => state.phase === 'idle', 'turn persisted');
  await first.keyboard.press('Escape');
  await first.locator('[data-part="settings-open"]').click();
  await first.locator('#signing-format').waitFor();
  await first.bringToFront();
  await first.mouse.move(10, 10);
  await first.locator('[data-part="signing-assistant"] button').hover();
  await first.getByRole('tooltip').filter({ hasText: 'Open a new conversation' }).waitFor({ timeout: 5000 });
  await first.keyboard.press('Escape'); await first.keyboard.press('Escape');
  const before = await first.evaluate(() => window.desktop.readFile('src/App.tsx'));
  await second.evaluate(({ before, pathA }) => window.desktop.saveFile('src/App.tsx', before + '\n// Saved in the second window.\n', before, pathA), { before, pathA });
  await assert.rejects(first.evaluate(({ before, pathA }) => window.desktop.saveFile('src/App.tsx', before + '\n// Stale content.\n', before, pathA), { before, pathA }), /changed|modified|reopen|reload|stale/i);
  assert.match(await first.evaluate(() => window.desktop.readFile('src/App.tsx')), /Saved in the second window/);
  await assert.rejects(first.evaluate(id => window.desktop.deleteConversation(id, true), idA), /other windows/);
  await second.getByRole('button', { name: 'New conversation', exact: true }).click();
  const stateB = await until(() => client.call('desktop_state', { windowId: secondId }), state => state.context?.workspacePath !== pathA, 'independent selection');
  assert.equal((await client.call('desktop_state', { windowId: firstId })).context.workspacePath, pathA);
  await second.evaluate(() => window.desktop.setInputSettings({ sendShortcut: 'enter' }));
  assert.equal((await first.evaluate(() => window.desktop.getInputSettings())).sendShortcut, 'enter');
  await second.getByRole('textbox', { name: 'Task for the agent' }).fill('Draft for the second conversation');
  await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).close(), secondId);
  await until(() => Promise.resolve(application.windows().length), count => count === 1, 'second window close flush');
  assert.equal((await first.evaluate(() => window.desktop.getInputSettings())).sendShortcut, 'enter');
  await first.evaluate(() => window.desktop.newWindow());
  await until(() => Promise.resolve(application.windows().length), count => count === 2, 'reopen the saved second draft');
  const reopened = application.windows().find(page => page !== first);
  await until(() => reopened.getByRole('textbox', { name: 'Task for the agent' }).inputValue(), value => value === 'Draft for the second conversation', 'closed window draft restored');
  assert.equal((await reopened.evaluate(() => window.desktop.currentConversation())).thread.id, stateB.context.conversationId);
  const cacheFile = join(userData, 'window-cache.json'), cacheBackup = join(userData, 'window-cache.saved.json');
  await rename(cacheFile, cacheBackup); await mkdir(cacheFile);
  await application.evaluate(({ app, dialog }) => {
    globalThis.multiwindowCloseErrors = [];
    dialog.showErrorBox = (title, message) => globalThis.multiwindowCloseErrors.push({ title, message });
    app.quit();
  });
  await until(() => application.evaluate(() => globalThis.multiwindowCloseErrors), errors => errors.length === 1, 'failed cache write cancels quit');
  for (const page of [first, reopened]) await page.waitForFunction(() => !document.querySelector('[data-part="app"]').inert);
  assert.equal(application.windows().length, 2);
  await first.getByRole('textbox', { name: 'Task for the agent' }).fill('First draft after failed close');
  await reopened.getByRole('textbox', { name: 'Task for the agent' }).fill('Second draft after failed close');
  await rm(cacheFile, { recursive: true }); await rename(cacheBackup, cacheFile);
  const child = application.process();
  await application.evaluate(({ app }) => app.quit());
  await until(() => Promise.resolve(child.exitCode), value => value !== null, 'application quit');
  await application.close().catch(() => {}); application = undefined; client.close(); client = undefined;
  const store = JSON.parse(await readFile(join(userData, 'window-cache.json'), 'utf8'));
  assert.equal(store.caches.filter(entry => entry.cache.prompt).length, 2);
  assert.match(JSON.stringify(store), /First draft after failed close/);
  assert.match(JSON.stringify(store), /Second draft after failed close/);
  application = await electron.launch({ executablePath, args: [...(executablePath ? [] : ['.']), `--user-data-dir=${userData}`], env, timeout: 30_000 });
  const restored = await application.firstWindow();
  await restored.getByRole('textbox', { name: 'Task for the agent' }).waitFor();
  await until(() => restored.getByRole('textbox', { name: 'Task for the agent' }).inputValue(), value => value === 'Second draft after failed close', 'latest draft restored');
  assert.equal((await restored.evaluate(() => window.desktop.currentConversation())).thread.id, stateB.context.conversationId);
  await restored.evaluate(() => window.desktop.newWindow());
  await until(() => Promise.resolve(application.windows().length), count => count === 2, 'restore the remaining saved draft');
  const restoredFirst = application.windows().find(page => page !== restored);
  await until(() => restoredFirst.getByRole('textbox', { name: 'Task for the agent' }).inputValue(), value => value === 'First draft after failed close', 'first draft restored independently');
  assert.equal((await restoredFirst.evaluate(() => window.desktop.currentConversation())).thread.id, idA);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, windows: 2, separateProjectWindow: true, projectOpenDuringTurn: true, originalDraftPreserved: true, dockFocusOnly: true, sharedProfile: true, sharedRuntime: true, sharedMessages: true, sharedApproval: true, independentSelection: true, draftsPersisted: true, failedCloseResumed: true, batchQuitRetried: true, signingTooltip: true, rendererErrors: 0 }));
} finally {
  client?.close();
  if (application) { await application.evaluate(({ app }) => app.exit(0)).catch(() => {}); await application.close().catch(() => {}); }
  await rm(temporary, { recursive: true, force: true });
}

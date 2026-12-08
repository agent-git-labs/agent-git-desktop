import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright-core';

// Run the real desktop and MCP transport, replacing only the model subprocess.
function fakeCodexMain() {
  const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline');
  if (process.argv.includes('--version')) { process.stdout.write('codex-cli queue-smoke\n'); return; }
  if (process.argv[2] === 'login') { process.stdout.write('Authenticated for local smoke test.\n'); return; }
  if (process.argv[2] !== 'app-server') process.exit(2);
  const directory = process.env.AGENT_GIT_QUEUE_CONTROL, threads = new Map();
  const record = value => fs.appendFileSync(path.join(directory, 'protocol.jsonl'), `${JSON.stringify(value)}\n`);
  const send = value => process.stdout.write(`${JSON.stringify(value)}\n`);
  const reply = (packet, result) => send({ id: packet.id, result });
  let active;
  const next = name => { const file = path.join(directory, name), value = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) + 1 : 1; fs.writeFileSync(file, String(value)); return value; };
  const save = thread => fs.writeFileSync(path.join(directory, `thread-${thread.id}.json`), JSON.stringify(thread));
  const finish = status => {
    if (!active) return;
    const { thread, turn } = active; active = undefined;
    if (status === 'completed') fs.writeFileSync(path.join(thread.cwd, 'queue-agent.txt'), `Completed local turn ${turn.ordinal}.\n`);
    thread.status = { type: 'idle' }; turn.status = status;
    turn.items.push({ id: `message-${turn.id}`, type: 'agentMessage', text: `Local fake turn ${turn.ordinal} ended.` }); save(thread);
    send({ method: 'item/completed', params: { threadId: thread.id, turnId: turn.id, item: turn.items.at(-1) } });
    send({ method: 'turn/completed', params: { threadId: thread.id, turn: { id: turn.id, status, error: null } } });
    record({ method: 'local/finished', turnId: turn.id, status });
  };
  const timer = setInterval(() => { if (active && fs.existsSync(path.join(directory, `finish-${active.turn.ordinal}`))) finish('completed'); }, 20);
  const input = readline.createInterface({ input: process.stdin });
  input.on('line', line => {
    const packet = JSON.parse(line), params = packet.params ?? {};
    record({ method: packet.method, ...(['thread/start', 'thread/resume', 'turn/start'].includes(packet.method) ? { params } : {}) });
    if (packet.id === undefined) return;
    if (packet.method === 'initialize') return reply(packet, {});
    if (packet.method === 'model/list') return reply(packet, { data: [{ id: 'local-fake', model: 'local-fake', displayName: 'Local fake model', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Local only' }, { reasoningEffort: 'high', description: 'Deeper local reasoning' }] }], nextCursor: null });
    if (packet.method === 'thread/list') return reply(packet, { data: [...threads.values()].filter(thread => thread.cwd === params.cwd), nextCursor: null });
    if (packet.method === 'thread/start') {
      const sequence = next('thread-sequence');
      const thread = { id: `local-thread-${sequence}`, cwd: params.cwd, name: `Local test ${sequence}`, preview: '', originator: 'agent_git_desktop', source: 'appServer', ephemeral: false, createdAt: 1796342400, updatedAt: 1796342400, status: { type: 'idle' }, turns: [] };
      threads.set(thread.id, thread); save(thread); return reply(packet, { thread });
    }
    if (packet.method === 'thread/read' || packet.method === 'thread/resume') {
      const file = path.join(directory, `thread-${params.threadId}.json`);
      const thread = threads.get(params.threadId) ?? (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined);
      if (thread) threads.set(thread.id, thread);
      if (!thread) return send({ id: packet.id, error: { code: -32000, message: 'Unknown local thread.' } });
      return reply(packet, { thread });
    }
    if (packet.method === 'turn/start') {
      const thread = threads.get(params.threadId), ordinal = next('turn-sequence');
      const turn = { id: `local-turn-${ordinal}`, ordinal, status: 'inProgress', items: [{ id: `user-${ordinal}`, type: 'userMessage', content: params.input }] };
      thread.turns.push(turn); thread.status = { type: 'active' }; active = { thread, turn }; save(thread);
      fs.writeFileSync(path.join(directory, 'active.json'), JSON.stringify({ threadId: thread.id, turnId: turn.id, ordinal, cwd: thread.cwd }));
      return reply(packet, { turn: { id: turn.id } });
    }
    if (packet.method === 'turn/steer') return reply(packet, { turnId: active.turn.id });
    if (packet.method === 'turn/interrupt') { reply(packet, {}); finish('interrupted'); return; }
    if (packet.method === 'config/read') return reply(packet, { config: { mcp_servers: {} } });
    send({ id: packet.id, error: { code: -32601, message: `Unsupported local test method: ${packet.method}` } });
  });
  input.on('close', () => { clearInterval(timer); process.exit(0); });
}

function connect(config) {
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
  child.on('error', fail);
  child.on('exit', code => fail(new Error(`MCP exited (${code}): ${stderr}`)));
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}`)); }, 15_000);
    pending.set(id, { resolve, reject, timer }); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    async initialize() { await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'desktop-queue-smoke', version: '1' } }); },
    async call(name, args = {}) {
      const result = await rpc('tools/call', { name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    close() { child.kill(); lines.close(); },
  };
}

async function until(work, predicate, label, timeout = 15_000) {
  const started = Date.now(); let result;
  while (Date.now() - started < timeout) {
    result = await work(); if (predicate(result)) return result;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(result)}`);
}

const temporary = await mkdtemp(join(tmpdir(), 'agent-git-mcp-queue-'));
const userData = join(temporary, 'user-data'), binaries = join(temporary, 'bin'), control = join(temporary, 'control');
let application, client;
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
try {
  await Promise.all([mkdir(userData), mkdir(binaries), mkdir(control)]);
  await writeFile(join(userData, 'preferences.json'), JSON.stringify({ language: 'en' }));
  const fake = join(control, 'fake-codex.cjs');
  await writeFile(fake, `${fakeCodexMain.toString()}\nfakeCodexMain();\n`);
  await writeFile(join(binaries, 'codex'), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fake)} "$@"\n`);
  await chmod(join(binaries, 'codex'), 0o700);
  await writeFile(join(binaries, 'gh'), '#!/bin/sh\nexit 1\n'); await chmod(join(binaries, 'gh'), 0o700);
  const executablePath = process.env.AGENT_GIT_EXECUTABLE;
  const snapshot = join(temporary, 'application');
  if (!executablePath) {
    await mkdir(snapshot);
    await cp('dist', join(snapshot, 'dist'), { recursive: true });
    await writeFile(join(snapshot, 'package.json'), JSON.stringify({ name: 'agent-git-queue-smoke', version: '1.0.0', main: 'dist/main/index.cjs' }));
  }
  application = await electron.launch({ executablePath, args: [...(executablePath ? [] : [snapshot]), `--user-data-dir=${userData}`], env: { ...process.env, PATH: `${binaries}:${process.env.PATH ?? ''}`, AGENT_GIT_QUEUE_CONTROL: control }, timeout: 30_000 });
  const page = await application.firstWindow(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(15_000);
  await page.locator('[data-part="welcome-demo"]').click();
  await page.locator('[data-part="step-card"]').first().waitFor();
  await page.waitForFunction(() => document.querySelector('[data-part="conversation-picker"] button[aria-label="New conversation"]')?.disabled === false);
  const config = JSON.parse(await readFile(join(userData, 'mcp', 'client.json'), 'utf8')).mcpServers.agent_git;
  client = connect(config); await client.initialize();
  const original = await client.call('desktop_state'), originalPath = original.repository.path;
  const originalStep = original.repository.steps[0], firstTitle = 'Renamed while the local test turn is running';
  const deferred = async (name, args = {}) => {
    const state = await client.call('desktop_state');
    const bound = connect({ ...config, env: { ...config.env, AGENT_GIT_WORKSPACE: state.repository.path } });
    await bound.initialize();
    const started = Date.now();
    let result;
    try { result = await bound.call(name, args); } finally { bound.close(); }
    assert.equal(result.deferred, true, `${name} must return before the held model turn completes`);
    assert.equal(result.operation.status, 'queued');
    assert.ok(Date.now() - started < 3000, `${name} did not return promptly`);
    return result.operation;
  };
  const waitRunning = ordinal => until(() => client.call('desktop_state'), state => state.agent.phase === 'running' && state.agent.canSteer && state.repository.conversationId === `local-thread-${ordinal}`, `local turn ${ordinal} to run`);
  const finishTurn = ordinal => writeFile(join(control, `finish-${ordinal}`), 'finish');
  const waitOperations = ids => until(() => client.call('operation_list'), states => ids.every(id => states.some(state => state.id === id && ['completed', 'failed', 'cancelled'].includes(state.status))), 'queued operations to settle');

  const availableModels = await client.call('agent_models');
  assert.equal(availableModels[0].model, 'local-fake');
  await client.call('agent_settings_write', { model: 'local-fake', effort: 'high' });
  await page.locator('[data-part="model-controls"] [data-kind="effort"][data-value="high"]').waitFor();
  assert.deepEqual(await client.call('agent_settings_read'), { model: 'local-fake', effort: 'high' });
  await assert.rejects(client.call('agent_settings_write', { effort: 'unsupported' }), /does not support/);
  assert.deepEqual(await client.call('caffeine_read'), { enabled: false });
  await client.call('caffeine_set', { enabled: true });
  assert.equal((await client.call('desktop_state')).caffeine, true);
  await client.call('caffeine_set', { enabled: false });
  const filePaths = await client.call('file_list');
  const tabPaths = filePaths.slice(0, 2);
  assert.equal(tabPaths.length, 2);
  for (const path of tabPaths) await client.call('file_open', { path, mode: 'edit' });
  const tabs = await client.call('editor_tabs');
  for (const path of tabPaths) assert.ok(tabs.tabs.some(tab => tab.path === path));
  await client.call('editor_tab_select', { path: tabPaths[0] });
  assert.equal((await client.call('editor_tabs')).active, tabPaths[0]);
  await client.call('editor_tab_close', { others: true });
  assert.equal((await client.call('editor_tabs')).tabs.length, 1);
  await client.call('file_quick_open', { query: tabPaths[0].split('/').at(-1) });
  await page.getByRole('dialog', { name: 'Quick open file' }).waitFor();
  await page.keyboard.press('Escape');
  await client.call('conversation_rename', { id: original.context.conversationId, title: 'MCP workflow verification' });
  const picker = page.locator('[data-part="conversation-picker"]');
  await picker.getByRole('button', { name: 'Rename conversation', exact: true }).click();
  await picker.getByRole('textbox', { name: 'Rename conversation', exact: true }).fill('UI workflow verification');
  await picker.locator('button[type="submit"]').click();
  await picker.getByText('UI workflow verification', { exact: true }).waitFor();
  const screen = await client.call('desktop_capture');
  assert.ok(screen.path.endsWith('.png'));
  assert.equal(screen.dataUrl, undefined);
  assert.ok((await readFile(screen.path)).subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
  assert.equal((await client.call('conversation_search', { query: 'workflow verification' })).length, 1);
  const exported = await client.call('conversation_export');
  assert.ok(exported.path.endsWith('.md'));
  assert.match(await readFile(exported.path, 'utf8'), /UI workflow verification/);
  const bridge = await client.call('bridge_configure', { provider: 'slack', name: 'Local bridge fixture', credentialEnv: 'AGENT_GIT_TEST_MISSING_TOKEN', channelId: 'C123456789', workspacePath: originalPath, conversationId: original.context.conversationId });
  assert.equal(bridge.configured, false);
  assert.deepEqual(await client.call('bridge_messages', { id: bridge.id }), []);
  await assert.rejects(client.call('bridge_test', { id: bridge.id }), /environment|credential|configured|token/i);
  await client.call('bridge_remove', { id: bridge.id });
  assert.deepEqual(await client.call('bridge_list'), []);
  await client.call('view_show', { panel: 'bridges' });
  await page.locator('[data-part="bridge-panel"]').waitFor();
  await page.keyboard.press('Escape');

  const longRequest = 'Hold this local test turn until the test releases it. '.repeat(400);
  await page.locator('input[type="file"]').setInputFiles({ name: 'test.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF3sAAAAASUVORK5CYII=', 'base64') });
  await page.locator('.composer-attachment').waitFor();
  await page.getByRole('textbox', { name: 'Task for the agent' }).fill(longRequest);
  await page.getByRole('button', { name: 'Send task', exact: true }).click();
  const firstRunning = await waitRunning(1);
  assert.equal(firstRunning.repository.path, originalPath);
  const boundId = firstRunning.repository.conversationId;
  const firstActive = JSON.parse(await readFile(join(control, 'active.json'), 'utf8'));
  const turnRequest = (await readFile(join(control, 'protocol.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).find(packet => packet.method === 'turn/start');
  assert.equal(turnRequest.params.effort, 'high');
  assert.match(turnRequest.params.input[0].text, /Conversation ID:/);
  assert.match(turnRequest.params.input[0].text, /\.png/);
  assert.ok(turnRequest.params.input[0].text.length < 4000);
  const attached = (await client.call('conversation_read')).messages.filter(message => message.role === 'user');
  const longFile = turnRequest.params.input[0].text.match(/"path":"([^"]+message-[^"]+\.txt)"/)[1];
  assert.ok((await readFile(longFile, 'utf8')) === longRequest.trim());
  assert.equal(firstActive.cwd, originalPath);
  const branch = await deferred('branch_create', { name: 'feature/mcp-queued', base: 'main', carry: false, workspacePath: originalPath });
  const staleConversation = await deferred('conversation_new', { workspacePath: originalPath });
  for (const scope of ['conversation', 'repo', 'global']) {
    await client.call('memory_write', { scope, key: 'during-turn', content: `Written during turn: ${scope}` });
    assert.equal((await client.call('memory_read', { scope, key: 'during-turn' })).content, `Written during turn: ${scope}`);
  }
  const renamed = await client.call('step_summary_set', { stepId: originalStep.id, summary: firstTitle, workspacePath: originalPath });
  assert.equal(renamed.steps.find(step => step.id === originalStep.id).title, firstTitle);
  await page.getByText(firstTitle, { exact: true }).waitFor();
  await client.call('diff_comment_set', { stepId: originalStep.id, path: originalStep.files[0].path, comment: 'Changed through MCP during an active turn.' });
  const held = await client.call('desktop_state');
  assert.equal(held.agent.phase, 'running');
  assert.equal(held.repository.path, originalPath);
  assert.equal((await client.call('operation_list')).filter(operation => operation.status === 'queued').length, 2);
  await page.getByRole('textbox', { name: 'Task for the agent' }).fill('Editable pending guidance');
  await page.getByRole('button', { name: 'Send after this turn' }).click();
  const queued = await until(() => client.call('desktop_state'), state => state.agent.queue.length === 1, 'pending user message');
  await client.call('agent_queue_edit', { id: queued.agent.queue[0].id, prompt: 'Edited pending guidance' });
  assert.equal((await client.call('desktop_state')).agent.queue[0].request.prompt, 'Edited pending guidance');
  // Queue parity with the composer: code snippets, reordering, background state, and whole-message edits.
  await client.call('agent_send', { prompt: 'Second pending guidance', snippets: [{ path: 'queue-agent.txt', side: 'file', startLine: 1, endLine: 1, text: 'Pending snippet', question: 'Keep this?' }] });
  const twoQueued = await until(() => client.call('desktop_state'), state => state.agent.queue.length === 2, 'second pending message');
  const [editedId, secondId] = twoQueued.agent.queue.map(item => item.id);
  assert.deepEqual(twoQueued.agent.queue[1].request.snippets.map(({ text, question, startColumn, endColumn }) => ({ text, question, startColumn, endColumn })), [{ text: 'Pending snippet', question: 'Keep this?', startColumn: 1, endColumn: 16 }]);
  await client.call('agent_queue_move', { id: secondId, beforeId: editedId });
  assert.deepEqual((await client.call('desktop_state')).agent.queue.map(item => item.id), [secondId, editedId]);
  assert.equal((await client.call('conversation_runtimes')).find(item => item.workspacePath === originalPath).state.phase, 'running');
  await assert.rejects(client.call('agent_queue_edit', { id: editedId, prompt: 'Replaced pending guidance', snippets: [] }), /no longer available/);
  await client.call('agent_queue_hold', { id: editedId, editing: true });
  await client.call('agent_queue_edit', { id: editedId, prompt: 'Replaced pending guidance', snippets: [{ path: 'queue-agent.txt', side: 'file', startLine: 1, endLine: 1, text: 'Replacement snippet' }] });
  const replaced = (await client.call('desktop_state')).agent.queue.find(item => item.id === editedId);
  assert.equal(replaced.request.prompt, 'Replaced pending guidance'); assert.equal(replaced.request.snippets[0].text, 'Replacement snippet'); assert.ok(!replaced.editing, 'saving releases the hold');
  await client.call('agent_queue_remove', { id: secondId });
  await client.call('agent_queue_remove', { id: editedId });
  await finishTurn(1);
  const firstResults = await waitOperations([branch.id, staleConversation.id]);
  assert.equal(firstResults.find(operation => operation.id === branch.id).status, 'completed');
  assert.equal(firstResults.find(operation => operation.id === staleConversation.id).status, 'failed');
  assert.match(firstResults.find(operation => operation.id === staleConversation.id).error, /workspace|conversation|changed/i);
  const afterBranch = await client.call('desktop_state');
  assert.equal(afterBranch.agent.phase, 'idle');
  assert.equal(afterBranch.repository.logicalBranch, 'feature/mcp-queued');
  assert.notEqual(afterBranch.repository.path, originalPath);
  await assert.rejects(readFile(join(afterBranch.repository.path, 'queue-agent.txt')), { code: 'ENOENT' });
  assert.equal(await client.call('memory_read', { scope: 'conversation', key: 'during-turn' }), null);
  assert.equal((await client.call('memory_read', { scope: 'repo', key: 'during-turn' })).content, 'Written during turn: repo');
  await client.call('conversation_select', { id: boundId });
  assert.equal(await client.call('file_read', { path: 'queue-agent.txt' }), 'Completed local turn 1.\n');
  assert.equal((await client.call('memory_read', { scope: 'conversation', key: 'during-turn' })).content, 'Written during turn: conversation');
  assert.equal((await client.call('step_list')).find(step => step.id === originalStep.id).title, firstTitle);
  await client.call('branch_switch', { name: 'feature/mcp-queued', mode: 'hide' });

  await assert.rejects(client.call('agent_send', { prompt: 'Reject an attachment belonging to a different conversation.', attachmentIds: [screen.id] }), /unavailable in this conversation/);
  const mcpAttachment = await client.call('conversation_attach', { path: screen.path });
  assert.equal(mcpAttachment.dataUrl, undefined);
  await client.call('agent_send', { prompt: 'Hold a second local turn for queued conversation creation.', attachmentIds: [mcpAttachment.id] });
  const secondRunning = await waitRunning(2), secondPath = secondRunning.repository.path;
  const secondTurnRequest = (await readFile(join(control, 'protocol.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(packet => packet.method === 'turn/start')[1];
  assert.ok(secondTurnRequest.params.input[0].text.includes(mcpAttachment.path));
  const conversation = await deferred('conversation_new', { workspacePath: secondPath });
  const staleBranch = await deferred('branch_create', { name: 'feature/must-not-exist', workspacePath: secondPath });
  const cancelled = await deferred('branch_create', { name: 'feature/cancelled', workspacePath: secondPath });
  assert.equal((await client.call('operation_cancel', { id: cancelled.id })).status, 'cancelled');
  await finishTurn(2);
  const secondResults = await waitOperations([conversation.id, staleBranch.id, cancelled.id]);
  assert.equal(secondResults.find(operation => operation.id === conversation.id).status, 'completed');
  assert.equal(secondResults.find(operation => operation.id === staleBranch.id).status, 'failed');
  assert.equal(secondResults.find(operation => operation.id === cancelled.id).status, 'cancelled');
  const afterConversation = await client.call('desktop_state');
  assert.equal(afterConversation.agent.phase, 'idle');
  assert.notEqual(afterConversation.repository.path, secondPath);
  assert.equal(afterConversation.repository.logicalBranch, 'feature/mcp-queued');
  const branches = await client.call('branch_list');
  assert.equal(branches.some(branch => ['feature/must-not-exist', 'feature/cancelled'].includes(branch.name)), false);

  await client.call('agent_send', { prompt: 'Hold a third local turn to verify resuming desktop work after a queued message is removed.' });
  const thirdRunning = await waitRunning(3);
  await client.call('agent_send', { prompt: 'Leave this user message queued after cancellation.' });
  const afterMessageRemoved = await deferred('conversation_new', { workspacePath: thirdRunning.repository.path });
  await client.call('agent_stop');
  const stopped = await until(() => client.call('desktop_state'), state => state.agent.phase === 'idle' && state.agent.queue.length === 1, 'interrupted turn to retain its user message');
  assert.equal((await client.call('operation_list')).find(operation => operation.id === afterMessageRemoved.id).status, 'queued');
  await client.call('agent_queue_remove', { id: stopped.agent.queue[0].id });
  const resumed = await waitOperations([afterMessageRemoved.id]);
  assert.equal(resumed.find(operation => operation.id === afterMessageRemoved.id).status, 'completed');

  const protocol = (await readFile(join(control, 'protocol.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const starts = protocol.filter(packet => packet.method === 'thread/start');
  assert.equal(starts.length, 3);
  assert.equal(protocol.filter(packet => packet.method === 'turn/start').length, 3);
  for (const start of starts) {
    assert.ok(start.params.config['mcp_servers.agent_git']);
    assert.equal(start.params.config['mcp_servers.agent_git'].env.AGENT_GIT_WORKSPACE, start.params.cwd);
    assert.match(start.params.developerInstructions, /agent_git/);
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, realDesktopAndStdio: true, modelCalls: 0, deferredWhileRunning: true, liveMemoryAndSummary: true, branchAppliedAfterFinish: true, conversationAppliedAfterFinish: true, staleOperationsRejected: true, cancelledOperationSkipped: true, pendingMessageRemovalResumesOperations: true, harnessRegistration: true }));
} catch (error) {
  console.error(error);
  throw error;
} finally {
  if (client) await client.call('agent_stop').catch(() => {});
  if (client) await until(() => client.call('desktop_state'), state => state.agent.phase === 'idle', 'cleanup cancellation', 5000).catch(() => {});
  client?.close();
  if (application) {
    const forceClose = setTimeout(() => application.process().kill('SIGKILL'), 5000);
    try { await application.close(); } finally { clearTimeout(forceClose); }
  }
  await rm(temporary, { recursive: true, force: true });
}

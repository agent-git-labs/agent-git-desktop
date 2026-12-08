import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright-core';

// Run the actual desktop, renderer, and scoped MCP transport with local model fixtures.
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
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}`)); }, 60_000);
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

const temporary = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-background-')));
const userData = join(temporary, 'user-data'), binaries = join(temporary, 'bin'), control = join(temporary, 'control');
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
let application, client, page;
try {
  await Promise.all([mkdir(userData), mkdir(binaries), mkdir(control)]);
  await writeFile(join(userData, 'preferences.json'), JSON.stringify({ language: 'en' }));
  const fake = join(control, 'fake-codex.cjs');
  await writeFile(fake, `const { spawn } = require('node:child_process');\nconst { createInterface } = require('node:readline');\n${connect.toString()}\n${fakeCodexMain.toString()}\nfakeCodexMain();\n`);
  await writeFile(join(binaries, 'codex'), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fake)} "$@"\n`); await chmod(join(binaries, 'codex'), 0o700);
  await writeFile(join(binaries, 'gh'), '#!/bin/sh\nexit 1\n'); await chmod(join(binaries, 'gh'), 0o700);
  const executablePath = process.env.AGENT_GIT_EXECUTABLE, snapshot = join(temporary, 'application');
  if (!executablePath) {
    await mkdir(snapshot); await cp('dist', join(snapshot, 'dist'), { recursive: true });
    await writeFile(join(snapshot, 'package.json'), JSON.stringify({ name: 'agent-git-background-smoke', version: '1.0.0', main: 'dist/main/index.cjs' }));
  }
  application = await electron.launch({ executablePath, args: [...(executablePath ? [] : [snapshot]), `--user-data-dir=${userData}`], env: { ...process.env, PATH: `${binaries}:${process.env.PATH ?? ''}`, AGENT_GIT_BACKGROUND_CONTROL: control, AGENT_GIT_DATA_DIRECTORY: join(userData, 'agent-git') }, timeout: 30_000 });
  page = await application.firstWindow(); const errors = [];
  page.on('pageerror', error => errors.push(error.message)); page.setDefaultTimeout(20_000);
  await page.locator('[data-part="welcome-demo"]').click();
  await page.locator('[data-part="step-card"]').first().waitFor({ timeout: 60_000 });
  await until(() => page.getByRole('button', { name: 'New conversation', exact: true }).isEnabled(), value => value, 'sample workspace initialization', 60_000);
  await page.evaluate(() => { window.backgroundSmokeEvents = []; window.desktop.onAgentEvent(event => window.backgroundSmokeEvents.push(event)); });
  const config = JSON.parse(await readFile(join(userData, 'mcp', 'client.json'), 'utf8')).mcpServers.agent_git;
  client = connect(config); await client.initialize();
  const original = await client.call('desktop_state'), pathA = original.repository.path, idA = original.context.conversationId;
  assert.ok(pathA.startsWith(`${temporary}/`), 'Only the temporary sample workspace may be modified.');
  await page.evaluate(id => window.desktop.renameConversation(id, 'Background smoke A'), idA);
  const picker = page.locator('[data-part="conversation-picker"]');
  const runtimes = () => page.evaluate(() => window.desktop.conversationRuntimes());
  const waitRuntime = (path, predicate, label) => until(async () => (await runtimes()).find(runtime => runtime.workspacePath === path), value => value && predicate(value), label);
  const protocol = async () => (await readFile(join(control, 'protocol.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  let sequence = 0;
  const command = async value => {
    const destination = join(control, `command-${String(++sequence).padStart(3, '0')}.json`);
    await writeFile(`${destination}.tmp`, JSON.stringify(value)); await rename(`${destination}.tmp`, destination);
  };
  const result = id => until(async () => {
    try { return JSON.parse(await readFile(join(control, `result-${id}.json`), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }, value => value !== null, `background MCP result ${id}`);
  const select = async (title, path) => {
    await picker.getByRole('button', { name: 'Conversations', exact: true }).click();
    await picker.locator('.conversation-option').filter({ has: page.getByText(title, { exact: true }) }).click();
    await until(() => client.call('desktop_state'), state => state.repository.path === path, `selection of ${title}`);
  };
  const send = async prompt => {
    await page.getByRole('textbox', { name: 'Task for the agent' }).fill(prompt);
    await page.getByRole('button', { name: 'Send task', exact: true }).click();
  };

  await send('Run task A until the local fixture releases it.');
  await waitRuntime(pathA, runtime => runtime.state.phase === 'running' && runtime.state.canSteer, 'task A to run');
  const queuedPrompt = 'Queued guidance belongs only to task A.';
  await page.evaluate(prompt => window.desktop.queueAgent({ prompt, harness: 'codex' }), queuedPrompt);
  const queuedA = await waitRuntime(pathA, runtime => runtime.state.queue.length === 1, 'task A queued guidance');
  const queuedId = queuedA.state.queue[0].id;
  await page.locator('[data-part="pending-agent-message"]').getByText(queuedPrompt, { exact: true }).waitFor();
  await picker.getByRole('button', { name: 'New conversation', exact: true }).click();
  const second = await until(() => client.call('desktop_state'), state => state.repository.path !== pathA, 'new conversation while task A runs');
  const pathB = second.repository.path, idB = second.context.conversationId;
  assert.equal(second.agent.phase, 'idle'); assert.ok(pathB.startsWith(`${temporary}/`));
  assert.deepEqual(second.agent.queue, []);
  const backgroundA = await waitRuntime(pathA, runtime => runtime.state.phase === 'running', 'task A to remain running in the background');
  assert.equal(backgroundA.state.queue[0].id, queuedId); assert.equal(backgroundA.state.queue[0].request.prompt, queuedPrompt);
  assert.equal(await page.locator('[data-part="pending-agent-message"]').count(), 0);
  assert.equal((await page.evaluate(() => window.desktop.currentConversation())).messages.some(message => message.text.includes('Run task A')), false);
  await page.evaluate(id => window.desktop.renameConversation(id, 'Background smoke B'), idB);
  await send('Run task B independently of task A.');
  await waitRuntime(pathB, runtime => runtime.state.phase === 'running' && runtime.state.canSteer, 'task B to run concurrently');
  assert.equal((await runtimes()).filter(runtime => runtime.state.phase === 'running').length, 2);

  await command({ kind: 'tool', cwd: pathA, id: 'defer-a', tool: 'step_create', arguments: { title: 'Deferred task A Step' } });
  await command({ kind: 'tool', cwd: pathB, id: 'defer-b', tool: 'step_create', arguments: { title: 'Deferred task B Step' } });
  const deferredA = (await result('defer-a')).result, deferredB = (await result('defer-b')).result;
  assert.equal(deferredA.deferred, true); assert.equal(deferredB.deferred, true);
  await command({ kind: 'tool', cwd: pathA, id: 'operations-a', tool: 'operation_list', arguments: {} });
  assert.deepEqual((await result('operations-a')).result.map(operation => operation.id), [deferredA.operation.id]);
  await command({ kind: 'tool', cwd: pathA, id: 'cancel-foreign', tool: 'operation_cancel', arguments: { id: deferredB.operation.id } });
  assert.match((await result('cancel-foreign')).error, /Only queued/);
  assert.equal((await client.call('operation_list')).find(operation => operation.id === deferredB.operation.id).status, 'queued');
  await command({ kind: 'tool', cwd: pathA, id: 'cancel-own', tool: 'operation_cancel', arguments: { id: deferredA.operation.id } });
  assert.equal((await result('cancel-own')).result.status, 'cancelled');
  await command({ kind: 'tool', cwd: pathB, id: 'cancel-own-b', tool: 'operation_cancel', arguments: { id: deferredB.operation.id } });
  assert.equal((await result('cancel-own-b')).result.status, 'cancelled');

  await command({ kind: 'message', cwd: pathA, id: 'background-message-a', text: 'Only task A should receive this streamed message.' });
  await until(protocol, packets => packets.some(packet => packet.method === 'local/message' && packet.id === 'background-message-a'), 'background streamed message');
  const events = await until(() => page.evaluate(() => window.backgroundSmokeEvents), values => values.some(event => event.type === 'message' && event.message.id === 'background-message-a'), 'tagged background message event');
  assert.equal(events.find(event => event.type === 'message' && event.message.id === 'background-message-a').workspacePath, pathA);
  assert.equal(await page.locator('[data-part="chat"]').getByText('Only task A should receive this streamed message.', { exact: true }).count(), 0);

  // A background task's scoped MCP mutation lands in its own conversation, never the selected one.
  await command({ kind: 'tool', cwd: pathA, id: 'write-a', tool: 'memory_write', arguments: { scope: 'conversation', key: 'background-a', content: 'Written by task A through its scoped MCP.' } });
  const written = await result('write-a'); assert.equal(written.error, undefined);
  await command({ kind: 'tool', cwd: pathA, id: 'read-a', tool: 'memory_read', arguments: { scope: 'conversation', key: 'background-a' } });
  assert.equal((await result('read-a')).result.content, 'Written by task A through its scoped MCP.');
  assert.equal(await client.call('memory_read', { scope: 'conversation', key: 'background-a' }), null, 'the selected conversation does not see task A memory');
  assert.equal((await client.call('desktop_state')).repository.path, pathB);
  await command({ kind: 'tool', cwd: pathA, id: 'background-save', tool: 'editor_save', arguments: {} });
  assert.match((await result('background-save')).error, /Open this conversation/);

  await command({ kind: 'tool', cwd: pathA, id: 'question-a', tool: 'ask_user', arguments: { title: 'Task A decision', question: 'Which behavior should task A keep?', options: [{ label: 'Keep task A behavior' }] } });
  const waiting = await waitRuntime(pathA, runtime => runtime.approval?.kind === 'question', 'background task A question');
  assert.equal(waiting.approval.context.workspacePath, pathA); assert.equal(waiting.approval.context.conversationId, idA);
  const questionEvents = await page.evaluate(() => window.backgroundSmokeEvents);
  assert.ok(questionEvents.some(event => event.type === 'conversation-runtime' && event.runtime.workspacePath === pathA && event.runtime.approval?.id === waiting.approval.id));
  assert.equal(await page.locator('[data-part="approval-dialog"]').count(), 0, 'A background question must not replace the selected conversation.');
  assert.equal((await page.evaluate(() => window.desktop.agentApproval())), null);
  await picker.getByRole('button', { name: 'Conversations', exact: true }).click();
  const rowA = picker.locator('.conversation-option-row').filter({ has: page.getByText('Background smoke A', { exact: true }) });
  await rowA.locator('[data-part="conversation-runtime-status"][data-status="approval"]').waitFor();
  assert.equal(await rowA.getByRole('button', { name: 'Delete conversation', exact: true }).isDisabled(), true);
  await assert.rejects(page.evaluate(id => window.desktop.deleteConversation(id, true), idA), /busy|working|running|pending/i);
  await rowA.locator('.conversation-option').click();
  const approval = page.locator('[data-part="approval-dialog"]');
  await approval.getByRole('heading', { name: 'Task A decision', exact: true }).waitFor();
  await approval.getByRole('button', { name: 'Review later', exact: true }).click();
  await approval.waitFor({ state: 'hidden' });
  await select('Background smoke B', pathB);
  assert.equal((await page.evaluate(() => window.desktop.agentApproval())), null);
  await select('Background smoke A', pathA);
  await approval.getByRole('heading', { name: 'Task A decision', exact: true }).waitFor();
  await approval.getByRole('button', { name: 'Keep task A behavior', exact: true }).click();
  assert.deepEqual(await result('question-a'), { id: 'question-a', result: { answers: ['Keep task A behavior'] } });
  await approval.waitFor({ state: 'hidden' });
  await waitRuntime(pathA, runtime => runtime.approval === null, 'task A question resolution');

  const restoredQueue = await page.evaluate(() => window.desktop.agentState());
  assert.equal(restoredQueue.queue[0].id, queuedId); assert.equal(restoredQueue.queue[0].request.prompt, queuedPrompt);
  await page.locator('[data-part="pending-agent-message"]').getByText(queuedPrompt, { exact: true }).waitFor();
  await page.evaluate(id => window.desktop.removeQueuedAgent(id), queuedId);
  await waitRuntime(pathA, runtime => runtime.state.queue.length === 0, 'task A queued guidance removal');
  assert.deepEqual((await runtimes()).find(runtime => runtime.workspacePath === pathB).state.queue, []);

  await select('Background smoke B', pathB);
  await command({ kind: 'native-approval', cwd: pathA, id: 'native-a', command: 'printf task-a-approval', reason: 'Approve the command requested by task A.' });
  const nativeA = await waitRuntime(pathA, runtime => runtime.approval?.kind === 'approval' && runtime.approval.target?.kind === 'command', 'background native approval from task A');
  assert.equal(nativeA.approval.context.workspacePath, pathA);
  assert.equal(nativeA.approval.target.command, 'printf task-a-approval');
  assert.equal(await approval.count(), 0, 'A native approval from the background must not open over task B.');
  assert.equal(await page.evaluate(() => window.desktop.agentApproval()), null);
  await picker.getByRole('button', { name: 'Conversations', exact: true }).click();
  await rowA.locator('[data-part="conversation-runtime-status"][data-status="approval"]').waitFor();
  assert.equal(await rowA.locator('[data-part="conversation-runtime-status"]').getAttribute('aria-label'), 'Approval required');
  assert.equal(await rowA.locator('[data-part="conversation-runtime-status"] svg.lucide-circle-alert').count(), 1);
  await page.keyboard.press('Escape');

  await command({ kind: 'native-approval', cwd: pathB, id: 'native-b', command: 'printf task-b-approval', reason: 'Approve the separate command requested by task B.' });
  const nativeB = await waitRuntime(pathB, runtime => runtime.approval?.target?.kind === 'command', 'independent native approval from task B');
  assert.notEqual(nativeA.approval.id, nativeB.approval.id);
  await assert.rejects(page.evaluate(id => window.desktop.approveAgent(id, 'accept'), nativeA.approval.id), /no longer pending|expired/i);
  assert.equal((await page.evaluate(() => window.desktop.agentApproval())).id, nativeB.approval.id);
  await assert.rejects(readFile(join(control, 'result-native-b.json')), { code: 'ENOENT' });
  await approval.locator('pre').filter({ hasText: 'printf task-b-approval' }).waitFor();
  await approval.getByRole('button', { name: 'Review later', exact: true }).click();
  await approval.waitFor({ state: 'hidden' });
  await select('Background smoke A', pathA);
  await approval.locator('pre').filter({ hasText: 'printf task-a-approval' }).waitFor();
  await approval.getByRole('button', { name: 'Allow once', exact: true }).click();
  assert.deepEqual(await result('native-a'), { id: 'native-a', cwd: pathA, result: { decision: 'accept' } });
  await approval.waitFor({ state: 'hidden' });
  await waitRuntime(pathA, runtime => runtime.approval === null, 'task A native approval resolution');
  const stillWaitingB = await waitRuntime(pathB, runtime => runtime.approval?.id === nativeB.approval.id, 'task B approval to remain unanswered');
  assert.equal(stillWaitingB.approval.target.command, 'printf task-b-approval');
  await assert.rejects(readFile(join(control, 'result-native-b.json')), { code: 'ENOENT' });
  const approvalPackets = await protocol(), startA = approvalPackets.find(packet => packet.method === 'local/started' && packet.cwd === pathA);
  assert.deepEqual(approvalPackets.filter(packet => !packet.method && packet.id === 'native-a'), [{ pid: startA.pid, id: 'native-a', result: { decision: 'accept' } }]);

  await select('Background smoke B', pathB);
  await approval.locator('pre').filter({ hasText: 'printf task-b-approval' }).waitFor();
  await approval.getByRole('button', { name: 'Decline', exact: true }).click();
  assert.deepEqual(await result('native-b'), { id: 'native-b', cwd: pathB, result: { decision: 'decline' } });
  await approval.waitFor({ state: 'hidden' });
  await waitRuntime(pathB, runtime => runtime.approval === null, 'task B native approval resolution');

  await page.evaluate(() => window.desktop.cancelAgent());
  await waitRuntime(pathB, runtime => runtime.state.phase === 'idle', 'task B cancellation while task A runs');
  await waitRuntime(pathA, runtime => runtime.state.phase === 'running', 'task A to survive task B cancellation');
  await assert.rejects(page.evaluate(id => window.desktop.deleteConversation(id, true), idA), /busy|working|running|pending/i);
  await send('Resume task B while task A completes in the background.');
  await waitRuntime(pathB, runtime => runtime.state.phase === 'running', 'task B to resume independently');
  await command({ kind: 'finish', cwd: pathA, text: 'Task A completed in its original worktree.', file: { path: 'task-a-final.txt', content: 'Task A final checkpoint.\n' } });
  await waitRuntime(pathA, runtime => runtime.state.phase === 'idle', 'task A background checkpoint and history save');
  await waitRuntime(pathB, runtime => runtime.state.phase === 'running', 'task B to remain active after task A completes');
  const selectedB = await client.call('desktop_state');
  assert.equal(selectedB.repository.path, pathB);
  assert.equal((await page.evaluate(() => window.desktop.currentConversation())).messages.some(message => message.text.includes('Task A completed')), false);
  await select('Background smoke A', pathA);
  const completedA = await client.call('desktop_state'), historyA = await page.evaluate(() => window.desktop.currentConversation());
  assert.ok(historyA.messages.some(message => message.text === 'Task A completed in its original worktree.'));
  assert.ok(completedA.repository.steps.some(step => step.source === 'agent' && step.outcome === 'completed' && step.files.some(file => file.path === 'task-a-final.txt')));
  await assert.rejects(readFile(join(pathB, 'task-a-final.txt')), { code: 'ENOENT' });
  assert.equal(historyA.messages.some(message => message.text.includes('Run task B')), false);
  // Every turn's desktop context is one leading block; only a conversation's first turn reminds about stored secrets.
  const turnInputs = (await protocol()).filter(packet => packet.method === 'turn/start').map(packet => ({ thread: packet.params.threadId, text: packet.params.input[0].text }));
  assert.ok(turnInputs.length >= 3);
  for (const { text } of turnInputs) assert.ok(text.startsWith('<agent-git-remind>\nConversation ID: '), text.slice(0, 80));
  const byThread = Map.groupBy(turnInputs, input => input.thread);
  assert.ok([...byThread.values()].some(turns => turns.length > 1), 'a conversation ran a second turn');
  for (const turns of byThread.values()) turns.forEach((turn, index) => assert.equal(turn.text.includes('Settings → Secrets'), index === 0, `turn ${index + 1} of ${turn.thread}`));
  await select('Background smoke B', pathB);
  await page.evaluate(() => window.desktop.cancelAgent());
  await waitRuntime(pathB, runtime => runtime.state.phase === 'idle', 'task B cancellation');
  await waitRuntime(pathA, runtime => runtime.state.phase === 'idle' && runtime.approval === null, 'completed task A to remain unchanged');
  const packets = await protocol(), starts = packets.filter(packet => packet.method === 'local/started');
  assert.equal(starts.length, 3); assert.notEqual(starts[0].pid, starts[1].pid, 'Concurrent conversations need independent model runtimes.');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, realDesktopAndScopedMcp: true, liveModelCalls: 0, createdWhileRunning: true, independentConcurrentTurns: true, backgroundMessagesIsolated: true, backgroundMcpReadWrite: true, deferredOperationIsolation: true, backgroundQuestionsSurviveSwitching: true, backgroundNativeApprovalBadge: true, nativeApprovalRepliesStayScoped: true, queuedPromptsSurviveSwitching: true, questionBadgeAndDeletionGuard: true, perConversationCheckpointAndHistory: true, independentCancellation: true }));
} catch (error) {
  if (page && !page.isClosed()) {
    console.error(JSON.stringify({ body: (await page.locator('body').innerText().catch(() => '')).slice(-8000), events: await page.evaluate(() => window.backgroundSmokeEvents?.slice(-12)).catch(() => []) }));
    await mkdir('artifacts', { recursive: true });
    await page.screenshot({ path: 'artifacts/background-conversations-failure.png' }).catch(() => {});
  }
  throw error;
} finally {
  if (page && !page.isClosed()) {
    await page.evaluate(async () => {
      for (const runtime of await window.desktop.conversationRuntimes().catch(() => [])) {
        if (runtime.state.phase === 'idle') continue;
        await window.desktop.selectConversation(runtime.conversationId).catch(() => {});
        await window.desktop.cancelAgent().catch(() => {});
      }
    }).catch(() => {});
    await until(() => page.evaluate(() => window.desktop.conversationRuntimes()), values => values.every(runtime => runtime.state.phase === 'idle'), 'cleanup cancellation', 5000).catch(() => {});
  }
  client?.close();
  if (application) {
    const forceClose = setTimeout(() => application.process().kill('SIGKILL'), 5000);
    try { await application.close(); } finally { clearTimeout(forceClose); }
  }
  await rm(temporary, { recursive: true, force: true });
}

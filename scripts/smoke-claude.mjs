import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright-core';

// Run the real desktop and MCP transport, replacing only the model subprocess.
function fakeClaudeMain() {
  const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline');
  if (process.argv.includes('--version')) { process.stdout.write('2.1.321 (Claude Code local smoke)\n'); return; }
  if (process.argv.includes('status')) { process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'local-smoke' })); return; }
  const root = process.env.AGENT_GIT_CLAUDE_CONTROL;
  const send = value => process.stdout.write(JSON.stringify(value) + '\n');
  const record = value => fs.appendFileSync(path.join(root, 'protocol.jsonl'), JSON.stringify(value) + '\n');
  const args = process.argv.slice(2);
  const value = name => args[args.indexOf(name) + 1];
  const session = args.includes('--resume') ? value('--resume') : args.includes('--session-id') ? value('--session-id') : require('node:crypto').randomUUID();
  const input = readline.createInterface({ input: process.stdin });
  let active;
  const finish = interrupted => {
    if (!active) return;
    const current = active; active = undefined;
    if (!interrupted) fs.writeFileSync(path.join(process.cwd(), 'claude-work.txt'), `Claude local turn ${current.ordinal}.\n`);
    send({ type: 'result', subtype: 'success', is_error: false, result: interrupted ? '' : `Claude local turn ${current.ordinal} complete.`, session_id: session, uuid: require('node:crypto').randomUUID(), user_message_uuid: current.uuid, num_turns: 1 });
  };
  const timer = setInterval(() => { if (active && fs.existsSync(path.join(root, `finish-${active.ordinal}`))) finish(false); }, 20);
  input.on('line', line => {
    const packet = JSON.parse(line); record(packet);
    if (packet.type === 'control_request') {
      const subtype = packet.request?.subtype;
      send({ type: 'control_response', response: { subtype: 'success', request_id: packet.request_id, response: subtype === 'initialize' ? { models: [{ value: 'claude-local', displayName: 'Claude local', description: 'Local fixture', supportedEffortLevels: ['low', 'medium', 'high'] }], commands: [] } : {} } });
      if (subtype === 'interrupt') finish(true);
    }
    if (packet.type === 'control_response') record({ type: 'local-approval', response: packet.response });
    if (packet.type === 'user') {
      send({ ...packet, session_id: session });
      if (active) { record({ type: 'local-steer', text: packet.message?.content }); return; }
      const ordinal = Number(fs.existsSync(path.join(root, 'ordinal')) ? fs.readFileSync(path.join(root, 'ordinal'), 'utf8') : 0) + 1;
      fs.writeFileSync(path.join(root, 'ordinal'), String(ordinal));
      active = { ordinal, uuid: packet.uuid };
      record({ type: 'local-start', ordinal, cwd: process.cwd(), session, args });
      send({ type: 'system', subtype: 'init', session_id: session, cwd: process.cwd(), model: 'claude-local', tools: ['Read', 'Edit'], mcp_servers: [{ name: 'agent_git', status: 'connected' }] });
      send({ type: 'stream_event', session_id: session, event: { type: 'message_start', message: { id: `claude-message-${ordinal}`, role: 'assistant', content: [] } } });
      send({ type: 'stream_event', session_id: session, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Working through Claude Code.' } } });
      send({ type: 'assistant', session_id: session, uuid: `assistant-${ordinal}`, message: { id: `claude-message-${ordinal}`, role: 'assistant', content: [{ type: 'text', text: 'Working through Claude Code.' }] } });
      if (ordinal === 1) send({ type: 'control_request', request_id: 'smoke-questions', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Which behavior should remain?', options: [{ label: 'Keep the API' }] }, { question: 'Which validation should run?', options: [{ label: 'Run focused tests' }] }] } } });
    }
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
    try { result = await work(); } catch (error) { if (!/agent is working|wait for this turn/i.test(error.message)) throw error; }
    if (result && predicate(result)) return result;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(result)}`);
}

const temporary = await mkdtemp(join(tmpdir(), 'agent-git-claude-smoke-'));
const userData = join(temporary, 'user-data'), binaries = join(temporary, 'bin'), control = join(temporary, 'control');
let application, client;
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
try {
  await Promise.all([mkdir(userData), mkdir(binaries), mkdir(control)]);
  await writeFile(join(userData, 'preferences.json'), JSON.stringify({ language: 'en' }));
  const fake = join(control, 'fake-claude.cjs');
  await writeFile(fake, `${fakeClaudeMain.toString()}\nfakeClaudeMain();\n`);
  await writeFile(join(binaries, 'claude'), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fake)} "$@"\n`);
  await chmod(join(binaries, 'claude'), 0o700);
  for (const command of ['gh', 'codex']) { await writeFile(join(binaries, command), '#!/bin/sh\nexit 1\n'); await chmod(join(binaries, command), 0o700); }
  const executablePath = process.env.AGENT_GIT_EXECUTABLE, snapshot = join(temporary, 'application');
  if (!executablePath) {
    await mkdir(snapshot); await cp('dist', join(snapshot, 'dist'), { recursive: true });
    await writeFile(join(snapshot, 'package.json'), JSON.stringify({ name: 'agent-git-claude-smoke', version: '1.0.0', main: 'dist/main/index.cjs' }));
  }
  application = await electron.launch({ executablePath, args: [...(executablePath ? [] : [snapshot]), `--user-data-dir=${userData}`], env: { ...process.env, PATH: `${binaries}:${process.env.PATH ?? ''}`, AGENT_GIT_CLAUDE_CONTROL: control }, timeout: 30000 });
  const page = await application.firstWindow(), errors = [];
  page.on('pageerror', error => errors.push(error.message)); page.setDefaultTimeout(15000);
  await page.locator('[data-part="welcome-demo"]').click();
  await page.locator('[data-part="step-card"]').first().waitFor().catch(async error => { console.error(await page.locator('body').innerText()); throw error; });
  const config = JSON.parse(await readFile(join(userData, 'mcp', 'client.json'), 'utf8')).mcpServers.agent_git;
  client = connect(config); await client.initialize();
  await page.getByRole('combobox', { name: 'Select agent harness' }).selectOption('claude');
  await until(() => client.call('desktop_state'), state => state.harness === 'claude', 'Claude selection');
  const models = await client.call('agent_models'); assert.equal(models[0].model, 'claude-local');
  await client.call('agent_settings_write', { model: 'claude-local', effort: 'high' });
  const original = await client.call('desktop_state');
  await client.call('agent_send', { prompt: 'Update the local fixture using Claude.' });
  await until(() => client.call('desktop_state'), state => state.agent.phase === 'running', 'Claude turn');
  assert.equal(await page.getByRole('combobox', { name: 'Select agent harness' }).count(), 0);
  const firstQuestion = await until(() => client.call('agent_approval_read'), question => question?.kind === 'question', 'first Claude question');
  await client.call('agent_approval_answer', { id: firstQuestion.id, answer: 'Keep the API' });
  const secondQuestion = await client.call('agent_approval_read');
  assert.notEqual(secondQuestion.id, firstQuestion.id);
  await client.call('agent_approval_answer', { id: secondQuestion.id, answer: 'Run focused tests' });
  assert.equal(await client.call('agent_approval_read'), null);
  await client.call('agent_steer', { prompt: 'Keep the change small.' });
  await writeFile(join(control, 'finish-1'), 'finish');
  const first = await until(() => client.call('desktop_state'), state => state.agent.phase === 'idle', 'Claude Step');
  const step = first.repository.steps.find(item => item.actor === 'claude'); assert.ok(step);
  const saved = await client.call('conversation_read');
  assert.equal(saved.thread.harness, 'claude'); assert.ok(saved.messages.some(message => message.role === 'assistant' && message.text.includes('Claude')));
  await assert.rejects(client.call('agent_harness_set', { harness: 'codex' }), /started|new conversation/i);
  await client.call('conversation_new');
  await client.call('agent_harness_set', { harness: 'codex' });
  await client.call('conversation_select', { id: original.context.conversationId });
  assert.equal((await client.call('desktop_state')).harness, 'claude');
  await client.call('agent_send', { prompt: 'Continue the same Claude conversation.' });
  await until(() => client.call('desktop_state'), state => state.agent.phase === 'running', 'Claude resume');
  await writeFile(join(control, 'finish-2'), 'finish');
  await until(() => client.call('desktop_state'), state => state.agent.phase === 'idle', 'resumed turn');
  await client.call('conversation_fork', { stepId: step.id });
  const fork = await client.call('desktop_state'); assert.equal(fork.harness, 'claude'); assert.notEqual(fork.context.conversationId, original.context.conversationId);
  await client.call('agent_send', { prompt: 'Continue from the selected Step.' });
  await until(() => client.call('desktop_state'), state => state.agent.phase === 'running', 'Claude fork');
  await client.call('agent_stop');
  await until(() => client.call('desktop_state'), state => state.agent.phase === 'idle', 'Claude cancellation');
  const packets = (await readFile(join(control, 'protocol.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const starts = packets.filter(packet => packet.type === 'local-start');
  assert.equal(starts.length, 3); assert.equal(starts[0].session, starts[1].session); assert.notEqual(starts[0].session, starts[2].session);
  assert.ok(starts[0].args.includes('--mcp-config')); assert.ok(starts[0].args.includes('--effort')); assert.ok(starts[0].args.includes('high'));
  assert.ok(packets.some(packet => packet.type === 'local-steer'));
  const prompts = packets.filter(packet => packet.type === 'user').map(packet => JSON.stringify(packet.message));
  assert.ok(prompts.some(text => text.includes('fork-history')));
  assert.deepEqual(errors, []);
  await mkdir('artifacts', { recursive: true }); await page.screenshot({ path: 'artifacts/claude-desktop.png' });
  console.log(JSON.stringify({ ok: true, realDesktop: true, modelCalls: 0, harnessSelection: true, claudeSteps: true, mcp: true, modelEffort: true, steer: true, resume: true, fork: true, cancellation: true }));
} finally {
  if (client) await client.call('agent_stop').catch(() => {});
  if (client) await until(() => client.call('desktop_state'), state => state.agent.phase === 'idle', 'cleanup', 5000).catch(() => {});
  client?.close();
  if (application) { const timer = setTimeout(() => application.process().kill('SIGKILL'), 5000); try { await application.close(); } finally { clearTimeout(timer); } }
  await rm(temporary, { recursive: true, force: true });
}

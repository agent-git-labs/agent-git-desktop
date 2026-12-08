import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright-core';

// Replace the model only. Accepted calls use the desktop's real stdio MCP bridge.
function fakeCodexMain() {
  const fs = require('node:fs'), path = require('node:path');
  if (process.argv.includes('--version')) { process.stdout.write('codex-cli approval-smoke\n'); return; }
  if (process.argv[2] === 'login') { process.stdout.write('Authenticated for local smoke test.\n'); return; }
  if (process.argv[2] !== 'app-server') process.exit(2);
  const directory = process.env.AGENT_GIT_APPROVAL_CONTROL;
  const threads = new Map(), configurations = new Map(), requests = new Map(), consumed = new Set(), clients = new Set();
  const record = value => fs.appendFileSync(path.join(directory, 'protocol.jsonl'), `${JSON.stringify(value)}\n`);
  const send = value => process.stdout.write(`${JSON.stringify(value)}\n`);
  const reply = (packet, result) => send({ id: packet.id, result });
  let sequence = 0, turnSequence = 0, active;
  const finish = status => {
    if (!active) return;
    const { thread, turn } = active; active = undefined;
    thread.status = { type: 'idle' }; turn.status = status;
    turn.items.push({ id: `message-${turn.id}`, type: 'agentMessage', text: 'The local approval test turn has ended.' });
    send({ method: 'item/completed', params: { threadId: thread.id, turnId: turn.id, item: turn.items.at(-1) } });
    send({ method: 'turn/completed', params: { threadId: thread.id, turn: { id: turn.id, status, error: null } } });
    record({ method: 'local/finished', turnId: turn.id, status });
  };
  const execute = async (id, request) => {
    const client = connect(configurations.get(request.threadId)); clients.add(client);
    let output;
    try {
      await client.initialize();
      const result = await client.call(request._meta.tool_name, request._meta.tool_params);
      output = { id, result }; record({ method: 'local/tool', ...output });
    } catch (error) {
      output = { id, error: error.message }; record({ method: 'local/tool', ...output });
    } finally { client.close(); clients.delete(client); }
    fs.writeFileSync(path.join(directory, `tool-${id}.json`), JSON.stringify(output));
  };
  const timer = setInterval(() => {
    for (const name of fs.readdirSync(directory).filter(name => /^command-\d+\.json$/.test(name)).sort()) {
      if (consumed.has(name)) continue;
      const command = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
      if (!active) continue;
      consumed.add(name);
      if (command.kind === 'finish') { finish('completed'); continue; }
      if (command.kind === 'ask') {
        void execute(command.id, { threadId: active.thread.id, _meta: { tool_name: 'ask_user', tool_params: { question: command.question, title: 'Resolve a decision', options: [{ label: 'Keep both', description: 'Preserve local and remote behavior.' }, { label: 'Use remote', description: 'Choose the fetched version.' }], ...(command.multiSelect ? { multiSelect: true } : {}) } } });
        continue;
      }
      if (command.kind === 'resolve') {
        send({ method: 'serverRequest/resolved', params: { threadId: command.threadId ?? active.thread.id, requestId: command.id } });
        record({ method: 'local/resolved', id: command.id, threadId: command.threadId ?? active.thread.id });
        continue;
      }
      const params = {
        threadId: active.thread.id, turnId: active.turn.id, serverName: 'agent_git', environmentId: null,
        mode: 'form', message: command.tool ? `Allow ${command.tool}?` : `Allow branch_create to create ${command.branch}?`,
        requestedSchema: { type: 'object', properties: {}, required: [] },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: command.tool ?? 'branch_create', tool_params: command.arguments ?? { name: command.branch, workspacePath: active.thread.cwd } },
      };
      requests.set(command.id, params);
      send({ id: command.id, method: 'mcpServer/elicitation/request', params });
      record({ method: 'local/request', id: command.id, params });
    }
  }, 20);
  const input = createInterface({ input: process.stdin });
  input.on('line', line => {
    const packet = JSON.parse(line), params = packet.params ?? {}; record(packet);
    if (packet.id === undefined) return;
    if (!packet.method) {
      const request = requests.get(packet.id);
      if (request && packet.result?.action === 'accept') void execute(packet.id, request);
      requests.delete(packet.id); return;
    }
    if (packet.method === 'initialize') return reply(packet, {});
    if (packet.method === 'model/list') return reply(packet, { data: ['local-fake', 'smart-review', 'guardrail-review'].map(model => ({ id: model, model, displayName: model, isDefault: model === 'local-fake', defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['medium', 'high'].map(reasoningEffort => ({ reasoningEffort, description: 'Local only' })) })), nextCursor: null });
    if (packet.method === 'thread/list') return reply(packet, { data: [...threads.values()].filter(thread => thread.cwd === params.cwd), nextCursor: null });
    if (packet.method === 'thread/start') {
      const thread = { id: `local-thread-${++sequence}`, cwd: params.cwd, name: `Local test ${sequence}`, preview: '', originator: 'agent_git_desktop', source: 'appServer', ephemeral: !!params.ephemeral, createdAt: 1796342400, updatedAt: 1796342400, status: { type: 'idle' }, turns: [] };
      threads.set(thread.id, thread); configurations.set(thread.id, params.config?.['mcp_servers.agent_git']);
      return reply(packet, { thread });
    }
    if (packet.method === 'thread/read' || packet.method === 'thread/resume') {
      const thread = threads.get(params.threadId);
      if (!thread) return send({ id: packet.id, error: { code: -32000, message: 'Unknown local thread.' } });
      return reply(packet, { thread });
    }
    if (packet.method === 'turn/start') {
      const thread = threads.get(params.threadId), ordinal = ++turnSequence;
      const turn = { id: `local-turn-${ordinal}`, ordinal, status: 'inProgress', items: [{ id: `user-${ordinal}`, type: 'userMessage', content: params.input }] };
      thread.turns.push(turn); thread.status = { type: 'active' }; active = { thread, turn };
      if (thread.ephemeral) {
        record({ method: 'local/smart-review', params });
        const advisor = params.input[0].text.includes('desktop approval-rule advisor');
        const failureSentinel = path.join(directory, 'fail-next-advisor');
        if (advisor && fs.existsSync(failureSentinel)) {
          fs.unlinkSync(failureSentinel);
          active = undefined;
          return send({ id: packet.id, error: { code: -32000, message: 'Suggestion fixture rejection.' } });
        }
        reply(packet, { turn: { id: turn.id } });
        if (advisor) {
          const schema = params.outputSchema;
          if (!schema || schema.type !== 'object' || schema.additionalProperties !== false || !Array.isArray(schema.required) || Object.keys(schema.properties ?? {}).some(key => !schema.required.includes(key))) throw new Error('The approval advisor output schema is not strict.');
        }
        const text = JSON.stringify(advisor ? { category: 'Version control', risk: 'medium', decision: 'deny', match: 'exact', prefix: null, scope: 'conversation', reason: 'Keep this operation scoped to the exact request.' } : { decision: 'allow', reason: 'The user requested this read-only file listing.', confidence: 0.97 });
        send({ method: 'item/completed', params: { threadId: thread.id, turnId: turn.id, item: { id: 'smart-answer', type: 'agentMessage', text } } });
        send({ method: 'turn/completed', params: { threadId: thread.id, turn: { id: turn.id, status: 'completed' } } });
        active = undefined; return;
      }
      return reply(packet, { turn: { id: turn.id } });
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
  child.on('error', fail);
  child.on('exit', code => fail(new Error(`MCP exited (${code}): ${stderr}`)));
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}`)); }, 15_000);
    pending.set(id, { resolve, reject, timer }); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    async initialize() { await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'desktop-approval-smoke', version: '1' } }); },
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

const temporary = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-mcp-approval-')));
const userData = join(temporary, 'user-data'), binaries = join(temporary, 'bin'), control = join(temporary, 'control');
let application, client;
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
try {
  await Promise.all([mkdir(userData), mkdir(binaries), mkdir(control)]);
  await writeFile(join(userData, 'preferences.json'), JSON.stringify({ language: 'en' }));
  const fake = join(control, 'fake-codex.cjs');
  await writeFile(fake, `const { spawn } = require('node:child_process');\nconst { createInterface } = require('node:readline');\n${connect.toString()}\n${fakeCodexMain.toString()}\nfakeCodexMain();\n`);
  await writeFile(join(binaries, 'codex'), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fake)} "$@"\n`);
  await chmod(join(binaries, 'codex'), 0o700);
  await writeFile(join(binaries, 'gh'), '#!/bin/sh\nexit 1\n'); await chmod(join(binaries, 'gh'), 0o700);
  const executablePath = process.env.AGENT_GIT_EXECUTABLE;
  const snapshot = join(temporary, 'application');
  if (!executablePath) {
    await mkdir(snapshot);
    await cp('dist', join(snapshot, 'dist'), { recursive: true });
    await writeFile(join(snapshot, 'package.json'), JSON.stringify({ name: 'agent-git-approval-smoke', version: '1.0.0', main: 'dist/main/index.cjs' }));
  }
  application = await electron.launch({ executablePath, args: [...(executablePath ? [] : [snapshot]), `--user-data-dir=${userData}`], env: { ...process.env, PATH: `${binaries}:${process.env.PATH ?? ''}`, AGENT_GIT_APPROVAL_CONTROL: control, AGENT_GIT_DATA_DIRECTORY: join(userData, 'agent-git') }, timeout: 30_000 });
  await application.evaluate(() => {
    globalThis.approvalSmokeUncaught = [];
    process.on('uncaughtExceptionMonitor', error => globalThis.approvalSmokeUncaught?.push(error instanceof Error ? error.message : String(error)));
  });
  const page = await application.firstWindow(), errors = [];
  page.on('pageerror', error => errors.push(error.message)); page.setDefaultTimeout(15_000);
  await page.locator('[data-part="welcome-demo"]').click();
  await page.locator('[data-part="step-card"]').first().waitFor({ timeout: 60_000 });
  const config = JSON.parse(await readFile(join(userData, 'mcp', 'client.json'), 'utf8')).mcpServers.agent_git;
  client = connect(config); await client.initialize();
  await until(() => client.call('desktop_state').catch(() => null), state => state?.agent.phase === 'idle' && !state.busy && !state.repositorySnapshot?.pending, 'initial desktop idle state', 60_000);
  const original = await client.call('desktop_state'), originalPath = original.repository.path;
  assert.ok(originalPath.startsWith(temporary), 'The smoke must only mutate its temporary sample workspace.');
  await client.call('agent_send', { prompt: 'Hold this local turn while the test answers MCP confirmations.' });
  await until(() => client.call('desktop_state'), state => state.agent.phase === 'running' && state.agent.canSteer, 'local model turn');

  const protocol = async () => (await readFile(join(control, 'protocol.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const responses = async id => (await protocol()).filter(packet => packet.id === id && !packet.method);
  let commandSequence = 0;
  const command = async value => {
    // Rename a completed file so the fake subprocess cannot read partial JSON.
    const destination = join(control, `command-${String(++commandSequence).padStart(3, '0')}.json`);
    await writeFile(`${destination}.tmp`, JSON.stringify(value)); await rename(`${destination}.tmp`, destination);
  };
  const approval = page.locator('[data-part="approval-dialog"]');
  const request = async (id, branch) => {
    await command({ kind: 'request', id, branch });
    await until(protocol, packets => packets.some(packet => packet.method === 'local/request' && packet.id === id), `request ${id} to be sent`);
  };
  const shown = async branch => {
    await approval.waitFor();
    await until(() => approval.textContent(), text => text.includes(branch), `confirmation for ${branch}`);
    const pending = await client.call('agent_approval_read');
    assert.equal(pending.kind, 'approval'); assert.match(pending.title, /agent_git/);
    assert.match(pending.detail, /branch_create/); assert.ok(pending.detail.includes(branch));
    assert.ok(pending.detail.includes(originalPath));
    assert.deepEqual(pending.choices, ['accept', 'decline', 'cancel']);
    assert.match(await approval.getByRole('heading').first().textContent(), /agent_git/);
    assert.ok((await approval.locator('pre').textContent()).includes(originalPath));
  };
  const noResponse = async (ids, milliseconds = 500) => {
    const start = Date.now();
    do {
      for (const id of ids) assert.deepEqual(await responses(id), [], `Unanswered request ${id} must not receive an automatic rejection or approval.`);
      await new Promise(resolve => setTimeout(resolve, 40));
    } while (Date.now() - start < milliseconds);
  };
  const answer = async (id, label, action) => {
    await approval.locator('.approval-dialog-actions').getByRole('button', { name: label, exact: true }).click();
    const packets = await until(() => responses(id), values => values.length > 0, `${action} response`);
    assert.deepEqual(packets, [{ id, result: { action, content: action === 'accept' ? {} : null, _meta: null } }]);
  };
  const cleared = async () => {
    await approval.waitFor({ state: 'hidden' });
    assert.equal(await client.call('agent_approval_read'), null);
  };

  await request('approval-declined', 'feature/mcp-declined'); await shown('feature/mcp-declined');
  await request('approval-cancelled', 'feature/mcp-cancelled');
  assert.equal(await approval.count(), 1);
  await noResponse(['approval-declined', 'approval-cancelled']);
  await shown('feature/mcp-declined');
  const beforeReload = await client.call('agent_approval_read');
  const runningContext = (await client.call('desktop_state')).context;
  const renamedTitle = 'MCP confirmation remains available';
  await page.evaluate(({ id, title }) => window.desktop.renameConversation(id, title), { id: runningContext.conversationId, title: renamedTitle });
  await page.locator('[data-part="conversation-picker"]').getByText(renamedTitle, { exact: true }).waitFor();
  await shown('feature/mcp-declined');
  assert.equal((await client.call('agent_approval_read')).id, beforeReload.id);
  await page.reload();
  await shown('feature/mcp-declined');
  assert.equal((await page.evaluate(() => window.desktop.agentApproval())).id, beforeReload.id);
  await noResponse(['approval-declined', 'approval-cancelled']);
  await answer('approval-declined', 'Decline', 'decline'); await shown('feature/mcp-cancelled');
  await answer('approval-cancelled', 'Cancel', 'cancel'); await cleared();

  await request('approval-resolved', 'feature/mcp-resolved'); await shown('feature/mcp-resolved');
  await request('approval-after-resolved', 'feature/mcp-after-resolved');
  await command({ kind: 'resolve', id: 'approval-resolved', threadId: 'another-thread' });
  await until(protocol, packets => packets.some(packet => packet.method === 'local/resolved' && packet.threadId === 'another-thread'), 'unrelated resolution');
  await noResponse(['approval-resolved', 'approval-after-resolved']); await shown('feature/mcp-resolved');
  await command({ kind: 'resolve', id: 'approval-resolved' });
  await shown('feature/mcp-after-resolved'); await noResponse(['approval-resolved']);
  await answer('approval-after-resolved', 'Cancel', 'cancel'); await cleared();

  await request('approval-resolved-alone', 'feature/mcp-resolved-alone'); await shown('feature/mcp-resolved-alone');
  await command({ kind: 'resolve', id: 'approval-resolved-alone' }); await cleared();
  await noResponse(['approval-resolved-alone']);
  assert.equal((await protocol()).filter(packet => packet.method === 'local/tool').length, 0);
  assert.deepEqual(await client.call('operation_list'), []);

  for (const mode of ['default', 'approve-for-me', 'smart']) {
    await page.evaluate(async mode => { const settings = await window.desktop.approvals.read(); await window.desktop.approvals.setMode(settings.context, mode); }, mode);
    const id = `question-${mode}`;
    await command({ kind: 'ask', id, question: `Which changes should be retained in ${mode}?` });
    await approval.getByText(`Which changes should be retained in ${mode}?`, { exact: true }).waitFor();
    assert.equal((await client.call('agent_approval_read')).kind, 'question');
    await assert.rejects(readFile(join(control, `tool-${id}.json`)), { code: 'ENOENT' });
    await approval.getByRole('textbox').fill('Keep both behaviors and add a regression check.');
    await approval.getByRole('button', { name: 'Send answer', exact: true }).click();
    const result = await until(async () => { try { return JSON.parse(await readFile(join(control, `tool-${id}.json`), 'utf8')); } catch { return null; } }, value => !!value, 'desktop question response');
    assert.deepEqual(result.result, { answers: ['Keep both behaviors and add a regression check.'] });
    await cleared();
  }
  await page.evaluate(async () => { const settings = await window.desktop.approvals.read(); await window.desktop.approvals.setMode(settings.context, 'default'); });
  await request('approval-question-overlap', 'feature/question-overlap'); await shown('feature/question-overlap');
  await command({ kind: 'ask', id: 'question-overlap', question: 'Which interpretation matches your intent?' });
  await approval.getByText('Which interpretation matches your intent?', { exact: true }).waitFor();
  await approval.getByRole('textbox').fill('Preserve the existing API.');
  await approval.getByRole('button', { name: 'Send answer', exact: true }).click();
  await shown('feature/question-overlap'); await answer('approval-question-overlap', 'Decline', 'decline'); await cleared();

  const readRequest = id => command({ kind: 'request', id, tool: 'file_list', arguments: { query: 'src/' } });
  await readRequest('remember-read');
  await approval.locator('pre').filter({ hasText: 'Allow file_list?' }).waitFor();
  await page.evaluate(async () => { const request = await window.desktop.agentApproval(); await window.desktop.approveAgent(request.id, 'accept'); });
  await until(() => responses('remember-read'), packets => packets.length === 1, 'remembered MCP response'); await cleared();
  const remembered = await until(() => page.evaluate(() => window.desktop.approvals.read()), value => value.history.some(item => item.target?.kind === 'mcp' && item.target.tool === 'file_list' && item.source === 'human'), 'history for the explicitly approved request');
  const rememberedEntry = remembered.history.find(item => item.target?.kind === 'mcp' && item.target.tool === 'file_list' && item.source === 'human');
  assert.equal(remembered.rules.length, 0);
  await page.evaluate(async ({ context, id }) => { await window.desktop.approvals.saveHistoryRule(context, id, { scope: 'project', match: 'tool' }); }, { context: remembered.context, id: rememberedEntry.id });
  const ruleFromHistory = await page.evaluate(() => window.desktop.approvals.read());
  assert.deepEqual(ruleFromHistory.history, remembered.history, 'Saving an historical rule must not change the recorded authorization source.');
  const deniedEntry = ruleFromHistory.history.find(item => item.target?.kind === 'mcp' && item.target.arguments?.name === 'feature/mcp-declined' && item.decision === 'deny');
  await page.evaluate(async ({ context, id }) => { await window.desktop.approvals.saveHistoryRule(context, id, { scope: 'conversation', match: 'exact' }); }, { context: remembered.context, id: deniedEntry.id });
  await request('history-deny-again', 'feature/mcp-declined');
  await until(() => responses('history-deny-again'), packets => packets[0]?.result?.action === 'decline', 'saved historical denial');
  await cleared();
  await readRequest('automatic-rule');
  await until(() => responses('automatic-rule'), packets => packets[0]?.result?.action === 'accept', 'Default matches saved rule');
  const saved = await until(() => page.evaluate(() => window.desktop.approvals.read()), value => value.history.some(item => item.source === 'rule'), 'saved rule history');
  assert.equal(saved.mode, 'default'); assert.ok(saved.rules.some(rule => rule.scope === 'project' && rule.match === 'tool' && rule.decision === 'allow'));
  const policyOnDisk = JSON.parse(await readFile(join(userData, 'approval-policy.json'), 'utf8'));
  assert.ok(policyOnDisk.rules.some(rule => rule.scope === 'project' && rule.match === 'tool')); assert.ok(policyOnDisk.rules.some(rule => rule.decision === 'deny'));
  await page.evaluate(async () => { const settings = await window.desktop.approvals.read(); for (const rule of settings.rules) await window.desktop.approvals.removeRule(settings.context, rule.id); await window.desktop.approvals.setMode(settings.context, 'approve-for-me'); });
  await readRequest('automatic-all');
  await until(() => responses('automatic-all'), packets => packets[0]?.result?.action === 'accept', 'Approve for me response');
  await page.evaluate(async () => {
    await window.desktop.sidecar.write('codex', 'smart', { model: 'smart-review', effort: 'medium' });
    await window.desktop.sidecar.write('codex', 'guardrail', { model: 'guardrail-review', effort: 'high' });
    const settings = await window.desktop.approvals.read(); await window.desktop.approvals.setMode(settings.context, 'smart');
  });
  await readRequest('automatic-smart');
  await until(() => responses('automatic-smart'), packets => packets[0]?.result?.action === 'accept', 'Smart model response');
  await until(() => page.evaluate(() => window.desktop.approvals.read()), value => value.history.some(item => item.source === 'smart'), 'Smart history');
  await page.evaluate(async () => { const settings = await window.desktop.approvals.read(); await window.desktop.approvals.setMode(settings.context, 'default'); });
  await cleared();

  await request('approval-accepted', 'feature/mcp-approved'); await shown('feature/mcp-approved');
  const pendingSuggestionId = await page.evaluate(() => window.desktop.agentApproval()).then(request => request?.id);
  // The real Electron IPC rejection below writes diagnostics through the main
  // process stderr path. Closing only this isolated fixture's read end models
  // the detached Playwright launcher without touching the running desktop app.
  await writeFile(join(control, 'fail-next-advisor'), '1');
  application.process().stderr?.destroy();
  await approval.getByRole('button', { name: 'AI suggestion', exact: true }).click();
  await approval.getByText(/Suggestion fixture rejection/, { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => window.desktop.agentApproval()).then(request => request?.id), pendingSuggestionId, 'A rejected suggestion remains pending for the human.');
  assert.equal(await client.call('desktop_state').then(state => state.agent.phase), 'running', 'A rejected suggestion does not terminate the Electron main process.');
  assert.deepEqual(await application.evaluate(() => globalThis.approvalSmokeUncaught), [], 'The rejected IPC error must not become an uncaught main-process exception.');
  const suggestion = await page.evaluate(async id => window.desktop.suggestApproval(id), pendingSuggestionId);
  assert.equal(suggestion.decision, 'deny'); assert.equal(suggestion.match, 'exact');
  assert.equal(await page.evaluate(() => window.desktop.agentApproval()).then(request => request?.id), pendingSuggestionId, 'A suggestion must not answer the pending approval.');
  const reviewCalls = (await protocol()).filter(packet => packet.method === 'local/smart-review');
  assert.equal(reviewCalls.length, 3);
  assert.ok(reviewCalls.every(call => call.params.model === 'guardrail-review' && call.params.effort === 'high'), 'Both automatic review and rule suggestions use the independent Guardrail profile.');
  const sidecarSettings = await page.evaluate(() => window.desktop.sidecar.read());
  assert.deepEqual(sidecarSettings.codex.smart, { model: 'smart-review', effort: 'medium' });
  assert.deepEqual(sidecarSettings.codex.guardrail, { model: 'guardrail-review', effort: 'high' });
  assert.deepEqual(JSON.parse(await readFile(join(userData, 'preferences.json'), 'utf8')).sidecarSettings.codex, sidecarSettings.codex);
  await noResponse(['approval-accepted']);
  await mkdir('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/mcp-approval-workflow.png' });
  await answer('approval-accepted', 'Allow once', 'accept'); await cleared();
  const executed = await until(async () => {
    try { return JSON.parse(await readFile(join(control, 'tool-approval-accepted.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }, value => value !== null, 'approved MCP call');
  assert.equal(executed.error, undefined); assert.equal(executed.result.deferred, true);
  const operation = executed.result.operation; assert.equal(operation.status, 'queued');
  const held = await client.call('desktop_state');
  assert.equal(held.agent.phase, 'running'); assert.equal(held.repository.path, originalPath);
  assert.equal((await client.call('branch_list')).some(branch => branch.name === 'feature/mcp-approved'), false);

  await command({ kind: 'finish' });
  const operations = await until(() => client.call('operation_list'), states => states.some(state => state.id === operation.id && ['completed', 'failed'].includes(state.status)), 'approved branch operation');
  assert.equal(operations.find(state => state.id === operation.id).status, 'completed');
  const completed = await client.call('desktop_state');
  assert.equal(completed.agent.phase, 'idle'); assert.equal(completed.repository.logicalBranch, 'feature/mcp-approved');
  assert.notEqual(completed.repository.path, originalPath);
  assert.ok(completed.repository.path.startsWith(temporary));
  const branches = await client.call('branch_list');
  assert.ok(branches.some(branch => branch.name === 'feature/mcp-approved'));
  for (const name of ['declined', 'cancelled', 'resolved', 'after-resolved', 'resolved-alone']) assert.equal(branches.some(branch => branch.name === `feature/mcp-${name}`), false);
  const packets = await protocol();
  assert.deepEqual(packets.filter(packet => packet.method === 'local/tool').map(packet => packet.id).sort(), [
    'question-default', 'question-approve-for-me', 'question-smart', 'question-overlap',
    'remember-read', 'automatic-rule', 'automatic-all', 'automatic-smart', 'approval-accepted',
  ].sort());
  assert.equal(packets.filter(packet => packet.method === 'turn/start').length, 4, 'The main turn, Smart review, rejected advisor, and successful advisor each start once.');
  assert.equal(packets.filter(packet => packet.method === 'local/smart-review').length, 3, 'The rejected advisor request remains observable separately from the successful retry.');
  await noResponse(['approval-resolved', 'approval-resolved-alone']);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, realDesktopAndStdio: true, liveModelCalls: 0, defaultUsesRules: true, approveForMe: true, smartReviewWithFakeModel: true, questionsInEveryMode: true, questionRestoresPendingApproval: true, persistedHistory: true, rulesFromHistoricalAllowAndDeny: true, independentGuardrailModelAndEffort: true, guardrailRuleSuggestion: true, allowDeclineCancel: true, exactElicitationResponses: true, approvalQueue: true, survivesRenameAndReload: true, serverResolutionClearsUiAndMcp: true, approvedBranchAppliedAfterTurn: true, rejectedBranchesAbsent: true }));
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

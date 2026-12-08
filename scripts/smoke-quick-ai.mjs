import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { _electron as electron } from 'playwright-core';

// Exercise the packaged IPC, private MCP bridge, and both CLI protocols without model or network usage.
function fakeMain() {
  const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline');
  const args = process.argv.slice(2), provider = process.env.AGENT_GIT_FAKE_PROVIDER;
  if (args.includes('--version')) { process.stdout.write('1.0.0 local fixture\n'); return; }
  if (args.includes('status')) { process.stdout.write(JSON.stringify({ loggedIn: true })); return; }
  const send = packet => process.stdout.write(JSON.stringify(packet) + '\n');
  const record = packet => fs.appendFileSync(process.env.AGENT_GIT_FAKE_LOG, JSON.stringify({ provider, ...packet }) + '\n');
  const value = name => args[args.indexOf(name) + 1];
  const session = value('--session-id') || 'fixture';
  let config, thread = 'temporary-fixture';
  const resultFor = prompt => prompt.includes('useful summary') ? { title: 'Explain temporary requests', summary: 'Uses a temporary request with **isolated context**.' }
    : prompt.includes('Git commit message') ? { message: 'Add temporary AI actions' }
    : prompt.includes('pull request title') ? { title: 'Add temporary AI actions', body: 'Add isolated writing helpers.\n\nValidation: Local fixture.' }
    : { title: 'Temporary writing actions' };
  async function explain(prompt, launch) {
    const descriptor = JSON.parse(fs.readFileSync(launch.args[launch.args.indexOf('--connection') + 1], 'utf8'));
    const headers = { Authorization: `Bearer ${descriptor.token}`, 'Content-Type': 'application/json' };
    const url = `http://127.0.0.1:${descriptor.port}`;
    const tools = await (await fetch(url + '/tools', { headers })).json();
    if (tools.tools.length !== 1 || tools.tools[0].name !== 'diff_explanation_add') throw new Error('Unscoped explanation tools.');
    const threadId = tools.tools[0].inputSchema.properties.threadId.const;
    const denied = await fetch(url + '/call', { method: 'POST', headers, body: JSON.stringify({ name: 'memory_write', arguments: { scope: 'repo', key: 'wrong', content: 'wrong' } }) });
    if (denied.ok) throw new Error('Unexpected mutation access.');
    const answer = await fetch(url + '/call', { method: 'POST', headers, body: JSON.stringify({ name: 'diff_explanation_add', arguments: { threadId, text: `**${provider} explanation:** the selected range is isolated.` } }) });
    if (!answer.ok) throw new Error(await answer.text());
    record({ kind: 'explanation', threadId, scopedTools: tools.tools.map(tool => tool.name) });
  }
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', line => { void (async () => {
    const packet = JSON.parse(line);
    if (provider === 'claude') {
      if (packet.type === 'control_request') {
        send({ type: 'control_response', response: { subtype: 'success', request_id: packet.request_id, response: { models: ['default', 'claude-smart', 'claude-quick'].map(value => ({ value, displayName: value, supportedEffortLevels: ['low', 'high'] })) } } }); return;
      }
      if (packet.type !== 'user') return;
      const prompt = packet.message.content, mcp = JSON.parse(value('--mcp-config')).mcpServers.agent_git;
      record({ kind: 'run', args, prompt, mcp: !!mcp });
      if (mcp) {
        send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'preview' } } });
        send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
        send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Streaming preview from claude' } } });
        await explain(prompt, mcp);
      }
      send({ type: 'result', subtype: 'success', is_error: false, session_id: session, uuid: require('node:crypto').randomUUID(), user_message_uuid: packet.uuid, ...(mcp ? { result: '' } : { structured_output: resultFor(prompt) }) });
    } else {
      const reply = result => send({ id: packet.id, result });
      if (packet.method === 'initialize') return reply({});
      if (packet.method === 'config/read') return reply({ config: { mcp_servers: { unused: { command: 'unused' } } } });
      if (packet.method === 'model/list') return reply({ data: ['fixture', 'codex-smart', 'codex-quick', 'codex-main'].map(model => ({ id: model, model, displayName: model, isDefault: model === 'fixture', defaultReasoningEffort: 'high', supportedReasoningEfforts: ['low', 'high'].map(reasoningEffort => ({ reasoningEffort, description: '' })) })), nextCursor: null });
      if (packet.method === 'thread/list') return reply({ data: [], nextCursor: null });
      if (packet.method === 'thread/start') { config = packet.params; return reply({ thread: { id: thread } }); }
      if (packet.method === 'turn/start') {
        const prompt = packet.params.input[0].text, mcp = config.config.mcp_servers.agent_git;
        record({ kind: 'run', config, turn: packet.params, prompt, mcp: !!mcp }); reply({ turn: { id: 'temporary-turn' } });
        if (mcp) {
          send({ method: 'item/agentMessage/delta', params: { threadId: thread, turnId: 'temporary-turn', itemId: 'preview', delta: 'Streaming preview from codex' } });
          await explain(prompt, mcp);
        }
        const text = mcp ? '' : JSON.stringify(resultFor(prompt));
        if (text) send({ method: 'item/completed', params: { threadId: thread, turnId: 'temporary-turn', item: { id: 'answer', type: 'agentMessage', text } } });
        send({ method: 'turn/completed', params: { threadId: thread, turn: { id: 'temporary-turn', status: 'completed' } } });
      }
    }
  })().catch(error => { process.stderr.write(String(error)); process.exit(1); }); });
}
const temporary = await mkdtemp(join(tmpdir(), 'agent-git-quick-ai-'));
const userData = join(temporary, 'user-data'), bin = join(temporary, 'bin'), log = join(temporary, 'runs.jsonl');
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
let app;
try {
  await mkdir(userData); await mkdir(bin); await writeFile(join(userData, 'preferences.json'), JSON.stringify({ language: 'en' }));
  const fake = join(temporary, 'fake.cjs'); await writeFile(fake, `${fakeMain.toString()}\nfakeMain();\n`);
  for (const provider of ['codex', 'claude']) {
    await writeFile(join(bin, provider), `#!/bin/sh\nexport AGENT_GIT_FAKE_PROVIDER=${provider}\nexec ${quote(process.execPath)} ${quote(fake)} "$@"\n`); await chmod(join(bin, provider), 0o700);
  }
  await writeFile(join(bin, 'gh'), '#!/bin/sh\nexit 1\n'); await chmod(join(bin, 'gh'), 0o700);
  const snapshot = join(temporary, 'application'); await mkdir(snapshot); await cp('dist', join(snapshot, 'dist'), { recursive: true });
  await writeFile(join(snapshot, 'package.json'), JSON.stringify({ name: 'quick-ai-fixture', main: 'dist/main/index.cjs' }));
  app = await electron.launch({ args: [snapshot, `--user-data-dir=${userData}`], env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AGENT_GIT_FAKE_LOG: log }, timeout: 30000 });
  const page = await app.firstWindow(), errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.locator('[data-part="welcome-demo"]').click(); await page.locator('[data-part="step-card"]').first().waitFor();
  await page.evaluate(() => { window.explanationPreviews = []; window.desktop.onAgentEvent(event => { if (event.type === 'explanation-progress') window.explanationPreviews.push(event.progress); }); });
  const descriptor = JSON.parse(await readFile(join(userData, 'mcp', 'connection.json'), 'utf8'));
  const call = async (name, args = {}) => {
    const response = await fetch(`http://127.0.0.1:${descriptor.port}/call`, { method: 'POST', headers: { Authorization: `Bearer ${descriptor.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name, arguments: args }) });
    const data = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(data));
    return data.result;
  };
  assert.deepEqual(await call('sidecar_settings_read'), { codex: { smart: {}, quick: {} }, claude: { smart: {}, quick: {} } });
  await page.evaluate(() => window.desktop.setAgentSelection({ model: 'codex-main', effort: 'low' }, 'codex'));
  await call('view_show', { panel: 'sidecar' });
  await page.locator('[data-part="sidecar-settings"]').waitFor();
  const profiles = {};
  for (const harness of ['codex', 'claude']) {
    await call('sidecar_settings_write', { tier: 'quick', harness, model: `${harness}-quick`, effort: 'low' });
    await page.evaluate(harness => window.desktop.sidecar.write(harness, 'smart', { model: `${harness}-smart`, effort: 'high' }), harness);
    profiles[harness] = { quick: { model: `${harness}-quick`, effort: 'low' }, smart: { model: `${harness}-smart`, effort: 'high' } };
  }
  assert.deepEqual(await call('sidecar_settings_read'), profiles);
  await assert.rejects(call('sidecar_settings_write', { harness: 'codex', tier: 'quick', model: 'not-available' }), /available model/);
  await assert.rejects(call('sidecar_settings_write', { harness: 'codex', tier: 'quick', effort: 'unsupported' }), /does not support/);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  const results = [];
  for (const harness of ['codex', 'claude', 'codex']) {
    results.push(await page.evaluate(async harness => {
      const api = window.desktop, repo = await api.setConversationHarness(harness), initial = await api.currentConversation(), step = repo.steps[0];
      const summary = await api.ai.generate({ workspacePath: repo.path, kind: 'step-summary', stepIds: [step.id] });
      const commit = await api.ai.generate({ workspacePath: repo.path, kind: 'commit-message', stepIds: [step.id] });
      const path = repo.filePaths.find(file => file.endsWith('.tsx')) ?? repo.filePaths[0];
      const explanation = await api.ai.explain({ workspacePath: repo.path, requestId: crypto.randomUUID(), target: { path, stepIds: [], mode: 'edit', side: 'after', startLine: 1, endLine: 1 } });
      const reply = await api.ai.explain({ workspacePath: repo.path, threadId: explanation.id, prompt: 'Why is this isolated?' });
      const diffPath = step.files[0].path;
      const diffExplanation = await api.ai.explain({ workspacePath: repo.path, target: { path: diffPath, stepIds: [step.id], mode: 'diff', side: 'after', startLine: 1, endLine: 1 } });
      const diffReply = await api.ai.explain({ workspacePath: repo.path, threadId: diffExplanation.id, prompt: 'Why does this diff need the change?' });
      const after = await api.currentConversation(), refreshed = await api.refresh();
      return { harness, summary, commit, explanation, reply, diffExplanation, diffReply, mainSettings: await api.getAgentSelection('codex'), mainHarness: refreshed.harness, messagesUnchanged: JSON.stringify(initial.messages) === JSON.stringify(after.messages), sameConversation: initial.thread.localId === after.thread.localId, sameHead: repo.head === refreshed.head, noStep: repo.steps.length === refreshed.steps.length, directory: repo.conversationDirectory };
    }, harness));
  }
  for (const result of results) {
    assert.equal(result.summary.title, 'Explain temporary requests'); assert.equal(result.commit.message, 'Add temporary AI actions');
    assert.equal(result.explanation.messages.length, 2); assert.equal(result.reply.messages.length, 4); assert.match(result.reply.messages[3].text, new RegExp(result.harness));
    assert.equal(result.diffExplanation.messages.length, 2); assert.equal(result.diffReply.messages.length, 4);
    assert.ok(result.messagesUnchanged && result.sameConversation && result.sameHead && result.noStep);
    assert.deepEqual(result.mainSettings, { model: 'codex-main', effort: 'low' });
    assert.equal(result.mainHarness, result.harness);
    assert.deepEqual((await readdir(join(result.directory, 'tmp'))).filter(name => name.startsWith('ai-mcp-')), []);
  }
  await call('sidecar_settings_write', { harness: 'codex', tier: 'smart', actions: ['explanation', 'commit-message'] });
  const reassigned = await call('sidecar_settings_read');
  assert.equal(reassigned.codex.assignments['diff-explanation'], 'quick');
  assert.equal(reassigned.codex.assignments['code-explanation'], 'smart');
  await page.evaluate(async () => {
    const api = window.desktop, repo = await api.refresh(), step = repo.steps[0], path = step.files.find(file => !file.path.endsWith('.png'))?.path;
    await api.ai.generate({ workspacePath: repo.path, kind: 'commit-message', stepIds: [step.id] });
    await api.ai.explain({ workspacePath: repo.path, target: { path, stepIds: [], mode: 'edit', side: 'after', startLine: 1, endLine: 1 } });
    await api.ai.explain({ workspacePath: repo.path, target: { path, stepIds: [step.id], mode: 'diff', side: 'after', startLine: 1, endLine: 1 } });
  });
  const runs = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(item => item.kind === 'run');
  const expectedTiers = [...Array.from({ length: 3 }, () => ['quick', 'quick', 'quick', 'quick', 'smart', 'smart']).flat(), 'smart', 'smart', 'quick'];
  for (const [index, run] of runs.entries()) {
    const tier = expectedTiers[index], effort = tier === 'smart' ? 'high' : 'low';
    if (run.provider === 'codex') { assert.equal(run.turn.model, `codex-${tier}`); assert.equal(run.turn.effort, effort); assert.equal(run.config.ephemeral, true); assert.equal(run.config.sandbox, 'read-only'); assert.equal(run.config.config.mcp_servers.unused.enabled, false); }
    else { assert.ok(run.args.includes('--no-session-persistence')); assert.equal(run.args[run.args.indexOf('--model') + 1], `claude-${tier}`); assert.equal(run.args[run.args.indexOf('--effort') + 1], effort); }
  }
  assert.equal(runs.length, expectedTiers.length);
  const previews = await page.evaluate(() => window.explanationPreviews);
  assert.ok(previews.some(item => item.phase === 'streaming' && item.text === 'Streaming preview from codex'));
  assert.ok(previews.some(item => item.phase === 'streaming' && item.text === 'Streaming preview from claude'));
  assert.equal(previews.filter(item => item.phase === 'started').length, 3);
  assert.deepEqual(JSON.parse(await readFile(join(userData, 'preferences.json'), 'utf8')).sidecarSettings, await call('sidecar_settings_read'));
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, fakeModels: true, realElectronIpc: true, codex: true, claude: true, scopedMcpWriteback: true, replies: true, noMainChatOrWorktree: true, noCommitOrNewStep: true, bridgesCleaned: true, sidecarProfiles: true, followsConversationHarness: true, exactModelAndEffort: true, mainSelectionUnchanged: true, mcpConfiguration: true }));
} finally { await app?.close(); await rm(temporary, { recursive: true, force: true }); }

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright-core';

const userData = await mkdtemp(join(tmpdir(), 'agent-git-mcp-smoke-'));
await writeFile(join(userData, 'preferences.json'), JSON.stringify({ language: 'en' }));
const executablePath = process.env.AGENT_GIT_EXECUTABLE;
const app = await electron.launch({ executablePath, args: [...(executablePath ? [] : ['.']), `--user-data-dir=${userData}`], timeout: 30_000 });
let client, boundClient;
function connect(config, env = {}) {
  const child = spawn(config.command, config.args, { env: { ...process.env, ...config.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map(); let id = 0, diagnostics = '';
  const lines = createInterface({ input: child.stdout });
  child.stderr.on('data', chunk => { diagnostics += chunk.toString(); });
  lines.on('line', line => {
    const packet = JSON.parse(line), request = pending.get(packet.id);
    if (!request) return;
    pending.delete(packet.id); clearTimeout(request.timer);
    if (packet.error) request.reject(new Error(packet.error.message)); else request.resolve(packet.result);
  });
  child.on('exit', code => { for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(`MCP exited (${code}): ${diagnostics}`)); } pending.clear(); });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`MCP timed out: ${method}${params?.name ? ` ${params.name}` : ''}`)); }, 30_000);
    pending.set(requestId, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
  });
  return {
    rpc,
    async initialize() { return rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'desktop-smoke', version: '1' } }); },
    async call(name, args = {}) {
      const result = await rpc('tools/call', { name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    close() { child.kill(); lines.close(); },
  };
}
try {
  const page = await app.firstWindow(), errors = [];
  page.setDefaultTimeout(30_000);
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('[data-part="welcome-demo"]').click();
  await page.locator('[data-part="step-card"]').first().waitFor();
  await page.waitForFunction(() => document.querySelector('[data-part="conversation-picker"] button[aria-label="New conversation"]')?.disabled === false);
  const config = JSON.parse(await readFile(join(userData, 'mcp', 'client.json'), 'utf8')).mcpServers.agent_git;
  client = connect(config); await client.initialize();
  const catalog = await client.rpc('tools/list', {});
  assert.ok(catalog.tools.length >= 35);
  const original = await client.call('desktop_state'), first = original.repository.steps[0];
  boundClient = connect(config, { AGENT_GIT_WORKSPACE: original.repository.path }); await boundClient.initialize();
  const renamed = await client.call('step_summary_set', { stepId: first.id, summary: 'MCP renamed this Step' });
  assert.equal(renamed.steps.find(step => step.id === first.id).title, 'MCP renamed this Step');
  await page.getByText('MCP renamed this Step', { exact: true }).waitFor();
  await client.call('step_select', { stepIds: [first.id], path: first.files[0].path });
  assert.ok(await page.locator(`[data-step-id="${first.id}"]`).evaluate(element => element.classList.contains('selected')));
  const selected = await client.call('desktop_state');
  assert.deepEqual(selected.view.stepIds, [first.id]);
  assert.equal(selected.view.path, first.files[0].path);
  const diff = await client.call('diff_read', { stepIds: [first.id], path: first.files[0].path });
  assert.notEqual(diff.before, diff.after);
  await client.call('diff_comment_set', { stepId: first.id, path: first.files[0].path, comment: 'Adds the interaction through the desktop MCP.' });
  assert.match((await client.call('step_list'))[0].files[0].comment, /desktop MCP/);
  await client.call('step_navigate', { direction: 'last' });
  assert.deepEqual((await client.call('desktop_state')).view.stepIds, [original.repository.steps.at(-1).id]);
  for (const scope of ['global', 'repo', 'conversation']) await client.call('memory_write', { scope, key: 'smoke', content: scope });
  assert.equal((await client.call('memory_read', { scope: 'conversation', key: 'smoke' })).content, 'conversation');
  // MCP has no file write. Files change on disk, as an agent's native edits do, and MCP reads and shows them.
  await writeFile(join(original.repository.path, 'mcp-note.txt'), 'Created on disk.\n');
  await client.call('repository_refresh');
  assert.equal(await client.call('file_read', { path: 'mcp-note.txt' }), 'Created on disk.\n');
  await client.call('file_open', { path: 'mcp-note.txt' });
  await page.waitForFunction(() => document.querySelector('.monaco-editor .view-lines')?.textContent?.includes('Created'));
  await page.locator('.monaco-editor .view-lines').click();
  await page.keyboard.press('ControlOrMeta+End'); await page.keyboard.type('Unsaved text');
  await page.waitForFunction(() => !!document.querySelector('.dirty-dot'));
  await client.call('step_select', { stepIds: [first.id] });
  assert.match(await client.call('file_read', { path: 'mcp-note.txt' }), /Unsaved text/);
  await page.waitForFunction(() => !document.querySelector('.dirty-dot'));
  await client.call('settings_write', { theme: 'dark', language: 'zh-CN', sendShortcut: 'enter' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && document.documentElement.lang === 'zh-CN');
  await client.call('view_show', { panel: 'settings' }); await page.getByRole('dialog').waitFor();
  for (const panel of ['approvals', 'appearance', 'profile']) {
    await client.call('view_show', { panel });
    await page.locator(`#settings-${panel}-tab[aria-selected="true"]`).waitFor();
  }
  await page.keyboard.press('Escape');
  await client.call('conversation_new');
  const second = await client.call('desktop_state');
  assert.notEqual(second.repository.path, original.repository.path);
  assert.equal(await client.call('memory_read', { scope: 'conversation', key: 'smoke' }), null);
  assert.equal((await client.call('memory_read', { scope: 'repo', key: 'smoke' })).content, 'repo');
  assert.equal((await client.call('memory_read', { scope: 'global', key: 'smoke' })).content, 'global');
  // A workspace-bound client keeps reading and changing its own conversation after the desktop moves on.
  assert.match(await boundClient.call('file_read', { path: 'mcp-note.txt' }), /Unsaved text/);
  await assert.rejects(readFile(join(second.repository.path, 'mcp-note.txt')), { code: 'ENOENT' });
  await boundClient.call('memory_write', { scope: 'conversation', key: 'bound', content: 'Original conversation remains bound.' });
  assert.equal(await client.call('memory_read', { scope: 'conversation', key: 'bound' }), null);
  await assert.rejects(boundClient.call('branch_create', { name: 'feature/stale', base: 'main', carry: false }), /changed|已切换/);
  await assert.rejects(boundClient.call('file_read', { workspacePath: second.repository.path, path: 'mcp-note.txt' }), /changed|已切换/);
  await client.call('conversation_select', { id: original.repository.conversationId });
  assert.equal((await client.call('memory_read', { scope: 'conversation', key: 'smoke' })).content, 'conversation');
  assert.equal((await client.call('memory_read', { scope: 'conversation', key: 'bound' })).content, 'Original conversation remains bound.');
  await client.call('branch_create', { name: 'feature/mcp-smoke' });
  assert.equal((await client.call('desktop_state')).repository.logicalBranch, 'feature/mcp-smoke');
  assert.match(await client.call('file_read', { path: 'mcp-note.txt' }), /Unsaved text/);
  await client.call('branch_switch', { name: original.repository.logicalBranch, mode: 'hide' });
  assert.equal((await client.call('desktop_state')).repository.path, original.repository.path);
  const repositories = await client.call('repository_list');
  await client.call('repository_open', { path: repositories.current });
  await client.call('memory_delete', { scope: 'global', key: 'smoke' });
  assert.equal((await client.call('memory_list', { scope: 'global' })).length, 0);
  const cumulative = await client.call('diff_read_through', { stepId: first.id, path: first.files[0].path });
  assert.ok(cumulative.diff || cumulative.file);
  const all = await client.call('diff_read', { stepIds: [first.id] });
  assert.ok(all.patch || all.file);
  const beforeCommit = await client.call('desktop_state');
  const pending = beforeCommit.repository.steps.filter(step => !step.commitSha);
  await client.call('git_commit', { stepIds: pending.map(step => step.id), message: 'Verify conversation workflow' });
  await page.locator('.commit-step-group.stacked').waitFor();
  await page.getByRole('button', { name: '展开已提交 Step' }).click();
  assert.ok(await page.locator('.commit-step-group.expanded [data-part="step-card"]').count() > 1);
  const forked = await client.call('conversation_fork', { stepId: first.id });
  assert.notEqual(forked.thread.localId, original.context.conversationId);
  assert.ok(forked.messages.some(message => message.text.includes(first.id)));
  await client.call('caffeine_set', { enabled: true });
  await page.waitForFunction(() => document.querySelector('button[aria-label="保持应用唤醒"]')?.getAttribute('aria-pressed') === 'true');
  await client.call('caffeine_set', { enabled: false });
  const forkState = await client.call('desktop_state');
  await client.call('conversation_delete', { id: forkState.context.conversationId, removeWorktree: true });
  await assert.rejects(readFile(join(forkState.repository.path, 'README.md')));
  const external = await client.call('desktop_state');
  await writeFile(join(external.repository.path, 'external-commit.txt'), 'External commit.\n');
  const git = promisify(execFile);
  await git('git', ['add', '--all'], { cwd: external.repository.path });
  await git('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'Record external update'], { cwd: external.repository.path });
  await page.getByText('Record external update', { exact: true }).waitFor();
  assert.ok((await client.call('step_list')).some(step => step.kind === 'commit' && step.title === 'Record external update'));
  const source = (await client.call('desktop_state')).repository;
  const currentHead = (await git('git', ['rev-parse', 'HEAD'], { cwd: source.path })).stdout.trim();
  const mainHead = (await git('git', ['rev-parse', 'refs/heads/main'], { cwd: source.path })).stdout.trim();
  assert.notEqual(currentHead, mainHead);
  await writeFile(join(source.path, 'branch-options.txt'), 'Carry this uncommitted file.\n');
  await client.call('repository_refresh');
  for (const base of ['current', 'main']) for (const carry of [true, false]) {
    const name = `feature/mcp-${base}-${carry ? 'carry' : 'clean'}`;
    await client.call('branch_create', { name, base, carry, workspacePath: source.path });
    const created = (await client.call('desktop_state')).repository;
    assert.equal(created.logicalBranch, name);
    assert.equal((await git('git', ['rev-parse', 'HEAD'], { cwd: created.path })).stdout.trim(), base === 'main' ? mainHead : currentHead);
    if (carry) {
      assert.equal(await client.call('file_read', { path: 'branch-options.txt' }), 'Carry this uncommitted file.\n');
      assert.ok(created.steps.some(step => !step.commitSha && step.files.some(file => file.path === 'branch-options.txt')));
    } else {
      await assert.rejects(readFile(join(created.path, 'branch-options.txt')), { code: 'ENOENT' });
      assert.equal((await git('git', ['status', '--porcelain'], { cwd: created.path })).stdout.trim(), '');
    }
    if (base === 'main') await assert.rejects(readFile(join(created.path, 'external-commit.txt')), { code: 'ENOENT' });
    else assert.equal(await client.call('file_read', { path: 'external-commit.txt' }), 'External commit.\n');
    await client.call('conversation_select', { id: source.conversationId });
    assert.equal(await client.call('file_read', { path: 'branch-options.txt' }), 'Carry this uncommitted file.\n');
  }
  const doomed = 'feature/mcp-current-clean';
  const doomedConversations = (await client.call('conversation_list')).filter(thread => thread.branch === doomed).map(thread => thread.localId);
  assert.equal(doomedConversations.length, 1);
  await client.call('branch_delete', { name: doomed, workspacePath: source.path });
  assert.equal((await client.call('branch_list', { query: doomed })).length, 0);
  assert.equal((await client.call('conversation_list')).some(thread => doomedConversations.includes(thread.localId)), false);
  assert.equal((await client.call('desktop_state')).repository.path, source.path, 'deleting another branch keeps the current conversation');
  await page.screenshot({ path: 'artifacts/conversation-workflow.png' });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, tools: catalog.tools.length, stdio: true, viewSelection: true, dirtyGuard: true, comments: true, memoryIsolation: true, worktrees: true, branchOptions: true, legacyBranchDefaults: true, backgroundClientBound: true, crossWorkspaceRejected: true, settings: true }));
} finally { client?.close(); boundClient?.close(); await app.close(); }

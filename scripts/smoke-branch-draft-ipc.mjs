import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { _electron as electron } from 'playwright-core';

const userData = await mkdtemp(join(tmpdir(), 'agent-git-branch-draft-ipc-'));
await writeFile(join(userData, 'preferences.json'), JSON.stringify({ language: 'en' }));
const executablePath = process.env.AGENT_GIT_EXECUTABLE;
const app = await electron.launch({ executablePath, args: [...(executablePath ? [] : ['.']), `--user-data-dir=${userData}`], timeout: 30_000 });
const exec = promisify(execFile);
try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(30_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('[data-part="welcome-demo"]').click();
  await page.locator('[data-part="step-card"]').first().waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-part="conversation-picker"] button[aria-label="New conversation"]')?.disabled);
  const source = await page.evaluate(() => window.desktop.refresh());
  const result = await page.evaluate(async workspacePath => {
    const image = await window.desktop.addAttachment({ name: 'screen.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
    const draft = { prompt: 'Review the new screen.', attachments: [image], snippets: [] };
    return { image, ...await window.desktop.createBranchFromDraft('feat/ipc-draft', draft, workspacePath) };
  }, source.path);
  const current = await page.evaluate(() => window.desktop.refresh());
  assert.equal(current.path, result.repository.path);
  assert.equal(current.logicalBranch, 'feat/ipc-draft');
  assert.notEqual(current.path, source.path);
  assert.notEqual(current.localConversationId, source.localConversationId);
  assert.notEqual(result.image.path, result.draft.attachments[0].path);
  assert.deepEqual(await readFile(result.image.path), await readFile(result.draft.attachments[0].path));
  const history = await page.evaluate(() => window.desktop.currentConversation());
  assert.equal(history.messages.filter(message => message.role === 'user').length, 0);
  const stale = await page.evaluate(async ({ source, current }) => {
    const input = { prompt: 'This stale request must not run.', harness: 'codex' };
    const messages = [];
    for (const expected of [[source.path, source.localConversationId], [current.path, source.localConversationId]]) {
      try { await window.desktop.startAgent(input, ...expected); messages.push('unexpected success'); }
      catch (error) { messages.push(String(error)); }
    }
    return messages;
  }, { source, current });
  for (const message of stale) assert.match(message, /conversation.*changed/i);
  assert.equal((await page.evaluate(() => window.desktop.currentConversation())).messages.filter(message => message.role === 'user').length, 0);
  const connection = JSON.parse(await readFile(join(userData, 'mcp', 'connection.json'), 'utf8'));
  const call = async (name, args = {}) => {
    const response = await fetch(`http://127.0.0.1:${connection.port}/call`, {
      method: 'POST', headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, arguments: args }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error);
    return body.result;
  };
  const approved = async (name, args) => {
    const result = call(name, args);
    await page.getByRole('button', { name: 'Allow once', exact: true }).click();
    return result;
  };
  const sidecar = await approved('sidecar_settings_write', { harness: 'codex', tier: 'smart', actions: ['branch-name'], automatic: { 'branch-name': false } });
  assert.equal(sidecar.codex.assignments['branch-name'], 'smart');
  assert.equal(sidecar.codex.automatic['branch-name'], false);
  await approved('settings_write', { draftSettings: { branchPrompt: 'Use fix/ globally.' }, projectDraftSettings: { branchPrompt: 'Use feat/ for this project.' } });
  assert.equal((await call('settings_read')).draftSettingsState.effective.branchPrompt, 'Use feat/ for this project.');
  await approved('settings_write', { projectDraftSettings: { branchPrompt: null } });
  assert.equal((await call('settings_read')).draftSettingsState.effective.branchPrompt, 'Use fix/ globally.');
  await exec('git', ['branch', 'origin/mcp-target'], { cwd: current.path });
  await exec('git', ['update-ref', 'refs/remotes/origin/mcp-target', 'HEAD'], { cwd: current.path });
  const matches = await call('branch_list', { query: 'MCP-TARGET', workspacePath: current.path });
  assert.deepEqual(matches.map(branch => branch.ref).sort(), ['refs/heads/origin/mcp-target', 'refs/remotes/origin/mcp-target']);
  const remoteName = matches.find(branch => branch.remote).name, localName = matches.find(branch => !branch.remote).name;
  await assert.rejects(call('branch_switch', { name: remoteName, ref: 'refs/remotes/origin/mcp-target', mode: 'hide', workspacePath: source.path }), /conversation.*changed/i);
  const remote = await approved('branch_switch', { name: remoteName, ref: 'refs/remotes/origin/mcp-target', mode: 'hide', workspacePath: current.path });
  assert.equal(remote.logicalBranchRef, 'refs/remotes/origin/mcp-target');
  const local = await approved('branch_switch', { name: localName, ref: 'refs/heads/origin/mcp-target', mode: 'hide', workspacePath: remote.path });
  assert.equal(local.logicalBranchRef, 'refs/heads/origin/mcp-target');
  assert.notEqual(local.path, remote.path);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, actualMainProcess: true, branchActivation: true, imageCopy: true, staleWorkspaceRejected: true, staleConversationRejected: true, mcpRemoteAndLocalSwitch: true, mcpScopedPrompts: true, mcpCombinedSidecarUpdate: true, noProviderInvoked: true }));
} finally { await app.close(); }

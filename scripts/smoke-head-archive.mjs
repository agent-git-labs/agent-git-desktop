import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright-core';

const exec = promisify(execFile);
const temporary = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-head-archive-smoke-')));
const userData = join(temporary, 'profile'), binaries = join(temporary, 'bin'), repository = join(temporary, 'repository');
const snapshot = join(temporary, 'application');
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const git = async (cwd, ...args) => (await exec('git', args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })).stdout.trim();
let application, client;
const errors = [];

function connect(config) {
  const child = spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map(); let sequence = 0, stderr = '';
  const lines = createInterface({ input: child.stdout });
  child.stderr.on('data', data => { stderr += data.toString(); });
  lines.on('line', line => {
    const packet = JSON.parse(line), request = pending.get(packet.id);
    if (!request) return;
    clearTimeout(request.timer); pending.delete(packet.id);
    if (packet.error) request.reject(new Error(packet.error.message)); else request.resolve(packet.result);
  });
  child.on('exit', code => {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(`MCP exited (${code}): ${stderr}`)); }
    pending.clear();
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timed out: ${method} ${params?.name ?? ''}`)); }, 45_000);
    pending.set(id, { resolve, reject, timer }); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    rpc,
    initialize: () => rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'archive-smoke', version: '1' } }),
    call: async (name, args = {}) => {
      const result = await rpc('tools/call', { name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    close: () => { child.kill(); lines.close(); },
  };
}

async function until(read, accepts, label) {
  const deadline = Date.now() + 30_000;
  let last;
  while (Date.now() < deadline) {
    last = await read(); if (accepts(last)) return last;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

async function launch() {
  const env = { ...process.env, PATH: `${binaries}:${process.env.PATH ?? ''}`, AGENT_GIT_DATA_DIRECTORY: join(userData, 'agent-git'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.AGENT_GIT_DEV_URL;
  const executablePath = process.env.AGENT_GIT_EXECUTABLE;
  application = await electron.launch({ executablePath, args: [...(executablePath ? [] : [snapshot]), `--user-data-dir=${userData}`], env, timeout: 30_000 });
  const page = await application.firstWindow(); page.setDefaultTimeout(30_000); page.on('pageerror', error => errors.push(error.message));
  await page.waitForFunction(() => !!window.desktop);
  await application.evaluate(({ dialog }) => {
    globalThis.archiveSmokePrompts = [];
    globalThis.archiveSmokeAnswer = 0;
    dialog.showMessageBox = async (...args) => {
      const options = args.at(-1);
      if (options.title !== 'Archive outdated conversation?') throw new Error(`Unexpected native dialog: ${options.title}`);
      globalThis.archiveSmokePrompts.push(options);
      if (globalThis.archiveSmokeHold) await new Promise(resolve => { globalThis.archiveSmokeRelease = resolve; });
      return { response: globalThis.archiveSmokeAnswer, checkboxChecked: false };
    };
  });
  const config = await until(() => readFile(join(userData, 'mcp', 'client.json'), 'utf8').then(JSON.parse).catch(() => null), Boolean, 'MCP configuration');
  client = connect(config.mcpServers.agent_git); await client.initialize();
  return page;
}

try {
  await Promise.all([mkdir(userData), mkdir(binaries), mkdir(repository), mkdir(snapshot)]);
  await cp('dist', join(snapshot, 'dist'), { recursive: true });
  await writeFile(join(snapshot, 'package.json'), JSON.stringify({ name: 'agent-git-archive-smoke', version: '1.0.0', main: 'dist/main/index.cjs' }));
  await writeFile(join(userData, 'preferences.json'), JSON.stringify({ language: 'en' }));
  const fake = join(temporary, 'fake-codex.cjs');
  await writeFile(fake, `
const readline = require('node:readline');
if (process.argv.includes('--version')) { console.log('codex-cli archive-smoke'); process.exit(0); }
if (process.argv[2] === 'login') { console.log('Local smoke authentication'); process.exit(0); }
if (process.argv[2] !== 'app-server') process.exit(2);
const input = readline.createInterface({ input: process.stdin });
input.on('line', line => {
  const packet = JSON.parse(line); if (!packet.method || packet.id === undefined) return;
  const result = packet.method === 'thread/list' || packet.method === 'model/list' ? { data: [], nextCursor: null } : {};
  process.stdout.write(JSON.stringify({ id: packet.id, result }) + '\\n');
});
`);
  await writeFile(join(binaries, 'codex'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fake)} "$@"\n`); await chmod(join(binaries, 'codex'), 0o700);
  for (const command of ['gh', 'claude']) { await writeFile(join(binaries, command), '#!/bin/sh\nexit 1\n'); await chmod(join(binaries, command), 0o700); }
  await git(repository, 'init', '-b', 'main');
  await git(repository, 'config', 'user.name', 'Archive Smoke'); await git(repository, 'config', 'user.email', 'archive@example.invalid');
  await git(repository, 'config', 'commit.gpgsign', 'false'); await git(repository, 'config', 'core.hooksPath', '/dev/null');
  await writeFile(join(repository, 'file.txt'), 'Original content.\n'); await git(repository, 'add', '.'); await git(repository, 'commit', '-m', 'Create local archive fixture');
  let page = await launch();
  const opened = await page.evaluate(path => window.desktop.openRepository(path), repository);
  await until(() => client.call('desktop_state'), state => state.context?.workspacePath === opened.path && !state.busy, 'opened conversation');
  const edited = await page.evaluate(path => window.desktop.saveFile('file.txt', 'Saved Step content.\n', undefined, path), opened.path);
  const step = edited.steps.at(-1), oldId = (await client.call('desktop_state')).context.conversationId;
  assert.ok(step);
  await git(opened.path, 'commit', '--amend', '--allow-empty', '-m', 'Rewrite fixture history');
  const currentHead = await git(opened.path, 'rev-parse', 'HEAD');
  await writeFile(join(opened.path, 'file.txt'), 'Current disk content.\n'); await git(opened.path, 'add', 'file.txt');
  const index = await git(opened.path, 'diff', '--cached', '--binary');
  await until(() => client.call('desktop_state'), state => !state.busy && !state.repositorySnapshot.pending, 'idle after external HEAD change');
  const catalog = await client.rpc('tools/list', {}); assert.ok(catalog.tools.some(tool => tool.name === 'conversation_recover'));
  await assert.rejects(client.call('conversation_recover', { id: oldId }), /cancelled/);
  assert.equal((await client.call('desktop_state')).context.conversationId, oldId);
  assert.equal((await client.call('conversation_list')).find(item => item.id === oldId)?.archived, undefined);
  await application.evaluate(() => { globalThis.archiveSmokeAnswer = 1; });
  const continued = await client.call('conversation_recover', { id: oldId });
  assert.notEqual(continued.thread.localId, oldId);
  const state = await client.call('desktop_state');
  assert.equal(state.repository.head, currentHead); assert.notEqual(state.repository.path, opened.path);
  assert.equal((await client.call('conversation_runtimes')).find(item => item.workspacePath === opened.path)?.busy, false, 'Archive recovery releases the previous runtime.');
  assert.equal(await readFile(join(state.repository.path, 'file.txt'), 'utf8'), 'Current disk content.\n');
  assert.equal(await git(opened.path, 'diff', '--cached', '--binary'), index);
  const prompts = await application.evaluate(() => globalThis.archiveSmokePrompts);
  assert.equal(prompts.length, 2); assert.match(prompts[1].message, /invalidate the existing Steps/);
  assert.deepEqual(prompts[1].buttons, ['Cancel', 'Archive and continue']);

  async function inspectArchive() {
    const history = await client.call('conversation_select', { id: oldId });
    assert.equal(history.thread.archived.currentHead, currentHead);
    const archived = await client.call('desktop_state'); assert.equal(archived.repository.archived.previousHead, opened.head);
    await client.call('commit_signing_read', { workspacePath: archived.repository.path });
    const steps = await client.call('step_list'); assert.deepEqual(steps, edited.steps);
    const diff = await client.call('diff_read', { stepIds: [step.id], path: 'file.txt' }); assert.equal(diff.after, 'Saved Step content.\n');
    assert.equal(await client.call('file_read', { path: 'file.txt' }), 'Saved Step content.\n');
    await assert.rejects(client.call('step_summary_set', { stepId: step.id, summary: 'Blocked update' }), /archived/);
    await assert.rejects(client.call('agent_send', { prompt: 'Must not start an agent' }), /archived/);
    await assert.rejects(client.call('git_commit', { stepIds: [step.id], message: 'Must not commit' }), /archived/);
    await page.locator('[data-part="archive-banner"]').waitFor();
  }
  await inspectArchive();
  client.close(); client = undefined; await application.close(); application = undefined;
  page = await launch();
  await until(() => client.call('desktop_state'), state => state.context?.workspacePath === opened.path && !state.busy, 'restored archived conversation');
  await client.call('repository_open', { path: opened.path });
  await inspectArchive();
  assert.deepEqual(await application.evaluate(() => globalThis.archiveSmokePrompts), []);

  // A rewritten committed timeline follows the same confirmation flow when Push is the next action.
  const pushRoot = join(temporary, 'push-repository'), remote = join(temporary, 'origin.git');
  await mkdir(pushRoot); await git(pushRoot, 'init', '-b', 'main');
  await git(pushRoot, 'config', 'user.name', 'Archive Smoke'); await git(pushRoot, 'config', 'user.email', 'archive@example.invalid');
  await git(pushRoot, 'config', 'commit.gpgsign', 'false'); await git(pushRoot, 'config', 'core.hooksPath', '/dev/null');
  await writeFile(join(pushRoot, 'push.txt'), 'Base content.\n'); await git(pushRoot, 'add', '.'); await git(pushRoot, 'commit', '-m', 'Create push fixture');
  await git(pushRoot, 'init', '--bare', '-b', 'main', remote); await git(pushRoot, 'remote', 'add', 'origin', remote); await git(pushRoot, 'push', '-u', 'origin', 'main');
  const remoteHead = await git(remote, 'rev-parse', 'main');
  const pushOpened = await page.evaluate(path => window.desktop.openRepository(path), pushRoot);
  const pushEdit = await page.evaluate(path => window.desktop.saveFile('push.txt', 'Committed local content.\n', undefined, path), pushOpened.path);
  const committed = await page.evaluate(({ ids, path }) => window.desktop.commitSteps(ids, 'Record local work', path), { ids: pushEdit.steps.map(step => step.id), path: pushOpened.path });
  assert.ok(committed.steps.every(step => step.commitSha));
  const pushId = (await client.call('desktop_state')).context.conversationId;
  await git(pushOpened.path, 'commit', '--amend', '--allow-empty', '-m', 'Rewrite committed work as a rebase would');
  const rewrittenHead = await git(pushOpened.path, 'rev-parse', 'HEAD');
  assert.notEqual(rewrittenHead, committed.head);
  await until(() => client.call('desktop_state'), value => !value.busy && !value.repositorySnapshot.pending, 'idle committed rewrite');

  async function approvedMcpPush(duringConfirmation) {
    const result = client.call('git_operation', { operation: 'push' }).then(value => ({ value }), error => ({ error }));
    const approval = await until(() => page.evaluate(() => window.desktop.agentApproval()), value => value?.title.includes('git_operation'), 'MCP push confirmation');
    await page.evaluate(id => window.desktop.approveAgent(id, 'accept'), approval.id);
    if (duringConfirmation) await duringConfirmation();
    const outcome = await result;
    if (outcome.error) throw outcome.error;
    if (outcome.value?.deferred) {
      const operation = await until(() => client.call('operation_list').then(items => items.find(item => item.id === outcome.value.operation.id)),
        item => item && ['completed', 'failed', 'cancelled'].includes(item.status), 'deferred MCP Push');
      if (operation.status !== 'completed') throw new Error(operation.error ?? `Push ${operation.status}`);
      return operation.result;
    }
    return outcome.value;
  }

  await application.evaluate(() => { globalThis.archiveSmokeAnswer = 0; });
  await assert.rejects(page.evaluate(() => window.desktop.gitOperation('push')), /cancelled/);
  assert.equal(await git(remote, 'rev-parse', 'main'), remoteHead);
  assert.equal((await client.call('desktop_state')).context.conversationId, pushId);
  await application.evaluate(() => { globalThis.archiveSmokeAnswer = 1; globalThis.archiveSmokeHold = true; });
  await assert.rejects(approvedMcpPush(async () => {
    await until(() => application.evaluate(() => !!globalThis.archiveSmokeRelease), Boolean, 'held archive confirmation');
    assert.equal((await client.call('desktop_state')).busy, true, 'Recovery owns the conversation while awaiting confirmation.');
    await assert.rejects(page.evaluate(path => window.desktop.saveFile('push.txt', 'Must not save during recovery.\n', undefined, path), pushOpened.path), /busy/);
    await utimes(join(pushOpened.path, 'push.txt'), new Date(), new Date());
    await new Promise(resolve => setTimeout(resolve, 450));
    assert.equal((await client.call('desktop_state')).busy, true, 'Filesystem notifications cannot release the recovery reservation.');
    await application.evaluate(() => { globalThis.archiveSmokeHold = false; globalThis.archiveSmokeRelease(); });
  }), /Push was not performed/);
  const recovered = await client.call('desktop_state');
  assert.notEqual(recovered.context.conversationId, pushId); assert.equal(recovered.repository.head, rewrittenHead);
  assert.equal(await git(remote, 'rev-parse', 'main'), remoteHead, 'Confirmed recovery must not publish the new HEAD.');
  assert.equal((await client.call('conversation_list')).find(item => item.id === pushId).archived.currentHead, rewrittenHead);
  await approvedMcpPush();
  assert.equal(await git(remote, 'rev-parse', 'main'), rewrittenHead, 'Only the second explicit Push publishes the recovered HEAD.');
  assert.deepEqual(errors, []);
  console.log('HEAD archive smoke passed: confirmation, recovery, read-only MCP, frozen files, restart, and explicit Push after a committed rewrite.');
} catch (error) {
  console.error(error);
  throw error;
} finally {
  client?.close();
  if (application) {
    const stop = setTimeout(() => application.process().kill('SIGTERM'), 5_000);
    try { await application.close(); } finally { clearTimeout(stop); }
  }
  await rm(temporary, { recursive: true, force: true });
}

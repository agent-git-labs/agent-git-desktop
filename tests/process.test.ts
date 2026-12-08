import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { CodexHarness } from '../src/main/harness';
import { getCommandEnvironment, runCommand } from '../src/main/process';
import { t } from '../src/main/i18n';

const guiPath = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter);
const fakeCodex = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
if (process.env.AGENT_GIT_PROCESS_LOG) {
  appendFileSync(process.env.AGENT_GIT_PROCESS_LOG, JSON.stringify({ args: process.argv.slice(2), token: process.env.AGENT_GIT_PROCESS_TOKEN, path: process.env.PATH }) + '\\n');
}
if (process.argv[2] === '--version') {
  console.log('codex-cli test');
} else if (process.argv[2] === 'login' && process.argv[3] === 'status') {
  console.log('Logged in for the process test.');
} else if (process.argv[2] === '--environment') {
  console.log(JSON.stringify({ token: process.env.AGENT_GIT_PROCESS_TOKEN, path: process.env.PATH, executable: process.execPath }));
} else if (process.argv[2] === 'app-server') {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', line => {
    const packet = JSON.parse(line);
    if (packet.method === 'initialize') console.log(JSON.stringify({ id: packet.id, result: {} }));
    if (packet.method === 'model/list') console.log(JSON.stringify({ id: packet.id, result: { data: [{ id: 'test-model', model: 'test-model', displayName: 'Test model', description: process.env.AGENT_GIT_PROCESS_TOKEN }], nextCursor: null } }));
  });
} else {
  process.exitCode = 2;
}
`;

test('command output limits terminate a process that ignores SIGTERM and preserve the first failure', async () => {
  const started = performance.now();
  await assert.rejects(runCommand(process.execPath, ['-e', `
    process.on('SIGTERM', () => {});
    process.stdout.write('x'.repeat(2048));
    setTimeout(() => process.exit(), 10000);
  `], { maxBuffer: 1024, timeout: 1000 }), { message: t('harness.processOutputLimit', { command: process.execPath }) });
  assert.ok(performance.now() - started < 7000, 'SIGKILL must finish the command before its own exit timer.');
});

test('command timeouts terminate a process that ignores SIGTERM', async () => {
  const started = performance.now();
  await assert.rejects(runCommand(process.execPath, ['-e', `
    process.on('SIGTERM', () => {});
    setTimeout(() => process.exit(), 10000);
  `], { timeout: 1000 }), { message: t('harness.processTimedOut', { command: process.execPath }) });
  assert.ok(performance.now() - started < 7000, 'SIGKILL must finish the command before its own exit timer.');
});

test('command timeouts terminate descendants that keep the output pipes open', { skip: process.platform === 'win32' }, async () => {
  const started = performance.now();
  const descendant = `process.on('SIGTERM', () => {}); setTimeout(() => process.exit(), 10000);`;
  await assert.rejects(runCommand(process.execPath, ['-e', `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'inherit' });
    setTimeout(() => process.exit(), 10000);
  `], { timeout: 1000 }), { message: t('harness.processTimedOut', { command: process.execPath }) });
  assert.ok(performance.now() - started < 7000, 'SIGKILL must reach descendants after the direct child exits.');
});

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-process-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const nvm = join(directory, 'custom nvm');
  const bin = join(nvm, 'versions', 'node', 'v22.0.0', 'bin');
  const entrypoint = join(directory, 'npm package', 'codex.cjs');
  await mkdir(bin, { recursive: true });
  await mkdir(dirname(entrypoint), { recursive: true });
  await writeFile(entrypoint, fakeCodex);
  await chmod(entrypoint, 0o755);
  const executable = join(bin, 'codex');
  await symlink(entrypoint, executable);
  await symlink(process.execPath, join(bin, 'node'));
  return { directory, nvm, bin, executable, entrypoint };
}

function setEnvironment(t: TestContext, values: NodeJS.ProcessEnv) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test('an npm-style executable finds its sibling Node with a GUI PATH and preserves environment overrides', async t => {
  const { nvm, bin, executable } = await fixture(t);
  const before = { ...process.env };
  const overrides = { PATH: guiPath, NVM_DIR: nvm, AGENT_GIT_PROCESS_TOKEN: 'child-only value' };
  const env = await getCommandEnvironment(executable, overrides);
  const paths = env.PATH!.split(delimiter);
  assert.deepEqual(paths.slice(0, 4), guiPath.split(delimiter));
  assert.equal(paths[4], bin);
  assert.equal(paths.filter(path => path === bin).length, 1);
  const output = JSON.parse(await runCommand(executable, ['--environment'], { env }));
  assert.equal(output.token, overrides.AGENT_GIT_PROCESS_TOKEN);
  assert.equal(output.path, env.PATH);
  assert.equal(output.executable, await realpath(process.execPath));
  assert.deepEqual(overrides, { PATH: guiPath, NVM_DIR: nvm, AGENT_GIT_PROCESS_TOKEN: 'child-only value' });
  assert.deepEqual({ ...process.env }, before);
});

test('an explicit PATH keeps its Node selection ahead of the discovered fallback directories', async t => {
  const { directory, nvm, bin, executable } = await fixture(t);
  const selectedBin = join(directory, 'selected runtime');
  await mkdir(selectedBin, { recursive: true });
  const selectedNode = join(selectedBin, 'node');
  await writeFile(selectedNode, '#!/bin/sh\nprintf \'%s\\n\' \'Selected Node runtime\'\n');
  await chmod(selectedNode, 0o755);
  const env = await getCommandEnvironment(executable, { PATH: [selectedBin, guiPath].join(delimiter), NVM_DIR: nvm });
  assert.ok(env.PATH!.split(delimiter).indexOf(selectedBin) < env.PATH!.split(delimiter).indexOf(bin));
  assert.equal((await runCommand(executable, ['--version'], { env })).trim(), 'Selected Node runtime');
});

test('npm scripts lose local bins only when the workspace path contains a colon', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-git-npm-path-')); t.after(() => rm(root, { recursive: true, force: true }));
  const prepare = async (name: string) => {
    const cwd = join(root, name), bin = join(cwd, 'node_modules', '.bin', 'fixture-bin');
    await mkdir(dirname(bin), { recursive: true });
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ private: true, scripts: { verify: 'fixture-bin' } }));
    await writeFile(bin, '#!/bin/sh\nprintf fixture-ok\\n'); await chmod(bin, 0o755);
    return cwd;
  };
  const unsafe = await prepare('draft:example'), safe = await prepare('safe-example');
  await assert.rejects(runCommand('npm', ['run', 'verify'], { cwd: unsafe }));
  assert.match(await runCommand('npm', ['run', 'verify'], { cwd: safe }), /fixture-ok/);
});

test('Codex model discovery starts a real npm-style app-server without inheriting the Node installation PATH', async t => {
  const { nvm, executable } = await fixture(t);
  setEnvironment(t, { PATH: guiPath, NVM_DIR: nvm, AGENT_GIT_PROCESS_TOKEN: 'model discovery environment' });
  const before = { ...process.env };
  const harness = new CodexHarness(() => {}, { resolveExecutable: async () => executable, requestTimeoutMs: 3000, shutdownGraceMs: 100 });
  try {
    const models = await harness.models();
    assert.equal(models.length, 1);
    assert.equal(models[0].model, 'test-model');
    assert.equal(models[0].description, before.AGENT_GIT_PROCESS_TOKEN);
    assert.deepEqual({ ...process.env }, before);
  } finally {
    await harness.dispose();
  }
});

test('Codex status and models share the repaired environment when the launcher and Node are in different directories', async t => {
  const { directory, nvm, bin, entrypoint } = await fixture(t);
  const launcherBin = join(directory, 'custom npm prefix', 'bin');
  const log = join(directory, 'invocations.jsonl');
  await mkdir(launcherBin, { recursive: true });
  await symlink(entrypoint, join(launcherBin, 'codex'));
  setEnvironment(t, {
    PATH: [launcherBin, guiPath].join(delimiter), NVM_DIR: nvm,
    AGENT_GIT_PROCESS_TOKEN: 'shared environment', AGENT_GIT_PROCESS_LOG: log,
  });
  const before = { ...process.env };
  const harness = new CodexHarness(() => {}, { requestTimeoutMs: 3000, shutdownGraceMs: 100 });
  try {
    assert.deepEqual(await harness.status(), { id: 'codex', installed: true, authenticated: true, version: 'codex-cli test' });
    assert.equal((await harness.models())[0].description, before.AGENT_GIT_PROCESS_TOKEN);
    const invocations = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(invocations.map(entry => entry.args), [['--version'], ['login', 'status'], ['app-server', '--stdio']]);
    for (const invocation of invocations) {
      assert.equal(invocation.token, before.AGENT_GIT_PROCESS_TOKEN);
      assert.ok(invocation.path.split(delimiter).includes(bin));
      assert.equal(invocation.path.split(delimiter)[0], launcherBin);
    }
    assert.deepEqual({ ...process.env }, before);
  } finally {
    await harness.dispose();
  }
});

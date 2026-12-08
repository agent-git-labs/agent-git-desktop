import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { npmWorkspaceInstructions, prepareNpmWorkspace } from '../src/main/npm-workspace';

const exec = promisify(execFile);
test('the npm launcher repairs recursive scripts and preserves package binary precedence and the physical cwd', { skip: process.platform === 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-npm-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, "draft:old session's files"); await mkdir(cwd);
  const aliasParent = join(directory, "alias parent's space"); await mkdir(aliasParent);
  const nestedCwd = join(cwd, 'packages', 'nested package');
  for (const path of [cwd, join(cwd, 'packages', 'nested package')]) {
    await mkdir(join(path, 'node_modules', '.bin'), { recursive: true });
    const root = path === cwd;
    await writeFile(join(path, 'package.json'), JSON.stringify({ name: root ? 'workspace-root' : 'nested-package', private: true, ...(root ? { workspaces: ['packages/*'] } : {}), scripts: root ? {
      probe: 'root-probe && precedence-probe',
      prefix: 'npm --prefix "packages/nested package" run probe',
      equals: 'npm --prefix="packages/nested package" run probe',
      workspace: 'npm run probe -w nested-package',
      cd: 'cd "packages/nested package" && npm run probe',
      execpath: 'node "$npm_execpath" --prefix "packages/nested package" run probe',
      recurse: 'npm run prefix',
    } : { probe: 'nested-probe && precedence-probe && root-probe', fail: 'exit 37' } }));
    for (const name of [root ? 'root-probe' : 'nested-probe', 'precedence-probe']) {
      const binary = join(path, 'node_modules', '.bin', name);
      await writeFile(binary, `#!/bin/sh\nprintf "${root ? 'ROOT' : 'NESTED'}_${name}_OK\\n"\npwd -P\n`); await chmod(binary, 0o700);
    }
  }
  await assert.rejects(exec('npm', ['run', 'probe'], { cwd }), /root-probe/);
  const workspace = await prepareNpmWorkspace(cwd, aliasParent); assert.ok(workspace);
  assert.equal(await realpath(workspace.directory), await realpath(cwd));
  const root = await exec('/bin/sh', ['-c', `${workspace.command} probe`], { cwd });
  assert.match(root.stdout, /ROOT_root-probe_OK/); assert.ok(root.stdout.includes(await realpath(cwd)));
  const nested = await exec(workspace.launcher, ['--prefix', join(workspace.directory, 'packages', 'nested package'), 'run', 'probe'], { cwd });
  assert.match(nested.stdout, /NESTED_nested-probe_OK/); assert.ok(nested.stdout.includes(await realpath(nestedCwd)));
  const selectedWorkspace = await exec(workspace.launcher, ['--prefix', workspace.directory, 'run', 'probe', '-w', 'nested-package'], { cwd });
  assert.match(selectedWorkspace.stdout, /NESTED_nested-probe_OK/);
  for (const script of ['prefix', 'equals', 'workspace', 'cd', 'execpath', 'recurse']) {
    const result = await exec('/bin/sh', ['-c', `${workspace.command} ${script}`], { cwd });
    assert.match(result.stdout, /NESTED_nested-probe_OK/, script);
    assert.match(result.stdout, /NESTED_precedence-probe_OK/, script);
    assert.match(result.stdout, /ROOT_root-probe_OK/, script);
    assert.doesNotMatch(result.stdout, /ROOT_precedence-probe_OK/, script);
    assert.ok(result.stdout.includes(await realpath(nestedCwd)), script);
  }
  const loginShell = await exec('/bin/sh', ['-lc', `${workspace.command} recurse`], { cwd });
  assert.match(loginShell.stdout, /NESTED_nested-probe_OK/);
  await assert.rejects(exec(workspace.launcher, ['--prefix', nestedCwd, 'run', 'fail'], { cwd }), error => (error as { code?: number }).code === 37);
  await writeFile(join(nestedCwd, 'ordinary-node.cjs'), `const cp = require('node:child_process');\nif (cp.spawn.toString().includes('nextEnv')) process.exit(19);\ncp.spawnSync(process.execPath, ['-e', 'console.log("NODE_CHILD_OK")'], { stdio: 'inherit' });\n`);
  const packageJson = JSON.parse(await readFile(join(nestedCwd, 'package.json'), 'utf8'));
  packageJson.scripts.node = 'node ordinary-node.cjs';
  await writeFile(join(nestedCwd, 'package.json'), JSON.stringify(packageJson));
  const ordinaryNode = await exec(workspace.launcher, ['--prefix', nestedCwd, 'run', 'node'], { cwd });
  assert.match(ordinaryNode.stdout, /NODE_CHILD_OK/);
  assert.deepEqual(await prepareNpmWorkspace(cwd, aliasParent), workspace);
  await rm(workspace.directory);
  assert.deepEqual(await prepareNpmWorkspace(cwd, aliasParent), workspace);
  assert.match(npmWorkspaceInstructions(workspace), /do not move the worktree/);
  assert.equal(await prepareNpmWorkspace(directory, directory), undefined);
  assert.ok(await readFile(join(cwd, 'package.json'), 'utf8'));
});

test('npm compatibility refuses a replaced alias and a shared parent directory', { skip: process.platform === 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-npm-boundary-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, 'draft:old'), other = join(directory, 'other'); await mkdir(cwd); await mkdir(other);
  const workspace = await prepareNpmWorkspace(cwd, directory); assert.ok(workspace);
  await rm(workspace.directory); await symlink(other, workspace.directory);
  await assert.rejects(prepareNpmWorkspace(cwd, directory), /another location/);
  await chmod(join(directory, `agent-git-npm-${process.getuid?.() ?? 'user'}`), 0o755);
  await assert.rejects(prepareNpmWorkspace(cwd, directory), /not private/);
});

test('the launcher preserves npm lexical ancestor precedence for a symlinked package', { skip: process.platform === 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-npm-symlink-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, 'draft:old'), external = join(directory, 'external'), target = join(external, 'package');
  for (const root of [cwd, external]) {
    await mkdir(join(root, 'node_modules', '.bin'), { recursive: true });
    const binary = join(root, 'node_modules', '.bin', 'parent-probe');
    await writeFile(binary, `#!/bin/sh\nprintf '${root === cwd ? 'WORKTREE' : 'EXTERNAL'}_BINARY\\n'\n`);
    await chmod(binary, 0o700);
  }
  await mkdir(target); await symlink(target, join(cwd, 'linked'));
  await writeFile(join(target, 'package.json'), JSON.stringify({ name: 'linked-package', scripts: { probe: 'parent-probe' } }));
  const workspace = await prepareNpmWorkspace(cwd, directory); assert.ok(workspace);
  for (const npm of ['npm', workspace.launcher]) {
    const result = await exec(npm, ['--prefix', join(workspace.directory, 'linked'), 'run', 'probe'], { cwd });
    assert.match(result.stdout, /WORKTREE_BINARY/);
    assert.doesNotMatch(result.stdout, /EXTERNAL_BINARY/);
  }
});

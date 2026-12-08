import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const script = resolve('scripts/check-version.mjs');
const { parseVersion, compareVersions, checkVersion } = await import(pathToFileURL(script).href) as {
  parseVersion(value: unknown): unknown;
  compareVersions(left: string, right: string): number;
  checkVersion(options: { cwd: string; base?: string; tag?: string }): Promise<string>;
};
const execute = promisify(execFile);

async function fixture(t: TestContext, version = '1.2.3') {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-git-version-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const manifests = async (next: unknown, top = next, root = next) => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'version-fixture', version: next }));
    await writeFile(join(cwd, 'package-lock.json'), JSON.stringify({ name: 'version-fixture', version: top, lockfileVersion: 3, packages: { '': { version: root } } }));
  };
  await manifests(version);
  const git = async (...args: string[]) => (await execute('git', args, { cwd })).stdout.trim();
  const commit = async () => {
    await git('add', 'package.json', 'package-lock.json');
    await git('-c', 'commit.gpgsign=false', '-c', 'user.name=Version Test', '-c', 'user.email=version@example.invalid', 'commit', '-m', 'Record the version baseline');
    return git('rev-parse', 'HEAD');
  };
  const cli = (args: string[] = [], output?: string) => execute(process.execPath, [script, ...args], { cwd, env: { ...process.env, GITHUB_OUTPUT: output } });
  return { cwd, manifests, git, commit, cli };
}

test('strict SemVer accepts valid prerelease and build identifiers but rejects ambiguous formats', () => {
  for (const version of ['0.0.0', '1.2.3', '1.2.3-0', '1.2.3-alpha.1', '1.2.3-01a', '1.2.3-a-b.2+build.007', '1.2.3+001', '900719925474099312345.0.0']) assert.doesNotThrow(() => parseVersion(version), version);
  for (const version of ['', 'v1.2.3', '=1.2.3', '1', '1.2', '1.2.3.4', '01.2.3', '1.02.3', '1.2.03', '1.2.3-01', '1.2.3-alpha.01', '1.2.3-alpha..1', '1.2.3+', '1.2.3+build..1', '1.2.3-α', ' 1.2.3', '1.2.3 ', '1.2.3\n', '1.2.3\r\n', null, 123]) assert.throws(() => parseVersion(version), /strict SemVer/, String(version));
});

test('SemVer precedence follows numeric, lexical, prerelease, and build metadata rules without rounding', () => {
  const sequence = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.1.0', '2.0.0'];
  for (let index = 1; index < sequence.length; index++) {
    assert.equal(compareVersions(sequence[index - 1], sequence[index]), -1);
    assert.equal(compareVersions(sequence[index], sequence[index - 1]), 1);
  }
  assert.equal(compareVersions('1.2.3+first', '1.2.3+second'), 0);
  assert.equal(compareVersions('1.2.3-rc.1+first', '1.2.3-rc.1+second'), 0);
  assert.equal(compareVersions('1.2.3-A', '1.2.3-a'), -1);
  assert.equal(compareVersions('1.2.3-99999999999999999999', '1.2.3-alpha'), -1);
  assert.equal(compareVersions('9007199254740992.0.0', '9007199254740993.0.0'), -1);
  assert.equal(compareVersions('1.2.3-9007199254740992', '1.2.3-9007199254740993'), -1);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
});

test('the CLI validates all manifest versions and writes the version output only after success', async t => {
  const { cwd, manifests, cli } = await fixture(t, '1.2.3-rc.1+build.2');
  const output = join(cwd, 'github-output');
  await writeFile(output, 'existing=value\n');
  const result = await cli([], output);
  assert.equal(result.stdout, 'Version check passed: 1.2.3-rc.1+build.2\n');
  assert.equal(result.stderr, '');
  assert.equal(await readFile(output, 'utf8'), 'existing=value\nversion=1.2.3-rc.1+build.2\n');
  await manifests('1.2.3', '1.2.4');
  await assert.rejects(cli([], output), /package-lock.json version must exactly match/);
  assert.equal(await readFile(output, 'utf8'), 'existing=value\nversion=1.2.3-rc.1+build.2\n');
});

test('missing, invalid, and drifting lockfile root versions fail independently', async t => {
  const { cwd, manifests } = await fixture(t);
  for (const [version, top, root, message] of [
    ['1.2.3', '1.2.3', '1.2.4', /packages\[""\] version/],
    ['1.2.3', '1.2.3+build', '1.2.3', /package-lock.json version/],
    ['1.2.3', '1.2.3', null, /packages\[""\] version/],
    ['v1.2.3', 'v1.2.3', 'v1.2.3', /strict SemVer/],
  ] as const) {
    await manifests(version, top, root);
    await assert.rejects(checkVersion({ cwd }), message);
  }
  await manifests('1.2.3');
  await writeFile(join(cwd, 'package-lock.json'), '{}');
  await assert.rejects(checkVersion({ cwd }), /package-lock.json version/);
  await writeFile(join(cwd, 'package-lock.json'), JSON.stringify({ version: '1.2.3' }));
  await assert.rejects(checkVersion({ cwd }), /packages\[""\] version/);
  await writeFile(join(cwd, 'package-lock.json'), '{invalid');
  await assert.rejects(checkVersion({ cwd }), /Cannot read .*package-lock.json/);
});

test('a Git baseline permits equal precedence and increases while rejecting downgrades', async t => {
  const { cwd, manifests, git, commit } = await fixture(t, '1.2.3-rc.2+base');
  await git('init', '-q', '-b', 'main'); const base = await commit();
  for (const version of ['1.2.3-rc.2+next', '1.2.3-rc.11', '1.2.3', '1.3.0-alpha']) {
    await manifests(version); assert.equal(await checkVersion({ cwd, base }), version);
  }
  for (const version of ['1.2.2', '1.2.3-rc.1', '1.2.3-beta.99']) {
    await manifests(version); await assert.rejects(checkVersion({ cwd, base }), /lower than base version 1.2.3-rc.2\+base/);
  }
  await manifests('1.2.3'); await commit();
  await manifests('1.2.3-rc.99'); await assert.rejects(checkVersion({ cwd, base: 'HEAD' }), /downgrades are not allowed/);
  await manifests('1.2.3'); assert.equal(await checkVersion({ cwd, base: 'main' }), '1.2.3');
});

test('unknown Git baselines and missing or invalid baseline manifests fail instead of skipping comparison', async t => {
  const { cwd, manifests, git, commit } = await fixture(t);
  await git('init', '-q', '-b', 'main');
  await assert.rejects(checkVersion({ cwd, base: 'missing' }), /Cannot resolve base reference/);
  await assert.rejects(checkVersion({ cwd, base: '--help' }), /valid Git reference/);
  await assert.rejects(checkVersion({ cwd, base: 'HEAD\n' }), /valid Git reference/);
  await manifests('v1.2.3'); const invalid = await commit();
  await manifests('1.2.3'); await assert.rejects(checkVersion({ cwd, base: invalid }), /Base package.json version .*strict SemVer/);
  await git('rm', '-f', 'package.json'); await git('-c', 'commit.gpgsign=false', '-c', 'user.name=Version Test', '-c', 'user.email=version@example.invalid', 'commit', '-m', 'Remove the manifest fixture');
  await manifests('1.2.3'); await assert.rejects(checkVersion({ cwd, base: 'HEAD' }), /Cannot read package.json from base commit/);
});

test('release tags exactly match the current version including prerelease and build metadata', async t => {
  const { cwd, cli } = await fixture(t, '1.2.3-rc.1+build.2');
  assert.match((await cli(['--tag', 'v1.2.3-rc.1+build.2'])).stdout, /Version check passed/);
  for (const tag of ['1.2.3-rc.1+build.2', 'v1.2.3', 'v1.2.3-rc.1', 'v1.2.3-rc.1+build.3', 'v1.2.3-rc.1+build.2\n']) {
    await assert.rejects(checkVersion({ cwd, tag }), /Release tag must exactly match/);
  }
});

test('the CLI accepts a real base SHA and rejects unknown, missing, or repeated arguments', async t => {
  const { cwd, git, commit, cli } = await fixture(t);
  await git('init', '-q', '-b', 'main'); const base = await commit();
  assert.match((await cli(['--base', base, '--tag', 'v1.2.3'])).stdout, /Version check passed: 1.2.3/);
  for (const args of [['--unknown'], ['--base'], ['--tag'], ['--base', '--tag', 'v1.2.3'], ['--base', base, '--base', base], ['--tag', 'v1.2.3', '--tag', 'v1.2.3'], ['unexpected']]) {
    await assert.rejects(cli(args), /Unknown argument|requires a value|must not be repeated/);
  }
  const sentinel = join(cwd, 'should-not-exist');
  await assert.rejects(cli(['--base', `HEAD; touch ${sentinel}`]), /Cannot resolve base reference/);
  await assert.rejects(readFile(sentinel), { code: 'ENOENT' });
});

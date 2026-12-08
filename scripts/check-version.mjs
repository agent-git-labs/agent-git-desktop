import { execFile } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parseVersion(value, source = 'Version') {
  const match = typeof value === 'string' ? versionPattern.exec(value) : null;
  const prerelease = match?.[4]?.split('.') ?? [];
  if (!match || match[0] !== value || prerelease.some(part => /^0[0-9]+$/.test(part))) {
    throw new Error(`${source} must be a strict SemVer value such as 1.2.3 or 1.2.3-rc.1, without a prefix or whitespace.`);
  }
  return { core: match.slice(1, 4), prerelease };
}

// Compare decimal strings without losing precision for large SemVer identifiers.
function compareNumber(left, right) {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

export function compareVersions(left, right) {
  const a = parseVersion(left), b = parseVersion(right);
  for (let index = 0; index < a.core.length; index++) {
    const order = compareNumber(a.core[index], b.core[index]);
    if (order) return order;
  }
  if (!a.prerelease.length || !b.prerelease.length) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length ? -1 : 1;
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index++) {
    const partA = a.prerelease[index], partB = b.prerelease[index];
    if (partA === undefined || partB === undefined) return partA === undefined ? -1 : 1;
    if (partA === partB) continue;
    const numericA = /^[0-9]+$/.test(partA), numericB = /^[0-9]+$/.test(partB);
    if (numericA && numericB) return compareNumber(partA, partB);
    if (numericA !== numericB) return numericA ? -1 : 1;
    return partA < partB ? -1 : 1;
  }
  return 0;
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { throw new Error(`Cannot read ${path}: ${error.message}`); }
}

async function baseVersion(cwd, ref) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-') || /[\0\r\n]/.test(ref)) throw new Error('Provide a valid Git reference for --base.');
  const options = { cwd, encoding: 'utf8', timeout: 15_000, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } };
  let commit;
  try {
    const result = await execute('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], options);
    commit = result.stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error('Invalid commit ID.');
  } catch { throw new Error(`Cannot resolve base reference ${JSON.stringify(ref)}. Fetch its commit before checking versions.`); }
  let manifest;
  try { manifest = JSON.parse((await execute('git', ['show', `${commit}:package.json`], options)).stdout); }
  catch { throw new Error(`Cannot read package.json from base commit ${commit}.`); }
  parseVersion(manifest?.version, `Base package.json version (${commit})`);
  return manifest.version;
}

export async function checkVersion({ cwd = process.cwd(), base, tag } = {}) {
  const [manifest, lock] = await Promise.all([readJson(resolve(cwd, 'package.json')), readJson(resolve(cwd, 'package-lock.json'))]);
  const version = manifest?.version;
  parseVersion(version, 'package.json version');
  if (lock?.version !== version) throw new Error(`package-lock.json version must exactly match package.json (${version}).`);
  if (lock?.packages?.['']?.version !== version) throw new Error(`package-lock.json packages[""] version must exactly match package.json (${version}).`);
  const previous = base === undefined ? undefined : await baseVersion(cwd, base);
  if (previous !== undefined && compareVersions(version, previous) < 0) throw new Error(`Version ${version} is lower than base version ${previous}. Version downgrades are not allowed.`);
  if (tag !== undefined && tag !== `v${version}`) throw new Error(`Release tag must exactly match v${version}; received ${JSON.stringify(tag)}.`);
  return version;
}

function argumentsFor(args) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag !== '--base' && flag !== '--tag') throw new Error(`Unknown argument ${JSON.stringify(flag)}. Usage: node scripts/check-version.mjs [--base <git-ref>] [--tag <tag>]`);
    const key = flag.slice(2), value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value.`);
    if (Object.hasOwn(options, key)) throw new Error(`${flag} must not be repeated.`);
    options[key] = value;
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const version = await checkVersion(argumentsFor(process.argv.slice(2)));
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `version=${version}\n`);
    console.log(`Version check passed: ${version}`);
  } catch (error) {
    console.error(`Version check failed: ${error.message}`);
    process.exitCode = 1;
  }
}

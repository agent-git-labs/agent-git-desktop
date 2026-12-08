import { t } from './i18n';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PullRequest } from '../shared/types';
import { isCommitId, isValidBranchName } from '../shared/branch-name';
import { resolveCommand, runCommand } from './process';

export interface GitHubRepository { host: string; owner: string; name: string }
export interface GitHubStatus { installed: boolean; authenticated: boolean; detail?: string }
export interface CreatePullRequestInput { title: string; body: string; draft: boolean; base?: string }

/** Normalize a Git network remote without returning embedded credentials. */
export function parseGitHubRemote(remote: string): GitHubRepository {
  if (typeof remote !== 'string' || remote.length > 8192 || /[\u0000-\u001f\u007f]/.test(remote.trim())) throw new Error(t('github.invalidRemote'));
  const value = remote.trim();
  let host: string;
  let path: string;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error(t('github.invalidRemote')); }
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) throw new Error(t('github.invalidRemote'));
    if (url.search || url.hash || (['https:', 'http:'].includes(url.protocol) && url.port)) throw new Error(t('github.invalidRemote'));
    host = url.hostname;
    path = url.pathname;
  } else {
    const match = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(value);
    if (!match) throw new Error(t('github.invalidRemote'));
    host = match[1];
    path = match[2];
  }
  const parts = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '').split('/');
  if (host.length > 253 || !host.includes('.') || !host.split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label)) || parts.length !== 2 || parts.some(part => !/^[\w.-]+$/.test(part) || part === '.' || part === '..')) {
    throw new Error(t('github.unrecognizedRemote'));
  }
  return { host: host.toLowerCase(), owner: parts[0], name: parts[1] };
}

export async function repositoryAt(cwd: string, remoteName = 'origin'): Promise<GitHubRepository> {
  if (typeof remoteName !== 'string' || !remoteName || remoteName.length > 256 || remoteName.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(remoteName)) throw new Error(t('github.invalidRemote'));
  let remote: string;
  // Pull requests and checks belong to the publishing destination, including an explicit push URL.
  try { remote = await runCommand('git', ['remote', 'get-url', '--push', remoteName], { cwd }); }
  catch { throw new Error(t('github.missingOrigin')); }
  return parseGitHubRemote(remote);
}

const repoArgument = (repo: GitHubRepository) => `${repo.host}/${repo.owner}/${repo.name}`;
const loginInstruction = (host: string) => t('github.loginInstruction', { host });
const ghEnvironment = { GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1', GH_REPO: undefined };

async function ghExecutable(): Promise<string> {
  const gh = await resolveCommand('gh');
  if (!gh) throw new Error(t('github.cliMissing'));
  return gh;
}

function explainGhError(error: unknown, host: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (/HTTP 401|bad credentials|authentication|not logged|not authenticated|auth login|token.*(?:invalid|expired)/i.test(message)) {
    return new Error(t('github.authExpired', { instruction: loginInstruction(host) }));
  }
  return new Error(message);
}

async function ghRun(gh: string, args: string[], cwd: string | undefined, host: string): Promise<string> {
  try { return await runCommand(gh, args, { cwd, env: { ...ghEnvironment, GH_HOST: host }, timeout: 45000 }); }
  catch (error) { throw explainGhError(error, host); }
}

/** With a selected repository, check only the account for its publishing host. */
export async function githubStatus(cwd?: string, remote?: string): Promise<GitHubStatus> {
  const gh = await resolveCommand('gh');
  if (!gh) return { installed: false, authenticated: false, detail: t('github.installCli') };
  let host = 'github.com';
  if (cwd) {
    try { host = (await repositoryAt(cwd, remote)).host; }
    catch (error) { return { installed: true, authenticated: false, detail: error instanceof Error ? error.message : String(error) }; }
  }
  try {
    await runCommand(gh, ['auth', 'status', '--active', '--hostname', host], { cwd, env: { ...ghEnvironment, GH_HOST: host }, timeout: 15000 });
    return { installed: true, authenticated: true, detail: host };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const connectionFailure = /error connecting|could not resolve|connection refused|network is unreachable|timed out|TLS handshake/i.test(message);
    return { installed: true, authenticated: false, detail: connectionFailure ? t('github.connectionFailed', { host }) : t('github.authFailed', { host, instruction: loginInstruction(host) }) };
  }
}

export function parsePullRequests(value: unknown): PullRequest[] {
  if (!Array.isArray(value)) throw new Error(t('github.invalidPrList'));
  return value.map((row: unknown) => {
    if (typeof row !== 'object' || row === null) throw new Error(t('github.invalidPrData'));
    const data = row as Record<string, unknown>;
    if (!Number.isSafeInteger(data.number) || typeof data.title !== 'string' || typeof data.state !== 'string'
      || typeof data.url !== 'string' || typeof data.headRefName !== 'string' || typeof data.isDraft !== 'boolean') {
      throw new Error(t('github.missingPrFields'));
    }
    const author = data.author && typeof data.author === 'object' ? (data.author as Record<string, unknown>).login : null;
    return {
      number: data.number as number, title: data.title, state: data.state, url: data.url,
      headRefName: data.headRefName, isDraft: data.isDraft, author: typeof author === 'string' ? author : t('github.unknownAuthor'),
      ...(typeof data.headRefOid === 'string' && isCommitId(data.headRefOid) ? { headRefOid: data.headRefOid } : {}),
      ...(typeof data.isCrossRepository === 'boolean' ? { isCrossRepository: data.isCrossRepository } : {}),
      baseRefName: typeof data.baseRefName === 'string' ? data.baseRefName : undefined,
      mergeable: data.mergeable === 'MERGEABLE' || data.mergeable === 'CONFLICTING' ? data.mergeable : 'UNKNOWN',
    };
  });
}

export async function listPullRequests(cwd: string, remote?: string): Promise<PullRequest[]> {
  const [gh, repo] = await Promise.all([ghExecutable(), repositoryAt(cwd, remote)]);
  const output = await ghRun(gh, ['pr', 'list', '--repo', repoArgument(repo), '--state', 'open', '--limit', '100', '--json', 'number,title,state,url,headRefName,headRefOid,isCrossRepository,baseRefName,mergeable,author,isDraft'], cwd, repo.host);
  return parsePullRequests(JSON.parse(output));
}

export function validatePullRequestInput(input: CreatePullRequestInput): void {
  if (!input || typeof input.title !== 'string' || typeof input.body !== 'string' || typeof input.draft !== 'boolean') throw new Error(t('github.invalidPrInput'));
  if (!input.title.trim()) throw new Error(t('github.titleRequired'));
  if (/[\r\n]/.test(input.title)) throw new Error(t('github.singleLineTitle'));
  if (input.base !== undefined && (typeof input.base !== 'string' || !isValidBranchName(input.base))) throw new Error('Invalid pull request base branch.');
}

/** Explicit --head prevents gh from pushing a branch as part of PR creation. */
export async function createPullRequest(cwd: string, input: CreatePullRequestInput, target?: { remote: string; branch: string }): Promise<string> {
  validatePullRequestInput(input);
  const [gh, repo] = await Promise.all([ghExecutable(), repositoryAt(cwd, target?.remote)]);
  let branch: string;
  try { branch = (await runCommand('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd })).trim(); }
  catch { throw new Error(t('github.detachedHead')); }
  if (target) branch = target.branch;
  const head = (await runCommand('git', ['rev-parse', 'HEAD'], { cwd })).trim();
  let remoteHead: string;
  try {
    remoteHead = (await ghRun(gh, ['api', '--hostname', repo.host, `repos/${repo.owner}/${repo.name}/git/ref/heads/${encodeURIComponent(branch)}`, '--jq', '.object.sha'], cwd, repo.host)).trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/HTTP 404|not found/i.test(message)) throw new Error(t('github.remoteBranchMissing'));
    throw error;
  }
  if (head !== remoteHead) throw new Error(t('github.remoteHeadMismatch'));

  const directory = await mkdtemp(join(tmpdir(), 'agent-git-pr-'));
  try {
    const bodyFile = join(directory, 'body.md');
    await writeFile(bodyFile, input.body, { encoding: 'utf8', mode: 0o600 });
    const args = ['pr', 'create', '--repo', repoArgument(repo), '--head', branch, '--title', input.title.trim(), '--body-file', bodyFile];
    if (input.base) args.push('--base', input.base);
    if (input.draft) args.push('--draft');
    const output = await ghRun(gh, args, cwd, repo.host);
    const url = output.trim().split('\n').find(line => /^https?:\/\//.test(line));
    if (!url) throw new Error(t('github.missingPrUrl'));
    return url;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

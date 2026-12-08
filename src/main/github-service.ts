import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { GitHubAccounts, GitHubCommandInput, GitHubCommandResult, GitHubLogin, PullRequestCheck, WorkflowAnnotation, WorkflowJob, WorkflowRun, WorkflowRunDetail } from '../shared/github-types';
import { getCommandEnvironment, resolveCommand } from './process';
import { repositoryAt, type GitHubRepository } from './github';
import { t } from './i18n';

const environment = { GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', PAGER: 'cat', NO_COLOR: '1', GH_FORCE_TTY: undefined, GH_HOST: undefined, GH_REPO: undefined, GH_EDITOR: '/usr/bin/false', GH_BROWSER: '/usr/bin/false' };
const runFields = 'databaseId,displayTitle,workflowName,headBranch,headSha,status,conclusion,event,url,createdAt,updatedAt';
type Result = { stdout: string; stderr: string; code: number };
export type GitHubRunner = (args: string[], options?: { cwd?: string; host?: string; timeout?: number }) => Promise<Result>;

export function normalizeGitHubHost(value: string): string {
  if (typeof value !== 'string') throw new Error('A GitHub hostname is required.');
  const host = value.trim().toLowerCase();
  if (host.length > 253 || !host.includes('.') || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw new Error('Enter a hostname such as github.com or github.example.com, without a URL path.');
  return host;
}

export function redactGitHubOutput(value: string): string {
  return value.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '[redacted]')
    .replace(/(Authorization:\s*(?:Bearer|token)\s+)[^\s"']+/gi, '$1[redacted]')
    .replace(/((?:"?(?:access_token|refresh_token|oauth_token)"?)\s*[:=]\s*"?)[^\s",}]+/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@');
}

async function execute(args: string[], options: { cwd?: string; host?: string; timeout?: number } = {}): Promise<Result> {
  const command = await resolveCommand('gh');
  if (!command) throw new Error('GitHub CLI is not installed. Install gh to connect GitHub.');
  const env = await getCommandEnvironment(command, { ...environment, ...(options.host ? { GH_HOST: options.host } : {}) });
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', bytes = 0, failure: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (message: string) => { failure = new Error(message); child.kill('SIGTERM'); killTimer ??= setTimeout(() => child.kill('SIGKILL'), 2000); killTimer.unref(); };
    const timer = setTimeout(() => stop('GitHub CLI timed out.'), options.timeout ?? 45000);
    const collect = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 16 * 1024 * 1024) { stop('GitHub CLI output exceeded 16 MiB. Narrow the query.'); return; }
      if (stream === 'stdout') stdout += chunk.toString(); else stderr += chunk.toString();
    };
    child.stdout.on('data', collect('stdout')); child.stderr.on('data', collect('stderr'));
    const cleanup = () => { clearTimeout(timer); if (killTimer) clearTimeout(killTimer); };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', code => { cleanup(); if (failure) reject(failure); else resolve({ stdout: redactGitHubOutput(stdout), stderr: redactGitHubOutput(stderr), code: code ?? 1 }); });
  });
}

function successful(result: Result, host?: string): string {
  if (result.code !== 0) {
    const message = redactGitHubOutput(result.stderr || `GitHub CLI exited with ${result.code}.`);
    if (host && /HTTP 401|bad credentials|authentication|not logged|not authenticated|auth login|token.*(?:invalid|expired)/i.test(message)) throw new Error(t('github.authExpired', { instruction: t('github.loginInstruction', { host }) }));
    throw new Error(message);
  }
  return result.stdout;
}

export function parseGitHubAccounts(value: unknown): GitHubAccounts['accounts'] {
  if (!value || typeof value !== 'object' || !('hosts' in value)) throw new Error('GitHub returned an invalid account list.');
  const hosts = (value as { hosts: unknown }).hosts;
  if (!hosts || typeof hosts !== 'object' || Array.isArray(hosts)) throw new Error('GitHub returned an invalid host list.');
  return Object.entries(hosts).flatMap(([name, rows]) => {
    const host = normalizeGitHubHost(name);
    if (!Array.isArray(rows)) return [];
    return rows.filter(row => row && typeof row.login === 'string').map(row => ({ host, login: row.login, active: row.active === true, authenticated: row.state === 'success', gitProtocol: typeof row.gitProtocol === 'string' ? row.gitProtocol : '', ...(row.error ? { error: redactGitHubOutput(String(row.error)) } : {}) }));
  });
}

function text(value: unknown): string { return typeof value === 'string' ? value : ''; }
function numericId(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) throw new Error('A positive GitHub run or pull request ID is required.');
  return Number(value);
}
export function parseWorkflowRuns(value: unknown): WorkflowRun[] {
  if (!Array.isArray(value)) throw new Error('GitHub returned an invalid workflow list.');
  return value.map(row => {
    if (!row || typeof row !== 'object') throw new Error('GitHub returned invalid workflow data.');
    return { databaseId: numericId(row.databaseId), displayTitle: text(row.displayTitle), workflowName: text(row.workflowName), headBranch: text(row.headBranch), headSha: text(row.headSha), status: text(row.status), conclusion: text(row.conclusion), event: text(row.event), url: text(row.url), createdAt: text(row.createdAt), updatedAt: text(row.updatedAt) };
  });
}

/** Keep a small, bounded set of failure annotations so a pre-runner billing block surfaces without flooding the panel. */
export function parseWorkflowAnnotations(value: unknown): WorkflowAnnotation[] {
  if (!Array.isArray(value)) return [];
  const levels = new Set(['failure', 'warning', 'notice']);
  return value
    .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object' && !Array.isArray(row))
    .map(row => ({ level: levels.has(String(row.annotation_level)) ? row.annotation_level as WorkflowAnnotation['level'] : 'notice', message: redactGitHubOutput(text(row.message)).slice(0, 2000), title: redactGitHubOutput(text(row.title)).slice(0, 300), path: text(row.path).slice(0, 300) }))
    .filter(annotation => annotation.level === 'failure' && annotation.message)
    .slice(0, 5);
}

/** Parse only the browser verification URL and one-time code; tokens never enter app state. */
export function loginProgress(output: string, host: string): Pick<GitHubLogin, 'deviceCode' | 'verificationUrl'> {
  const clean = output.replace(/\x1b\[[0-9;]*m/g, '');
  const deviceCode = /(?:one.time code|device code|code:)\s*:?\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i.exec(clean)?.[1];
  const urls = clean.match(/https:\/\/[^\s<>"']+/g) ?? [];
  const verificationUrl = urls.map(value => value.replace(/[).,;]+$/, '')).find(value => {
    try { const url = new URL(value); return url.hostname === host && !url.username && !url.password && url.pathname.startsWith('/login/'); } catch { return false; }
  });
  return { ...(deviceCode ? { deviceCode } : {}), ...(verificationUrl ? { verificationUrl } : {}) };
}

const readCommands: Record<string, string[]> = { pr: ['list', 'view', 'checks', 'diff', 'status'], issue: ['list', 'view', 'status'], run: ['list', 'view'], workflow: ['list', 'view'], repo: ['view'], search: ['code', 'issues', 'prs', 'repos', 'commits'] };
const writeCommands: Record<string, string[]> = { pr: ['comment', 'edit', 'ready', 'review', 'close', 'reopen'], issue: ['create', 'comment', 'edit', 'close', 'reopen'], run: ['rerun', 'cancel'], workflow: ['run'] };
const blockedFlags = new Set(['--repo', '-R', '--hostname', '--host', '--web', '-w', '--browser', '--input', '--body-file', '--template', '-t', '--editor', '-e', '--jq', '--watch', '--output', '--show-token', '--with-token', '--header', '-H', '--cache', '--paginate', '--slurp', '--include', '-i', '--recover']);
const literalValueFlags = new Set(['--body', '-b', '--title', '--search']);

/** Expose useful gh commands without allowing extensions, aliases, shell execution, or credential export. */
export function validateGitHubCommand(input: GitHubCommandInput): { args: string[]; readOnly: boolean; api: boolean } {
  if (!input || !Array.isArray(input.args) || input.args.length < 2 || input.args.length > 100 || input.args.some(arg => typeof arg !== 'string' || arg.includes('\0') || arg.length > 100000)) throw new Error('Provide a bounded gh argument array.');
  const args = [...input.args];
  const [group, command] = args;
  if (input.host !== undefined) normalizeGitHubHost(input.host);
  const api = group === 'api';
  let readOnly = Boolean(readCommands[group]?.includes(command));
  if (api) {
    if (command.startsWith('/') || !/^[a-z][a-z0-9_/-]*(?:\?[^\s]*)?$/i.test(command) || command.includes('..') || /(?:^|\/)graphql(?:$|\?)/i.test(command)) throw new Error('gh api accepts a relative REST endpoint. GraphQL and absolute URLs are not exposed.');
    if (args.length !== 2) throw new Error('gh api is read-only here; encode GET query parameters in the endpoint.');
    readOnly = true;
  } else if (!readOnly && !writeCommands[group]?.includes(command)) throw new Error('This gh command is not exposed. Use the dedicated login or pull_request_create tools.');
  for (let i = 2; i < args.length; i++) {
    const arg = args[i];
    const flag = arg.split('=')[0];
    if (literalValueFlags.has(flag)) {
      if (!arg.includes('=')) {
        if (i + 1 >= args.length) throw new Error(`Missing value for ${flag}.`);
        ++i;
      }
      continue;
    }
    if (/^-b.+/.test(arg)) continue;
    if (['pr', 'issue', 'repo'].includes(group) && /^https?:\/\//i.test(arg)) throw new Error('Use a pull request or issue number in the selected repository instead of a URL.');
    if (blockedFlags.has(flag) || /^-(?:R|H|t|q|F|f|w|e)[^-].*/.test(arg) || ['--field', '--raw-field', '-f', '-F', '-q'].includes(flag) || arg.startsWith('@') || arg === '--') throw new Error(`The flag or file reference ${flag} is not exposed by gh_execute.`);
  }
  if (!readOnly) {
    if (input.confirmWrite !== true) throw new Error('This command changes GitHub. Set confirmWrite only for an explicit user-requested action.');
  }
  return { args, readOnly, api };
}

export class GitHubService {
  private readonly logins = new Map<string, { value: GitHubLogin; child: ChildProcess; timer: ReturnType<typeof setTimeout> }>();
  constructor(private readonly runner: GitHubRunner = execute) {}

  async accounts(cwd?: string, remote?: string): Promise<GitHubAccounts> {
    const currentHost = cwd ? await repositoryAt(cwd, remote).then(repo => repo.host).catch(() => undefined) : undefined;
    try {
      const result = await this.runner(['auth', 'status', '--json', 'hosts'], { timeout: 20000 });
      if (!result.stdout.trim()) successful(result);
      return { installed: true, accounts: parseGitHubAccounts(JSON.parse(result.stdout)), currentHost };
    }
    catch (error) { return { installed: Boolean(await resolveCommand('gh')), accounts: [], currentHost, error: redactGitHubOutput(error instanceof Error ? error.message : String(error)) }; }
  }

  async loginStart(value: string): Promise<GitHubLogin> {
    const host = normalizeGitHubHost(value);
    const existing = [...this.logins.values()].find(entry => entry.value.host === host && ['starting', 'waiting'].includes(entry.value.state));
    if (existing) return { ...existing.value };
    const command = await resolveCommand('gh');
    if (!command) throw new Error('GitHub CLI is not installed.');
    const env = await getCommandEnvironment(command, { ...environment, GH_HOST: host, GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GH_ENTERPRISE_TOKEN: undefined, GITHUB_ENTERPRISE_TOKEN: undefined, GH_BROWSER: '/usr/bin/true' });
    const id = randomUUID();
    const child = spawn(command, ['auth', 'login', '--hostname', host, '--git-protocol', 'https', '--web', '--skip-ssh-key'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const login: GitHubLogin = { id, host, state: 'starting', startedAt: new Date().toISOString() };
    const timer = setTimeout(() => { login.state = 'failed'; login.detail = 'GitHub authorization timed out. Start again to get a new device code.'; this.stopLogin(id); }, 15 * 60 * 1000);
    timer.unref();
    this.logins.set(id, { value: login, child, timer });
    let output = '';
    const collect = (chunk: Buffer) => {
      if (!['starting', 'waiting'].includes(login.state)) return;
      output = (output + chunk.toString()).slice(-16000);
      Object.assign(login, loginProgress(output, host));
      if (login.deviceCode || login.verificationUrl) login.state = 'waiting';
    };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    child.once('error', error => { clearTimeout(timer); if (!['starting', 'waiting'].includes(login.state)) return; login.state = 'failed'; login.detail = redactGitHubOutput(error.message); });
    child.once('close', code => {
      clearTimeout(timer);
      if (!['starting', 'waiting'].includes(login.state)) return;
      login.state = code === 0 ? 'completed' : 'failed';
      if (code !== 0) login.detail = redactGitHubOutput(output.replace(/\x1b\[[0-9;]*m/g, '')).slice(-1800) || 'GitHub login did not complete.';
    });
    for (const [key, entry] of this.logins) if (this.logins.size > 20 && !['starting', 'waiting'].includes(entry.value.state)) this.logins.delete(key);
    return { ...login };
  }

  loginStatus(id: string): GitHubLogin { const entry = this.logins.get(id); if (!entry) throw new Error('Unknown GitHub login request.'); return { ...entry.value }; }
  loginCancel(id: string): GitHubLogin { const entry = this.logins.get(id); if (!entry) throw new Error('Unknown GitHub login request.'); if (['starting', 'waiting'].includes(entry.value.state)) { entry.value.state = 'cancelled'; this.stopLogin(id); } return { ...entry.value }; }
  private stopLogin(id: string): void {
    const entry = this.logins.get(id); if (!entry) return;
    clearTimeout(entry.timer); entry.child.kill('SIGTERM');
    const force = setTimeout(() => { if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill('SIGKILL'); }, 2000); force.unref();
  }
  dispose(): void { for (const [id, entry] of this.logins) if (['starting', 'waiting'].includes(entry.value.state)) this.loginCancel(id); }

  private async repo(cwd: string, remote = 'origin'): Promise<GitHubRepository> { return repositoryAt(cwd, remote); }
  async runs(cwd: string, branch?: string, remote?: string): Promise<WorkflowRun[]> {
    const repo = await this.repo(cwd, remote);
    const args = ['run', 'list', '--repo', `${repo.host}/${repo.owner}/${repo.name}`, '--limit', '30', '--json', runFields];
    if (branch) args.push('--branch', branch);
    return parseWorkflowRuns(JSON.parse(successful(await this.runner(args, { cwd, host: repo.host }), repo.host)));
  }
  async run(cwd: string, id: number, remote?: string): Promise<WorkflowRunDetail> {
    const repo = await this.repo(cwd, remote);
    const data = JSON.parse(successful(await this.runner(['run', 'view', String(numericId(id)), '--repo', `${repo.host}/${repo.owner}/${repo.name}`, '--json', `${runFields},jobs`], { cwd, host: repo.host }), repo.host));
    const jobs: WorkflowJob[] = (Array.isArray(data.jobs) ? data.jobs : []).map((job: any) => ({ databaseId: numericId(job.databaseId), name: text(job.name), status: text(job.status), conclusion: text(job.conclusion), url: text(job.url), steps: (Array.isArray(job.steps) ? job.steps : []).map((step: any) => ({ name: text(step.name), status: text(step.status), conclusion: text(step.conclusion), number: Number(step.number) || 0 })), annotations: [] }));
    // When a job fails before any step runs the normal logs are missing, so read the check-run annotations that carry the real reason.
    const failedConclusions = new Set(['failure', 'timed_out', 'action_required', 'cancelled', 'startup_failure']);
    const candidates = jobs.filter(job => job.steps.length === 0 && failedConclusions.has(job.conclusion)).slice(0, 5);
    await Promise.all(candidates.map(async job => {
      try { job.annotations = await this.annotations(cwd, job.databaseId, repo); }
      catch (cause) { job.annotationError = redactGitHubOutput(cause instanceof Error ? cause.message : String(cause)); }
    }));
    return { ...parseWorkflowRuns([data])[0], jobs };
  }
  private async annotations(cwd: string, jobId: number, repo: GitHubRepository): Promise<WorkflowAnnotation[]> {
    const result = await this.runner(['api', `repos/${repo.owner}/${repo.name}/check-runs/${numericId(jobId)}/annotations`, '--hostname', repo.host, '--method', 'GET'], { cwd, host: repo.host, timeout: 20000 });
    const output = successful(result, repo.host);
    if (!output.trim().startsWith('[')) throw new Error('GitHub returned invalid workflow annotations.');
    return parseWorkflowAnnotations(JSON.parse(output));
  }
  async runLogs(cwd: string, id: number, failedOnly = true, remote?: string): Promise<string> {
    const repo = await this.repo(cwd, remote);
    return successful(await this.runner(['run', 'view', String(numericId(id)), '--repo', `${repo.host}/${repo.owner}/${repo.name}`, failedOnly ? '--log-failed' : '--log'], { cwd, host: repo.host, timeout: 90000 }), repo.host);
  }
  async checks(cwd: string, pr: number, remote?: string): Promise<PullRequestCheck[]> {
    const repo = await this.repo(cwd, remote);
    const result = await this.runner(['pr', 'checks', String(numericId(pr)), '--repo', `${repo.host}/${repo.owner}/${repo.name}`, '--json', 'name,state,bucket,link,workflow'], { cwd, host: repo.host });
    if (result.code === 1 && !result.stdout.trim() && /^no checks reported\b/i.test(result.stderr.trim())) return [];
    if (![0, 1, 8].includes(result.code) || !result.stdout.trim().startsWith('[')) successful(result, repo.host);
    const rows = JSON.parse(result.stdout);
    if (!Array.isArray(rows)) throw new Error('GitHub returned invalid pull request checks.');
    return rows.map(row => ({ name: text(row.name), state: text(row.state), bucket: ['pass', 'fail', 'pending', 'skipping', 'cancel'].includes(row.bucket) ? row.bucket : 'pending', link: text(row.link), workflow: text(row.workflow) }));
  }
  async command(cwd: string | undefined, input: GitHubCommandInput, remote?: string): Promise<GitHubCommandResult> {
    const { args, readOnly, api } = validateGitHubCommand(input);
    const repo = cwd ? await this.repo(cwd, remote).catch(() => undefined) : undefined;
    const host = input.host ? normalizeGitHubHost(input.host) : repo?.host ?? 'github.com';
    if (api) args.push('--hostname', host, '--method', 'GET');
    else if (repo && args[0] !== 'search') {
      if (input.host && host !== repo.host) throw new Error('The selected hostname does not match the repository remote.');
      if (args[0] === 'repo') args.splice(2, 0, `${repo.host}/${repo.owner}/${repo.name}`);
      else args.push('--repo', `${repo.host}/${repo.owner}/${repo.name}`);
    } else if (args[0] !== 'search') throw new Error('Open a repository before executing this gh command.');
    const result = await this.runner(args, { cwd, host });
    return { output: redactGitHubOutput([result.stdout, result.stderr].filter(Boolean).join('\n')), exitCode: result.code, readOnly, host };
  }
}

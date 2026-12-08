import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GitHubService, loginProgress, normalizeGitHubHost, parseGitHubAccounts, parseWorkflowAnnotations, parseWorkflowRuns, redactGitHubOutput, validateGitHubCommand } from '../src/main/github-service';
import { createPullRequest, githubStatus, listPullRequests, parseGitHubRemote, repositoryAt, validatePullRequestInput } from '../src/main/github';
import { runCommand } from '../src/main/process';

test('Enterprise HTTPS and SSH remotes resolve without retaining credentials', () => {
  for (const remote of ['https://github.example.com/acme/app.git', 'git@github.example.com:acme/app.git', 'ssh://git@github.example.com:2222/acme/app.git', 'https://user:private-token@github.example.com/acme/app.git']) {
    assert.deepEqual(parseGitHubRemote(remote), { host: 'github.example.com', owner: 'acme', name: 'app' });
  }
  for (const remote of ['https://github.example.com:8443/acme/app.git', 'https://github.example.com/acme/app.git?token=secret', 'git@github..example.com:acme/app.git', 'git@-bad.example.com:acme/app.git']) assert.throws(() => parseGitHubRemote(remote));
});

test('GitHub account discovery retains Enterprise identities without credential fields', () => {
  const rows = parseGitHubAccounts({ hosts: { 'github.com': [{ login: 'public-user', active: true, state: 'success', gitProtocol: 'https', token: 'ghp_privatevalue' }], 'github.tools.example': [{ login: 'enterprise-user', active: true, state: 'error', error: 'Token ghp_invalidvalue expired', gitProtocol: 'ssh' }] } });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].authenticated, true);
  assert.equal(rows[1].host, 'github.tools.example');
  assert.equal(rows[1].authenticated, false);
  assert.equal(rows[1].error, 'Token [redacted] expired');
  assert.equal(JSON.stringify(rows).includes('privatevalue'), false);
  assert.equal(normalizeGitHubHost(' GitHub.Tools.Example '), 'github.tools.example');
  for (const host of ['https://github.com', 'github.com/path', 'a..example', '-bad.example', 'example.com:443', 'x\n.github.com']) assert.throws(() => normalizeGitHubHost(host));
});

test('device flow extracts only the code and matching host verification URL', () => {
  assert.deepEqual(loginProgress('! First copy your one-time code: ABCD-1234\nOpen this URL: https://github.tools.example/login/device\n', 'github.tools.example'), { deviceCode: 'ABCD-1234', verificationUrl: 'https://github.tools.example/login/device' });
  assert.deepEqual(loginProgress('https://unrelated.example/login/device https://github.tools.example/settings/tokens', 'github.tools.example'), {});
  assert.equal(redactGitHubOutput('ghp_secret github_pat_another Authorization: token oldcredential'), '[redacted] [redacted] Authorization: token [redacted]');
});

test('gh execution separates reads and explicit writes and blocks process and credential escape hatches', () => {
  assert.equal(validateGitHubCommand({ args: ['pr', 'list', '--json', 'number,title'] }).readOnly, true);
  assert.equal(validateGitHubCommand({ args: ['api', 'repos/acme/app/actions/runs?per_page=10'] }).api, true);
  assert.equal(validateGitHubCommand({ args: ['pr', 'comment', '17', '--body', 'Validated the patch.'], confirmWrite: true }).readOnly, false);
  assert.equal(validateGitHubCommand({ args: ['pr', 'comment', '17', '--body', '--web'], confirmWrite: true }).readOnly, false);
  assert.equal(validateGitHubCommand({ args: ['pr', 'comment', '17', '--body', '@reviewer Please review the patch.'], confirmWrite: true }).readOnly, false);
  assert.equal(validateGitHubCommand({ args: ['pr', 'comment', '17', '--body', 'https://github.example.com/acme/app/pull/18'], confirmWrite: true }).readOnly, false);
  assert.throws(() => validateGitHubCommand({ args: ['pr', 'comment', '17', '--body'], confirmWrite: true }), /Missing value/);
  assert.throws(() => validateGitHubCommand({ args: ['pr', 'comment', '17', '-b', 'Review this.', '--web'], confirmWrite: true }));
  const disallowed = [
    ['auth', 'token'], ['extension', 'exec', 'arbitrary'], ['alias', 'set', 'x', '!cat /etc/passwd'],
    ['repo', 'clone', 'acme/app'], ['pr', 'create', '--title', 'Example'], ['pr', 'checkout', '17'],
    ['api', 'https://evil.example'], ['api', 'graphql'], ['api', 'user', '--method', 'DELETE'],
    ['api', 'user', '--header', 'Authorization: token secret'], ['pr', 'view', '--web'],
    ['pr', 'view', '--repo=other/project'], ['pr', 'view', '-Rother/project'],
    ['pr', 'view', 'https://github.com/other/project/pull/17'], ['issue', 'view', '--comments', 'https://github.com/other/project/issues/17'],
    ['pr', 'comment', '17', '--body-file', '/tmp/secret'], ['pr', 'list', '--template', '{{env "TOKEN"}}'],
    ['pr', 'comment', '17', '--body', 'This must be confirmed.'],
  ];
  for (const args of disallowed) assert.throws(() => validateGitHubCommand({ args }), args.join(' '));
  assert.throws(() => validateGitHubCommand({ args: ['pr', 'comment', 'https://github.com/other/project/pull/17', '--body', 'Review this change.'], confirmWrite: true }), /selected repository/);
  assert.equal(validateGitHubCommand({ args: ['pr', 'comment', '17', '--body', '更新完成'], confirmWrite: true }).readOnly, false);
  assert.equal(validateGitHubCommand({ args: ['pr', 'edit', '17', '--title', '更新工作区', '--body', 'Preserve 中文 labels.'], confirmWrite: true }).readOnly, false);
  validatePullRequestInput({ title: 'Improve pipeline visibility', body: 'Show workflow details.', draft: true, base: 'release/2026' });
  assert.throws(() => validatePullRequestInput({ title: 'Improve pipeline visibility', body: '', draft: true, base: '--head=bad' }));
});

test('account discovery retains valid hosts when another host is unauthenticated', async () => {
  const service = new GitHubService(async () => ({ code: 1, stderr: 'One account is unauthenticated.', stdout: JSON.stringify({ hosts: { 'github.com': [{ login: 'public-user', active: true, state: 'success' }], 'github.tools.example': [{ login: 'enterprise-user', active: true, state: 'error' }] } }) }));
  const status = await service.accounts();
  assert.equal(status.accounts.length, 2);
  assert.equal(status.accounts[0].authenticated, true);
  assert.equal(status.accounts[1].authenticated, false);
  assert.equal(status.error, undefined);
});

test('workflow reads retain failed and pending results and target the Enterprise origin', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-github-'));
  try {
    await runCommand('git', ['init', '-q', directory]);
    await runCommand('git', ['remote', 'add', 'origin', 'git@github.tools.example:acme/app.git'], { cwd: directory });
    await runCommand('git', ['remote', 'add', 'upstream', 'git@github.other.example:upstream/application.git'], { cwd: directory });
    const calls: { args: string[]; host?: string }[] = [];
    const run = { databaseId: 19, displayTitle: 'Build application', workflowName: 'Build', headBranch: 'feature/ui', headSha: 'abc123', status: 'completed', conclusion: 'failure', event: 'push', url: 'https://github.tools.example/acme/app/actions/runs/19', createdAt: '2026-12-04T10:00:00Z', updatedAt: '2026-12-04T10:01:00Z' };
    const service = new GitHubService(async (args, options) => {
      calls.push({ args, host: options?.host });
      if (args[0] === 'run' && args[1] === 'list') return { code: 0, stdout: JSON.stringify([run]), stderr: '' };
      if (args.includes('--log-failed')) return { code: 0, stdout: 'Compile\tFailed check\n', stderr: '' };
      if (args[0] === 'run') return { code: 0, stdout: JSON.stringify({ ...run, jobs: [{ databaseId: 25, name: 'Compile', status: 'completed', conclusion: 'failure', steps: [{ number: 1, name: 'Build', status: 'completed', conclusion: 'failure' }] }] }), stderr: '' };
      return { code: 8, stdout: JSON.stringify([{ name: 'Unit tests', state: 'IN_PROGRESS', bucket: 'pending', link: run.url, workflow: 'CI' }]), stderr: '' };
    });
    assert.equal((await service.runs(directory, 'feature/ui'))[0].conclusion, 'failure');
    assert.equal((await service.run(directory, 19)).jobs[0].steps[0].conclusion, 'failure');
    assert.equal((await service.checks(directory, 12))[0].bucket, 'pending');
    assert.match(await service.runLogs(directory, 19), /Failed check/);
    for (const call of calls) {
      assert.equal(call.host, 'github.tools.example');
      assert.ok(call.args.includes('github.tools.example/acme/app'));
    }
    assert.ok(calls[0].args.includes('feature/ui'));
    await service.runs(directory, 'release/2026', 'upstream');
    assert.equal(calls.at(-1)?.host, 'github.other.example');
    assert.ok(calls.at(-1)?.args.includes('github.other.example/upstream/application'));
    await assert.rejects(service.command(directory, { host: 'github.com', args: ['pr', 'list'] }), /does not match/);
    assert.throws(() => parseWorkflowRuns([{ ...run, databaseId: '19' }]));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a pre-runner failure without steps surfaces its check-run annotation as the reason', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-annotations-'));
  try {
    await runCommand('git', ['init', '-q', directory]);
    await runCommand('git', ['remote', 'add', 'origin', 'git@github.tools.example:acme/app.git'], { cwd: directory });
    const run = { databaseId: 47, displayTitle: 'PR checks', workflowName: 'PR checks', headBranch: 'feature/x', headSha: 'cafd06f', status: 'completed', conclusion: 'failure', event: 'pull_request', url: 'https://github.tools.example/acme/app/actions/runs/47', createdAt: '2026-12-05T01:13:40Z', updatedAt: '2026-12-05T01:13:43Z' };
    const calls: { args: string[]; host?: string }[] = [];
    const billing = 'The job was not started because recent account payments have failed or your spending limit needs to be increased.';
    const service = new GitHubService(async (args, options) => {
      calls.push({ args, host: options?.host });
      if (args[0] === 'run') return { code: 0, stdout: JSON.stringify({ ...run, jobs: [
        { databaseId: 145482663081, name: 'Version check', status: 'completed', conclusion: 'failure', url: run.url, steps: [] },
        { databaseId: 145482686729, name: 'Test and build', status: 'completed', conclusion: 'skipped', url: run.url, steps: [] },
      ] }), stderr: '' };
      if (args[0] === 'api') return { code: 0, stdout: JSON.stringify([
        { path: '.github', annotation_level: 'failure', title: '', message: billing, raw_details: '' },
        { path: '.github', annotation_level: 'warning', title: '', message: 'Node.js 20 is deprecated.', raw_details: '' },
      ]), stderr: '' };
      return { code: 0, stdout: '[]', stderr: '' };
    });
    const detail = await service.run(directory, 47);
    const version = detail.jobs.find(job => job.name === 'Version check')!;
    assert.equal(version.annotations.length, 1, 'only the failure annotation is kept');
    assert.match(version.annotations[0].message, /spending limit/);
    assert.equal(version.annotations[0].level, 'failure');
    // The skipped job must not spend an annotations request.
    assert.equal(detail.jobs.find(job => job.name === 'Test and build')!.annotations.length, 0);
    const apiCall = calls.find(call => call.args[0] === 'api');
    assert.ok(apiCall, 'annotations are read through gh api');
    assert.deepEqual(apiCall!.args, ['api', 'repos/acme/app/check-runs/145482663081/annotations', '--hostname', 'github.tools.example', '--method', 'GET']);
    assert.equal(apiCall!.host, 'github.tools.example');
    assert.equal(calls.filter(call => call.args[0] === 'api').length, 1, 'only failed step-less jobs are probed');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('an annotation authentication failure remains visible with the GitHub CLI sign-in instruction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-annotation-auth-'));
  try {
    await runCommand('git', ['init', '-q', directory]);
    await runCommand('git', ['remote', 'add', 'origin', 'https://github.tools.example/acme/app.git'], { cwd: directory });
    const run = { databaseId: 48, displayTitle: 'PR checks', workflowName: 'PR checks', headBranch: 'feature/x', headSha: 'cafd06f', status: 'completed', conclusion: 'failure', event: 'pull_request', url: 'https://github.tools.example/acme/app/actions/runs/48', createdAt: '2026-12-05T01:13:40Z', updatedAt: '2026-12-05T01:13:43Z' };
    const service = new GitHubService(async args => args[0] === 'api'
      ? { code: 1, stdout: '', stderr: 'HTTP 401: Bad credentials' }
      : { code: 0, stdout: JSON.stringify({ ...run, jobs: [{ databaseId: 145482663082, name: 'Version check', status: 'completed', conclusion: 'failure', url: run.url, steps: [] }] }), stderr: '' });
    const detail = await service.run(directory, 48);
    assert.match(detail.jobs[0].annotationError ?? '', /gh auth login --hostname github\.tools\.example/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('annotation parsing keeps bounded failure entries and tolerates malformed payloads', () => {
  assert.deepEqual(parseWorkflowAnnotations('not an array'), []);
  assert.deepEqual(parseWorkflowAnnotations([null, 42, { annotation_level: 'warning', message: 'ignore me' }]), []);
  const many = Array.from({ length: 12 }, (_, index) => ({ annotation_level: 'failure', message: `reason ${index}`, title: '', path: '.github' }));
  assert.equal(parseWorkflowAnnotations(many).length, 5);
  const long = parseWorkflowAnnotations([{ annotation_level: 'failure', message: 'x'.repeat(5000), title: 'y'.repeat(900), path: 'z'.repeat(900) }])[0];
  assert.equal(long.message.length, 2000);
  assert.equal(long.title.length, 300);
  assert.equal(long.path.length, 300);
  assert.match(parseWorkflowAnnotations([{ annotation_level: 'failure', message: 'token ghp_fakevalue leaked' }])[0].message, /\[redacted\]/);
});

test('a PR without checks returns an empty list while authentication failures remain errors', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-no-checks-'));
  try {
    await runCommand('git', ['init', '-q', directory]);
    await runCommand('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: directory });
    let stderr = "no checks reported on the 'feature' branch";
    const service = new GitHubService(async () => ({ code: 1, stdout: '', stderr }));
    assert.deepEqual(await service.checks(directory, 1), []);
    stderr = 'HTTP 401: Bad credentials';
    await assert.rejects(service.checks(directory, 1), /gh auth login --hostname github\.com/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('controlled gh commands preserve argument boundaries and report write semantics', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-gh-command-'));
  try {
    await runCommand('git', ['init', '-q', directory]);
    await runCommand('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: directory });
    let captured: string[] = [];
    const service = new GitHubService(async args => { captured = args; return { code: 0, stdout: 'Created comment; token ghp_fakevalue', stderr: '' }; });
    const result = await service.command(directory, { args: ['pr', 'comment', '12', '--body', 'Preserve literal $(echo test) and `code`.'], confirmWrite: true });
    assert.equal(result.readOnly, false);
    assert.equal(result.output, 'Created comment; token [redacted]');
    assert.equal(captured[4], 'Preserve literal $(echo test) and `code`.');
    assert.deepEqual(captured.slice(-2), ['--repo', 'github.com/acme/app']);
    await service.command(directory, { args: ['repo', 'view', '--json', 'name,defaultBranchRef'] });
    assert.deepEqual(captured, ['repo', 'view', 'github.com/acme/app', '--json', 'name,defaultBranchRef']);
    await service.command(undefined, { args: ['api', 'user'], host: 'github.enterprise.example' });
    assert.deepEqual(captured, ['api', 'user', '--hostname', 'github.enterprise.example', '--method', 'GET']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('Enterprise PRs, runs, logs and checks follow the selected remote push URL', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-enterprise-routing-'));
  try {
    await runCommand('git', ['init', '-q', directory]);
    await runCommand('git', ['remote', 'add', 'origin', 'https://github.com/public/upstream.git'], { cwd: directory });
    await runCommand('git', ['remote', 'set-url', '--push', 'origin', 'git@github.example.com:acme/private-fork.git'], { cwd: directory });
    assert.deepEqual(await repositoryAt(directory), { host: 'github.example.com', owner: 'acme', name: 'private-fork' });
    await assert.rejects(repositoryAt(directory, '--push'));
    const calls: { args: string[]; host?: string }[] = [];
    const run = { databaseId: 3, displayTitle: 'Enterprise build', workflowName: 'CI', headBranch: 'feature', headSha: 'abc', status: 'completed', conclusion: 'failure', event: 'push', url: 'https://github.example.com/acme/private-fork/actions/runs/3', createdAt: '', updatedAt: '' };
    const service = new GitHubService(async (args, options) => {
      calls.push({ args, host: options?.host });
      if (args[0] === 'auth') return { code: 0, stdout: JSON.stringify({ hosts: { 'github.com': [{ login: 'public', active: true, state: 'success' }], 'github.example.com': [{ login: 'enterprise', active: true, state: 'success' }] } }), stderr: '' };
      if (args[1] === 'checks') return { code: 1, stdout: JSON.stringify([{ name: 'CI', bucket: 'fail', state: 'FAILURE', link: run.url, workflow: 'CI' }]), stderr: '' };
      if (args.includes('--log')) return { code: 0, stdout: 'Enterprise job log', stderr: '' };
      return { code: 0, stdout: JSON.stringify(args[1] === 'list' ? [run] : { ...run, jobs: [] }), stderr: '' };
    });
    const accounts = await service.accounts(directory);
    assert.equal(accounts.currentHost, 'github.example.com'); assert.equal(accounts.accounts.length, 2);
    await service.runs(directory, 'feature'); await service.run(directory, 3); await service.runLogs(directory, 3, false); await service.checks(directory, 12);
    await service.command(directory, { args: ['pr', 'view', '12'] });
    for (const call of calls.filter(item => item.args[0] !== 'auth')) {
      assert.equal(call.host, 'github.example.com'); assert.ok(call.args.includes('github.example.com/acme/private-fork'));
    }
    await service.command(directory, { args: ['api', 'repos/acme/private-fork/pulls'] });
    assert.deepEqual(calls.at(-1)?.args.slice(-4), ['--hostname', 'github.example.com', '--method', 'GET']);
    await service.command(directory, { args: ['search', 'prs', 'author:@me'], host: 'github.com' });
    assert.equal(calls.at(-1)?.host, 'github.com');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('PR operations explicitly pin the Enterprise host even when the app inherits another GH_HOST', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-enterprise-pr-'));
  const saved = { PATH: process.env.PATH, GH_HOST: process.env.GH_HOST, GH_REPO: process.env.GH_REPO };
  try {
    await runCommand('git', ['init', '-q', '-b', 'feature', directory]);
    await runCommand('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Initialize test repository'], { cwd: directory });
    await runCommand('git', ['remote', 'add', 'origin', 'https://github.com/public/upstream.git'], { cwd: directory });
    await runCommand('git', ['remote', 'set-url', '--push', 'origin', 'https://github.example.com/acme/app.git'], { cwd: directory });
    await runCommand('git', ['switch', '-q', '-c', 'agent-git/test-worktree'], { cwd: directory });
    const head = (await runCommand('git', ['rev-parse', 'HEAD'], { cwd: directory })).trim();
    const log = join(directory, 'calls.jsonl');
    const fake = `#!/usr/bin/env node\nconst fs = require('node:fs'); const args = process.argv.slice(2); fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, host: process.env.GH_HOST, repo: process.env.GH_REPO }) + '\\n');\nif (args[0] === 'api') process.stdout.write(${JSON.stringify(head)});\nelse if (args[0] === 'pr' && args[1] === 'list') process.stdout.write('[]');\nelse if (args[0] === 'pr' && args[1] === 'create') { const body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8'); fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({body}) + '\\n'); process.stdout.write('https://github.example.com/acme/app/pull/12\\n'); }\n`;
    await writeFile(join(directory, 'gh'), fake); await chmod(join(directory, 'gh'), 0o700);
    process.env.PATH = `${directory}:${saved.PATH}`; process.env.GH_HOST = 'github.com'; process.env.GH_REPO = 'github.com/wrong/repository';
    assert.equal((await githubStatus(directory)).authenticated, true);
    assert.deepEqual(await listPullRequests(directory), []);
    const body = 'Use the Enterprise publishing destination.\n\nPreserve `code` and literal $(example).';
    assert.equal(await createPullRequest(directory, { title: 'Fix Enterprise routing', body, draft: true, base: 'release/2026' }, { remote: 'origin', branch: 'feature' }), 'https://github.example.com/acme/app/pull/12');
    const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const commands = calls.filter(call => call.args);
    assert.equal(commands.length, 4);
    for (const call of commands) { assert.equal(call.host, 'github.example.com'); assert.equal(call.repo, undefined); }
    assert.deepEqual(commands[0].args, ['auth', 'status', '--active', '--hostname', 'github.example.com']);
    assert.ok(commands[1].args.includes('github.example.com/acme/app'));
    assert.ok(commands[2].args.includes('repos/acme/app/git/ref/heads/feature'));
    assert.ok(commands[3].args.includes('--body-file')); assert.ok(commands[3].args.includes('--head')); assert.ok(commands[3].args.includes('feature'));
    assert.equal(commands[3].args.includes('agent-git/test-worktree'), false);
    assert.equal(commands[3].args[commands[3].args.indexOf('--base') + 1], 'release/2026');
    assert.ok(commands[3].args.includes('--draft'));
    assert.equal(calls.at(-1).body, body);
    await assert.rejects(readFile(commands[3].args[commands[3].args.indexOf('--body-file') + 1]));

    await writeFile(log, '');
    await createPullRequest(directory, { title: 'Fix Enterprise routing', body, draft: false }, { remote: 'origin', branch: 'feature' });
    const readyCalls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const ready = readyCalls.find(call => call.args?.[1] === 'create');
    assert.equal(ready.args.includes('--draft'), false);
    assert.equal(ready.args.includes('--base'), false);
    assert.equal(readyCalls.at(-1).body, body);

    await runCommand('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Add an unpublished commit'], { cwd: directory });
    await writeFile(log, '');
    await assert.rejects(createPullRequest(directory, { title: 'Fix Enterprise routing', body, draft: false }, { remote: 'origin', branch: 'feature' }));
    const unpublishedCalls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(unpublishedCalls.some(call => call.args?.[1] === 'create'), false);
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(directory, { recursive: true, force: true });
  }
});

test('expired Enterprise authentication asks to reconnect the same host without falling back', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-enterprise-auth-'));
  try {
    await runCommand('git', ['init', '-q', directory]);
    await runCommand('git', ['remote', 'add', 'origin', 'git@github.example.com:acme/app.git'], { cwd: directory });
    const hosts: Array<string | undefined> = [];
    const service = new GitHubService(async (_args, options) => { hosts.push(options?.host); return { code: 1, stdout: '', stderr: 'HTTP 401: Bad credentials (https://github.example.com/api/v3)' }; });
    for (const action of [() => service.runs(directory), () => service.run(directory, 3), () => service.runLogs(directory, 3), () => service.checks(directory, 12)]) {
      await assert.rejects(action(), /gh auth login --hostname github\.example\.com/);
    }
    assert.deepEqual(hosts, Array(4).fill('github.example.com'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('device login starts asynchronously and can be cancelled without a real GitHub login', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-gh-login-'));
  const previous = Object.fromEntries(['PATH', 'GH_HOST', 'GH_REPO', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'].map(key => [key, process.env[key]]));
  const service = new GitHubService();
  try {
    const gh = join(directory, 'gh');
    const captured = join(directory, 'login.json');
    await writeFile(gh, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(captured)}, JSON.stringify({ args: process.argv.slice(2), host: process.env.GH_HOST, repo: process.env.GH_REPO, browser: process.env.GH_BROWSER, tokensPresent: ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'].some(key => process.env[key] !== undefined) }));\nprocess.stderr.write("! First copy your one-time code: ABCD-1234\\nhttps://github.test.example/login/device\\n"); setInterval(() => {}, 1000);\n`);
    await chmod(gh, 0o700);
    process.env.PATH = `${directory}:${previous.PATH}`; process.env.GH_HOST = 'github.com'; process.env.GH_REPO = 'github.com/other/project';
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) process.env[key] = 'fake-test-token';
    const started = await service.loginStart('github.test.example');
    assert.equal(started.state, 'starting');
    assert.equal((await service.loginStart('github.test.example')).id, started.id);
    for (let i = 0; i < 100 && service.loginStatus(started.id).state === 'starting'; i++) await new Promise(resolve => setTimeout(resolve, 10));
    const waiting = service.loginStatus(started.id);
    assert.equal(waiting.state, 'waiting');
    assert.equal(waiting.deviceCode, 'ABCD-1234');
    assert.equal(waiting.verificationUrl, 'https://github.test.example/login/device');
    assert.deepEqual(JSON.parse(await readFile(captured, 'utf8')), { args: ['auth', 'login', '--hostname', 'github.test.example', '--git-protocol', 'https', '--web', '--skip-ssh-key'], host: 'github.test.example', browser: '/usr/bin/true', tokensPresent: false });
    assert.equal(service.loginCancel(started.id).state, 'cancelled');
    assert.throws(() => service.loginStatus('unknown'));
  } finally {
    service.dispose();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(directory, { recursive: true, force: true });
  }
});

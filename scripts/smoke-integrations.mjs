import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const root = resolve('dist/renderer');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const file = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
  try { response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file)); }
  catch { response.writeHead(404).end(); }
});

let browser;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const errors = [], externalRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    externalRequests.push(url.origin); return route.abort();
  });
  await page.addInitScript(() => {
    if (!localStorage.getItem('integration-info-smoke')) localStorage.setItem('integration-info-defer', '1');
    const now = '2026-12-04T12:00:00Z';
    const repository = { path: '/integration/worktree', repositoryPath: '/integration/repo', localConversationId: 'conversation-integrations', name: 'integration-repo', branch: 'worktree/test', logicalBranch: 'feature/integrations', head: 'abc123', remote: 'git@github.enterprise.example:acme/app.git', ahead: 0, behind: 0, files: [], filePaths: [], branches: [{ name: 'feature/integrations', current: true, remote: false }], commits: [], steps: [] };
    const listeners = new Set(), calls = [], endpoints = [], logins = {};
    const emit = event => { for (const listener of listeners) listener(event); };
    const accounts = { installed: true, currentHost: 'github.enterprise.example', targetBranch: 'published/integrations', targetRemote: 'upstream', accounts: [
      { host: 'github.com', login: 'public-user', active: true, authenticated: true, gitProtocol: 'https' },
      { host: 'github.enterprise.example', login: 'enterprise-user', active: true, authenticated: false, gitProtocol: 'ssh' },
    ] };
    const run = { databaseId: 101, displayTitle: 'Validate integration workflow', workflowName: 'Desktop CI', headBranch: 'feature/integrations', headSha: 'abc123def456', status: 'completed', conclusion: 'failure', event: 'pull_request', url: 'https://github.enterprise.example/acme/app/actions/runs/101', createdAt: now, updatedAt: now };
    const detail = { ...run, jobs: [{ databaseId: 202, name: 'Typecheck and smoke', status: 'completed', conclusion: 'failure', url: run.url, steps: [{ number: 1, name: 'Install dependencies', status: 'completed', conclusion: 'success' }, { number: 2, name: 'Smoke integration controls', status: 'completed', conclusion: 'failure' }], annotations: [] }] };
    const prs = [{ number: 17, title: 'Add desktop integration controls', state: 'OPEN', url: 'https://github.enterprise.example/acme/app/pull/17', headRefName: 'feature/integrations', headRefOid: '1d6c0ffee1d6c0ffee1d6c0ffee1d6c0ffee1d6', isCrossRepository: false, author: 'enterprise-user', isDraft: true, mergeable: 'CONFLICTING', baseRefName: 'main' }];
    const record = (method, input) => calls.push({ method, input });
    let selection = { model: 'test-model', effort: 'high' }, ordinal = 0;
    window.integrationTest = { calls, endpoints, logins, accounts, emit, repository, checkBucket: 'fail', checksEmpty: false, checksFail: false, deferChecks: false, runsFail: false, deferRun: false, completeLogin: false, deferInfo: localStorage.getItem('integration-info-defer') === '1', infoFail: localStorage.getItem('integration-info-fail') === '1' };
    const github = {
      githubAccounts: async () => structuredClone(accounts),
      githubLoginStart: async host => {
        record('github.login', host);
        const login = { id: `login-${++ordinal}`, host, state: 'starting', startedAt: now };
        logins[login.id] = login; return { ...login };
      },
      githubLoginStatus: async id => {
        const login = logins[id];
        if (login.state === 'cancelled') return { ...login };
        login.state = window.integrationTest.completeLogin ? 'completed' : 'waiting';
        login.deviceCode = 'ABCD-1234'; login.verificationUrl = `https://${login.host}/login/device`;
        if (login.state === 'completed') accounts.accounts[1].authenticated = true;
        const result = { ...login };
        if (window.integrationTest.deferLoginStatus) await new Promise(resolve => { window.integrationTest.releaseLoginStatus = resolve; });
        return result;
      },
      githubLoginCancel: async id => { record('github.cancel', id); logins[id].state = 'cancelled'; return { ...logins[id] }; },
      githubRuns: async branch => { record('github.runs', branch); if (window.integrationTest.runsFail) throw new Error('Authentication required for github.enterprise.example.'); return [structuredClone(run)]; },
      githubRun: async id => { record('github.run', id); if (window.integrationTest.deferRun) await new Promise(resolve => { window.integrationTest.releaseRun = resolve; }); return structuredClone(detail); },
      githubRunLogs: async (id, failedOnly) => { record('github.logs', { id, failedOnly }); return { path: '/tmp/conversation-integrations/pipeline-101.log', size: 245 }; },
      githubChecks: async number => {
        record('github.checks', number);
        const rows = window.integrationTest.checksEmpty ? [] : [{ name: 'Desktop smoke', state: window.integrationTest.checkBucket === 'pass' ? 'SUCCESS' : 'FAILURE', bucket: window.integrationTest.checkBucket, link: run.url, workflow: 'Desktop CI' }, { name: 'Unit tests', state: 'SUCCESS', bucket: 'pass', link: run.url, workflow: 'Desktop CI' }];
        if (window.integrationTest.deferChecks) await new Promise(resolve => { window.integrationTest.releaseChecks = resolve; });
        if (window.integrationTest.checksFail) throw new Error('GitHub checks could not be loaded');
        return rows;
      },
      githubExecute: async input => { record('github.execute', input); return { output: 'Mock command result', exitCode: 0, readOnly: true, host: 'github.enterprise.example' }; },
      pullRequests: async () => structuredClone(prs),
      openExternal: async url => { record('external', url); },
    };
    window.integrationTest.keychainConsent = false;
    window.desktop = {
      secrets: { list: async () => [{ name: 'DISCORD_BOT_TOKEN', updatedAt: now }], set: async () => ({}), remove: async () => true, consent: async () => window.integrationTest.keychainConsent, grantConsent: async () => { window.integrationTest.keychainConsent = true; return true; } },
      sidecar: { read: async () => undefined },
      approvals: {
        readDefaults: async () => ({ defaultMode: 'default' }),
        setDefaultMode: async mode => ({ defaultMode: mode }),
      },
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }),
      getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      setInputSettings: async input => input,
      getCommitSigning: async () => ({ enabled: false, format: 'openpgp', key: '', program: '' }),
      setCommitSigning: async (settings, workspacePath) => { record('signing.save', { settings, workspacePath }); return settings; },
      info: async () => { if (window.integrationTest.deferInfo) await new Promise(resolve => { window.integrationTest.releaseInfo = resolve; }); if (window.integrationTest.infoFail) throw new Error('Desktop information unavailable'); return { version: 'test', platform: 'darwin', harnesses: (localStorage.getItem('integration-agents')?.split(',') ?? ['codex']).map(id => ({ id, installed: true, authenticated: true })), github: { installed: true, authenticated: true }, recentPaths: [] }; },
      getTheme: async () => ({ mode: 'light', customCss: '' }), setTheme: async input => input,
      getCaffeine: async () => false, setCaffeine: async input => input,
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      openRepository: async () => repository, refresh: async () => repository,
      agentState: async () => ({ phase: 'idle', queue: [], canSteer: false }),
      startAgent: async input => { record('agent.start', input); },
      resolvePullRequest: async (pr, input, workspacePath) => { record('conversation.resolvePullRequest', { pr, input, workspacePath }); return structuredClone(repository); },
      agentModels: async () => [{ id: 'test-model', model: 'test-model', displayName: 'Test model', description: 'Mock model', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High effort' }] }],
      getAgentSelection: async () => selection, setAgentSelection: async input => { selection = input; return input; },
      listConversations: async () => [], currentConversation: async () => null,
      conversationScope: async () => 'conversation-integrations', searchConversations: async () => [],
      reportView: async () => {}, completeViewCommand: async () => {},
      pullRequests: github.pullRequests, openExternal: github.openExternal,
      createPullRequest: async input => { record('github.createPr', input); return 'https://github.enterprise.example/acme/app/pull/18'; },
      github,
      bridges: {
        discordSettings: async () => structuredClone(window.integrationTest.discordSettings ?? { credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '', mode: 'channel', includeHistory: true }),
        saveDiscordSettings: async input => { record('bridge.saveDiscordSettings', input); window.integrationTest.discordSettings = structuredClone(input); return structuredClone(input); },
        list: async () => structuredClone(endpoints),
        save: async input => {
          record('bridge.save', input);
          const endpoint = { ...input, id: input.id ?? `bridge-${++ordinal}`, configured: true, updatedAt: now };
          const index = endpoints.findIndex(item => item.id === endpoint.id);
          if (index === -1) endpoints.push(endpoint); else endpoints[index] = endpoint;
          return structuredClone(endpoint);
        },
        remove: async id => { record('bridge.remove', id); endpoints.splice(endpoints.findIndex(item => item.id === id), 1); },
        test: async id => { record('bridge.test', id); return { ok: true, provider: endpoints.find(item => item.id === id).provider, name: 'Channel', detail: 'Mock connection is available' }; },
        pull: async id => { record('bridge.pull', id); return { endpoint: structuredClone(endpoints.find(item => item.id === id)), added: 0, messages: [] }; },
        inbox: async id => { record('bridge.inbox', id); return []; },
        send: async (id, input) => {
          record('bridge.send', { id, ...input });
          return { id: `sent-${++ordinal}`, endpointId: id, externalId: `sent:${ordinal}`, direction: 'outbound', sender: 'You', text: input.text, createdAt: now, receivedAt: now };
        },
        syncStatus: async (id) => {
          record('bridge.syncStatus', { id });
          if (id) return { id, cursor: undefined, channelName: undefined };
          return endpoints.map(ep => ({ id: ep.id, cursor: undefined, channelName: ep.channelName }));
        },
        discordGuilds: async (credentialEnv) => {
          // Like the main process with a Keychain-stored token: no decryption before the user agreed.
          if (!window.integrationTest.keychainConsent) { record('bridge.discordGuilds.consentRequired', { credentialEnv }); throw new Error("Error invoking remote method 'bridge:discord-guilds': Error: Allow Agent Git to use the keychain before connecting. Open the channel button or Settings to continue."); }
          record('bridge.discordGuilds', { credentialEnv });
          return [{ id: '111222333444555666', name: 'Mock Engineering Server' }, { id: '222333444555666777', name: 'Mock Community Server' }];
        },
        discordChannels: async (credentialEnv, guildId) => {
          record('bridge.discordChannels', { credentialEnv, guildId });
          return { channels: [{ id: '333444555666777888', name: 'general', position: 0 }, { id: '444555666777888999', name: 'agent-git', position: 1 }], permissions: { administrator: false, manageChannels: true, viewChannel: true, sendMessages: true, readMessageHistory: true } };
        },
        discordEnsureChannel: async (credentialEnv, guildId, name, create) => {
          record('bridge.discordEnsureChannel', { credentialEnv, guildId, name, create });
          throw new Error('Discord channel creation belongs to the conversation connection flow.');
        },
      },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.getByText('Agent · Loading', { exact: true }).waitFor();
  assert.equal(await page.getByText('Agent Git 0.1.0', { exact: true }).count(), 0, 'A pending info request does not invent a version.');
  await page.waitForFunction(() => typeof window.integrationTest.releaseInfo === 'function');
  await page.evaluate(() => { localStorage.setItem('integration-info-smoke', 'done'); localStorage.removeItem('integration-info-defer'); window.integrationTest.deferInfo = false; window.integrationTest.releaseInfo(); });
  await page.getByText('Codex · Installed', { exact: true }).waitFor();
  await page.evaluate(() => localStorage.setItem('integration-info-fail', '1'));
  await page.reload();
  await page.getByText('Agent · Unavailable', { exact: true }).waitFor();
  assert.equal(await page.getByText('GitHub CLI · Not signed in', { exact: true }).count(), 0, 'An info failure does not claim that GitHub is signed out.');
  await page.evaluate(() => { localStorage.removeItem('integration-info-fail'); localStorage.setItem('integration-agents', 'codex,claude'); });
  await page.reload();
  await page.getByText('Agents connected', { exact: true }).waitFor();
  await page.evaluate(() => localStorage.setItem('integration-agents', 'claude'));
  await page.reload();
  await page.getByText('Claude Code · Installed', { exact: true }).waitFor();
  await page.evaluate(() => localStorage.removeItem('integration-agents'));
  await page.reload();
  await page.getByText('Codex · Installed', { exact: true }).waitFor();
  await page.locator('[data-part="welcome-open"]').click();
  const toolbar = page.locator('[data-part="toolbar"]');
  const navigation = page.locator('.sidebar-nav');
  await page.locator('[data-part="statusbar"]').getByText('feature/integrations', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-part="statusbar"] span[title*="worktree"]').getAttribute('title'), 'Internal worktree branch: worktree/test');
  const branchPr = toolbar.locator('[data-part="branch-pr"]');
  await branchPr.getByRole('button', { name: 'Open pull request #17', exact: true }).click();
  assert.equal(await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'external').at(-1).input), 'https://github.enterprise.example/acme/app/pull/17');
  await branchPr.getByRole('button', { name: 'PR checks: Checks failed', exact: true }).click();
  await branchPr.getByRole('button', { name: 'Refresh PR status', exact: true }).click();
  assert.equal(await branchPr.locator('.branch-pr-popover').count(), 1, 'Refreshing the current scope keeps the checks popover open.');
  await branchPr.locator('.branch-pr-check').filter({ hasText: 'Desktop smoke' }).click();
  assert.equal(await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'external').at(-1).input), 'https://github.enterprise.example/acme/app/actions/runs/101');
  await page.keyboard.press('Escape');
  const refreshBranchPr = async () => { await page.evaluate(() => window.dispatchEvent(new Event('focus'))); };
  for (const [bucket, label] of [['pending', 'Checks running'], ['pass', 'Checks passed'], ['cancel', 'Checks cancelled']]) {
    await page.evaluate(value => { window.integrationTest.checkBucket = value; }, bucket);
    await refreshBranchPr();
    await branchPr.getByRole('button', { name: `PR checks: ${label}`, exact: true }).waitFor();
  }
  await page.evaluate(() => { window.integrationTest.checksEmpty = true; });
  await refreshBranchPr();
  await branchPr.getByRole('button', { name: 'PR checks: No checks', exact: true }).waitFor();
  await page.evaluate(() => { window.integrationTest.checksEmpty = false; window.integrationTest.checksFail = true; });
  await refreshBranchPr();
  await branchPr.getByRole('button', { name: 'PR checks: Checks unavailable', exact: true }).waitFor();
  await page.evaluate(() => { window.integrationTest.checksFail = false; window.integrationTest.checkBucket = 'fail'; window.integrationTest.deferChecks = true; });
  await refreshBranchPr();
  await page.waitForFunction(() => !!window.integrationTest.releaseChecks);
  await page.evaluate(() => window.integrationTest.emit({ type: 'repository', repository: { ...window.integrationTest.repository, logicalBranch: 'other-branch' } }));
  await branchPr.waitFor({ state: 'hidden' });
  await page.evaluate(() => { window.integrationTest.deferChecks = false; window.integrationTest.releaseChecks(); });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal(await branchPr.count(), 0);
  await page.evaluate(() => window.integrationTest.emit({ type: 'repository', repository: window.integrationTest.repository }));
  await branchPr.getByRole('button', { name: 'PR checks: Checks failed', exact: true }).waitFor();
  await branchPr.getByRole('button', { name: 'PR checks: Checks failed', exact: true }).click();
  await mkdir('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/branch-pr-checks.png' });
  await page.keyboard.press('Escape');
  await page.locator('[data-part="settings-open"]').click();
  const signing = page.locator('[data-part="commit-signing-settings"]');
  await signing.getByRole('combobox', { name: 'Signing format', exact: true }).selectOption('ssh');
  await signing.getByRole('textbox', { name: 'Signing key', exact: true }).fill('/keys/signing.pub');
  await signing.getByRole('checkbox', { name: 'Sign commits', exact: true }).check();
  await signing.getByRole('textbox', { name: 'Signing program (optional)', exact: true }).fill('/Applications/1Password.app/Contents/MacOS/op-ssh-sign');
  await signing.getByRole('button', { name: 'Save signing settings', exact: true }).click();
  await signing.getByRole('status').getByText('Signing settings saved.', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.integrationTest.calls.find(call => call.method === 'signing.save').input), {
    settings: { enabled: true, format: 'ssh', key: '/keys/signing.pub', program: '/Applications/1Password.app/Contents/MacOS/op-ssh-sign' }, workspacePath: '/integration/worktree',
  });
  await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const dialog = page.getByRole('dialog'), github = page.locator('[data-part="github-panel"]');
  await page.locator('[data-part="settings-open"]').click();
  assert.equal(await dialog.getByRole('tab', { name: 'Pipelines', exact: true }).count(), 0);
  assert.equal(await dialog.getByRole('tab', { name: 'Pull requests', exact: true }).count(), 0);
  assert.equal(await dialog.getByRole('tab', { name: 'Discord', exact: true }).count(), 0, 'Discord is configured through Chat bridges.');
  assert.equal(await dialog.locator('[data-part="github-panel"]').count(), 0);
  await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
  await toolbar.getByRole('button', { name: 'GitHub accounts', exact: true }).click();
  await github.locator('.github-provider-choice').waitFor();
  assert.equal(await github.getAttribute('data-view'), 'accounts');
  assert.equal(await github.getByRole('tab').count(), 0);
  assert.equal(await github.locator('.github-runs, .github-pull-requests').count(), 0);
  assert.equal(await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'github.runs').length), 0, 'Opening account configuration must not fetch pipelines.');
  await github.getByText('public-user', { exact: true }).waitFor();
  await github.getByText('enterprise-user', { exact: true }).waitFor();
  const enterprise = github.getByRole('button', { name: 'GitHub Enterprise', exact: true });
  assert.equal(await enterprise.getAttribute('aria-pressed'), 'true');
  const host = github.getByRole('combobox', { name: 'Enterprise hostname' });
  assert.equal(await host.inputValue(), 'github.enterprise.example');
  assert.equal(await host.getAttribute('placeholder'), 'github.example.com');
  await github.getByRole('button', { name: 'GitHub.com', exact: true }).click();
  assert.equal(await host.count(), 0);
  await enterprise.click();
  assert.equal(await host.inputValue(), 'github.enterprise.example');
  await host.fill('github.second-enterprise.example');
  const openedBeforeLogin = await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'external').length);
  await github.getByRole('button', { name: 'Sign in', exact: true }).click();
  await github.getByText('ABCD-1234', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'external').length), openedBeforeLogin, 'Starting a login does not open a browser automatically.');
  await github.getByRole('button', { name: 'Authorize in GitHub' }).click();
  assert.equal(await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'external').at(-1).input), 'https://github.second-enterprise.example/login/device');
  await mkdir('artifacts', { recursive: true });
  await dialog.screenshot({ path: 'artifacts/integrations-github-login.png' });
  await page.evaluate(() => { window.integrationTest.deferLoginStatus = true; });
  await page.waitForFunction(() => !!window.integrationTest.releaseLoginStatus);
  await github.getByRole('button', { name: 'Cancel sign-in' }).click();
  await github.getByText('Sign-in cancelled', { exact: true }).waitFor();
  await page.evaluate(async () => { window.integrationTest.deferLoginStatus = false; window.integrationTest.releaseLoginStatus(); await new Promise(resolve => requestAnimationFrame(resolve)); });
  assert.ok(await github.getByText('Sign-in cancelled', { exact: true }).isVisible(), 'A delayed status response cannot restore a cancelled login.');
  await host.fill('github.enterprise.example');
  await github.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.evaluate(() => { window.integrationTest.completeLogin = true; });
  await github.locator('.github-login-progress').getByText('Connected', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'github.login').map(call => call.input)), ['github.second-enterprise.example', 'github.enterprise.example']);
  assert.equal(await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'github.cancel').length), 1);
  await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });

  await navigation.getByRole('button', { name: 'Pipelines', exact: true }).click();
  await github.getByRole('button', { name: 'Show jobs: Validate integration workflow' }).waitFor();
  assert.equal(await dialog.count(), 0, 'Pipelines are embedded in the workspace navigation.');
  assert.equal(await github.getAttribute('data-view'), 'runs');
  assert.equal(await github.getByRole('tab').count(), 0);
  assert.equal(await github.locator('.github-accounts, .github-provider-choice').count(), 0);
  await github.getByText('published/integrations', { exact: true }).waitFor();
  await github.getByText('github.enterprise.example', { exact: true }).waitFor();
  assert.ok((await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'github.runs'))).every(call => call.input === undefined));

  await page.evaluate(() => { window.integrationTest.deferRun = true; });
  await github.getByRole('button', { name: 'Show jobs: Validate integration workflow' }).click();
  await page.waitForFunction(() => !!window.integrationTest.releaseRun);
  await navigation.getByRole('button', { name: /^Pull requests/i }).click();
  await page.evaluate(() => { window.integrationTest.deferRun = false; window.integrationTest.releaseRun(); });
  await github.getByText('Add desktop integration controls', { exact: true }).waitFor();
  await navigation.getByRole('button', { name: 'Pipelines', exact: true }).click();
  await github.getByRole('button', { name: 'Show jobs: Validate integration workflow' }).waitFor();
  assert.equal(await github.locator('.github-run-details').count(), 0);
  await github.getByRole('button', { name: 'Show jobs: Validate integration workflow' }).click();
  await github.getByText('Smoke integration controls', { exact: true }).waitFor();
  await github.getByRole('button', { name: 'Failed logs' }).click();
  await github.getByText('/tmp/conversation-integrations/pipeline-101.log', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.integrationTest.calls.find(call => call.method === 'github.logs').input), { id: 101, failedOnly: true });
  await page.screenshot({ path: 'artifacts/integrations-pipelines.png' });
  await page.evaluate(() => { window.integrationTest.runsFail = true; });
  await github.getByRole('button', { name: 'Refresh', exact: true }).click();
  const githubError = github.getByRole('alert');
  await githubError.getByText('Error: Authentication required for github.enterprise.example.', { exact: true }).waitFor();
  await githubError.getByText('github.enterprise.example', { exact: true }).waitFor();
  await githubError.getByRole('button', { name: 'GitHub accounts', exact: true }).click();
  await dialog.locator('[data-view="accounts"]').waitFor();
  await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
  await page.evaluate(() => { window.integrationTest.runsFail = false; });
  await github.getByRole('button', { name: 'Retry', exact: true }).click();
  await githubError.waitFor({ state: 'hidden' });
  await navigation.getByRole('button', { name: /^Pull requests/i }).click();
  assert.equal(await dialog.count(), 0, 'Pull requests are embedded in the workspace navigation.');
  assert.equal(await github.getAttribute('data-view'), 'prs');
  // A conflicting pull request shows one AI + merge icon in place of its pull request icon; hover explains it.
  const conflict = github.locator('.github-pr').filter({ hasText: 'Add desktop integration controls' }).locator('[data-part="pr-conflict"]');
  const resolveConflicts = conflict.getByRole('button', { name: 'Resolve conflicts with AI', exact: true });
  await resolveConflicts.hover();
  await page.getByRole('tooltip').getByText('#17 has merge conflicts. Switches to the newest conversation on feature/integrations that already contains this pull request\'s latest commit, or starts one from that branch.', { exact: true }).waitFor();
  await page.screenshot({ path: 'artifacts/integrations-pr-conflict.png' });
  await resolveConflicts.click();
  await page.waitForFunction(() => window.integrationTest.calls.some(call => call.method === 'conversation.resolvePullRequest'));
  const resolution = (await page.evaluate(() => window.integrationTest.calls.find(call => call.method === 'conversation.resolvePullRequest'))).input;
  assert.deepEqual(resolution.pr, { number: 17, headRefName: 'feature/integrations', headRefOid: '1d6c0ffee1d6c0ffee1d6c0ffee1d6c0ffee1d6', isCrossRepository: false });
  assert.equal(resolution.input.prompt, 'Resolve conflicts\n\nPull request #17: https://github.enterprise.example/acme/app/pull/17\nHead branch: feature/integrations\nBase branch: main');
  assert.equal(resolution.input.harness, 'codex'); assert.equal(resolution.workspacePath, '/integration/worktree');
  assert.equal(await page.evaluate(() => window.integrationTest.calls.some(call => call.method === 'agent.start')), false, 'A listed pull request is resolved in its own conversation, never by starting the current one.');
  // Checks are no longer gated behind a manual button: expanding a PR row reveals them, and the
  // list and the branch-status pill share one fetch/cache/poll (usePullRequests).
  await page.evaluate(() => { window.integrationTest.checkBucket = 'fail'; });
  await github.locator('.github-pr-title').filter({ hasText: 'Add desktop integration controls' }).click();
  await github.getByText('Desktop smoke', { exact: true }).waitFor();
  await github.getByText('Unit tests', { exact: true }).waitFor();
  await page.evaluate(() => { window.integrationTest.checkBucket = 'pass'; });
  await github.getByRole('button', { name: 'Refresh', exact: true }).click();
  const desktopCheck = github.locator('.github-check').filter({ hasText: 'Desktop smoke' });
  await desktopCheck.getByText('SUCCESS', { exact: true }).waitFor();
  assert.equal(await desktopCheck.getByText('FAILURE', { exact: true }).count(), 0, 'Refreshing expanded checks replaces their previous state.');
  assert.equal(await desktopCheck.count(), 1, 'Expanded checks stay visible after a list refresh.');
  await page.evaluate(() => { window.integrationTest.checksFail = true; });
  await github.getByRole('button', { name: 'Refresh', exact: true }).click();
  await github.getByRole('alert').getByText('Error: GitHub checks could not be loaded', { exact: true }).waitFor();
  await page.evaluate(() => { window.integrationTest.checksFail = false; });
  await github.getByRole('button', { name: 'Refresh', exact: true }).click();
  await desktopCheck.getByText('SUCCESS', { exact: true }).waitFor();
  await page.screenshot({ path: 'artifacts/integrations-pull-requests.png' });
  await github.getByRole('button', { name: 'Create PR', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('Add desktop integration controls');
  await dialog.getByRole('textbox', { name: 'Target branch (optional)' }).fill('release/2026');
  await dialog.getByRole('textbox', { name: 'Description', exact: true }).fill('Expose GitHub and messaging controls.\n\nValidation: mocked integration smoke passed.');
  await dialog.getByRole('checkbox', { name: 'Create as draft' }).check();
  await dialog.getByRole('button', { name: 'Create draft PR', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.integrationTest.calls.find(call => call.method === 'github.createPr').input), { title: 'Add desktop integration controls', base: 'release/2026', body: 'Expose GitHub and messaging controls.\n\nValidation: mocked integration smoke passed.', draft: true });

  await page.evaluate(() => {
    delete window.integrationTest.repository.remote;
    delete window.integrationTest.accounts.currentHost;
    window.integrationTest.emit({ type: 'repository', repository: structuredClone(window.integrationTest.repository) });
  });
  const runCalls = await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'github.runs').length);
  await navigation.getByRole('button', { name: 'Pipelines', exact: true }).click();
  await github.getByText('This repository has no GitHub remote.', { exact: true }).waitFor();
  assert.equal(await github.getByRole('button', { name: 'Refresh', exact: true }).isDisabled(), true);
  assert.equal(await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'github.runs').length), runCalls);
  await github.getByRole('button', { name: 'GitHub accounts', exact: true }).click();
  const accountPanel = dialog.locator('[data-view="accounts"]');
  const publicProvider = accountPanel.getByRole('button', { name: 'GitHub.com', exact: true });
  await publicProvider.waitFor();
  assert.equal(await publicProvider.getAttribute('aria-pressed'), 'true');
  await accountPanel.getByRole('button', { name: 'GitHub Enterprise', exact: true }).click();
  assert.equal(await accountPanel.getByRole('combobox', { name: 'Enterprise hostname' }).inputValue(), '', 'A repository without an Enterprise host does not prefill an unrelated account host.');
  assert.ok(await accountPanel.getByRole('button', { name: 'Sign in', exact: true }).isDisabled());
  await publicProvider.click();
  await accountPanel.getByRole('button', { name: 'Sign in', exact: true }).click();
  await accountPanel.locator('.github-login-progress').getByText('Connected', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'github.login').at(-1).input), 'github.com');
  await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
  await page.evaluate(() => {
    window.integrationTest.repository.remote = 'git@github.enterprise.example:acme/app.git';
    window.integrationTest.accounts.currentHost = 'github.enterprise.example';
    window.integrationTest.emit({ type: 'repository', repository: structuredClone(window.integrationTest.repository) });
  });

  await toolbar.getByRole('button', { name: 'Chat bridges', exact: true }).click();
  const bridges = page.locator('[data-part="bridge-panel"]');
  const discord = bridges.locator('[data-part="discord-settings"]');
  await discord.waitFor();
  assert.equal(await bridges.getByRole('tab', { name: 'Discord', exact: true }).getAttribute('aria-selected'), 'true');
  assert.equal(await bridges.getByRole('button', { name: 'Add connection', exact: true }).count(), 0);
  assert.equal(await bridges.getByRole('textbox', { name: 'Connection name', exact: true }).count(), 0);
  assert.equal(await bridges.getByRole('combobox', { name: 'Scope', exact: true }).count(), 0);
  assert.equal(await bridges.getByRole('textbox', { name: 'Channel ID', exact: true }).count(), 0);
  await discord.getByRole('button', { name: 'Where do I get this credential?', exact: true }).waitFor();
  await discord.locator('[data-part="keychain-stored"]').waitFor();
  assert.equal(await discord.locator('#discord-credential').inputValue(), 'DISCORD_BOT_TOKEN');
  assert.equal(await discord.locator('#discord-mode').inputValue(), 'channel');
  assert.equal(await discord.locator('#discord-shared-channel').count(), 0);
  await discord.getByRole('button', { name: 'Load servers', exact: true }).click();
  const consent = page.locator('[data-part="keychain-consent"]');
  await consent.waitFor();
  assert.match(await consent.innerText(), /DISCORD_BOT_TOKEN/);
  assert.equal(await bridges.locator('[role="alert"]').count(), 0, 'Consent is asked, not reported as an error.');
  await consent.getByRole('button', { name: 'Continue', exact: true }).click();
  await consent.waitFor({ state: 'detached' });
  await discord.locator('#discord-server option[value="111222333444555666"]').waitFor({ state: 'attached' });
  await discord.locator('#discord-server').selectOption('111222333444555666');
  await discord.locator('#discord-mode').selectOption('compact');
  await discord.getByRole('button', { name: 'Load channels', exact: true }).click();
  await discord.locator('#discord-shared-channel option[value="444555666777888999"]').waitFor({ state: 'attached' });
  await discord.locator('#discord-shared-channel').selectOption('444555666777888999');
  await discord.getByRole('button', { name: 'Save Discord settings', exact: true }).click();
  await discord.getByText('Discord settings saved.', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.integrationTest.discordSettings), { credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '111222333444555666', mode: 'compact', channelId: '444555666777888999', includeHistory: true });
  assert.deepEqual(await page.evaluate(() => window.integrationTest.calls.filter(call => ['bridge.save', 'bridge.discordEnsureChannel'].includes(call.method))), [], 'Server preferences do not create a legacy channel binding.');
  await dialog.screenshot({ path: 'artifacts/integrations-discord-settings.png' });
  await bridges.getByRole('tab', { name: 'Slack / Teams', exact: true }).click();
  await bridges.getByText('Add a connection to manage a channel.', { exact: true }).waitFor();

  async function addConnection(name, provider, scope = 'global') {
    await bridges.getByRole('button', { name: 'Add connection', exact: true }).click();
    const form = bridges.locator('.bridge-form');
    await form.getByRole('textbox', { name: 'Connection name', exact: true }).fill(name);
    assert.equal(await form.getByRole('combobox', { name: 'Service', exact: true }).locator('option[value="discord"]').count(), 0, 'Discord has one dedicated setup flow.');
    await form.getByRole('combobox', { name: 'Service', exact: true }).selectOption(provider);
    if (provider !== 'teams-webhook') await form.getByRole('textbox', { name: 'Channel ID', exact: true }).fill(provider === 'slack' ? 'C0123456789' : '19:channel@thread.tacv2');
    if (provider === 'teams') await form.getByRole('textbox', { name: 'Team ID', exact: true }).fill('team-1234');
    await form.getByRole('combobox', { name: 'Scope', exact: true }).selectOption(scope);
    await form.getByRole('button', { name: 'Save connection', exact: true }).click();
    await form.waitFor({ state: 'hidden' });
  }
  await addConnection('Engineering Slack', 'slack', 'conversation');
  await bridges.locator('.bridge-toolbar').getByText('Engineering Slack', { exact: true }).waitFor();
  assert.equal(await bridges.getByRole('heading', { name: 'Inbox', exact: true }).count(), 0);
  assert.equal(await bridges.getByRole('button', { name: 'Sync latest messages', exact: true }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.integrationTest.calls.filter(call => ['bridge.inbox', 'bridge.pull'].includes(call.method))), [], 'Creating a connection does not read channel messages.');
  assert.equal(await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'bridge.send').length), 0);
  assert.deepEqual(await page.evaluate(() => { const input = window.integrationTest.calls.find(call => call.method === 'bridge.save').input; return { credentialEnv: input.credentialEnv, workspacePath: input.workspacePath, conversationId: input.conversationId }; }), { credentialEnv: 'SLACK_BOT_TOKEN', workspacePath: '/integration/worktree', conversationId: 'conversation-integrations' });
  await bridges.getByRole('button', { name: 'Test connection', exact: true }).click();
  await bridges.getByText('Mock connection is available', { exact: true }).waitFor();
  const messageInput = bridges.getByRole('textbox', { name: 'Message to send', exact: true });
  await messageInput.fill('The integration change is ready for review.');
  await bridges.getByRole('button', { name: 'Send to channel', exact: true }).click();
  await bridges.getByText('Message sent.', { exact: true }).waitFor();
  assert.equal(await messageInput.inputValue(), '');
  const sent = await page.evaluate(() => window.integrationTest.calls.find(call => call.method === 'bridge.send').input);
  assert.deepEqual(sent, { id: await page.evaluate(() => window.integrationTest.endpoints.find(endpoint => endpoint.name === 'Engineering Slack').id), text: 'The integration change is ready for review.' });
  await bridges.getByRole('button', { name: 'Edit connection', exact: true }).click();
  await bridges.locator('.bridge-form').getByRole('textbox', { name: 'Connection name', exact: true }).fill('Engineering Slack renamed');
  await bridges.getByRole('button', { name: 'Save connection', exact: true }).click();
  await bridges.locator('.bridge-form').waitFor({ state: 'hidden' });
  await addConnection('Product Slack', 'slack');
  await bridges.locator('.bridge-toolbar').getByText('Product Slack', { exact: true }).waitFor();
  await messageInput.fill('Draft for the Slack channel.');
  await bridges.getByRole('navigation').getByRole('button', { name: /Engineering Slack renamed/ }).click();
  await bridges.locator('.bridge-toolbar').getByText('Engineering Slack renamed', { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('.bridge-send textarea')?.value === '');
  assert.equal(await messageInput.inputValue(), '', 'A channel change clears the previous channel draft.');
  assert.equal(await bridges.getByRole('button', { name: 'Send to channel', exact: true }).isDisabled(), true);
  await messageInput.fill('Draft for the engineering channel.');
  await bridges.getByRole('navigation').getByRole('button', { name: /Product Slack/ }).click();
  await bridges.locator('.bridge-toolbar').getByText('Product Slack', { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('.bridge-send textarea')?.value === '');
  assert.equal(await messageInput.inputValue(), '', 'Returning to a channel does not restore a discarded draft.');
  assert.deepEqual(await page.evaluate(() => window.integrationTest.calls.filter(call => ['bridge.inbox', 'bridge.pull'].includes(call.method))), [], 'Selecting and sending to connections does not read channel messages.');
  await addConnection('Release Teams', 'teams');
  assert.equal(await page.evaluate(() => window.integrationTest.endpoints.find(endpoint => endpoint.provider === 'teams').teamId), 'team-1234');
  await addConnection('Teams announcements', 'teams-webhook');
  assert.equal(await bridges.getByRole('button', { name: 'Sync latest messages', exact: true }).count(), 0);
  await bridges.getByRole('navigation').getByRole('button', { name: /Product Slack/ }).click();
  await bridges.locator('.bridge-toolbar').getByText('Product Slack', { exact: true }).waitFor();
  await dialog.screenshot({ path: 'artifacts/integrations-bridges.png' });
  page.once('dialog', confirmation => confirmation.accept());
  await bridges.getByRole('button', { name: 'Remove connection', exact: true }).click();
  await page.waitForFunction(() => !window.integrationTest.endpoints.some(endpoint => endpoint.name === 'Product Slack'));
  await bridges.getByRole('tab', { name: 'Discord', exact: true }).click();
  await discord.waitFor();
  await page.waitForFunction(() => document.querySelector('#discord-mode')?.value === 'compact');
  assert.equal(await discord.locator('#discord-server').inputValue(), '111222333444555666');
  assert.equal(await discord.locator('#discord-shared-channel').inputValue(), '444555666777888999');
  await page.evaluate(() => {
    const settings = { ...window.integrationTest.discordSettings, includeHistory: false };
    window.integrationTest.discordSettings = settings;
    window.integrationTest.emit({ type: 'settings-changed', discord: settings });
  });
  await page.waitForFunction(() => document.querySelector('.discord-history-option input')?.checked === false);
  await discord.locator('#discord-mode').selectOption('channel');
  await page.evaluate(() => {
    const settings = { ...window.integrationTest.discordSettings, credentialEnv: 'SHARED_DISCORD_TOKEN', includeHistory: true };
    window.integrationTest.discordSettings = settings;
    window.integrationTest.emit({ type: 'settings-changed', discord: settings });
  });
  await page.waitForFunction(() => document.querySelector('#discord-credential')?.value === 'SHARED_DISCORD_TOKEN');
  assert.equal(await discord.locator('#discord-mode').inputValue(), 'channel', 'Unsaved local field edits survive a shared settings update.');
  await discord.getByRole('button', { name: 'Save Discord settings', exact: true }).click();
  await discord.getByText('Discord settings saved.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.integrationTest.discordSettings.credentialEnv), 'SHARED_DISCORD_TOKEN', 'Saving the edited mode must not restore an old credential from this window.');
  assert.equal(await page.evaluate(() => window.integrationTest.discordSettings.includeHistory), true);
  assert.equal(await page.evaluate(() => window.integrationTest.discordSettings.mode), 'channel');
  assert.deepEqual(await page.evaluate(() => window.integrationTest.calls.filter(call => ['bridge.inbox', 'bridge.pull'].includes(call.method))), [], 'Connection management never loads an inbox.');
  assert.equal(await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'bridge.send').length), 1);
  assert.equal(await page.evaluate(() => window.integrationTest.calls.filter(call => call.method === 'github.createPr').length), 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({ ok: true, mockedOnly: true, separateAccounts: true, enterpriseChoice: true, enterpriseLogin: true, publicLogin: true, explicitAuthorization: true, loginCancel: true, navigationPipelinesAndPrs: true, noSettingsTabs: true, noRemote: true, accountRecovery: true, pipelineDetails: true, logFile: true, staleDetails: true, prChecks: true, prConflictResolution: true, createPrBase: true, bridgeCrud: true, allBridgeProviders: true, noInboxReads: true, explicitSend: true, channelDraftReset: true, discordSetupLink: true, discordServerDiscovery: true, unifiedDiscordSettings: true, discordSettingsPersisted: true, sharedDiscordSettings: true, screenshots: true }));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}

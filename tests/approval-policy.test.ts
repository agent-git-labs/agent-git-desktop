import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalPolicyStore, approvalCommand, approvalMatchable, approvalTargetLabel } from '../src/main/approval-policy';
import { approvalCommandMatch, isShellWrappedCommand, canonicalApprovalJson } from '../src/shared/approval-matching';
import type { ApprovalContext, ApprovalMode, ApprovalRemember, ApprovalRule, ApprovalTarget } from '../src/shared/approval-types';
import type { ApprovalRequest } from '../src/shared/types';

const context: ApprovalContext = { repositoryPath: '/project', workspacePath: '/project/worktree', conversationId: 'conversation-one' };
const otherConversation = { ...context, conversationId: 'conversation-two' };
const otherProject = { ...context, repositoryPath: '/other', workspacePath: '/other/worktree' };
const command = (value = 'git status --short', cwd?: string): ApprovalTarget => ({ kind: 'command', command: value, ...(cwd ? { cwd } : {}) });
const tool = (value: unknown = { path: 'a.txt', revision: { base: 'main', head: 'topic' } }): ApprovalTarget => ({ kind: 'mcp', server: 'repository', tool: 'read_diff', arguments: value });
const request = (target?: ApprovalTarget, id = 'request-one'): ApprovalRequest => ({ id, title: 'Run a command', detail: 'The command requires approval.', choices: ['accept', 'decline'], kind: 'approval', ...(target ? { target } : {}) });
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-approval-policy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new ApprovalPolicyStore(directory); await store.load();
  return { directory, file: join(directory, 'approval-policy.json'), store };
}

test('simple command identities preserve the executable and subcommand', () => {
  for (const [input, expected] of [
    ['git status --short', 'git status'], [' git   status ', 'git status'], ['git push origin main', 'git push'],
    ['npm test -- --runInBand', 'npm test'], ['npm run build', 'npm run'], ['ls -la src', 'ls'],
    ['rg "two words" src', 'rg'], ['/usr/bin/git status', '/usr/bin/git status'], ["git 'status'", 'git status'],
    ['custom inspect resource', 'custom inspect'], ['pwd', 'pwd'],
  ]) assert.equal(approvalCommand(input), expected, input);
});

test('DF-013: the shared policy revision advances only after policy changes persist', async t => {
  const { store } = await fixture(t);
  const before = store.revision;
  await store.record(context, request(tool()), 'allow', 'smart', 'Audit only.');
  assert.equal(store.revision, before, 'History is not an authorization-policy change.');
  const write = store.beginPolicyWrite();
  const pending = store.waitForPolicyWrites();
  let released = false; void pending.then(() => { released = true; });
  await Promise.resolve(); assert.equal(released, false, 'Automatic decisions wait behind a human policy boundary.');
  await store.remember(context, tool(), 'deny', { scope: 'project', match: 'exact' });
  assert.equal(store.revision, before + 1);
  write.finish(); await pending;
});

test('ambiguous shell expressions, wrappers, interpreters and precommand options cannot form command rules', () => {
  for (const input of [
    'git status && rm -rf /tmp/example', 'git status; git push', 'git status | cat', 'git status > output',
    'git status 2>&1', 'git status\ngit push', 'git status\r', 'git status\t--short', 'git status $(whoami)',
    'git status `whoami`', 'git status ${HOME}', 'git status <(pwd)', 'git status # comment',
    'git status\\\n--short', 'git status *', 'git status [abc]', 'git status !', 'git status ~',
    'env git status', 'env -i git status', 'CI=1 git status', 'sudo git status', 'command git status',
    'timeout 5 git status', 'nohup git status', 'xargs git status', 'find . -exec command',
    'bash -c "git status && git push"', "zsh -lc 'git status; git push'", "zsh -lc 'bash -c ls'", 'bash -c "env git status"',
    'bash -c "git status" extra', 'bash -x -c "git status"', 'bash script.sh', 'zsh -lc', 'python3 -c "print(1)"', 'node -e "1"',
    'deno eval "1"', 'bun run script.ts', 'pwsh -Command example', 'npx package', 'npm exec package',
    'git -C /other status', 'git -c alias.status=push status', 'git config alias.status push', 'npm --prefix /other test',
    'git "status', 'git "status push"', '-git status', '', ' ',
  ]) assert.equal(approvalCommand(input), undefined, input);
});

test('a single shell wrapper around one plain command matches as the inner command', async t => {
  const { store } = await fixture(t);
  for (const [input, expected] of [
    ["/bin/zsh -lc 'npm run smoke:markdown'", 'npm run'], ['bash -c "git status --short"', 'git status'], ["sh -c 'ls'", 'ls'],
  ]) assert.equal(approvalCommand(input), expected, input);
  const wrapped = "/bin/zsh -lc 'npm run smoke:markdown'";
  assert.deepEqual(approvalCommandMatch(wrapped), { tokens: ['npm', 'run', 'smoke:markdown'], identityLength: 2, workspaceBound: false });
  assert.equal(isShellWrappedCommand(wrapped), true); assert.equal(isShellWrappedCommand('npm run smoke:markdown'), false);
  const rule = await store.remember(context, command(wrapped), 'allow', { scope: 'project', match: 'prefix', prefix: 3 });
  assert.equal(store.match(otherConversation, command('npm run smoke:markdown'))?.id, rule.id);
  assert.equal(store.match(otherConversation, command("bash -c 'npm run smoke:markdown --watch'"))?.id, rule.id);
  assert.equal(store.match(context, command("/bin/zsh -lc 'npm run build'")), undefined);
  assert.equal(store.match(context, command("/bin/zsh -lc 'npm run smoke:markdown && git push'")), undefined);
});

test('a single shell wrapper around one Node script has workspace-bound script rules', async t => {
  const { directory, store } = await fixture(t);
  const script = "/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs'";
  const sameScriptWithArguments = "/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs --repeat'";
  const parsed = approvalCommandMatch(script);
  assert.deepEqual(parsed, { tokens: ['/bin/zsh', '-lc', 'node', 'scripts/smoke-mcp-approval.mjs'], identityLength: 4, workspaceBound: true });
  assert.equal(approvalCommand(script), '/bin/zsh -lc node scripts/smoke-mcp-approval.mjs');
  assert.equal(approvalMatchable(command(script), 'command'), true);
  assert.equal(approvalMatchable(command(`${script.slice(0, -1)} --profile smoke'`), 'prefix', 5), true);
  const rule = await store.remember(context, command(script), 'allow', { scope: 'project', match: 'command' });
  assert.equal(rule.label, '/bin/zsh -lc node scripts/smoke-mcp-approval.mjs *');
  assert.equal(store.match(context, command(sameScriptWithArguments))?.id, rule.id);
  assert.equal(store.match(context, command("/bin/zsh -lc 'node scripts/other.mjs --repeat'")), undefined);
  assert.equal(store.match(context, command('node scripts/smoke-mcp-approval.mjs --repeat')), undefined);
  assert.equal(store.match(context, command("/bin/bash -lc 'node scripts/smoke-mcp-approval.mjs --repeat'")), undefined);
  assert.equal(store.match({ ...context, workspacePath: '/project/another-worktree' }, command(sameScriptWithArguments)), undefined);
  const prefix = await store.remember(context, command(`${script.slice(0, -1)} --profile smoke'`), 'deny', { scope: 'conversation', match: 'prefix', prefix: 5 });
  assert.equal(store.match(context, command("/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs --profile other'"))?.id, prefix.id);
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  assert.equal(loaded.match(context, command("/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs --profile other'"))?.id, prefix.id);
});

test('only the narrow shell-to-Node-script form becomes matchable', () => {
  for (const input of [
    "node scripts/smoke-mcp-approval.mjs", "/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs'",
  ]) assert.ok(approvalCommandMatch(input), input);
  for (const input of [
    "node -e 'process.exit()'", "node --eval 'process.exit()'", "node scripts/smoke-mcp-approval.mjs; node other.mjs",
    "/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs && node other.mjs'", "/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs' extra",
    "/bin/zsh -c 'zsh -lc node'", "env NODE_ENV=test node scripts/smoke-mcp-approval.mjs", "node $SCRIPT", "node /dev/stdin", "node /dev/fd/0", "node scripts", "node 'scripts/with space.mjs'", "node inspect scripts/smoke-mcp-approval.mjs", "/bin/zsh -lc 'node inspect scripts/smoke-mcp-approval.mjs'",
  ]) assert.equal(approvalCommandMatch(input), undefined, input);
});

test('modes apply only to the current project and conversation and instructions are global', async t => {
  const { directory, store } = await fixture(t);
  assert.equal(store.read(context).mode, 'default');
  await Promise.all([store.setMode(context, 'smart'), store.setMode(otherConversation, 'approve-for-me'), store.setInstructions(context, 'Allow read-only inspection.\nAsk before publishing.')]);
  assert.equal(store.read(context).mode, 'smart');
  assert.equal(store.read(otherConversation).mode, 'approve-for-me');
  assert.equal(store.read(otherProject).mode, 'default');
  assert.equal(store.read(otherProject).smartInstructions, 'Allow read-only inspection.\nAsk before publishing.');
  await store.setMode(context, 'default');
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  assert.equal(loaded.read(context).mode, 'default');
  assert.equal(loaded.read(otherConversation).mode, 'approve-for-me');
});

test('scope precedence is conversation, project, then global before match precision', async t => {
  const { store } = await fixture(t);
  const global = await store.remember(context, command(), 'deny', { scope: 'global', match: 'exact' });
  const project = await store.remember(context, command(), 'allow', { scope: 'project', match: 'command' });
  const conversation = await store.remember(context, command(), 'deny', { scope: 'conversation', match: 'command' });
  assert.equal(store.match(context, command())?.id, conversation.id);
  assert.equal(store.match(otherConversation, command())?.id, project.id);
  assert.equal(store.match(otherProject, command('git status --short', context.workspacePath))?.id, global.id);
  assert.deepEqual(store.read(otherConversation).rules.map(rule => rule.id), [project.id, global.id]);
  assert.deepEqual(store.read(otherProject).rules.map(rule => rule.id), [global.id]);
  assert.equal(store.match(context, command('git push origin main')), undefined);
  assert.equal(store.match(context, command('git status && rm example')), undefined);
});

test('exact rules beat broad matches within a scope and equally precise denials win regardless of order', async t => {
  const { store } = await fixture(t);
  const broad = await store.remember(context, command(), 'deny', { scope: 'project', match: 'command' });
  const allow = await store.remember(context, command(), 'allow', { scope: 'project', match: 'exact' });
  assert.equal(store.match(context, command())?.id, allow.id);
  assert.equal(store.match(context, command('git status --porcelain'))?.id, broad.id);
  const deny = await store.remember(context, command(), 'deny', { scope: 'project', match: 'exact' });
  assert.equal(store.match(context, command())?.id, deny.id);
  await store.removeRule(context, allow.id);
  await store.remember(context, command(), 'allow', { scope: 'project', match: 'exact' });
  assert.equal(store.match(context, command())?.id, deny.id);
});

test('equivalent non-exact allow rules never override a denial', async t => {
  const { store } = await fixture(t);
  const commandAllow = await store.remember(context, command('git push origin main'), 'allow', { scope: 'project', match: 'command' });
  const commandDeny = await store.remember(context, command('git push origin release'), 'deny', { scope: 'project', match: 'command' });
  assert.equal(store.match(context, command('git push origin main'))?.id, commandDeny.id);
  await store.removeRule(context, commandAllow.id);
  await store.removeRule(context, commandDeny.id);
  const prefixAllow = await store.remember(context, command('git push origin main'), 'allow', { scope: 'project', match: 'prefix', prefix: 3 });
  const prefixDeny = await store.remember(context, command('git push origin release'), 'deny', { scope: 'project', match: 'prefix', prefix: 3 });
  assert.equal(store.match(context, command('git push origin main'))?.id, prefixDeny.id);
  await store.removeRule(context, prefixAllow.id);
  await store.removeRule(context, prefixDeny.id);
  const globAllow = await store.remember(context, command('git push origin main'), 'allow', { scope: 'project', match: 'glob', patterns: ['origin', '*'] });
  const globDeny = await store.remember(context, command('git push origin release'), 'deny', { scope: 'project', match: 'glob', patterns: ['origin', '*'] });
  assert.equal(store.match(context, command('git push origin main'))?.id, globDeny.id);
  assert.ok(globAllow.id);
});

test('editing a saved rule atomically replaces its scope and match without changing its decision', async t => {
  const { store } = await fixture(t);
  const original = await store.remember(context, command('git commit -m first'), 'deny', { scope: 'conversation', match: 'prefix', prefix: 3 });
  const updated = await store.updateRule(context, original.id, { scope: 'project', match: 'glob', patterns: ['-m', '*', '--signoff'] });
  assert.equal(updated.rules.length, 1);
  const rule = updated.rules[0];
  assert.deepEqual({ id: rule.id, decision: rule.decision, scope: rule.scope, match: rule.match, patterns: rule.patterns }, { id: original.id, decision: 'deny', scope: 'project', match: 'glob', patterns: ['-m', '*', '--signoff'] });
  assert.equal(store.match(context, command('git commit -m message --signoff'))?.id, original.id);
  assert.equal(store.match(otherConversation, command('git commit -m message --signoff'))?.id, original.id);
  assert.equal(store.match(context, command('git commit -m message'))?.id, undefined);
  await assert.rejects(store.updateRule(otherProject, original.id, { scope: 'global', match: 'command' }));
});

test('prefix rules pin a token count, match by token boundary, and rank between command and exact', async t => {
  const { directory, store } = await fixture(t);
  const prefix = await store.remember(context, command('git commit -m "first message"'), 'allow', { scope: 'project', match: 'prefix', prefix: 3 });
  assert.equal(prefix.label, 'git commit -m *');
  assert.equal(prefix.prefix, 3);
  assert.equal(store.match(context, command('git commit -m "a different message"'))?.id, prefix.id);
  assert.equal(store.match(context, command('git commit -m x --amend'))?.id, prefix.id);
  assert.equal(store.match(context, command('git commit --amend')), undefined);
  // Token-aware: a longer executable is not a prefix of a shorter one.
  const lsRule = await store.remember(context, command('ls -la src'), 'allow', { scope: 'project', match: 'prefix', prefix: 2 });
  assert.equal(lsRule.label, 'ls -la *');
  assert.equal(store.match(context, command('ls -la build'))?.id, lsRule.id);
  assert.equal(store.match(context, command('lsof -la src')), undefined);
  assert.equal(store.match(context, command('ls')), undefined);
  // Ranking: exact beats a longer prefix beats a shorter prefix beats the bare command.
  const broad = await store.remember(context, command('git commit -m x'), 'deny', { scope: 'project', match: 'command' });
  assert.equal(store.match(context, command('git commit -m x'))?.id, prefix.id);
  assert.equal(store.match(context, command('git commit -A'))?.id, broad.id);
  const exact = await store.remember(context, command('git commit -m x'), 'deny', { scope: 'project', match: 'exact' });
  assert.equal(store.match(context, command('git commit -m x', context.workspacePath))?.id, exact.id);
  // Prefix rules survive a reload intact.
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  assert.equal(loaded.match(context, command('git commit -m other'))?.id, prefix.id);
});

test('prefix lengths must exceed the command identity, stay within the command, and reject stray prefixes', async t => {
  const { store } = await fixture(t);
  assert.equal(approvalMatchable(command('git commit -m x'), 'prefix', 3), true);
  assert.equal(approvalMatchable(command('git commit -m x'), 'prefix', 4), true);
  assert.equal(approvalMatchable(command('git commit -m x'), 'prefix', 2), false);
  assert.equal(approvalMatchable(command('git commit -m x'), 'prefix', 5), false);
  assert.equal(approvalMatchable(command('git commit -m x'), 'prefix'), false);
  assert.equal(approvalMatchable(command('git status && git push'), 'prefix', 2), false);
  assert.equal(approvalMatchable(tool(), 'prefix', 2), false);
  await assert.rejects(store.remember(context, command('git commit -m x'), 'allow', { scope: 'project', match: 'prefix', prefix: 2 }), /scope or match/);
  await assert.rejects(store.remember(context, command('git commit -m x'), 'allow', { scope: 'project', match: 'prefix' } as ApprovalRemember), /scope or match/);
  await assert.rejects(store.remember(context, command('git commit -m x'), 'allow', { scope: 'project', match: 'command', prefix: 3 } as ApprovalRemember), /prefix/);
});

test('glob rules pin fixed arguments, honor bounded wildcards, and reject unsafe or patternless shapes', async t => {
  const { directory, store } = await fixture(t);
  // A fixed flag, a single-token wildcard for the message, then `**` for any later arguments.
  const rule = await store.remember(context, command('git commit -m "first message"'), 'allow', { scope: 'project', match: 'glob', patterns: ['-m', '*', '**'] });
  assert.equal(rule.match, 'glob');
  assert.deepEqual(rule.patterns, ['-m', '*', '**']);
  assert.equal(rule.label, 'git commit -m * **');
  assert.equal(store.match(context, command('git commit -m "another message"'))?.id, rule.id);
  assert.equal(store.match(context, command('git commit -m x --amend'))?.id, rule.id);
  // The fixed -m argument must be present: a differing flag does not match.
  assert.equal(store.match(context, command('git commit -a "message"')), undefined);
  // Wildcards stay within one argument token and never span shell structure.
  assert.equal(store.match(context, command('git commit -m "a && rm -rf /"')), undefined);
  // A lone `*` matches exactly one argument: without a trailing `**`, extra arguments do not match.
  const single = await store.remember(context, command('git tag v1'), 'allow', { scope: 'project', match: 'glob', patterns: ['*'] });
  assert.equal(single.label, 'git tag *');
  assert.equal(store.match(context, command('git tag v2'))?.id, single.id);
  assert.equal(store.match(context, command('git tag v2 --force')), undefined);
  // Per-token wildcards: a literal prefix with a wildcard suffix matches only that shape.
  const build = await store.remember(context, command('npm run build:dev'), 'allow', { scope: 'project', match: 'glob', patterns: ['build:*'] });
  assert.equal(build.label, 'npm run build:*');
  assert.equal(store.match(context, command('npm run build:prod'))?.id, build.id);
  assert.equal(store.match(context, command('npm run test:unit')), undefined);
  assert.equal(store.match(context, command('npm run build:dev --watch')), undefined);
  // Glob rules survive a reload intact.
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  assert.equal(loaded.match(context, command('git commit -m other --amend'))?.id, rule.id);
  assert.equal(loaded.match(context, command('npm run build:ci'))?.id, build.id);
});

test('glob matchability rejects patternless, oversized, and privilege-escalating shapes', async t => {
  const { store } = await fixture(t);
  // A patternless array is an exact request expressed verbosely and is rejected.
  assert.equal(approvalMatchable(command('git commit -m x'), 'glob', undefined, ['-m', 'x']), false);
  // At least one wildcard is required.
  assert.equal(approvalMatchable(command('git commit -m x'), 'glob', undefined, ['-m', '*']), true);
  // A lone `*` matches exactly one token and is allowed at any position.
  assert.equal(approvalMatchable(command('git commit -m x'), 'glob', undefined, ['*', 'x']), true);
  assert.equal(approvalMatchable(command('git commit -m x --amend'), 'glob', undefined, ['*', 'x', '--amend']), true);
  // The trailing-rest marker `**` is valid only as the final token.
  assert.equal(approvalMatchable(command('git commit -m x'), 'glob', undefined, ['-m', '**']), true);
  assert.equal(approvalMatchable(command('git commit -m x --amend'), 'glob', undefined, ['**', '--amend']), false);
  assert.equal(approvalMatchable(command('git commit -m x'), 'glob', undefined, ['a**b']), false);
  // Empty and oversized pattern arrays are rejected.
  assert.equal(approvalMatchable(command('git commit -m x'), 'glob', undefined, []), false);
  assert.equal(approvalMatchable(command('git commit -m x'), 'glob', undefined, Array.from({ length: 65 }, () => '*')), false);
  // Shell composition, interpreters, and wrappers stay exact-only and cannot form a glob rule.
  assert.equal(approvalMatchable(command('git status && rm -rf /tmp/x'), 'glob', undefined, ['**']), false);
  assert.equal(approvalMatchable(command('bash -c "bash -c ls"'), 'glob', undefined, ['**']), false);
  assert.equal(approvalMatchable(command('bash -c "rm -rf / && ls"'), 'glob', undefined, ['**']), false);
  // A single-command wrapper is exactly as matchable as its inner command, never more.
  assert.equal(approvalMatchable(command('bash -c "rm -rf /"'), 'glob', undefined, ['**']), approvalMatchable(command('rm -rf /'), 'glob', undefined, ['**']));
  assert.equal(approvalMatchable(command('sudo git commit -m x'), 'glob', undefined, ['**']), false);
  // Pattern tokens cannot carry shell metacharacters that would smuggle structure.
  assert.equal(approvalMatchable(command('git commit -m x'), 'glob', undefined, ['-m', 'a;b']), false);
  assert.equal(approvalMatchable(command('git commit -m x'), 'glob', undefined, ['-m', '$(whoami)']), false);
  // Non-command targets never form a glob rule.
  assert.equal(approvalMatchable(tool(), 'glob', undefined, ['**']), false);
  // Storing an invalid pattern or a patterns array on a non-glob match is rejected.
  await assert.rejects(store.remember(context, command('git commit -m x'), 'allow', { scope: 'project', match: 'glob', patterns: ['-m', 'x'] }), /scope or match/);
  await assert.rejects(store.remember(context, command('git commit -m x'), 'allow', { scope: 'project', match: 'glob' } as ApprovalRemember), /pattern/);
  await assert.rejects(store.remember(context, command('git commit -m x'), 'allow', { scope: 'project', match: 'command', patterns: ['**'] } as ApprovalRemember), /pattern/);
});

test('a broad allow glob never overrides a stricter deny it does not strictly contain', async t => {
  const { store } = await fixture(t);
  // The real regression: an allow may have more literal tokens overall while still widening
  // the denied branch position with a wildcard. Counting literals cannot prove containment.
  const deny = await store.remember(context, command('git push origin main'), 'deny', { scope: 'project', match: 'prefix', prefix: 4 });
  const glob = await store.remember(context, command('git push origin main --force --verbose --no-verify'), 'allow', { scope: 'project', match: 'glob', patterns: ['origin', '?*', '--force', '--verbose', '--no-verify', '**'] });
  // The second slot accepts `main` but is not constrained to it. Despite the allow's extra
  // literals, it is not a subset of the deny and must not auto-approve this push.
  assert.equal(store.match(context, command('git push origin main --force --verbose --no-verify'))?.id, deny.id);
  // A glob that does not overlap the denied branch remains usable for a separate command family.
  const narrower = await store.remember(context, command('git push origin main --force-with-lease'), 'allow', { scope: 'project', match: 'glob', patterns: ['origin', 'release', '--force-with-lease*'] });
  assert.equal(store.match(context, command('git push origin release --force-with-lease'))?.id, narrower.id);
  assert.ok(glob.id && narrower.id);
});

test('glob token matching stays bounded for adversarial wildcard patterns and long arguments', async t => {
  const { store } = await fixture(t);
  // A pattern designed to cause catastrophic backtracking under a naive regex: many stars against a long
  // non-matching argument. The bounded matcher must return promptly rather than hang the process.
  const stars = `${'*a'.repeat(30)}b`;
  // `echo` is a plain executable (identity length 1); the adversarial stars live in the editable pattern for its one argument.
  const rule = await store.remember(context, command('echo placeholder'), 'allow', { scope: 'project', match: 'glob', patterns: [stars] });
  assert.equal(rule.match, 'glob');
  const long = 'a'.repeat(4000);
  const started = Date.now();
  // No trailing `b`, so this cannot match; the matcher must still decide quickly.
  assert.equal(store.match(context, command(`echo ${long}`)), undefined);
  assert.ok(Date.now() - started < 1000, 'bounded glob matching must not backtrack exponentially');
});

test('glob rules rank between the bare command and a more specific match by pinned argument count', async t => {
  const { store } = await fixture(t);
  const broad = await store.remember(context, command('git commit -m x'), 'deny', { scope: 'project', match: 'command' });
  const glob = await store.remember(context, command('git commit -m x'), 'allow', { scope: 'project', match: 'glob', patterns: ['-m', '**'] });
  // A glob that pins the literal -m flag outranks the bare command identity.
  assert.equal(store.match(context, command('git commit -m hello'))?.id, glob.id);
  // A command that does not satisfy the glob falls back to the broader command rule.
  assert.equal(store.match(context, command('git commit -a hello'))?.id, broad.id);
  // Exact still wins over the glob for the precise request.
  const exact = await store.remember(context, command('git commit -m x'), 'deny', { scope: 'project', match: 'exact' });
  assert.equal(store.match(context, command('git commit -m x', context.workspacePath))?.id, exact.id);
});

test('exact command and file targets are isolated by effective working directory', async t => {
  const { store } = await fixture(t);
  const remembered = await store.remember(context, command(), 'allow', { scope: 'global', match: 'exact' });
  assert.deepEqual(remembered.target, command('git status --short', context.workspacePath));
  assert.equal(store.match(context, command('git status --short', context.workspacePath))?.id, remembered.id);
  assert.equal(store.match({ ...context, workspacePath: '/project/another-worktree' }, command()), undefined);
  assert.equal(store.match(context, command('git status --short', '/project/subdirectory')), undefined);
  assert.equal(store.match(context, command('git  status --short')), undefined);
  await store.remember(context, { kind: 'file', changes: [{ path: 'a.txt', content: 'a' }] }, 'allow', { scope: 'project', match: 'exact' });
  assert.equal(store.match(otherConversation, { kind: 'file', changes: [{ content: 'a', path: 'a.txt' }] })?.decision, 'allow');
  assert.equal(store.match({ ...context, workspacePath: '/other-worktree' }, { kind: 'file', changes: [{ path: 'a.txt', content: 'a' }] }), undefined);
});

test('plain command and prefix rules retain their legacy cross-workspace behavior', async t => {
  const { directory, store } = await fixture(t);
  const commandRule = await store.remember(context, command('git status --short'), 'allow', { scope: 'project', match: 'command' });
  const prefixRule = await store.remember(context, command('git commit -m first'), 'deny', { scope: 'global', match: 'prefix', prefix: 3 });
  const elsewhere = { ...context, workspacePath: '/project/another-worktree' };
  assert.equal(store.match(elsewhere, command('git status --porcelain'))?.id, commandRule.id);
  assert.equal(store.match(elsewhere, command('git commit -m second'))?.id, prefixRule.id);
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  assert.equal(loaded.match(elsewhere, command('git status --porcelain'))?.id, commandRule.id);
  assert.equal(loaded.match(elsewhere, command('git commit -m second'))?.id, prefixRule.id);
});

test('version-one stored plain command and prefix rules retain their legacy keys', async t => {
  const { directory, file } = await fixture(t);
  const createdAt = new Date().toISOString();
  await writeFile(file, JSON.stringify({ version: 1, modes: [], history: [], smartInstructions: '', rules: [
    { id: 'legacy-command', scope: 'project', repositoryPath: context.repositoryPath, match: 'command', target: { kind: 'command', command: 'git status --short', cwd: context.workspacePath }, decision: 'allow', label: 'git status', createdAt },
    { id: 'legacy-prefix', scope: 'global', match: 'prefix', prefix: 3, target: { kind: 'command', command: 'git commit -m first', cwd: context.workspacePath }, decision: 'deny', label: 'git commit -m *', createdAt },
  ] }));
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  const elsewhere = { ...context, workspacePath: '/project/another-worktree' };
  assert.equal(loaded.match(elsewhere, command('git status --porcelain'))?.id, 'legacy-command');
  assert.equal(loaded.match(elsewhere, command('git commit -m second'))?.id, 'legacy-prefix');
});

test('exact MCP matching canonicalizes JSON keys but includes server, tool, values and array order', async t => {
  const { store } = await fixture(t);
  const rule = await store.remember(context, tool(), 'allow', { scope: 'project', match: 'exact' });
  assert.equal(store.match(context, tool({ revision: { head: 'topic', base: 'main' }, path: 'a.txt' }))?.id, rule.id);
  for (const target of [
    { ...tool(), server: 'other' }, { ...tool(), tool: 'write_diff' }, tool({ path: 'b.txt', revision: { base: 'main', head: 'topic' } }),
    tool({ path: 'a.txt' }), tool({ path: 'a.txt', revision: { base: 'main', head: 'topic' }, extra: null }),
  ]) assert.equal(store.match(context, target as ApprovalTarget), undefined);
  const array = await store.remember(context, tool({ values: [1, 2] }), 'allow', { scope: 'project', match: 'exact' });
  assert.equal(store.match(context, tool({ values: [1, 2] }))?.id, array.id);
  assert.equal(store.match(context, tool({ values: [2, 1] })), undefined);
});

test('tool rules identify the MCP server and tool or builtin tool without sharing their namespaces', async t => {
  const { store } = await fixture(t);
  const mcp = await store.remember(context, tool(), 'deny', { scope: 'project', match: 'tool' });
  const builtin = await store.remember(context, { kind: 'tool', tool: 'read_diff', input: { a: 1 } }, 'allow', { scope: 'project', match: 'tool' });
  assert.equal(store.match(context, tool({ any: ['arguments'] }))?.id, mcp.id);
  assert.equal(store.match(context, { kind: 'tool', tool: 'read_diff', input: null })?.id, builtin.id);
  assert.equal(store.match(context, { kind: 'mcp', server: 'other', tool: 'read_diff', arguments: {} }), undefined);
  assert.equal(store.match(context, { kind: 'tool', tool: 'write_diff', input: {} }), undefined);
  assert.equal(approvalTargetLabel(tool()), 'repository: read_diff');
});

test('only valid targets expose match choices and unsafe command expressions can still use exact matching', () => {
  assert.equal(approvalMatchable(command('git status && git push'), 'command'), false);
  assert.equal(approvalMatchable(command('git status && git push'), 'exact'), true);
  assert.equal(approvalMatchable(command(), 'tool'), false);
  assert.equal(approvalMatchable(tool(), 'tool'), true);
  assert.equal(approvalMatchable(tool(), 'command'), false);
  for (const target of [undefined, null, { kind: 'question', text: 'Continue?' }, { kind: 'mcp', server: 'x', tool: 'y' }]) {
    for (const match of ['exact', 'command', 'tool'] as const) assert.equal(approvalMatchable(target, match), false);
  }
});

test('human and automatic history remain audit data and never create implicit rules', async t => {
  const { directory, store } = await fixture(t);
  await store.record(context, request(command(), 'human'), 'deny', 'human', 'The user rejected the command.');
  await store.record(context, request(command(), 'smart'), 'allow', 'smart', 'Read-only inspection.');
  await store.record(otherProject, request(command(), 'elsewhere'), 'allow', 'approve-for-me', 'Configured mode.');
  await store.record(context, { ...request(undefined, 'question'), kind: 'question' }, 'cancel', 'human', 'No answer.');
  assert.deepEqual(store.read(context).history.map(entry => [entry.requestId, entry.source]), [['question', 'human'], ['smart', 'smart'], ['human', 'human']]);
  assert.equal(store.read(context).rules.length, 0);
  assert.equal(store.match(context, command()), undefined);
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  assert.deepEqual(loaded.read(context), store.read(context));
  await assert.rejects(store.record(context, { ...request(command()), kind: 'question' }, 'allow', 'smart', 'Automatic answer.'));
});

test('saving a historical decision creates a scoped rule with its recorded target and decision', async t => {
  const { directory, store } = await fixture(t);
  await store.record(context, request(command(), 'full-permission'), 'allow', 'approve-for-me', 'Full permission.');
  const entry = store.read(context).history[0];
  assert.equal(store.match(otherConversation, command()), undefined);
  const saved = await store.saveHistoryRule(otherConversation, entry.id, { scope: 'conversation', match: 'exact' });
  assert.equal(saved.rules.length, 1);
  assert.equal(saved.rules[0].conversationId, otherConversation.conversationId);
  assert.deepEqual(saved.rules[0].target, entry.target);
  assert.equal(store.match(otherConversation, command())?.decision, 'allow');
  assert.equal(store.match(context, command()), undefined);
  assert.deepEqual(saved.history, store.read(context).history);
  await store.saveHistoryRule(otherConversation, entry.id, { scope: 'conversation', match: 'exact' });
  assert.equal(store.read(otherConversation).rules.length, 1);
  await store.saveHistoryRule(context, entry.id, { scope: 'project', match: 'command' });
  assert.equal(store.match(otherConversation, command('git status --branch'))?.decision, 'allow');
  assert.equal(store.match(otherProject, command()), undefined);
  await store.record(context, request(tool(), 'denied-tool'), 'deny', 'human', 'The user declined.');
  const denied = store.read(context).history[0];
  await store.saveHistoryRule(context, denied.id, { scope: 'global', match: 'tool' });
  assert.equal(store.match(otherProject, tool({ path: 'different.txt' }))?.decision, 'deny');
  const restored = new ApprovalPolicyStore(directory); await restored.load();
  assert.deepEqual(restored.read(context), store.read(context));
});

test('historical rules reject unavailable records, cancellations, questions and mismatched targets', async t => {
  const { store } = await fixture(t);
  await store.record(context, request(command(), 'allowed'), 'allow', 'smart', 'Automatic review.');
  await store.record(context, request(command(), 'cancelled'), 'cancel', 'human', 'Cancelled.');
  await store.record(context, { ...request(undefined, 'question'), kind: 'question' }, 'allow', 'human', 'Answered.');
  const settings = store.read(context), allowed = settings.history.find(entry => entry.requestId === 'allowed')!;
  const remember = { scope: 'project' as const, match: 'exact' as const };
  await assert.rejects(store.saveHistoryRule(otherProject, allowed.id, remember), /cannot be saved/);
  await assert.rejects(store.saveHistoryRule(context, 'missing', remember), /cannot be saved/);
  for (const entry of settings.history.filter(entry => entry.id !== allowed.id)) await assert.rejects(store.saveHistoryRule(context, entry.id, remember), /cannot be saved/);
  await assert.rejects(store.saveHistoryRule(context, allowed.id, { scope: 'global', match: 'tool' }));
  await assert.rejects(store.saveHistoryRule(context, allowed.id, { ...remember, decision: 'deny' } as never));
  assert.deepEqual(store.read(context), settings);
});

test('returned settings and queued input objects cannot mutate persisted policy', async t => {
  const { store } = await fixture(t);
  const mutableContext = { ...context }, mutableTarget = tool({ path: 'before' }), remember: ApprovalRemember = { scope: 'project', match: 'exact' };
  const pending = store.remember(mutableContext, mutableTarget, 'allow', remember);
  mutableContext.repositoryPath = '/tampered'; (mutableTarget as { arguments: unknown }).arguments = { path: 'after' }; remember.scope = 'global';
  const rule = await pending;
  assert.equal(rule.repositoryPath, context.repositoryPath);
  assert.equal(rule.scope, 'project');
  assert.deepEqual((rule.target as { arguments: unknown }).arguments, { path: 'before' });
  rule.decision = 'deny';
  const settings = store.read(context); settings.rules.length = 0; settings.context.repositoryPath = '/bad';
  assert.equal(store.match(context, tool({ path: 'before' }))?.decision, 'allow');
  const matched = store.match(context, tool({ path: 'before' }))!; matched.decision = 'deny';
  assert.equal(store.match(context, tool({ path: 'before' }))?.decision, 'allow');
});

test('concurrent updates are serialized, repeated rules are deduplicated, and persisted data reloads', async t => {
  const { directory, file, store } = await fixture(t);
  const results = await Promise.all([
    store.setMode(context, 'smart'),
    store.remember(context, command(), 'allow', { scope: 'project', match: 'command' }),
    store.remember(context, command('git status --porcelain'), 'allow', { scope: 'project', match: 'command' }),
    store.record(context, request(command()), 'allow', 'human', 'Approved.'),
    store.setInstructions(context, 'Keep publishing manual.'),
  ]);
  assert.equal((results[1] as ApprovalRule).id, (results[2] as ApprovalRule).id);
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  assert.deepEqual(loaded.read(context), store.read(context));
  assert.equal(loaded.read(context).rules.length, 1);
  assert.equal(loaded.read(context).history.length, 1);
  assert.equal(loaded.read(context).mode, 'smart');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 1);
});

test('failed atomic replacement does not change memory and later writes still succeed', async t => {
  const { directory, file, store } = await fixture(t);
  await store.setMode(context, 'smart');
  const previous = await readFile(file, 'utf8');
  await rm(file); await mkdir(file);
  await assert.rejects(store.setMode(context, 'approve-for-me'));
  assert.equal(store.read(context).mode, 'smart');
  assert.deepEqual((await readdir(directory)).filter(name => name.endsWith('.tmp')), []);
  await rm(file, { recursive: true }); await writeFile(file, previous);
  await store.setInstructions(context, 'A later write succeeds.');
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  assert.equal(loaded.read(context).mode, 'smart');
  assert.equal(loaded.read(context).smartInstructions, 'A later write succeeds.');
});

test('invalid IPC inputs reject without changing memory or disk', async t => {
  const { file, store } = await fixture(t);
  await store.setMode(context, 'smart');
  const saved = await readFile(file, 'utf8');
  for (const invalid of [null, {}, { ...context, extra: true }, { ...context, repositoryPath: 'relative' }, { ...context, workspacePath: '/x\0' }, { ...context, conversationId: '' }, { ...context, workspacePath: '/' + 'x'.repeat(4096) }]) {
    assert.throws(() => store.read(invalid as ApprovalContext));
    await assert.rejects(store.setMode(invalid as ApprovalContext, 'default'));
  }
  await assert.rejects(store.setMode(context, 'automatic' as ApprovalMode));
  await assert.rejects(store.setInstructions(context, 'x'.repeat(20_001)));
  await assert.rejects(store.remember(context, undefined as unknown as ApprovalTarget, 'allow', { scope: 'global', match: 'exact' }));
  await assert.rejects(store.remember(context, command('git status && git push'), 'allow', { scope: 'project', match: 'command' }));
  await assert.rejects(store.remember(context, command(), 'allow', { scope: 'project', match: 'tool' }));
  await assert.rejects(store.remember(context, tool(), 'cancel' as 'allow', { scope: 'project', match: 'exact' }));
  await assert.rejects(store.remember(context, tool(), 'allow', { scope: 'project', match: 'exact', extra: true } as ApprovalRemember));
  await assert.rejects(store.record(context, { ...request(), context: otherProject }, 'allow', 'human', 'Wrong project.'));
  assert.equal(await readFile(file, 'utf8'), saved);
  assert.equal(store.read(context).mode, 'smart');
});

test('non-JSON and excessive input cannot collapse into an exact match', async t => {
  const { store } = await fixture(t);
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  const getter = Object.defineProperty({}, 'secret', { enumerable: true, get() { throw new Error('Getter must not run.'); } });
  let deep: unknown = null; for (let index = 0; index < 35; index++) deep = { next: deep };
  for (const input of [undefined, Number.NaN, Infinity, BigInt(1), () => {}, new Date(), new Map(), cyclic, getter, { field: undefined }, [undefined], Array(2), { [Symbol('key')]: 'value' }, 'x'.repeat(64_001), deep]) {
    const target: ApprovalTarget = { kind: 'mcp', server: 'test', tool: 'inspect', arguments: input };
    assert.equal(approvalMatchable(target, 'exact'), false);
    await assert.rejects(store.remember(context, target, 'allow', { scope: 'project', match: 'exact' }));
  }
  assert.notEqual(canonicalApprovalJson({ a: 1 }), canonicalApprovalJson({ a: '1' }));
  assert.notEqual(canonicalApprovalJson({}), canonicalApprovalJson({ a: null }));
  assert.equal(store.read(context).rules.length, 0);
});

test('rules outside the current context cannot be deleted and global deletions are visible everywhere', async t => {
  const { store } = await fixture(t);
  const privateRule = await store.remember(otherProject, tool(), 'allow', { scope: 'conversation', match: 'exact' });
  await assert.rejects(store.removeRule(context, privateRule.id));
  assert.equal(store.read(otherProject).rules.length, 1);
  const global = await store.remember(context, tool(), 'allow', { scope: 'global', match: 'tool' });
  await store.removeRule(otherProject, global.id);
  assert.equal(store.read(context).rules.length, 0);
  await assert.rejects(store.removeRule(context, global.id));
});

test('malformed and symlinked storage fails closed without replacing valid in-memory settings', async t => {
  const { file, directory, store } = await fixture(t);
  await store.setMode(context, 'smart');
  await store.remember(context, tool(), 'allow', { scope: 'project', match: 'exact' });
  const saved = JSON.parse(await readFile(file, 'utf8'));
  const changes: Array<(value: typeof saved) => void> = [
    value => { value.extra = true; }, value => { value.version = 2; }, value => { value.rules[0].target.arguments = { missing: 'label remains valid' }; value.rules[0].scope = 'global'; },
    value => { value.rules[0].target = { kind: 'command', command: 'git status' }; value.rules[0].label = 'git status'; },
    value => { value.rules[0].label = 'Misleading label'; }, value => { value.rules[0].decision = 'approve'; },
    value => { value.rules[0].decision = ['allow']; }, value => { value.modes[0].mode = ['smart']; },
    value => { value.rules.push(value.rules[0]); }, value => { value.modes.push(value.modes[0]); },
    value => { value.rules[0].createdAt = 'not a date'; }, value => { value.smartInstructions = 'x'.repeat(20_001); },
  ];
  for (const change of changes) {
    const invalid = structuredClone(saved); change(invalid); await writeFile(file, JSON.stringify(invalid));
    await assert.rejects(store.load());
    assert.equal(store.read(context).mode, 'smart'); assert.equal(store.read(context).rules.length, 1);
  }
  await writeFile(file, '{'); await assert.rejects(store.load());
  const otherFile = join(directory, 'external.json'); await writeFile(otherFile, JSON.stringify(saved));
  await rm(file); await symlink(otherFile, file); await assert.rejects(store.load());
  assert.equal(store.read(context).mode, 'smart');
});

test('history retention is bounded and rule limits reject new entries without dropping explicit rules', async t => {
  const { file, directory, store } = await fixture(t);
  const seed = await store.remember(context, tool(), 'allow', { scope: 'global', match: 'exact' });
  await store.record(context, request(tool()), 'allow', 'human', 'Approved.');
  const data = JSON.parse(await readFile(file, 'utf8'));
  data.rules = Array.from({ length: 1000 }, (_, index) => ({ ...seed, id: `rule-${index}`, target: tool({ index }) }));
  data.history = Array.from({ length: 500 }, (_, index) => ({ ...data.history[0], id: `history-${index}`, requestId: `request-${index}` }));
  await writeFile(file, JSON.stringify(data));
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  assert.equal(loaded.read(context).rules.length, 1000);
  assert.equal(loaded.read(context).history.length, 100);
  await assert.rejects(loaded.remember(context, tool({ new: true }), 'allow', { scope: 'global', match: 'exact' }), /limit/);
  assert.equal((await loaded.remember(context, tool({ index: 0 }), 'allow', { scope: 'global', match: 'exact' })).id, 'rule-0');
  await loaded.record(context, request(tool(), 'newest'), 'deny', 'rule', 'Matched rule.');
  const retained = JSON.parse(await readFile(file, 'utf8')).history;
  assert.equal(retained.length, 500); assert.equal(retained[0].requestId, 'request-1'); assert.equal(retained.at(-1).requestId, 'newest');
  await loaded.removeRule(context, 'rule-0');
  await loaded.remember(context, tool({ new: true }), 'allow', { scope: 'global', match: 'exact' });
  assert.equal(loaded.read(context).rules.length, 1000);
});

test('the persisted default starts at Default, validates its value, and survives a reload', async t => {
  const { directory, store } = await fixture(t);
  assert.deepEqual(store.defaults(), { defaultMode: 'default' });
  assert.equal(store.read(context).defaultMode, 'default');
  await assert.rejects(store.setDefaultMode('elevated' as ApprovalMode), /Unknown approval mode/);
  assert.deepEqual(await store.setDefaultMode('smart'), { defaultMode: 'smart' });
  assert.equal(store.read(context).defaultMode, 'smart');
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  assert.deepEqual(loaded.defaults(), { defaultMode: 'smart' });
});

test('seedMode records the default for a new conversation without touching existing or legacy conversations', async t => {
  const { directory, store } = await fixture(t);
  // A new conversation seeded while the default is Default keeps no stored entry.
  await store.seedMode(context);
  assert.equal(store.read(context).mode, 'default');
  await store.setDefaultMode('approve-for-me');
  // A pre-existing conversation with its own explicit choice is never overwritten.
  await store.setMode(otherConversation, 'smart');
  await store.seedMode(otherConversation);
  assert.equal(store.read(otherConversation).mode, 'smart');
  // A genuinely new conversation adopts the current default once.
  await store.seedMode(context);
  assert.equal(store.read(context).mode, 'approve-for-me');
  // A later default change must not re-elevate a conversation already seeded.
  await store.setDefaultMode('smart');
  await store.seedMode(context);
  assert.equal(store.read(context).mode, 'approve-for-me');
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  assert.equal(loaded.read(context).mode, 'approve-for-me');
  assert.equal(loaded.read(otherConversation).mode, 'smart');
});

test('a changed default never silently elevates legacy conversations that were never seeded', async t => {
  const { store } = await fixture(t);
  await store.setDefaultMode('approve-for-me');
  // A legacy conversation with no stored mode entry still resolves to Default.
  assert.equal(store.read(otherProject).mode, 'default');
});

test('a policy file without a default mode loads as Default and can be upgraded', async t => {
  const { directory, file } = await fixture(t);
  await writeFile(file, JSON.stringify({ version: 1, modes: [], rules: [], history: [], smartInstructions: '' }));
  const loaded = new ApprovalPolicyStore(directory); await loaded.load();
  assert.deepEqual(loaded.defaults(), { defaultMode: 'default' });
  assert.deepEqual(await loaded.setDefaultMode('approve-for-me'), { defaultMode: 'approve-for-me' });
  assert.equal(JSON.parse(await readFile(file, 'utf8')).defaultMode, 'approve-for-me');
});

test('an invalid stored default mode is rejected on load', async t => {
  const { directory, file } = await fixture(t);
  await writeFile(file, JSON.stringify({ version: 1, modes: [], rules: [], history: [], smartInstructions: '', defaultMode: 'elevated' }));
  const loaded = new ApprovalPolicyStore(directory);
  await assert.rejects(loaded.load(), /default approval mode/);
});

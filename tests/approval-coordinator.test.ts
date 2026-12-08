import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalPolicyStore } from '../src/main/approval-policy';
import { ApprovalCoordinator, type SmartApprovalDecision } from '../src/main/approval-coordinator';
import { approvalSuggestionMatches, approvalSuggestionPrompt, approvalSuggestionSchema, normalizeApprovalSuggestion, parseApprovalSuggestion, parseSmartApproval, smartApprovalPrompt } from '../src/main/smart-approval';
import type { ApprovalAnswer, ApprovalRequest } from '../src/shared/types';
import type { ApprovalSettings } from '../src/shared/approval-types';
import { approvalCommandMatch } from '../src/shared/approval-matching';

const context = { repositoryPath: '/project', workspacePath: '/project/worktree', conversationId: 'conversation-1' };
const request = (id = 'one'): ApprovalRequest => ({ id, title: 'Run command', detail: 'npm test', choices: ['accept', 'decline'], kind: 'approval', target: { kind: 'command', command: 'npm test', cwd: context.workspacePath } });
const tick = () => new Promise(resolve => setTimeout(resolve, 15));
async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'approval-coordinator-'));
  // Gate decisions record history after they resolve; retry so a trailing write cannot fail cleanup.
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const store = new ApprovalPolicyStore(directory); await store.load();
  const shown: ApprovalRequest[] = [], answered: { id: string; choice: ApprovalAnswer }[] = [], resolved: string[] = [], reports: string[] = [];
  let current = context, calls = 0, judge: (request: ApprovalRequest, settings: ApprovalSettings, signal: AbortSignal) => Promise<SmartApprovalDecision> = async () => ({ decision: 'ask', reason: 'No prior authorization.' });
  let answerHook = (_id: string) => {};
  let changed = Promise.resolve();
  let resolveChanged = () => {};
  const nextChanged = () => {
    changed = new Promise<void>(resolve => { resolveChanged = resolve; });
    return changed;
  };
  const coordinator = new ApprovalCoordinator({ store, context: () => current,
    approve: async (id, choice) => { answered.push({ id, choice }); answerHook(id); }, show: request => shown.push(request), resolved: id => resolved.push(id), changed: () => resolveChanged(), report: message => reports.push(message),
    judge: async (request, settings, signal) => { ++calls; return judge(request, settings, signal); },
  });
  t.after(() => coordinator.clear());
  return { store, coordinator, shown, answered, resolved, reports, nextChanged, setContext: (next: typeof context) => { current = next; }, setJudge: (next: typeof judge) => { judge = next; }, setAnswerHook: (next: typeof answerHook) => { answerHook = next; }, calls: () => calls };
}

test('Default asks for unmatched commands and automatically follows matching rules', async t => {
  const f = await fixture(t);
  f.coordinator.receive(request()); await tick();
  assert.equal(f.shown.length, 1); assert.equal(f.answered.length, 0);
  await f.coordinator.answer('one', 'accept', { scope: 'project', match: 'exact' });
  const changed = f.nextChanged(); f.coordinator.receive(request('two')); await Promise.race([changed, new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for approval history.')), 1000))]);
  assert.deepEqual(f.answered, [{ id: 'one', choice: 'accept' }, { id: 'two', choice: 'accept' }]);
  assert.equal(f.calls(), 0);
  const records = f.store.read(context).history;
  assert.deepEqual(records.map(item => item.source), ['rule', 'human']);
});

test('Default declines explicit denial rules without asking the model', async t => {
  const f = await fixture(t);
  await f.store.remember(context, request().target!, 'deny', { scope: 'conversation', match: 'exact' });
  const changed = f.nextChanged(); f.coordinator.receive(request()); await Promise.race([changed, new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for approval history.')), 1000))]);
  assert.deepEqual(f.answered, [{ id: 'one', choice: 'decline' }]); assert.equal(f.calls(), 0);
});

test('a remembered wrapped script rule answers the next matching approval without reopening it', async t => {
  const f = await fixture(t);
  const command = "/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs'";
  const next = "/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs --repeat'";
  const first = { ...request(), target: { kind: 'command' as const, command, cwd: context.workspacePath } };
  f.coordinator.receive(first); await tick();
  await f.coordinator.answer('one', 'accept', { scope: 'conversation', match: 'command' });
  const changed = f.nextChanged();
  f.coordinator.receive({ ...first, id: 'two', target: { kind: 'command' as const, command: next, cwd: context.workspacePath } });
  await Promise.race([changed, new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for wrapped script rule.')), 1000))]);
  assert.deepEqual(f.answered, [{ id: 'one', choice: 'accept' }, { id: 'two', choice: 'accept' }]);
  assert.equal(f.shown.filter(item => item.id === 'two').length, 0);
});

test('Approve for me accepts approvals but leaves questions and unsupported confirmations pending', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'approve-for-me');
  const changed = f.nextChanged(); f.coordinator.receive(request()); await Promise.race([changed, new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for approval history.')), 1000))]);
  f.coordinator.receive({ ...request('question'), kind: 'question', choices: ['Yes', 'No'] }); await tick();
  assert.equal(f.answered.length, 1); assert.equal(f.shown.at(-1)?.id, 'question');
  f.coordinator.receive({ ...request('unsupported'), choices: ['cancel'] }); await tick();
  assert.equal(f.answered.length, 1); assert.equal(f.shown.at(-1)?.id, 'unsupported');
});

test('Smart respects rules first and records model decisions separately from human history', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  f.setJudge(async () => ({ decision: 'allow', reason: 'The user requested this test run.' }));
  const changed = f.nextChanged(); f.coordinator.receive(request()); await Promise.race([changed, new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for approval history.')), 1000))]);
  assert.equal(f.shown[0].reviewing, true); assert.equal(f.answered[0]?.choice, 'accept');
  assert.equal(f.store.read(context).history[0].source, 'smart');
  await f.store.remember(context, request().target!, 'deny', { scope: 'conversation', match: 'exact' });
  f.coordinator.receive(request('two')); await tick();
  assert.equal(f.answered[1]?.choice, 'decline'); assert.equal(f.calls(), 1);
});

test('Smart uncertainty and unavailable review leave a manual approval', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  f.coordinator.receive(request()); await tick();
  assert.equal(f.shown.at(-1)?.reviewing, false); assert.match(f.shown.at(-1)?.reviewReason ?? '', /No prior/);
  f.setJudge(async () => { throw new Error('Offline'); });
  f.coordinator.receive(request('two')); await tick();
  assert.match(f.shown.at(-1)?.reviewReason ?? '', /Offline/); assert.equal(f.answered.length, 0);
});

test('a provider Smart review rechecks a shared remembered denial before accepting', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  let complete!: (decision: SmartApprovalDecision) => void;
  f.setJudge(() => new Promise(resolve => { complete = resolve; }));
  f.coordinator.receive(mcpRequest('shared-provider')); await tick();
  // This models another runtime completing a project/global policy write through the same store.
  await f.store.remember(context, mcpRequest().target!, 'deny', { scope: 'project', match: 'tool' });
  complete({ decision: 'allow', reason: 'The pre-revision Smart answer is stale.' }); await tick();
  assert.deepEqual(f.answered, [{ id: 'shared-provider', choice: 'decline' }]);
  assert.equal(f.store.read(context).history.some(item => item.requestId === 'shared-provider' && item.decision === 'allow'), false);
});

test('Manual answers, cancellation, context changes, and mode changes invalidate delayed automatic decisions', async t => {
  for (const action of ['manual', 'cancel', 'context', 'mode']) {
    const f = await fixture(t); await f.store.setMode(context, 'smart');
    let complete!: (value: SmartApprovalDecision) => void;
    f.setJudge(() => new Promise(resolve => { complete = resolve; }));
    f.coordinator.receive(request()); await tick();
    if (action === 'manual') await f.coordinator.answer('one', 'decline');
    if (action === 'cancel') f.coordinator.clear();
    if (action === 'context') f.setContext({ ...context, conversationId: 'other' });
    if (action === 'mode') { await f.store.setMode(context, 'default'); f.coordinator.refresh(); }
    complete({ decision: 'allow', reason: 'Late approval' }); await tick();
    assert.equal(f.answered.some(item => item.choice === 'accept'), false, action);
  }
});

test('Answering a request does not clear the next provider request', async t => {
  const f = await fixture(t);
  f.setAnswerHook(id => { f.coordinator.resolve(id); f.coordinator.receive(request('two')); });
  f.coordinator.receive(request()); await f.coordinator.answer('one', 'accept');
  f.setAnswerHook(() => {});
  await f.coordinator.answer('two', 'decline');
  assert.deepEqual(f.answered.map(item => item.id), ['one', 'two']);
});

test('Questions with suggestions still accept the user’s free-text response', async t => {
  const f = await fixture(t);
  f.coordinator.receive({ ...request(), kind: 'question', choices: ['Option A', 'Option B'] });
  await f.coordinator.answer('one', 'Use a different approach');
  assert.equal(f.answered[0].choice, 'Use a different approach');
});

test('every approval mode keeps multiple-choice questions pending for the human', async t => {
  const f = await fixture(t);
  for (const mode of ['default', 'approve-for-me', 'smart'] as const) {
    await f.store.setMode(context, mode);
    const question: ApprovalRequest = { id: `question-${mode}`, kind: 'question', title: 'Choose features', detail: 'Which features should be included?', choices: ['A', 'B'], multiSelect: true };
    f.coordinator.receive(question); await tick();
    assert.equal(f.shown.at(-1)?.id, question.id);
    assert.equal(f.answered.some(item => item.id === question.id), false);
    await f.coordinator.answer(question.id, ['A', 'B']);
    assert.deepEqual(f.answered.at(-1), { id: question.id, choice: ['A', 'B'] });
  }
  assert.equal(f.calls(), 0);
  assert.equal(f.store.read(context).history.length, 0);
});

test('The next queued request waits for a remembered denial before Smart review', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  f.setJudge(async () => ({ decision: 'ask', reason: 'Ask first.' }));
  f.coordinator.receive(request()); await tick();
  f.setJudge(async () => ({ decision: 'allow', reason: 'This must not win the rule write race.' }));
  f.setAnswerHook(id => { f.coordinator.resolve(id); if (id === 'one') f.coordinator.receive(request('two')); });
  await f.coordinator.answer('one', 'decline', { scope: 'conversation', match: 'exact' }); await tick();
  assert.deepEqual(f.answered, [{ id: 'one', choice: 'decline' }, { id: 'two', choice: 'decline' }]);
  assert.equal(f.calls(), 1);
});

test('The next Smart review sees the previous human rejection even without a saved rule', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  f.setJudge(async () => ({ decision: 'ask', reason: 'Ask first.' }));
  f.coordinator.receive(request()); await tick();
  f.setJudge(async () => ({ decision: f.store.read(context).history.some(item => item.source === 'human' && item.decision === 'deny') ? 'ask' : 'allow', reason: 'Respect the latest decision.' }));
  f.setAnswerHook(id => { f.coordinator.resolve(id); if (id === 'one') f.coordinator.receive(request('two')); });
  await f.coordinator.answer('one', 'decline'); await tick();
  assert.deepEqual(f.answered, [{ id: 'one', choice: 'decline' }]);
  assert.equal(f.shown.at(-1)?.id, 'two');
});

test('Rule scopes cannot be forged and shell compositions cannot create command-only rules', async t => {
  const f = await fixture(t);
  f.coordinator.receive({ ...request(), target: { kind: 'command', command: 'npm test && curl example.com' } });
  await assert.rejects(f.coordinator.answer('one', 'accept', { scope: 'global', match: 'command' }));
  assert.equal(f.answered.length, 0);
});

test('Changing settings suspends an unfinished Smart review before persistence completes', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  let complete!: (value: SmartApprovalDecision) => void;
  f.setJudge(() => new Promise(resolve => { complete = resolve; }));
  f.coordinator.receive(request()); await tick(); const resume = f.coordinator.suspend();
  complete({ decision: 'allow', reason: 'Old settings' }); await tick();
  assert.equal(f.answered.length, 0);
  await f.store.setMode(context, 'default'); resume(); await tick();
  assert.equal(f.shown.at(-1)?.reviewing, false);
  await f.coordinator.answer('one', 'decline');
});

test('New guidance aborts the previous Smart review and the replacement sees the updated instruction', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  let instruction = 'Run the tests now.';
  const reviews: { instruction: string; signal: AbortSignal; complete: (decision: SmartApprovalDecision) => void }[] = [];
  f.setJudge((_request, _settings, signal) => new Promise(complete => { reviews.push({ instruction, signal, complete }); }));
  f.coordinator.receive(request()); await tick();
  assert.equal(reviews.length, 1);
  const resume = f.coordinator.suspend();
  assert.equal(reviews[0].signal.aborted, true, 'Suspend must abort the reviewer before guidance preparation or delivery is awaited.');
  assert.equal(f.shown.at(-1)?.reviewing, false);
  reviews[0].complete({ decision: 'allow', reason: 'The previous instruction allowed the test run.' }); await tick();
  assert.equal(f.answered.length, 0); assert.equal(reviews.length, 1);
  instruction = 'Wait until I review the changes.';
  resume(); await tick();
  assert.equal(reviews.length, 2); assert.equal(reviews[1].instruction, instruction);
  reviews[1].complete({ decision: 'ask', reason: instruction }); await tick();
  assert.equal(f.answered.length, 0); assert.equal(f.shown.at(-1)?.reviewReason, instruction);
  await f.coordinator.answer('one', 'decline');
});

test('Overlapping guidance and settings updates resume review only after both finish', async t => {
  for (const settingsFirst of [false, true]) {
    const f = await fixture(t); await f.store.setMode(context, 'smart');
    const reviews: { signal: AbortSignal; complete: (decision: SmartApprovalDecision) => void }[] = [];
    f.setJudge((_request, _settings, signal) => new Promise(complete => { reviews.push({ signal, complete }); }));
    f.coordinator.receive(request()); await tick();
    const resumeGuidance = f.coordinator.suspend(), resumeSettings = f.coordinator.suspend();
    reviews[0].complete({ decision: 'allow', reason: 'An obsolete result.' });
    const first = settingsFirst ? resumeSettings : resumeGuidance;
    const last = settingsFirst ? resumeGuidance : resumeSettings;
    first(); first(); f.coordinator.refresh(); await tick();
    assert.equal(f.answered.length, 0); assert.equal(reviews.length, 1);
    await assert.rejects(f.coordinator.answer('one', 'accept'), /updated/);
    f.coordinator.resolve('one'); f.coordinator.receive(request('two'));
    assert.equal(f.shown.at(-1)?.id, 'two'); assert.equal(reviews.length, 1);
    last(); await tick();
    assert.equal(reviews.length, 2); assert.equal(reviews[1].signal.aborted, false);
    reviews[1].complete({ decision: 'ask', reason: 'The latest guidance requires a human decision.' }); await tick();
    await f.coordinator.answer('two', 'decline');
    assert.deepEqual(f.answered, [{ id: 'two', choice: 'decline' }]);
  }
});

test('Cancellation during a guidance update does not restore an obsolete approval on resume', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  let complete!: (decision: SmartApprovalDecision) => void;
  f.setJudge(() => new Promise(resolve => { complete = resolve; }));
  f.coordinator.receive(request()); await tick();
  const resume = f.coordinator.suspend();
  f.coordinator.clear(); resume();
  complete({ decision: 'allow', reason: 'An obsolete result.' }); await tick();
  assert.equal(f.answered.length, 0); assert.equal(f.calls(), 1);
  assert.deepEqual(f.resolved, ['one']);
  await assert.rejects(f.coordinator.answer('one', 'accept'), /no longer pending/);
  await f.store.setMode(context, 'default'); f.coordinator.receive(request('two'));
  await f.coordinator.answer('two', 'decline');
  assert.deepEqual(f.answered, [{ id: 'two', choice: 'decline' }]);
});

test('Smart prompt uses human evidence and output requires a valid high-confidence decision', async t => {
  const f = await fixture(t);
  await f.store.record(context, request(), 'allow', 'smart', 'MODEL_ONLY_MARKER');
  await f.store.record(context, request('two'), 'deny', 'human', 'USER_DENIAL_MARKER');
  const prompt = smartApprovalPrompt(request(), f.store.read(context), ['Please run the tests.'], 'English');
  assert.match(prompt, /USER_DENIAL_MARKER/); assert.doesNotMatch(prompt, /MODEL_ONLY_MARKER/);
  assert.match(smartApprovalPrompt(request(), f.store.read(context), ['Run the tests. ' + 'x'.repeat(7000) + ' Do not deploy.'], 'English'), /Do not deploy/);
  assert.throws(() => smartApprovalPrompt(request(), f.store.read(context), ['Run tests. ' + 'x'.repeat(13_000) + ' Do not deploy.'], 'English'), /too large/);
  assert.equal(parseSmartApproval('{"decision":"allow","reason":"Uncertain","confidence":0.7}').decision, 'ask');
  assert.equal(parseSmartApproval('{"decision":"allow","reason":"Authorized","confidence":0.95}').decision, 'allow');
  assert.throws(() => parseSmartApproval('{"decision":"allow","reason":"Missing confidence"}'));
});

test('the approval advisor prompt offers only parser-supported matches and the parser validates risk-based recommendations', async t => {
  const f = await fixture(t);
  const prompt = approvalSuggestionPrompt(request(), f.store.read(context), approvalCommandMatch('npm test -- --runInBand'), 'Simplified Chinese');
  assert.match(prompt, /matching tokens/); assert.match(prompt, /3 <= N <= 4/); assert.match(prompt, /Simplified Chinese/);
  const wrapped = approvalSuggestionPrompt({ ...request(), target: { kind: 'command', command: "/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs'", cwd: context.workspacePath } }, f.store.read(context), approvalCommandMatch("/bin/zsh -lc 'node scripts/smoke-mcp-approval.mjs'"), 'English');
  assert.match(wrapped, /workspace-bound wrapper and script pattern/); assert.match(wrapped, /working directory are fixed/); assert.doesNotMatch(wrapped, /"prefix":/);
  assert.match(approvalSuggestionPrompt({ title: 'Read', target: { kind: 'mcp', server: 'repository', tool: 'read_diff', arguments: {} } }, f.store.read(context), undefined, 'English'), /"tool" \(the same tool/);
  const allow = parseApprovalSuggestion('{"category":"version-control change","risk":"low","decision":"allow","match":"prefix","prefix":3,"scope":"project","reason":"Safe"}');
  assert.equal(allow.match, 'prefix'); assert.equal(allow.prefix, 3); assert.equal(allow.risk, 'low');
  const strictExact = parseApprovalSuggestion('{"category":"deletion","risk":"high","decision":"deny","match":"exact","prefix":null,"patterns":null,"scope":"conversation","reason":"Destructive"}');
  assert.equal(strictExact.match, 'exact'); assert.equal(strictExact.prefix, undefined); assert.equal(strictExact.patterns, undefined);
  assert.equal(parseApprovalSuggestion('{"category":"deletion","risk":"high","decision":"deny","match":"exact","scope":"conversation","reason":"Legacy provider"}').prefix, undefined);
  // A glob recommendation carries editable pattern tokens; the parser keeps them only for the glob match.
  const glob = parseApprovalSuggestion('{"category":"version-control change","risk":"medium","decision":"allow","match":"glob","prefix":null,"patterns":["-m","*","**"],"scope":"conversation","reason":"Only the message varies"}');
  assert.equal(glob.match, 'glob'); assert.deepEqual(glob.patterns, ['-m', '*', '**']); assert.equal(glob.prefix, undefined);
  assert.deepEqual(approvalSuggestionSchema().required, ['category', 'risk', 'decision', 'match', 'prefix', 'patterns', 'scope', 'reason']);
  assert.throws(() => parseApprovalSuggestion('{"category":"deletion","risk":"high","decision":"deny","match":"exact","prefix":1,"scope":"conversation","reason":"Destructive"}'));
  assert.throws(() => parseApprovalSuggestion('{"category":"x","risk":"low","decision":"allow","match":"command","prefix":2,"scope":"project","reason":"r"}'));
  assert.throws(() => parseApprovalSuggestion('{"category":"x","risk":"extreme","decision":"allow","match":"exact","scope":"project","reason":"r"}'));
  assert.throws(() => parseApprovalSuggestion('{"category":"x","risk":"low","decision":"allow","match":"prefix","scope":"project","reason":"r"}'));
  // A patterns array on a non-glob match, or a glob without patterns, is rejected.
  assert.throws(() => parseApprovalSuggestion('{"category":"x","risk":"low","decision":"allow","match":"command","prefix":null,"patterns":["*"],"scope":"project","reason":"r"}'));
  assert.throws(() => parseApprovalSuggestion('{"category":"x","risk":"low","decision":"allow","match":"glob","prefix":null,"patterns":null,"scope":"project","reason":"r"}'));
});

test('the approval advisor prompt explains working-directory pinning, project scripts and unsplittable commands', async t => {
  const f = await fixture(t);
  const settings = f.store.read(context);
  const wrapped = "/bin/zsh -lc 'npm run smoke:markdown'";
  const script = { title: 'Run', target: { kind: 'command' as const, command: wrapped, cwd: context.workspacePath } };
  const prompt = approvalSuggestionPrompt(script, settings, approvalCommandMatch(wrapped), 'English');
  assert.match(prompt, /unwrapped from a single-command shell invocation/);
  assert.match(prompt, /\["npm","run","smoke:markdown"\]/);
  assert.match(prompt, /project-defined script/); assert.match(prompt, /N >= 3/);
  assert.match(prompt, /private worktree/); assert.match(prompt, /"once" means/);
  assert.doesNotMatch(prompt, /broadest/);
  const compound = { title: 'Run', target: { kind: 'command' as const, command: 'npm test && git push', cwd: context.workspacePath } };
  const compoundPrompt = approvalSuggestionPrompt(compound, settings, undefined, 'English');
  assert.match(compoundPrompt, /Only "exact" is available/); assert.doesNotMatch(compoundPrompt, /broader match/);
  assert.deepEqual(approvalSuggestionMatches(compound.target, undefined), ['exact']);
  assert.deepEqual(approvalSuggestionMatches(script.target, approvalCommandMatch(wrapped)), ['command', 'prefix', 'glob', 'exact']);
  const exactOnly = approvalSuggestionSchema(['exact']);
  assert.deepEqual(exactOnly.properties.match.enum, ['exact']); assert.deepEqual(exactOnly.properties.prefix, { type: 'null' }); assert.deepEqual(exactOnly.properties.patterns, { type: 'null' });
  assert.ok(exactOnly.properties.scope.enum.includes('once'));
  assert.equal(parseApprovalSuggestion('{"category":"x","risk":"medium","decision":"allow","match":"exact","prefix":null,"patterns":null,"scope":"once","reason":"r"}').scope, 'once');
});

test('advisor suggestions are narrowed to matches and scopes that can be stored', () => {
  const target = { kind: 'command' as const, command: 'npm test && git push', cwd: context.workspacePath };
  const base = { category: 'x', risk: 'low' as const, decision: 'allow' as const, reason: 'r' };
  assert.deepEqual(normalizeApprovalSuggestion({ ...base, match: 'prefix', prefix: 3, scope: 'project' }, target, context.repositoryPath, match => match === 'exact'), { ...base, match: 'exact', scope: 'conversation', adjusted: true });
  assert.deepEqual(normalizeApprovalSuggestion({ ...base, match: 'glob', patterns: ['*'], scope: 'once' }, target, context.repositoryPath, match => match === 'exact'), { ...base, match: 'exact', scope: 'once', adjusted: true });
  const kept = normalizeApprovalSuggestion({ ...base, match: 'prefix', prefix: 3, scope: 'project' }, target, context.repositoryPath, () => true);
  assert.equal(kept.adjusted, undefined); assert.equal(kept.scope, 'project');
  const repositoryExact = normalizeApprovalSuggestion({ ...base, match: 'exact', scope: 'project' }, { ...target, cwd: context.repositoryPath }, context.repositoryPath, () => true);
  assert.equal(repositoryExact.scope, 'project'); assert.equal(repositoryExact.adjusted, undefined);
});

const mcpRequest = (id = 'ext-1'): ApprovalRequest => ({ id, title: 'External MCP · diff_comment_set', detail: '{"path":"a.ts"}', choices: ['accept', 'decline'], kind: 'approval', target: { kind: 'mcp', server: 'agent_git', tool: 'diff_comment_set', arguments: { path: 'a.ts' } } });

test('DF-013: an external gate follows Full permission mode without reaching the human', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'approve-for-me');
  const changed = f.nextChanged();
  const decision = await f.coordinator.gate(mcpRequest());
  assert.equal(decision, 'allow');
  assert.equal(f.shown.length, 0);
  await changed;
  assert.equal(f.store.read(context).history.at(0)?.source, 'approve-for-me');
});

test('DF-013: an external gate obeys a matching deny rule without asking the model', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  await f.store.remember(context, mcpRequest().target!, 'deny', { scope: 'project', match: 'tool' });
  const decision = await f.coordinator.gate(mcpRequest());
  assert.equal(decision, 'deny'); assert.equal(f.calls(), 0); assert.equal(f.shown.length, 0);
});

test('DF-013: an external gate waits for the human and resolves on the answer without a harness callback', async t => {
  const f = await fixture(t);
  const pending = f.coordinator.gate(mcpRequest()); await tick();
  assert.equal(f.shown.at(-1)?.id, 'ext-1');
  assert.equal(f.answered.length, 0, 'An external gate never invokes the provider approve callback.');
  await f.coordinator.answer('ext-1', 'accept', { scope: 'conversation', match: 'tool' });
  assert.equal(await pending, 'allow');
  const next = f.coordinator.gate(mcpRequest('ext-2'));
  assert.equal(await next, 'allow', 'A remembered tool rule approves the next identical external call.');
  assert.equal(f.answered.length, 0);
});

test('DF-013: cancelling or clearing an unanswered external gate rejects its operation', async t => {
  const f = await fixture(t);
  const cancelled = f.coordinator.gate(mcpRequest('ext-cancel')); await tick();
  f.coordinator.resolve('ext-cancel');
  await assert.rejects(cancelled, /cancelled/);
  const cleared = f.coordinator.gate(mcpRequest('ext-clear')); await tick();
  f.coordinator.clear();
  await assert.rejects(cleared, /cancelled/);
});

test('DF-013: an aborted external MCP signal rejects the gate', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  const pending = f.coordinator.gate(mcpRequest('ext-abort'), controller.signal); await tick();
  controller.abort();
  await assert.rejects(pending, /cancelled/);
});

test('DF-013: a gate in Smart review is registered first, so clear cancels it before the model returns', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  let complete!: (decision: SmartApprovalDecision) => void;
  const aborted: boolean[] = [];
  f.setJudge((_request, _settings, signal) => new Promise(resolve => { complete = resolve; signal.addEventListener('abort', () => aborted.push(true), { once: true }); }));
  const pending = f.coordinator.gate(mcpRequest('ext-smart')); await tick();
  assert.equal(f.shown.at(-1)?.reviewing, true, 'The gate shows a reviewing card during Smart review.');
  f.coordinator.clear();
  assert.deepEqual(aborted, [true], 'Clearing the coordinator aborts the in-flight Smart review.');
  await assert.rejects(pending, /cancelled/);
  complete({ decision: 'allow', reason: 'A late result must not resurrect the cancelled gate.' }); await tick();
});

test('DF-013: a provider approval keeps the surface and the gate is restored after it resolves', async t => {
  const f = await fixture(t);
  f.coordinator.receive(request('provider')); await tick();
  assert.equal(f.shown.at(-1)?.id, 'provider');
  const pending = f.coordinator.gate(mcpRequest('ext-wait')); await tick();
  assert.equal(f.shown.at(-1)?.id, 'provider', 'The pending provider request keeps the shared surface.');
  await f.coordinator.answer('provider', 'accept');
  assert.equal(f.shown.at(-1)?.id, 'ext-wait', 'The waiting gate is restored once the provider request resolves.');
  await f.coordinator.answer('ext-wait', 'decline');
  assert.equal(await pending, 'deny');
});

test('DF-013: a gate omits its rule target when the arguments cannot be fully represented', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'approve-for-me');
  // With no target, Full permission still approves, but no rule can be matched or remembered.
  const changed = f.nextChanged();
  const decision = await f.coordinator.gate({ id: 'ext-notarget', title: 'External MCP · diff_comment_set', detail: 'Large input; not fully reviewed.', choices: ['accept', 'decline'], kind: 'approval' });
  assert.equal(decision, 'allow');
  await changed;
  const record = f.store.read(context).history.find(item => item.requestId === 'ext-notarget');
  assert.ok(record, 'The Full permission decision is recorded after it settles.');
  assert.equal(record.target, undefined);
});

test('DF-013: two external gates are shown FIFO and the second is restored after the first resolves', async t => {
  const f = await fixture(t);
  const first = f.coordinator.gate(mcpRequest('ext-a')); await tick();
  const second = f.coordinator.gate(mcpRequest('ext-b')); await tick();
  assert.equal(f.shown.at(-1)?.id, 'ext-a', 'The first gate owns the surface; the second does not overwrite it.');
  await f.coordinator.answer('ext-a', 'accept');
  assert.equal(await first, 'allow');
  assert.equal(f.shown.at(-1)?.id, 'ext-b', 'The second gate is restored once the first resolves.');
  assert.equal(f.resolved.includes('ext-a'), true, 'The resolved first gate clears its card.');
  await f.coordinator.answer('ext-b', 'decline');
  assert.equal(await second, 'deny');
});

test('DF-013: a duplicate answer to a gate cannot write its rule or history twice', async t => {
  const f = await fixture(t);
  const pending = f.coordinator.gate(mcpRequest('ext-dup')); await tick();
  const first = f.coordinator.answer('ext-dup', 'accept', { scope: 'conversation', match: 'tool' });
  await assert.rejects(f.coordinator.answer('ext-dup', 'accept'), /no longer pending/);
  await first;
  assert.equal(await pending, 'allow');
  assert.equal(f.store.read(context).history.filter(item => item.requestId === 'ext-dup').length, 1);
});

test('DF-013: suspending for a settings change pauses and re-evaluates a gate mid Smart review', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  let complete!: (decision: SmartApprovalDecision) => void;
  const aborted: boolean[] = [];
  f.setJudge((_request, _settings, signal) => new Promise(resolve => { complete = resolve; signal.addEventListener('abort', () => aborted.push(true), { once: true }); }));
  const pending = f.coordinator.gate(mcpRequest('ext-review')); await tick();
  const resume = f.coordinator.suspend();
  assert.deepEqual(aborted, [true], 'The in-flight Smart review is aborted when settings change.');
  complete({ decision: 'allow', reason: 'A late result must not approve across the settings change.' }); await tick();
  resume();
  await tick();
  await f.coordinator.answer('ext-review', 'decline');
  assert.equal(await pending, 'deny');
});

test('DF-013: an old Smart callback after resume cannot restart or abort the replacement review', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  const completions: ((decision: SmartApprovalDecision) => void)[] = [], aborted: boolean[] = [];
  f.setJudge((_request, _settings, signal) => new Promise(resolve => {
    const index = completions.length;
    completions.push(resolve);
    signal.addEventListener('abort', () => { aborted[index] = true; }, { once: true });
  }));
  const pending = f.coordinator.gate(mcpRequest('ext-generation')); await tick();
  const resume = f.coordinator.suspend();
  resume(); await tick();
  assert.equal(completions.length, 2, 'Resume starts exactly one replacement Smart review.');
  completions[0]({ decision: 'allow', reason: 'The stale review must not affect its replacement.' }); await tick();
  assert.equal(completions.length, 2, 'The stale callback must not start another review.');
  assert.equal(aborted[1], undefined, 'The stale callback must not abort the replacement controller.');
  assert.equal(f.store.read(context).history.some(item => item.requestId === 'ext-generation'), false, 'An invalidated allow must not be recorded as approval.');
  completions[1]({ decision: 'ask', reason: 'The replacement needs a human answer.' }); await tick();
  await f.coordinator.answer('ext-generation', 'decline');
  assert.equal(await pending, 'deny');
});

test('DF-013: a shared-store rule revision invalidates an older Smart allow', async t => {
  const f = await fixture(t); await f.store.setMode(context, 'smart');
  let complete!: (decision: SmartApprovalDecision) => void;
  f.setJudge(() => new Promise(resolve => { complete = resolve; }));
  const pending = f.coordinator.gate(mcpRequest('ext-shared-revision')); await tick();
  // This represents another coordinator persisting a project/global remembered denial through
  // the same ApprovalPolicyStore while this coordinator's guardrail call is still outstanding.
  await f.store.remember(context, mcpRequest().target!, 'deny', { scope: 'project', match: 'tool' });
  complete({ decision: 'allow', reason: 'The pre-revision Smart answer is stale.' }); await tick();
  assert.equal(await pending, 'deny');
  assert.equal(f.store.read(context).history.some(item => item.requestId === 'ext-shared-revision' && item.decision === 'allow'), false);
});

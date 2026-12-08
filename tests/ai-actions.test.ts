import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AiActions, type AiActionContext, type AiActionRunInput } from '../src/main/ai-actions';
import { RepositoryService } from '../src/main/repository';
import { runCommand } from '../src/main/process';
import { setLocale } from '../src/main/i18n';
import type { CodexThreadHistory } from '../src/shared/types';
import { DEFAULT_DRAFT_SETTINGS, type DraftSettings } from '../src/shared/draft-settings';
import type { ExplanationTarget } from '../src/shared/ai-types';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  setLocale('en');
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-ai-actions-')));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = join(temporary, 'repo'); await mkdir(root);
  const git = (...args: string[]) => runCommand('git', args, { cwd: root, env: { GIT_CONFIG_NOSYSTEM: '1' } }).then(text => text.trim());
  await git('init', '-b', 'main'); await git('config', 'user.name', 'AI Action Test'); await git('config', 'user.email', 'test@example.invalid'); await git('config', 'commit.gpgsign', 'false');
  await writeFile(join(root, 'source.ts'), 'export const value = 1;\nexport const extra = 2;\n');
  await git('add', '.'); await git('commit', '-m', 'Add source fixture');
  const repository = new RepositoryService(join(temporary, 'state')); await repository.open(root); await repository.setConversation('scope-one');
  let context: AiActionContext = { workspacePath: root, conversationId: 'conversation-one', directory: join(temporary, 'conversation-one'), scopeId: 'scope-one', harness: 'codex' };
  let history: CodexThreadHistory = { thread: { id: 'scope-one', title: 'Draft conversation', preview: '', cwd: root, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), source: 'appServer' }, messages: [{ id: 'question', role: 'user', text: 'Improve validation and explain the changes.', createdAt: new Date().toISOString() }], notifications: [] };
  const calls: AiActionRunInput[] = [], renames: { id: string; title: string }[] = [];
  let run: (input: AiActionRunInput) => Promise<string> = async () => { throw new Error('Missing fake response.'); };
  let progress: (value: import('../src/shared/ai-types').ExplanationProgress) => void = () => {};
  let draftSettings: DraftSettings = { ...DEFAULT_DRAFT_SETTINGS };
  const actions = new AiActions({
    draftSettings: () => draftSettings,
    context: () => context, repository: () => repository, history: async () => structuredClone(history), locale: () => 'zh-CN',
    renameConversation: async (id, title) => { renames.push({ id, title }); history.thread.title = title; },
    run: async input => { calls.push(input); return run(input); },
    progress: value => progress(value),
  });
  const target: ExplanationTarget = { path: 'source.ts', stepIds: [], mode: 'edit', side: 'after', startLine: 1, endLine: 1 };
  return { setDraftSettings: (update: Partial<DraftSettings>) => { draftSettings = { ...draftSettings, ...update }; }, root, temporary, repository, git, actions, target, calls, renames, context: () => context, history: () => history, setProgress: (next: typeof progress) => { progress = next; }, setRun: (next: typeof run) => { run = next; }, setContext: (update: Partial<AiActionContext>) => { context = { ...context, ...update }; } };
}

async function answer(input: AiActionRunInput, text = 'The selected constant supplies the default value.') {
  assert.equal(input.action, 'explanation');
  assert.ok(input.mcp);
  assert.deepEqual(input.mcp.tools.map(tool => tool.name), ['diff_explanation_add']);
  const schema = input.mcp.tools[0].inputSchema as { properties: { threadId: { const: string } } };
  await input.mcp.dispatch('diff_explanation_add', { threadId: schema.properties.threadId.const, text });
  return 'The explanation was added.';
}

test('branch names use the unsent request and configured prompt without saving conversation history', async t => {
  const f = await fixture(t), utterance = 'Make search include remote branches.';
  f.setDraftSettings({ branchPrompt: 'Use the work/ prefix for every branch.' });
  f.history().messages = [];
  const before = await f.git('for-each-ref', '--format=%(refname)');
  f.setRun(async input => {
    assert.equal(input.action, 'branch-name');
    assert.match(input.prompt, /Use the work\/ prefix/);
    const source = JSON.parse(input.prompt.split('Source context:\n')[1]);
    assert.deepEqual(source, { utterance, existingBranches: ['main'] });
    assert.equal(input.mcp, undefined);
    return JSON.stringify({ branchName: 'work/remote-branch-search' });
  });
  assert.deepEqual(await f.actions.generate({ kind: 'branch-name', workspacePath: f.root, utterance }), { branchName: 'work/remote-branch-search' });
  assert.deepEqual(f.renames, []);
  assert.deepEqual(f.history().messages, []);
  assert.equal(await f.git('for-each-ref', '--format=%(refname)'), before);
  assert.equal(await f.git('status', '--porcelain'), '');
});

test('invalid branch naming requests are rejected before reaching the model', async t => {
  const f = await fixture(t), request = { kind: 'branch-name' as const, workspacePath: f.root, utterance: 'Fix search.' };
  for (const utterance of [undefined, null, 42, '', '   ', 'bad\0request', 'x'.repeat(12_001)]) {
    await assert.rejects(f.actions.generate({ ...request, utterance } as never), /Invalid user request/);
  }
  for (const extra of [{ stepIds: [] }, { base: 'main' }, { unknown: true }]) await assert.rejects(f.actions.generate({ ...request, ...extra } as never));
  await assert.rejects(f.actions.generate({ ...request, kind: 'conversation-title' }), /only supported for branch naming/);
  await assert.rejects(f.actions.generate({ ...request, workspacePath: '/another/repository' }), /conversation changed/);
  assert.equal(f.calls.length, 0);
});

test('branch naming rejects invalid model names and never interprets command-shaped output', async t => {
  const f = await fixture(t), request = { kind: 'branch-name' as const, workspacePath: f.root, utterance: 'Fix search.' };
  for (const branchName of ['main', 'master', 'HEAD', 'Main', '../outside', '-force', 'feat/a..b', 'feat/test.lock', 'feat/bad name', 'feat/bad\nname', 'feat/bad\0name', 'x'.repeat(161), '界'.repeat(100)]) {
    f.setRun(async () => JSON.stringify({ branchName }));
    await assert.rejects(f.actions.generate(request), /invalid branch name|Invalid branchName/);
  }
  for (const raw of ['git switch -c feat/search', JSON.stringify({ branchName: 'feat/search', command: 'git push' }), JSON.stringify({ branchName: 42 })]) {
    f.setRun(async () => raw); await assert.rejects(f.actions.generate(request));
  }
  assert.equal(await f.git('branch', '--show-current'), 'main');
  assert.equal(await f.git('for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/remotes/'), 'refs/heads/main');
});

test('branch naming avoids local, remote, prefix, and newly created ref collisions', async t => {
  const f = await fixture(t), request = { kind: 'branch-name' as const, workspacePath: f.root, utterance: 'Fix search.' };
  await f.git('branch', 'feat/search');
  await f.git('update-ref', 'refs/remotes/origin/feat/search-2', 'HEAD');
  f.setRun(async () => {
    await f.git('update-ref', 'refs/remotes/upstream/feat/search-3', 'HEAD');
    return JSON.stringify({ branchName: 'feat/search' });
  });
  assert.equal((await f.actions.generate(request)).branchName, 'feat/search-4');
  f.setRun(async () => JSON.stringify({ branchName: 'feat' }));
  assert.equal((await f.actions.generate(request)).branchName, 'feat-2');
  await f.git('branch', 'work');
  f.setRun(async () => JSON.stringify({ branchName: 'work/search' }));
  assert.equal((await f.actions.generate(request)).branchName, 'work-search');
});

test('branch names are discarded after conversation changes or cancellation and release the sidecar lock', async t => {
  const f = await fixture(t), request = { kind: 'branch-name' as const, workspacePath: f.root, utterance: 'Fix search.' };
  f.setRun(async () => { f.setContext({ conversationId: 'another-conversation' }); return JSON.stringify({ branchName: 'feat/search' }); });
  await assert.rejects(f.actions.generate(request), /conversation changed/);
  const controller = new AbortController();
  f.setRun(async () => { controller.abort(); return JSON.stringify({ branchName: 'feat/search' }); });
  await assert.rejects(f.actions.generate(request, controller.signal), /cancelled/);
  const calls = f.calls.length;
  await assert.rejects(f.actions.generate(request, controller.signal), /cancelled/);
  assert.equal(f.calls.length, calls);
  f.setRun(async () => JSON.stringify({ branchName: 'feat/search' }));
  assert.equal((await f.actions.generate(request)).branchName, 'feat/search');
  assert.deepEqual(f.renames, []);
});

test('Step summaries use the selected snapshot and atomically persist a generated title and summary', async t => {
  const f = await fixture(t);
  const repo = await f.repository.saveFile('source.ts', 'export const value = 3;\nexport const extra = 2;\n');
  const step = repo.steps[0];
  await writeFile(join(f.root, 'source.ts'), 'unsaved-external-change\n');
  f.setRun(async input => {
    assert.equal(input.action, 'step-summary');
    assert.match(input.prompt, /Simplified Chinese/);
    assert.match(input.prompt, /value = 3/); assert.doesNotMatch(input.prompt, /unsaved-external-change/);
    assert.equal(input.mcp, undefined); assert.ok(input.schema);
    return JSON.stringify({ title: '调整默认值', summary: '将默认值从 1 改成 3。' });
  });
  const result = await f.actions.generate({ kind: 'step-summary', workspacePath: f.root, stepIds: [step.id] });
  assert.equal(result.title, '调整默认值');
  const saved = (await f.repository.refresh()).steps.find(item => item.id === step.id)!;
  assert.equal(saved.title, result.title); assert.equal(saved.summary, result.summary);
  assert.equal(saved.beforeTree, step.beforeTree); assert.equal(saved.afterTree, step.afterTree);
  assert.equal(await readFile(join(f.root, 'source.ts'), 'utf8'), 'unsaved-external-change\n');
});

test('commit message generation includes the pending prefix and excludes committed and later Steps', async t => {
  const f = await fixture(t);
  const existing = (await f.repository.saveFile('committed.ts', 'excluded-committed-step\n')).steps[0];
  await f.repository.commitSteps([existing.id], 'Add the committed fixture');
  const first = (await f.repository.saveFile('source.ts', 'export const value = 3;\n')).steps.at(-1)!;
  const second = (await f.repository.saveFile('second.ts', 'included-second-step\n')).steps.at(-1)!;
  await f.repository.saveFile('other.ts', 'excluded-later-step\n');
  const head = await f.git('rev-parse', 'HEAD'), index = await readFile(join(f.root, '.git/index'));
  f.setRun(async input => {
    assert.equal(input.action, 'commit-message');
    assert.match(input.prompt, /formal English/); assert.match(input.prompt, /value = 3/); assert.match(input.prompt, /included-second-step/);
    assert.doesNotMatch(input.prompt, /excluded-later-step|excluded-committed-step/);
    const source = JSON.parse(input.prompt.split('Source context:\n')[1]);
    assert.deepEqual(source.steps.map((step: { id: string }) => step.id), [first.id, second.id]);
    assert.deepEqual(source.diffs.map((diff: { path: string }) => diff.path), ['source.ts', 'second.ts']);
    return JSON.stringify({ message: 'Update the default value\n\nUse the revised default for new inputs.' });
  });
  const result = await f.actions.generate({ kind: 'commit-message', workspacePath: f.root, stepIds: [second.id] });
  assert.match(result.message!, /^Update the default/);
  assert.equal(await f.git('rev-parse', 'HEAD'), head); assert.deepEqual(await readFile(join(f.root, '.git/index')), index);
  assert.equal((await f.repository.refresh()).steps.find(step => step.id === second.id)!.commitSha, undefined);
});

test('a commit draft is rejected if an earlier included Step changes while generating', async t => {
  const f = await fixture(t);
  const first = (await f.repository.saveFile('source.ts', 'export const value = 3;\n')).steps[0];
  const last = (await f.repository.saveFile('second.ts', 'second change\n')).steps.at(-1)!;
  f.setRun(async () => {
    await f.repository.renameStep(first.id, 'Updated by the user');
    return JSON.stringify({ message: 'Outdated commit message' });
  });
  await assert.rejects(f.actions.generate({ kind: 'commit-message', workspacePath: f.root, stepIds: [last.id] }), /Steps changed/);
});

test('commit drafts reject a pending prefix containing another conversation', async t => {
  const f = await fixture(t);
  await f.repository.saveFile('source.ts', 'Earlier conversation change\n');
  await f.repository.setConversation('scope-two');
  f.setContext({ scopeId: 'scope-two' });
  const latest = (await f.repository.saveFile('second.ts', 'Current conversation change\n')).steps.at(-1)!;
  await assert.rejects(f.actions.generate({ kind: 'commit-message', workspacePath: f.root, stepIds: [latest.id] }), /another conversation/);
  assert.equal(f.calls.length, 0);
});

test('configured writing prompts apply independently to the next commit and PR drafts without rejecting Chinese', async t => {
  const f = await fixture(t);
  const earlier = (await f.repository.saveFile('earlier.ts', 'included-earlier-change\n')).steps[0];
  const step = (await f.repository.saveFile('source.ts', 'export const value = 3;\n')).steps.at(-1)!;
  f.setDraftSettings({ commitPrompt: 'Write in Simplified Chinese. Start the subject with fix:.' });
  f.setRun(async input => {
    assert.match(input.prompt, /Write in Simplified Chinese/);
    assert.match(input.prompt, /Start the subject with fix:/);
    assert.doesNotMatch(input.prompt, /formal English/);
    assert.match(input.prompt, /Return exactly one JSON object/);
    assert.match(input.prompt, /all included Steps and the combined diff/);
    const source = JSON.parse(input.prompt.split('Source context:\n')[1]);
    assert.deepEqual(source.steps.map((step: { id: string }) => step.id), [earlier.id, step.id]);
    assert.deepEqual(source.diffs.map((diff: { path: string }) => diff.path), ['earlier.ts', 'source.ts']);
    return JSON.stringify({ message: 'fix: 调整默认值' });
  });
  assert.equal((await f.actions.generate({ kind: 'commit-message', workspacePath: f.root, stepIds: [step.id] })).message, 'fix: 调整默认值');
  f.setDraftSettings({ commitPrompt: 'Write in German. Keep the subject under 72 characters.' });
  f.setRun(async input => {
    assert.match(input.prompt, /Write in German/);
    assert.doesNotMatch(input.prompt, /Write in Simplified Chinese/);
    return JSON.stringify({ message: 'Standardwert aktualisieren' });
  });
  await f.actions.generate({ kind: 'commit-message', workspacePath: f.root, stepIds: [step.id] });
  const base = await f.git('rev-parse', 'HEAD');
  await f.repository.commitSteps([step.id], 'Update the default value');
  f.setRun(async input => {
    assert.match(input.prompt, /formal English/);
    assert.doesNotMatch(input.prompt, /Write in German/);
    return JSON.stringify({ title: '更新默认值', body: 'Preserve 中文 labels.\n\nValidation: Not run.' });
  });
  assert.equal((await f.actions.generate({ kind: 'pr-description', workspacePath: f.root, base })).title, '更新默认值');
  f.setDraftSettings({ prPrompt: 'Write in Simplified Chinese. Use two paragraphs.' });
  f.setRun(async input => {
    assert.match(input.prompt, /Write in Simplified Chinese/);
    assert.match(input.prompt, /Use two paragraphs/);
    assert.doesNotMatch(input.prompt, /formal English|Write in German/);
    assert.match(input.prompt, /Do not include uncommitted changes/);
    return JSON.stringify({ title: '更新默认值', body: '使用新的默认值。\n\n未运行测试。' });
  });
  assert.equal((await f.actions.generate({ kind: 'pr-description', workspacePath: f.root, base })).body, '使用新的默认值。\n\n未运行测试。');
});

test('commit drafts unwrap a single known JSON envelope and preserve Unicode text and JSON examples through committing', async t => {
  const f = await fixture(t);
  const step = (await f.repository.saveFile('source.ts', 'export const value = 3;\n')).steps[0];
  const expected = '修复自动草稿生成\n\nPreserve the “默认分支” label and the response format {"enabled":true}.';
  const head = await f.git('rev-parse', 'HEAD'), index = await readFile(join(f.root, '.git/index'));
  const wrapped = JSON.stringify({ commitMessage: expected }, null, 2);
  for (const message of [expected, wrapped, JSON.stringify({ message: expected }), `\`\`\`json\n${wrapped}\n\`\`\``]) {
    f.setRun(async () => JSON.stringify({ message }));
    const result = await f.actions.generate({ kind: 'commit-message', workspacePath: f.root, stepIds: [step.id] });
    assert.equal(result.message, expected);
  }
  assert.equal(await f.git('rev-parse', 'HEAD'), head);
  assert.deepEqual(await readFile(join(f.root, '.git/index')), index);
  const committed = await f.repository.commitSteps([step.id], expected);
  assert.equal(await f.git('log', '-1', '--format=%B'), expected);
  assert.equal(committed.steps.find(item => item.kind === 'commit')?.title, '修复自动草稿生成');
});

test('commit drafts reject ambiguous or nested JSON payloads and retain the strict outer schema', async t => {
  const f = await fixture(t);
  const step = (await f.repository.saveFile('source.ts', 'export const value = 3;\n')).steps[0];
  const head = await f.git('rev-parse', 'HEAD'), index = await readFile(join(f.root, '.git/index'));
  const invalid = [
    { commitMessage: 'Wrong outer field' },
    { message: JSON.stringify({ subject: 'Unknown field' }) },
    { message: JSON.stringify({ message: 'First', commitMessage: 'Second' }) },
    { message: JSON.stringify({ commitMessage: 'Fix behavior', extra: true }) },
    { message: JSON.stringify({ commitMessage: 123 }) },
    { message: JSON.stringify({ commitMessage: ' ' }) },
    { message: JSON.stringify({ commitMessage: 'Invalid\0text' }) },
    { message: JSON.stringify({ commitMessage: JSON.stringify({ message: 'Wrapped twice' }) }) },
    { message: JSON.stringify({ commitMessage: '```json\n{"message":"Still wrapped"}\n```' }) },
    { message: JSON.stringify(['Fix behavior']) },
  ];
  for (const response of invalid) {
    f.setRun(async () => JSON.stringify(response));
    await assert.rejects(f.actions.generate({ kind: 'commit-message', workspacePath: f.root, stepIds: [step.id] }));
  }
  assert.equal(await f.git('rev-parse', 'HEAD'), head);
  assert.deepEqual(await readFile(join(f.root, '.git/index')), index);
  assert.deepEqual((await f.repository.refresh()).steps, [step]);
});

test('PR drafts use merge-base to HEAD committed changes and exclude dirty files and later Steps', async t => {
  const f = await fixture(t);
  await f.git('checkout', '-b', 'feature');
  await writeFile(join(f.root, 'source.ts'), 'committed-feature-change\n'); await f.git('add', '.'); await f.git('commit', '-m', 'Change feature behavior');
  await f.repository.open(f.root); await f.repository.setConversation('scope-one');
  await f.repository.saveFile('source.ts', 'uncommitted-later-change\n');
  const head = await f.git('rev-parse', 'HEAD');
  f.setRun(async input => {
    assert.equal(input.action, 'pr-description');
    assert.match(input.prompt, /formal English/); assert.match(input.prompt, /committed-feature-change/); assert.doesNotMatch(input.prompt, /uncommitted-later-change/);
    assert.match(input.prompt, /merge base/);
    return JSON.stringify({ title: 'Update feature behavior', body: 'Use the revised behavior.\n\nValidation: Not run.' });
  });
  const result = await f.actions.generate({ kind: 'pr-description', workspacePath: f.root });
  assert.equal(result.title, 'Update feature behavior'); assert.equal(await f.git('rev-parse', 'HEAD'), head);
  assert.equal(await readFile(join(f.root, 'source.ts'), 'utf8'), 'uncommitted-later-change\n');
  await assert.rejects(f.actions.generate({ kind: 'pr-description', workspacePath: f.root, base: '--upload-pack=bad' }), /valid local target/);
  await assert.rejects(f.actions.generate({ kind: 'pr-description', workspacePath: f.root, base: 'missing' }), /unavailable locally/);
});

test('PR drafts of large branches keep commits and stat but omit oversized patches instead of failing', async t => {
  const f = await fixture(t);
  await f.git('checkout', '-b', 'large');
  await writeFile(join(f.root, 'small.ts'), 'small-visible-change\n');
  await writeFile(join(f.root, 'huge.txt'), `${'"quoted\\line"\n'.repeat(30_000)}`);
  await f.git('add', '.'); await f.git('commit', '-m', 'Add a large generated fixture');
  await f.repository.open(f.root); await f.repository.setConversation('scope-one');
  f.setRun(async input => {
    assert.ok(input.prompt.length < 260_000);
    assert.match(input.prompt, /small-visible-change/); assert.match(input.prompt, /Add a large generated fixture/);
    assert.match(input.prompt, /huge\.txt/); assert.match(input.prompt, /omittedFiles/); assert.match(input.prompt, /concise/);
    return JSON.stringify({ title: 'Add a large fixture', body: 'Adds a fixture.\n\nValidation: Not run.' });
  });
  assert.equal((await f.actions.generate({ kind: 'pr-description', workspacePath: f.root })).title, 'Add a large fixture');
});

test('conversation titles use discussion content, respect locale, and rename the stable local ID', async t => {
  const f = await fixture(t);
  f.setRun(async input => {
    assert.equal(input.action, 'conversation-title');
    assert.match(input.prompt, /Simplified Chinese/); assert.match(input.prompt, /Improve validation/);
    return JSON.stringify({ title: '校验改动说明' });
  });
  await f.actions.generate({ kind: 'conversation-title', workspacePath: f.root });
  assert.deepEqual(f.renames, [{ id: 'conversation-one', title: '校验改动说明' }]);
  assert.equal(f.history().messages.length, 1);
});

test('DF-038: AI title input excludes provider envelopes and contaminated summaries', async t => {
  const f = await fixture(t);
  const envelope = 'Conversation ID: draft:internal\nUse agent_git MCP.\nAutomatic main-turn explanations are enabled for this turn. Internal sentinel.';
  f.history().thread.title = envelope;
  f.history().messages.unshift({ id: 'native-envelope', role: 'user', text: envelope, createdAt: new Date().toISOString() });
  f.setRun(async input => {
    assert.match(input.prompt, /Improve validation and explain the changes/);
    assert.doesNotMatch(input.prompt, /Conversation ID:|Use agent_git MCP|Internal sentinel/);
    return JSON.stringify({ title: 'Improve validation' });
  });
  await f.actions.generate({ kind: 'conversation-title', workspacePath: f.root });
  assert.equal(f.renames[0].title, 'Improve validation');
  f.history().messages = [{ id: 'native-only', role: 'user', text: envelope, createdAt: new Date().toISOString() }];
  await assert.rejects(f.actions.generate({ kind: 'conversation-title', workspacePath: f.root }), /Send a message/);
});

test('DF-038: code-comment questions are valid AI title context and explicit envelope-like title changes invalidate drafts', async t => {
  const f = await fixture(t);
  f.history().messages[0] = { ...f.history().messages[0], text: '', snippets: [{ id: 'comment', path: 'source.ts', side: 'file', startLine: 1, startColumn: 1, endLine: 1, endColumn: 5, text: 'code', question: 'Why is validation missing?', stepIds: [] }] };
  f.setRun(async input => {
    assert.match(input.prompt, /Why is validation missing/);
    f.history().thread.title = 'Conversation ID: hand-written Use agent_git MCP.';
    return JSON.stringify({ title: 'Stale result' });
  });
  await assert.rejects(f.actions.generate({ kind: 'conversation-title', workspacePath: f.root }), /conversation changed/);
  assert.equal(f.renames.length, 0);
});

test('AI output is validated before any title mutation and oversized context is rejected before sending', async t => {
  const f = await fixture(t);
  for (const raw of ['not json', JSON.stringify({ title: 'Wrong\nTitle' }), JSON.stringify({ title: 'Good', surprise: true }), JSON.stringify({ title: 'x'.repeat(241) })]) {
    f.setRun(async () => raw);
    await assert.rejects(f.actions.generate({ kind: 'conversation-title', workspacePath: f.root }));
  }
  assert.deepEqual(f.renames, []);
  const before = f.calls.length; f.history().messages[0].text = 'x'.repeat(210_000);
  await assert.rejects(f.actions.generate({ kind: 'conversation-title', workspacePath: f.root }), /context is too large/);
  assert.equal(f.calls.length, before);
});

test('workspace changes and user renames reject stale generated titles', async t => {
  const f = await fixture(t);
  f.setRun(async () => { f.setContext({ conversationId: 'conversation-two' }); return JSON.stringify({ title: 'Stale title' }); });
  await assert.rejects(f.actions.generate({ kind: 'conversation-title', workspacePath: f.root }), /conversation changed/);
  assert.deepEqual(f.renames, []);
  f.setContext({ conversationId: 'conversation-one' });
  f.setRun(async () => { f.history().thread.title = 'Human title'; return JSON.stringify({ title: 'Stale title' }); });
  await assert.rejects(f.actions.generate({ kind: 'conversation-title', workspacePath: f.root }), /conversation changed/);
  assert.deepEqual(f.renames, []);
});

test('Step mutations during generation prevent a stale result from replacing human metadata', async t => {
  const f = await fixture(t), step = (await f.repository.saveFile('source.ts', 'changed\n')).steps[0];
  f.setRun(async () => { await f.repository.renameStep(step.id, 'Human title'); return JSON.stringify({ title: 'Stale title', summary: 'Stale description' }); });
  await assert.rejects(f.actions.generate({ kind: 'step-summary', workspacePath: f.root, stepIds: [step.id] }), /Steps changed/);
  assert.equal((await f.repository.refresh()).steps[0].title, 'Human title');
  assert.equal((await f.repository.refresh()).steps[0].summary, undefined);
});

test('explanations use scoped MCP and preserve human replies without changing the main history', async t => {
  const f = await fixture(t);
  f.setDraftSettings({ explanationPrompt: 'Explain the purpose of each selected function.' });
  f.setRun(input => {
    assert.match(input.prompt, /Explain the purpose of each selected function/);
    return answer(input, 'The constant is used as a default.');
  });
  const first = await f.actions.explain({ workspacePath: f.root, target: f.target });
  assert.deepEqual(first.messages.map(item => item.role), ['user', 'assistant']);
  assert.equal(first.target.startLine, 1); assert.equal(f.history().messages.length, 1);
  assert.equal(Object.hasOwn(first, 'source'), false);
  f.setDraftSettings({ explanationPrompt: 'Write in German and focus on boundary conditions.' });
  f.setRun(async input => {
    assert.match(input.prompt, /Write in German and focus on boundary conditions/);
    assert.doesNotMatch(input.prompt, /Explain the purpose of each selected function/);
    assert.match(input.prompt, /The constant is used as a default/); assert.match(input.prompt, /Why is the value 1/);
    return answer(input, 'The selected source initializes it to 1.');
  });
  const next = await f.actions.explain({ workspacePath: f.root, threadId: first.id, prompt: 'Why is the value 1?' });
  assert.equal(next.id, first.id); assert.deepEqual(next.messages.map(item => item.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal((await f.actions.list(f.root, 'source.ts'))[0].messages.length, 4);
  assert.deepEqual(await f.actions.list(f.root, 'other.ts'), []);
  const saved = JSON.parse(await readFile(join(f.context().directory, 'explanations.json'), 'utf8'));
  assert.equal(saved.threads[0].messages.length, 4); assert.ok(saved.threads[0].source.fingerprint);
  const appended = await f.actions.addExplanation(f.root, next.id, 'An additional explanation from the conversation agent.');
  assert.equal(appended.messages.length, 5);
  assert.equal(appended.messages.at(-1)?.role, 'assistant');
});

test('plain model text cannot replace the required MCP explanation and failed requests retain the question', async t => {
  const f = await fixture(t);
  f.setRun(async () => 'This is an explanation, but no tool was called.');
  await assert.rejects(f.actions.explain({ workspacePath: f.root, target: f.target }), /did not add its explanation through MCP/);
  let thread = (await f.actions.list(f.root))[0];
  assert.deepEqual(thread.messages.map(item => item.role), ['user']);
  f.setRun(async () => { throw new Error('The AI request was cancelled.'); });
  await assert.rejects(f.actions.explain({ workspacePath: f.root, threadId: thread.id, prompt: 'Please explain the assignment.' }), /cancelled/);
  thread = (await f.actions.list(f.root))[0];
  assert.deepEqual(thread.messages.map(item => item.role), ['user', 'user']);
  assert.equal(thread.messages.at(-1)?.text, 'Please explain the assignment.');
  f.setRun(input => answer(input));
  const retried = await f.actions.explain({ workspacePath: f.root, threadId: thread.id });
  assert.deepEqual(retried.messages.map(item => item.role), ['user', 'user', 'assistant']);
  await assert.rejects(f.actions.explain({ workspacePath: f.root, threadId: thread.id }), /follow-up question/);
});

test('a scoped MCP explanation cannot write another thread, call unrelated tools, or write after failure', async t => {
  const f = await fixture(t);
  let late: AiActionRunInput['mcp'];
  f.setRun(async input => {
    late = input.mcp;
    await assert.rejects(input.mcp!.dispatch('memory_write', { scope: 'repo', key: 'source', content: 'bad' }), /only add an explanation/);
    await assert.rejects(input.mcp!.dispatch('diff_explanation_add', { threadId: 'another-thread', text: 'bad' }), /only add an explanation/);
    await answer(input, 'A staged answer.');
    throw new Error('The AI request was cancelled.');
  });
  await assert.rejects(f.actions.explain({ workspacePath: f.root, target: f.target }), /cancelled/);
  const thread = (await f.actions.list(f.root))[0];
  assert.equal(thread.messages.length, 1);
  await assert.rejects(late!.dispatch('diff_explanation_add', { threadId: thread.id, text: 'late' }), /only add an explanation/);
  assert.equal(await readFile(join(f.root, 'source.ts'), 'utf8'), 'export const value = 1;\nexport const extra = 2;\n');
});

test('working file changes while explaining reject the stale answer while retaining the user question', async t => {
  const f = await fixture(t);
  f.setRun(async input => { await writeFile(join(f.root, 'source.ts'), 'modified while explaining\n'); return answer(input); });
  await assert.rejects(f.actions.explain({ workspacePath: f.root, target: f.target }), /code or diff changed/);
  const thread = (await f.actions.list(f.root))[0];
  assert.equal(thread.messages.length, 1);
  await assert.rejects(f.actions.addExplanation(f.root, thread.id, 'Stale external answer'), /code or diff changed/);
});

test('diff explanations use selected snapshot lines and remain isolated from later working edits', async t => {
  const f = await fixture(t), step = (await f.repository.saveFile('source.ts', 'export const value = 5;\nexport const extra = 2;\n')).steps[0];
  f.setDraftSettings({ explanationPrompt: 'Compare the previous and new behavior by method.' });
  await writeFile(join(f.root, 'source.ts'), 'later worktree content\n');
  f.setRun(async input => {
    assert.match(input.prompt, /Compare the previous and new behavior by method/);
    assert.match(input.prompt, /value = 5/); assert.match(input.prompt, /value = 1/); assert.doesNotMatch(input.prompt, /later worktree content/);
    return answer(input);
  });
  const result = await f.actions.explain({ workspacePath: f.root, target: { ...f.target, mode: 'diff', stepIds: [step.id] } });
  assert.equal(result.messages.length, 2);
});

test('invalid paths, foreign Steps, invalid ranges, and cross-workspace requests never reach the model', async t => {
  const f = await fixture(t);
  for (const path of ['../outside', '/etc/passwd', '.git/config', 'src/../../outside', 'src\\outside']) {
    await assert.rejects(f.actions.explain({ workspacePath: f.root, target: { ...f.target, path } }));
  }
  await assert.rejects(f.actions.explain({ workspacePath: f.root, target: { ...f.target, endLine: 9999 } }), /range is no longer available/);
  await assert.rejects(f.actions.explain({ workspacePath: '/another/workspace', target: f.target }), /conversation changed/);
  await assert.rejects(f.actions.generate({ kind: 'step-summary', workspacePath: f.root, stepIds: ['missing'] }), /do not belong/);
  const step = (await f.repository.saveFile('source.ts', 'step one\n')).steps[0];
  await f.repository.setConversation('scope-two'); f.setContext({ scopeId: 'scope-two' });
  await assert.rejects(f.actions.generate({ kind: 'step-summary', workspacePath: f.root, stepIds: [step.id] }), /do not belong/);
  assert.equal(f.calls.length, 0);
});

test('concurrent AI actions are rejected and a completed action releases its lock', async t => {
  const f = await fixture(t);
  let release!: () => void, entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; }), wait = new Promise<void>(resolve => { release = resolve; });
  f.setRun(async () => { entered(); await wait; return JSON.stringify({ title: 'Generated title' }); });
  const first = f.actions.generate({ kind: 'conversation-title', workspacePath: f.root }); await ready;
  await assert.rejects(f.actions.explain({ workspacePath: f.root, target: f.target }), /Another AI action/);
  release(); await first;
  f.setRun(input => answer(input));
  assert.equal((await f.actions.explain({ workspacePath: f.root, target: f.target })).messages.length, 2);
});

test('Sidecar action identity stays consistent for both harnesses across drafts, code explanations, replies, and retries', async t => {
  const f = await fixture(t);
  for (const harness of ['codex', 'claude'] as const) {
    f.setContext({ harness });
    const offset = f.calls.length;
    f.setRun(async input => {
      assert.equal(input.action, 'conversation-title');
      assert.equal(Object.hasOwn(input, 'harness'), false);
      return JSON.stringify({ title: `${harness} conversation title` });
    });
    await f.actions.generate({ kind: 'conversation-title', workspacePath: f.root });
    f.setRun(input => answer(input));
    const thread = await f.actions.explain({ workspacePath: f.root, target: f.target });
    f.setRun(async input => { assert.equal(input.action, 'explanation'); throw new Error('Temporary provider failure.'); });
    await assert.rejects(f.actions.explain({ workspacePath: f.root, threadId: thread.id, prompt: 'Explain the default value.' }), /Temporary provider failure/);
    f.setRun(input => answer(input, 'The assignment defines the initial value.'));
    const retried = await f.actions.explain({ workspacePath: f.root, threadId: thread.id });
    assert.deepEqual(retried.messages.map(item => item.role), ['user', 'assistant', 'user', 'assistant']);
    assert.deepEqual(f.calls.slice(offset).map(input => input.action), ['conversation-title', 'explanation', 'explanation', 'explanation']);
    assert.ok(f.calls.slice(offset).every(input => !Object.hasOwn(input, 'harness') && !Object.hasOwn(input, 'model') && !Object.hasOwn(input, 'effort')));
  }
});

test('diff explanation follow-ups retain their action when the request only supplies a saved thread', async t => {
  const f = await fixture(t);
  const step = (await f.repository.saveFile('source.ts', 'export const value = 3;\nexport const extra = 2;\n')).steps[0];
  f.setRun(input => answer(input));
  const thread = await f.actions.explain({ workspacePath: f.root, target: { ...f.target, mode: 'diff', stepIds: [step.id] } });
  await f.actions.explain({ workspacePath: f.root, threadId: thread.id, prompt: 'Why did the value change?' });
  assert.deepEqual(f.calls.map(input => input.action), ['explanation', 'explanation']);
});

test('cancelling during draft context preparation prevents the runner and releases the action lock', async t => {
  const f = await fixture(t), step = (await f.repository.saveFile('source.ts', 'changed\n')).steps[0];
  const controller = new AbortController();
  const originalDiff = f.repository.diff.bind(f.repository);
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; }), waiting = new Promise<void>(resolve => { release = resolve; });
  f.repository.diff = async (...args) => { entered(); await waiting; return originalDiff(...args); };
  const request = f.actions.generate({ kind: 'step-summary', workspacePath: f.root, stepIds: [step.id] }, controller.signal);
  await ready; controller.abort(); release();
  await assert.rejects(request, /cancelled/);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.repository.refresh()).steps[0].summary, undefined);
  f.repository.diff = originalDiff;
  f.setRun(async () => JSON.stringify({ title: 'A new title' }));
  assert.equal((await f.actions.generate({ kind: 'conversation-title', workspacePath: f.root })).title, 'A new title');
});

test('cancelling explanation context preparation prevents a model call without cancelling independent history reads', async t => {
  const f = await fixture(t);
  f.setRun(input => answer(input));
  const existing = await f.actions.explain({ workspacePath: f.root, target: f.target });
  const priorCalls = f.calls.length, controller = new AbortController();
  const originalRead = f.repository.readFile.bind(f.repository);
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; }), waiting = new Promise<void>(resolve => { release = resolve; });
  f.repository.readFile = async path => { entered(); await waiting; return originalRead(path); };
  const request = f.actions.explain({ workspacePath: f.root, threadId: existing.id, prompt: 'Explain the assignment.' }, controller.signal);
  await ready; controller.abort();
  assert.equal((await f.actions.list(f.root))[0].messages.length, 2);
  release(); await assert.rejects(request, /cancelled/);
  assert.equal(f.calls.length, priorCalls);
  f.repository.readFile = originalRead;
  assert.equal((await f.actions.explain({ workspacePath: f.root, threadId: existing.id, prompt: 'Explain the assignment.' })).messages.length, 4);
});

test('cancellation after model completion but during metadata revalidation prevents a Step update', async t => {
  const f = await fixture(t), step = (await f.repository.saveFile('source.ts', 'changed\n')).steps[0];
  const controller = new AbortController(), originalRefresh = f.repository.refresh.bind(f.repository);
  f.setRun(async () => {
    f.repository.refresh = async () => { const result = await originalRefresh(); controller.abort(); return result; };
    return JSON.stringify({ title: 'Cancelled result', summary: 'Do not persist this description.' });
  });
  await assert.rejects(f.actions.generate({ kind: 'step-summary', workspacePath: f.root, stepIds: [step.id] }, controller.signal), /cancelled/);
  f.repository.refresh = originalRefresh;
  const saved = (await f.repository.refresh()).steps[0];
  assert.equal(saved.title, step.title); assert.equal(saved.summary, undefined);
  f.setRun(async () => JSON.stringify({ title: 'Accepted result', summary: 'Persist this description.' }));
  assert.equal((await f.actions.generate({ kind: 'step-summary', workspacePath: f.root, stepIds: [step.id] })).title, 'Accepted result');
});

test('cancellation after an explanation result preserves the human question and rejects the staged assistant text', async t => {
  const f = await fixture(t), controller = new AbortController();
  f.setRun(async input => { await answer(input, 'Cancelled explanation.'); controller.abort(); return 'Done.'; });
  await assert.rejects(f.actions.explain({ workspacePath: f.root, target: f.target }, controller.signal), /cancelled/);
  const saved = (await f.actions.list(f.root))[0];
  assert.deepEqual(saved.messages.map(item => item.role), ['user']);
  f.setRun(input => answer(input, 'Accepted explanation.'));
  assert.equal((await f.actions.explain({ workspacePath: f.root, threadId: saved.id })).messages.at(-1)?.text, 'Accepted explanation.');
});

test('an already cancelled request does not start context preparation or retain the action lock', async t => {
  const f = await fixture(t), controller = new AbortController(); controller.abort();
  await assert.rejects(f.actions.generate({ kind: 'conversation-title', workspacePath: f.root }, controller.signal), /cancelled/);
  await assert.rejects(f.actions.explain({ workspacePath: f.root, target: f.target }, controller.signal), /cancelled/);
  assert.equal(f.calls.length, 0); assert.deepEqual(await f.actions.list(f.root), []);
  f.setRun(async () => JSON.stringify({ title: 'Accepted title' }));
  assert.equal((await f.actions.generate({ kind: 'conversation-title', workspacePath: f.root })).title, 'Accepted title');
});


test('explanation previews are scoped, transient, and replaced by the accepted MCP answer', async t => {
  const f = await fixture(t), progress: import('../src/shared/ai-types').ExplanationProgress[] = [];
  f.setProgress(value => progress.push(structuredClone(value)));
  let lateText: ((text: string) => void) | undefined;
  f.setRun(async input => {
    lateText = input.onText;
    assert.equal(progress[0].phase, 'started');
    assert.match(input.prompt, /First write the complete Markdown explanation/);
    input.onText?.('A partial explanation');
    assert.equal(progress.at(-1)?.phase, 'streaming');
    assert.deepEqual((await f.actions.list(f.root))[0].messages.map(message => message.role), ['user']);
    await answer(input, 'The authoritative explanation.');
    input.onText?.('A redundant completion message.');
    return '';
  });
  const result = await f.actions.explain({ workspacePath: f.root, target: f.target, requestId: 'preview-request' });
  assert.ok(progress.every(value => value.requestId === 'preview-request' && value.workspacePath === f.root && value.threadId === result.id));
  const last = progress.at(-1)!;
  assert.ok(last.phase === 'streaming'); assert.equal(last.text, result.messages.at(-1)?.text);
  const count = progress.length; lateText?.('Late event'); assert.equal(progress.length, count);
});

test('cancelled explanation previews never persist an incomplete assistant answer', async t => {
  const f = await fixture(t), progress: import('../src/shared/ai-types').ExplanationProgress[] = [];
  f.setProgress(value => progress.push(value));
  const controller = new AbortController();
  f.setRun(async input => {
    input.onText?.('Incomplete answer');
    controller.abort(); input.onText?.('Late cancelled text');
    throw new Error('The AI request was cancelled.');
  });
  await assert.rejects(f.actions.explain({ workspacePath: f.root, target: f.target, requestId: 'cancelled-preview' }, controller.signal), /cancelled/);
  assert.equal(progress.length, 2);
  assert.deepEqual((await f.actions.list(f.root))[0].messages.map(message => message.role), ['user']);
  await assert.rejects(f.actions.explain({ workspacePath: f.root, target: f.target, requestId: 'invalid request' }), /request identifier/);
});

test('main-turn explanations serialize concurrent files and retain immutable snapshots', async t => {
  const f = await fixture(t);
  await f.repository.saveFile('source.ts', 'export const value = 2;\nexport const extra = 2;\n');
  await f.repository.saveFile('other.ts', 'export const other = 3;\n');
  const before = (await f.repository.refresh()).steps[0].beforeTree;
  const [first, second] = await Promise.all([
    f.actions.createMainTurnExplanation({ workspacePath: f.root, turnId: 'turn-1', path: 'source.ts', text: 'Explains source.', beforeTree: before }),
    f.actions.createMainTurnExplanation({ workspacePath: f.root, turnId: 'turn-1', path: 'other.ts', text: 'Explains other.', beforeTree: before }),
  ]);
  assert.equal((await f.actions.list(f.root)).length, 2);
  assert.equal((await f.actions.explanationDiff(f.root, first.id)).path, 'source.ts');
  assert.equal((await f.actions.explanationDiff(f.root, second.id)).path, 'other.ts');
  await f.actions.addExplanation(f.root, first.id, 'Follow-up remains available.');
  assert.equal((await f.actions.list(f.root)).find(item => item.id === first.id)?.messages.length, 2);
});

test('main-turn snapshots stay readable during their turn and are deleted when no saved Step matches', async t => {
  const f = await fixture(t);
  const before = await f.repository.turnSource();
  await f.repository.saveFile('source.ts', 'export const value = 7;\n');
  const saved = await f.actions.createMainTurnExplanation({ workspacePath: f.root, turnId: 'turn-2', path: 'source.ts', text: 'Explains the saved text.', beforeTree: before.afterTree });
  const thread = (await f.actions.list(f.root)).find(item => item.id === saved.id)!;
  assert.equal(thread.sourceSnapshot?.binding, 'unbound');
  assert.match((await f.actions.explanationDiff(f.root, saved.id)).after, /value = 7/);
  await f.actions.bindMainTurnExplanations(f.root, []);
  assert.deepEqual(await f.actions.list(f.root), []);
});

test('main-turn snapshots use their storage budget instead of the smaller model context budget', async t => {
  const f = await fixture(t);
  const largeBefore = `${'a'.repeat(120_000)}\nexport const changed = false;\n${'b'.repeat(120_000)}\n`;
  const largeAfter = `${'a'.repeat(120_000)}\nexport const changed = true;\n${'b'.repeat(120_000)}\n`;
  await f.repository.saveFile('source.ts', largeBefore);
  const before = await f.repository.turnSource();
  await f.repository.saveFile('source.ts', largeAfter);
  const saved = await f.actions.createMainTurnExplanation({ workspacePath: f.root, turnId: 'turn-large', path: 'source.ts', text: 'Explains a large saved snapshot.', beforeTree: before.afterTree });
  assert.equal((await f.actions.explanationDiff(f.root, saved.id)).after, largeAfter);
  const calls = f.calls.length;
  await assert.rejects(f.actions.explain({ workspacePath: f.root, threadId: saved.id, prompt: 'Explain the large file.' }), /too large for one AI follow-up/);
  assert.equal(f.calls.length, calls);
  assert.match((await f.actions.explanationDiff(f.root, saved.id)).after, /changed = true/);
});

test('main-turn snapshots reject storage-sized source data without partial persistence', async t => {
  const f = await fixture(t);
  const before = await f.repository.turnSource();
  await f.repository.saveFile('source.ts', `${'x'.repeat(600_000)}\nchanged\n${'y'.repeat(600_000)}\n`);
  await assert.rejects(f.actions.createMainTurnExplanation({ workspacePath: f.root, turnId: 'turn-oversize', path: 'source.ts', text: 'Must not persist.', beforeTree: before.afterTree }), /snapshot is too large to save/);
  assert.deepEqual(await f.actions.list(f.root), []);
});

test('main-turn binding ignores later unrelated file edits but deletes an explained-file mismatch', async t => {
  const f = await fixture(t);
  const before = await f.repository.turnSource();
  const sourceStep = (await f.repository.saveFile('source.ts', 'export const value = 2;\n')).steps[0];
  const saved = await f.actions.createMainTurnExplanation({ workspacePath: f.root, turnId: 'turn-bind', path: 'source.ts', text: 'Explains source.', beforeTree: before.afterTree });
  const otherStep = (await f.repository.saveFile('other.ts', 'export const other = 3;\n')).steps.at(-1)!;
  await f.actions.bindMainTurnExplanations(f.root, [{ ...sourceStep, afterTree: otherStep.afterTree }]);
  const bound = (await f.actions.list(f.root)).find(thread => thread.id === saved.id)!;
  assert.deepEqual(bound.target.stepIds, [sourceStep.id]);
  assert.equal(bound.sourceSnapshot?.binding, 'bound');

  const changedBefore = await f.repository.turnSource();
  await f.repository.saveFile('source.ts', 'export const value = 4;\n');
  const changed = await f.actions.createMainTurnExplanation({ workspacePath: f.root, turnId: 'turn-mismatch', path: 'source.ts', text: 'Explains value four.', beforeTree: changedBefore.beforeTree });
  await f.repository.saveFile('source.ts', 'export const value = 5;\n');
  const finalStep = (await f.repository.refresh()).steps.at(-1)!;
  await f.actions.bindMainTurnExplanations(f.root, [{ ...finalStep, beforeTree: changedBefore.beforeTree }]);
  const remaining = await f.actions.list(f.root);
  assert.equal(remaining.some(thread => thread.id === changed.id), false, 'An explanation of a later-overwritten change is deleted.');
  assert.deepEqual(remaining.find(thread => thread.id === saved.id)?.target.stepIds, [sourceStep.id], 'Already attached explanations are kept.');
});

test('a main-turn explanation attaches to the commit the agent made during its turn', async t => {
  const f = await fixture(t);
  const before = await f.repository.turnSource();
  // The agent edits and explains a file, then commits it itself, so the turn ends without an agent Step.
  await writeFile(join(f.root, 'source.ts'), 'export const value = 9;\nexport const extra = 2;\n');
  const saved = await f.actions.createMainTurnExplanation({ workspacePath: f.root, turnId: 'turn-commit', path: 'source.ts', text: 'Explains value nine.', beforeTree: before.afterTree });
  await f.git('commit', '-am', 'Agent commit during the turn');
  const sha = await f.git('rev-parse', 'HEAD');
  const repo = await f.repository.checkpoint('Agent turn', 'codex', 'completed', 'agent');
  assert.equal(repo.steps.some(step => step.actor === 'codex'), false, 'The commit absorbed the change, so no agent Step was saved.');
  const commitStep = repo.steps.find(step => step.commitSha === sha && step.kind === 'commit')!;
  assert.ok(commitStep);
  await f.actions.bindMainTurnExplanations(f.root, repo.steps);
  const bound = (await f.actions.list(f.root)).find(thread => thread.id === saved.id)!;
  assert.deepEqual(bound.target.stepIds, [commitStep.id]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationRuntime } from '../src/main/conversation-runtime';
import { ConversationData } from '../src/main/conversation-data';
import { ApprovalPolicyStore } from '../src/main/approval-policy';
import type { WorkspaceConversations } from '../src/main/workspace-conversations';
import type { PreferencesStore } from '../src/main/preferences';
import type { AgentEvent, ApprovalRequest, CodexThreadHistory, HarnessId } from '../src/shared/types';
import { conversationTitle } from '../src/main/conversation-titles';
import { DEFAULT_DRAFT_SETTINGS } from '../src/shared/draft-settings';

test('public request notifications update in place without exporting secret prompts or implying approval', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-public-requests-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const policy = new ApprovalPolicyStore(directory); await policy.load();
  const context = { repositoryPath: '/project', workspacePath: '/project/worktree', conversationId: 'requests', directory, harness: 'codex' };
  const conversations = { context: () => context, harness: () => 'codex', activatedHistory: () => ({ messages: [], notifications: [] }) } as unknown as WorkspaceConversations;
  const runtime = new ConversationRuntime({ conversations, preferences: { sidecarSettings: { codex: {}, claude: {} } } as PreferencesStore, policy, desktopMcp: () => ({ command: 'node', args: [], env: {} }), emit: () => {}, idle: () => {} });
  t.after(() => runtime.dispose());
  runtime.emit({ type: 'approval', request: { id: 'tool', kind: 'approval', title: 'Run tests', detail: 'npm test', choices: ['accept', 'decline'] } });
  const first = runtime.liveNotifications[0];
  assert.deepEqual(first.request, { kind: 'approval', state: 'pending' });
  runtime.emit({ type: 'approval', request: { id: 'tool', kind: 'approval', title: 'Run tests', detail: 'npm test', choices: ['accept', 'decline'], reviewing: true } });
  assert.equal(runtime.liveNotifications.length, 1);
  assert.equal(runtime.liveNotifications[0].createdAt, first.createdAt);
  runtime.emit({ type: 'approval-resolved', id: 'tool' });
  assert.deepEqual(runtime.liveNotifications[0].request, { kind: 'approval', state: 'resolved' });
  assert.doesNotMatch(runtime.liveNotifications[0].text, /allowed|approved/i);
  runtime.emit({ type: 'approval', request: { id: 'secret', kind: 'question', title: 'Password', detail: 'PRIVATE_SECRET_PROMPT', choices: [], isSecret: true } });
  runtime.emit({ type: 'approval-resolved', id: 'secret' });
  assert.equal(runtime.liveNotifications.length, 1);
  runtime.emit({ type: 'approval', request: { id: 'q', kind: 'question', title: 'Scope', detail: 'Choose a project', choices: ['Current'], questionOptions: [{ label: 'Current', description: 'Use this project' }] } });
  assert.match(runtime.liveNotifications.at(-1)!.text, /Current — Use this project/);
  runtime.emit({ type: 'finished', outcome: 'interrupted' });
  assert.equal(runtime.liveNotifications.find(item => item.id === 'request:q')?.request?.state, 'resolved');
  assert.equal(JSON.stringify(runtime.liveNotifications).includes('PRIVATE_SECRET_PROMPT'), false);
});

test('queued steering expands attachments and code comments within the owning conversation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-steer-runtime-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const policy = new ApprovalPolicyStore(directory); await policy.load();
  const data = new ConversationData(directory);
  for (const harness of ['codex', 'claude'] as HarnessId[]) {
    const context = { repositoryPath: '/project', workspacePath: '/project/worktree', conversationId: `steer-${harness}`, directory, harness };
    const attachment = await data.attachment(context.conversationId, { name: 'preview.png', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==' });
    const snippet = { id: 'review', path: 'queue.ts', side: 'file' as const, startLine: 1, startColumn: 1, endLine: 1, endColumn: 18, text: 'const queue = [];', question: 'Is the order preserved?', stepIds: [] };
    const events: AgentEvent[] = [], prompts: string[] = [];
    const conversations = { context: () => context, harness: () => harness, activatedHistory: () => ({ messages: [], notifications: [] }), data } as unknown as WorkspaceConversations;
    const runtime = new ConversationRuntime({ conversations, preferences: { sidecarSettings: { codex: {}, claude: {} } } as PreferencesStore, policy, desktopMcp: () => ({ command: 'node', args: [], env: {} }), emit: event => { events.push(event); }, idle: () => {} });
    t.after(() => runtime.dispose());
    let finish!: (outcome: string) => void;
    Object.defineProperty(runtime, 'runTurn', { value: () => new Promise(resolve => { finish = resolve; }) });
    Object.defineProperty(runtime.currentHarness(), 'steer', { value: async (prompt: string) => { prompts.push(prompt); } });
    runtime.agentSession.start({ harness, prompt: 'Active turn' });
    runtime.agentSession.setTurn('active-turn');
    runtime.agentSession.enqueue({ harness, prompt: 'Review this context', attachments: [attachment], snippets: [snippet] });
    await runtime.agentSession.steer('', runtime.agentSession.state.queue[0].id);
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].includes(attachment.path));
    assert.ok(prompts[0].includes(snippet.text));
    const message = [...events].reverse().find(event => event.type === 'message');
    assert.ok(message?.type === 'message');
    assert.equal(message.workspacePath, context.workspacePath);
    assert.equal(message.conversationId, context.conversationId);
    assert.equal(message.message.userInput, true);
    assert.equal(message.message.text, 'Review this context');
    assert.deepEqual(message.message.attachments, [attachment]);
    assert.deepEqual(message.message.snippets, [snippet]);
    assert.equal(runtime.agentSession.state.queue.length, 0);
    finish('completed'); await new Promise(resolve => setImmediate(resolve));
  }
});

test('DF-038: main turns persist the original request before either provider receives the expanded prompt', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-title-runtime-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const policy = new ApprovalPolicyStore(directory); await policy.load();
  for (const harness of ['codex', 'claude'] as HarnessId[]) {
    const context = { repositoryPath: '/project', workspacePath: '/project/worktree', conversationId: `conversation-${harness}`, directory, harness };
    const history: CodexThreadHistory = { thread: { id: context.conversationId, title: 'Untitled', preview: '', cwd: context.workspacePath, source: 'local', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, messages: [], notifications: [] };
    const request = 'Explain the backpressure boundary.\n' + 'User detail. '.repeat(1200);
    const calls: string[] = [];
    const conversations = {
      context: () => context, harness: () => harness, activatedHistory: () => structuredClone(history), startHistory: async () => structuredClone(history),
      data: { prompt: async () => ({ text: 'Read the attached message.txt for the complete user request.', attachments: [] }) },
      saveHistory: async (messages: CodexThreadHistory['messages']) => { history.messages = structuredClone(messages); history.thread = { ...history.thread, ...conversationTitle(history.thread, messages, 'Untitled') }; calls.push('save'); },
      repository: { assertWritable: () => {}, captureExternalChanges: async () => ({ steps: [] }), turnSource: async () => ({ afterTree: 'a'.repeat(40) }), checkpoint: async () => ({ steps: [] }) },
      runOptions: () => ({ freshThread: true }), forkNotice: () => undefined, present: (repo: unknown) => repo,
    } as unknown as WorkspaceConversations;
    let finish!: () => void;
    const idle = new Promise<void>(resolve => { finish = resolve; });
    const preferences = {
      sidecarSettings: { codex: { automatic: { explanation: true } }, claude: { automatic: { explanation: true } } },
      getDraftSettings: (repositoryPath: string) => {
        assert.equal(repositoryPath, context.repositoryPath);
        return { ...DEFAULT_DRAFT_SETTINGS, explanationPrompt: `Explain ${harness} project changes by method.` };
      },
    } as unknown as PreferencesStore;
    const runtime = new ConversationRuntime({ conversations, preferences, policy, desktopMcp: () => ({ command: 'node', args: [], env: {} }), emit: () => {}, idle: finish });
    t.after(() => runtime.dispose());
    Object.defineProperty(runtime.currentHarness(), 'run', { value: async (_cwd: string, prompt: string) => {
      calls.push('run');
      assert.deepEqual(calls, ['save', 'run']);
      assert.equal(history.messages[0].text, request);
      assert.equal(history.messages[0].userInput, true);
      assert.equal(history.thread.title, request.replace(/\n/g, ' ').slice(0, 120));
      assert.match(prompt, /Conversation ID:/);
      assert.match(prompt, /Read the attached message/);
      assert.ok(prompt.includes(`Explain ${harness} project changes by method.`));
      return { outcome: 'completed', text: '' };
    } });
    runtime.agentSession.start({ harness, prompt: request });
    await idle;
    assert.deepEqual(calls, ['save', 'run', 'save']);
  }
});

test('runtime projects workspace context before automatic approval policy evaluation and persistence', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-runtime-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const policy = new ApprovalPolicyStore(directory); await policy.load();
  const context = { repositoryPath: '/project', workspacePath: '/project/worktree', conversationId: 'conversation-1', directory: '/private/conversation', harness: 'codex' as const };
  const approvalContext = { repositoryPath: context.repositoryPath, workspacePath: context.workspacePath, conversationId: context.conversationId };
  const conversations = {
    context: () => context,
    harness: () => 'codex',
    activatedHistory: () => ({ thread: { id: context.conversationId, title: 'Test', preview: '', cwd: context.workspacePath, source: 'local', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }, messages: [], notifications: [] }),
  } as unknown as WorkspaceConversations;
  const events: unknown[] = [];
  const runtime = new ConversationRuntime({
    conversations,
    preferences: { sidecarSettings: { codex: {}, claude: {} } } as PreferencesStore,
    policy,
    desktopMcp: () => ({ command: 'node', args: [], env: {} }),
    emit: event => { events.push(event); },
    idle: () => {},
  });
  t.after(() => runtime.dispose());
  const request: ApprovalRequest = { id: 'approval-1', title: 'Select a Step', detail: 'Select the current Step.', choices: ['accept', 'decline'], kind: 'approval', target: { kind: 'mcp', server: 'agent_git', tool: 'step_select', arguments: { stepIds: [] } } };
  await policy.remember(approvalContext, request.target!, 'allow', { scope: 'conversation', match: 'exact' });
  assert.ok(policy.match(approvalContext, request.target));
  const answers: string[] = [];
  assert.equal(runtime.currentHarness(), runtime.harness);
  Object.defineProperty(runtime.harness, 'approve', { value: async (id: string, choice: string) => { answers.push(`${id}:${choice}`); } });
  runtime.approvalCoordinator.receive(request);
  for (let attempt = 0; !answers.length && attempt < 20; ++attempt) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(answers, ['approval-1:accept']);
  for (let attempt = 0; !policy.read(approvalContext).history.length && attempt < 20; ++attempt) await new Promise(resolve => setTimeout(resolve, 5));
  const settings = policy.read(approvalContext);
  assert.equal(settings.rules.length, 1);
  assert.deepEqual(settings.history.map(entry => ({ decision: entry.decision, source: entry.source, requestId: entry.requestId })), [{ decision: 'allow', source: 'rule', requestId: 'approval-1' }]);
  assert.deepEqual(events.filter((event: any) => event.type === 'notification' && /could not be saved/i.test(event.notification.text)), []);

  const manual: ApprovalRequest = { ...request, id: 'approval-2', target: { kind: 'mcp', server: 'agent_git', tool: 'step_select', arguments: { stepIds: ['step-2'] } } };
  runtime.approvalCoordinator.receive(manual);
  await new Promise(resolve => setImmediate(resolve));
  await runtime.approvalCoordinator.answer(manual.id, 'accept', { scope: 'conversation', match: 'exact' });
  for (let attempt = 0; policy.read(approvalContext).history.length < 2 && attempt < 20; ++attempt) await new Promise(resolve => setTimeout(resolve, 5));
  const saved = policy.read(approvalContext);
  assert.equal(saved.rules.length, 2);
  assert.deepEqual(saved.history.map(entry => ({ decision: entry.decision, source: entry.source, requestId: entry.requestId })), [
    { decision: 'allow', source: 'human', requestId: 'approval-2' },
    { decision: 'allow', source: 'rule', requestId: 'approval-1' },
  ]);
});

test('main-turn explanation failures are reported once and closed turns reject stale saves', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-runtime-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const policy = new ApprovalPolicyStore(directory); await policy.load();
  const context = { repositoryPath: '/project', workspacePath: '/project/worktree', conversationId: 'conversation-1', directory, harness: 'codex' as const };
  const events: any[] = [];
  const runtime = new ConversationRuntime({
    conversations: { context: () => context, harness: () => 'codex', activatedHistory: () => ({ thread: { id: context.conversationId, title: 'Test', preview: '', cwd: context.workspacePath, source: 'local', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }, messages: [], notifications: [] }) } as unknown as WorkspaceConversations,
    preferences: { sidecarSettings: { codex: {}, claude: {} } } as PreferencesStore, policy, desktopMcp: () => ({ command: 'node', args: [], env: {} }), emit: event => { events.push(event); }, idle: () => {},
  });
  t.after(() => runtime.dispose());
  const gates = runtime as unknown as { mainTurnSources: Map<string, { beforeTree: string; accepting: boolean; saves: Set<Promise<unknown>> }> };
  gates.mainTurnSources.set('turn-1', { beforeTree: 'a'.repeat(40), accepting: true, saves: new Set() });
  await assert.rejects(runtime.saveMainTurnExplanation('turn-1', async () => { throw new Error('disk failure'); }), /disk failure/);
  assert.equal(events.filter(event => event.type === 'message' && /Automatic explanation could not be saved/.test(event.message.text)).length, 1);
  gates.mainTurnSources.get('turn-1')!.accepting = false;
  await assert.rejects(runtime.saveMainTurnExplanation('turn-1', async () => undefined), /closing or cancelled/);
  assert.equal(events.filter(event => event.type === 'message' && /rejected because the main turn/.test(event.message.text)).length, 1);
});

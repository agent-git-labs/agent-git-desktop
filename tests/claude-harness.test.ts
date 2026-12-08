import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentEvent, AgentNotification, ApprovalRequest } from '../src/shared/types';
import { ClaudeHarness, type ClaudeHarnessOptions } from '../src/main/claude-harness';

type Packet = Record<string, any>;
class FakeClaude extends EventEmitter {
  stdout = new PassThrough(); stderr = new PassThrough(); packets: Packet[] = []; input = ''; closed = false; args: string[] = []; cwd = ''; env: NodeJS.ProcessEnv = {}; signals: NodeJS.Signals[] = [];
  onPacket?: (packet: Packet) => void;
  initialize = { models: [{ value: 'default', displayName: 'Default', description: 'Configured default', supportsEffort: true, supportedEffortLevels: ['low', 'high'] }, { value: 'opus', displayName: 'Opus', description: 'Advanced model', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }, { value: 'hidden', disabled: true }] };
  stdin = new Writable({ write: (chunk, _encoding, done) => {
    this.input += String(chunk);
    while (this.input.includes('\n')) {
      const end = this.input.indexOf('\n'), packet: Packet = JSON.parse(this.input.slice(0, end)); this.input = this.input.slice(end + 1); this.packets.push(packet);
      queueMicrotask(() => { if (packet.type === 'control_request' && packet.request.subtype === 'initialize') this.reply(packet, this.initialize); else this.onPacket?.(packet); });
    }
    done();
  } });
  send(packet: Packet) { this.stdout.write(JSON.stringify(packet) + '\n'); }
  reply(packet: Packet, response: unknown) { this.send({ type: 'control_response', response: { subtype: 'success', request_id: packet.request_id, response } }); }
  close(code = 0) { if (this.closed) return; this.closed = true; this.stdout.end(); this.stderr.end(); this.emit('close', code); }
  child() { return this as unknown as ChildProcessWithoutNullStreams; }
  result(result: Packet = {}) { this.send({ type: 'result', subtype: 'success', session_id: this.sessionId(), result: '', ...result }); }
  sessionId() { return this.args[this.args.indexOf('--session-id') + 1] || this.args[this.args.indexOf('--resume') + 1]; }
}
async function until(predicate: () => boolean, label = 'condition') {
  const start = Date.now(); while (!predicate()) { if (Date.now() - start > 2500) throw new Error(`Timed out waiting for ${label}`); await new Promise(done => setTimeout(done, 2)); }
}
async function fixture(t: { after(fn: () => Promise<void>): void }, servers: FakeClaude[] = [new FakeClaude()], options: ClaudeHarnessOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'claude-adapter-')), events: AgentEvent[] = []; let next = 0;
  const harness = new ClaudeHarness(event => events.push(event), {
    resolveExecutable: async () => '/fake/claude', sessionDirectory: cwd => join(directory, cwd.split('/').at(-1)!),
    spawnServer: (_executable, args, launch) => { const server = servers[next++]; server.args = args; server.cwd = launch.cwd; server.env = launch.env; return server.child(); },
    signalServer: (child, signal) => { const server = child as unknown as FakeClaude; server.signals.push(signal); queueMicrotask(() => server.close()); },
    requestTimeoutMs: 200, shutdownGraceMs: 30, interruptGraceMs: 30, ...options,
  });
  t.after(async () => { servers.forEach(server => server.close()); await harness.dispose(); await rm(directory, { recursive: true, force: true }); });
  return { harness, server: servers[0], directory, events, approvals: () => events.filter((event): event is { type: 'approval'; request: ApprovalRequest } => event.type === 'approval').map(event => event.request) };
}
function notifications(events: AgentEvent[]) { const result = new Map<string, AgentNotification>(); for (const event of events) if (event.type === 'notification') result.set(event.notification.id, event.notification); return result; }
async function started(server: FakeClaude) { await until(() => server.packets.some(packet => packet.type === 'user'), 'the first user input'); }

test('model discovery uses initialize only, preserves actual effort capabilities, and deduplicates concurrent reads', async t => {
  const { harness, server } = await fixture(t);
  const [a, b] = await Promise.all([harness.models(), harness.models()]);
  assert.deepEqual(a, b); assert.deepEqual(a.map(model => model.model), ['default', 'opus']);
  assert.deepEqual(a[1].supportedReasoningEfforts.map(item => item.reasoningEffort), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(server.packets.filter(packet => packet.type === 'user').length, 0);
  assert.equal(server.packets.filter(packet => packet.request?.subtype === 'initialize').length, 1);
  assert.ok(server.args.includes('--no-session-persistence')); assert.ok(server.args.includes('--strict-mcp-config'));
  assert.equal(server.closed, true); assert.deepEqual(await harness.models(), a);
});

test('streams text once, groups tools and thinking, saves history, and registers the workspace MCP', async t => {
  const launch = { command: '/app/electron', args: ['/app/mcp.cjs'], env: { ELECTRON_RUN_AS_NODE: '1', AGENT_GIT_WORKSPACE: '/work/test' } };
  const { harness, server, events, directory } = await fixture(t, undefined, { desktopMcp: () => launch });
  const running = harness.run('/work/test', 'Implement a small change', { model: 'opus', effort: 'max', freshThread: true, locale: 'zh-CN' });
  await started(server);
  assert.ok(server.args.includes('--permission-prompt-tool')); assert.ok(server.args.includes('manual')); assert.equal(server.args.includes('--dangerously-skip-permissions'), false);
  assert.equal(server.args.includes('--model') && server.args.includes('opus'), true);
  assert.deepEqual(JSON.parse(server.args[server.args.indexOf('--mcp-config') + 1]), { mcpServers: { agent_git: { type: 'stdio', ...launch, timeout: 86_400_000 } } });
  assert.equal(server.env.CLAUDE_CONFIG_DIR, process.env.CLAUDE_CONFIG_DIR);
  assert.match(server.args[server.args.indexOf('--append-system-prompt') + 1], /Simplified Chinese/);
  assert.match(server.args[server.args.indexOf('--append-system-prompt') + 1], /follow the language and style specified in the writing task/);
  assert.doesNotMatch(server.args[server.args.indexOf('--append-system-prompt') + 1], /All GitHub publication text/);
  server.send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'answer-1' } } });
  server.send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } });
  server.send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Check the files' } } });
  server.send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
  server.send({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } });
  server.send({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Done.' } } });
  server.send({ type: 'assistant', message: { id: 'answer-1', content: [{ type: 'text', text: 'Done.' }, { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'src/main.ts' } }] } });
  server.send({ type: 'assistant', message: { id: 'answer-1', content: [{ type: 'text', text: 'Done.' }] } });
  server.send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'File contents', is_error: false }] } });
  server.result({ result: 'Done.' }); server.result({ result: 'Done.' });
  const result = await running;
  assert.equal(result.outcome, 'completed'); assert.equal(result.text, 'Done.');
  assert.equal(events.filter(event => event.type === 'delta').map(event => event.text).join(''), 'Done.');
  assert.equal(events.filter(event => event.type === 'turn' && event.turnId === null).length, 1);
  assert.equal(notifications(events).get('tool-1')?.status, 'completed'); assert.equal(notifications(events).get('tool-1')?.category, 'read');
  assert.equal(notifications(events).get('answer-1:0')?.text, 'Check the files');
  const saved = JSON.parse(await readFile(join(directory, 'test', `${server.sessionId()}.json`), 'utf8'));
  assert.equal(saved.history.messages.filter((entry: any) => entry.role === 'assistant').length, 1);
  assert.equal((await harness.threads('/work/test')).length, 1);
  await assert.rejects(harness.readThread('/work/other', server.sessionId()));
});

test('permission requests remain pending until explicitly answered and AskUserQuestion collects each answer', async t => {
  const { harness, server, approvals, events } = await fixture(t);
  const running = harness.run('/work/approval', 'Run a command', { freshThread: true }); await started(server);
  server.send({ type: 'control_request', request_id: 'permission', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'git status' }, decision_reason: 'Command permission required' } });
  server.send({ type: 'control_request', request_id: 'questions', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Which branch?', options: [{ label: 'main' }] }, { question: 'Which file?', options: [] }] } } });
  assert.equal(approvals().length, 1);
  assert.deepEqual(approvals()[0].target, { kind: 'command', command: 'git status', cwd: '/work/approval' });
  assert.equal(server.packets.filter(packet => packet.type === 'control_response').length, 0);
  await harness.approve(approvals()[0].id, 'decline');
  assert.equal(events.filter(event => event.type === 'approval-resolved' && event.id === approvals()[0].id).length, 1);
  assert.equal(approvals()[1].target, undefined);
  assert.equal(server.packets.find(packet => packet.response?.request_id === 'permission')?.response.response.behavior, 'deny');
  await harness.approve(approvals()[1].id, 'main');
  assert.equal(server.packets.some(packet => packet.response?.request_id === 'questions'), false);
  await harness.approve(approvals()[2].id, 'README.md');
  assert.deepEqual(events.filter(event => event.type === 'approval-resolved').map(event => event.id), approvals().map(approval => approval.id));
  const response = server.packets.find(packet => packet.response?.request_id === 'questions')?.response.response;
  assert.deepEqual(response.updatedInput.answers, { 'Which branch?': 'main', 'Which file?': 'README.md' });
  assert.equal(response.updatedPermissions, undefined);
  await assert.rejects(harness.approve(approvals()[0].id, 'accept'), /no longer pending/);
  server.result(); assert.equal((await running).outcome, 'completed');
});

test('native multi-select questions retain option descriptions and use Claude answer serialization', async t => {
  const { harness, server, approvals } = await fixture(t);
  const running = harness.run('/work/multi-question', 'Choose the requested targets.', { freshThread: true }); await started(server);
  const input = { questions: [
    { question: 'Which targets?', header: 'Targets', multiSelect: true, options: [{ label: 'macOS', description: 'Build the desktop app.' }, { label: 'Linux', description: 'Build the server package.' }] },
    { question: 'Which release?', multiSelect: false, options: [{ label: 'Stable' }] },
  ] };
  server.send({ type: 'control_request', request_id: 'multi-question', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input } });
  const targets = approvals()[0];
  assert.equal(targets.multiSelect, true); assert.deepEqual(targets.questionOptions, input.questions[0].options);
  await assert.rejects(harness.approve(targets.id, []), /Enter an answer/);
  assert.equal(server.packets.some(packet => packet.response?.request_id === 'multi-question'), false);
  await harness.approve(targets.id, ['macOS', 'Linux']);
  assert.equal(server.packets.some(packet => packet.response?.request_id === 'multi-question'), false);
  const release = approvals()[1];
  assert.equal(release.multiSelect, undefined);
  await assert.rejects(harness.approve(release.id, ['Stable']), /Choose one/);
  await harness.approve(release.id, 'A custom release');
  const response = server.packets.find(packet => packet.response?.request_id === 'multi-question')?.response.response;
  assert.equal(response.behavior, 'allow');
  assert.deepEqual(response.updatedInput, { ...input, answers: { 'Which targets?': 'macOS, Linux', 'Which release?': 'A custom release' } });
  server.result(); assert.equal((await running).outcome, 'completed');
});

test('malformed or duplicate Claude questions never leave partially answered approvals', async t => {
  const { harness, server, approvals } = await fixture(t);
  const running = harness.run('/work/invalid-questions', 'Resolve the request.', { freshThread: true }); await started(server);
  for (const [index, questions] of [
    [{ question: 'First?' }, null],
    [{ question: 'Same?' }, { question: 'Same?' }],
    [{ question: 'Choose?', options: [{}] }],
  ].entries()) {
    const id = `invalid-question-${index}`;
    server.send({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions } } });
    assert.equal(server.packets.find(packet => packet.response?.request_id === id)?.response.response.behavior, 'deny');
  }
  assert.deepEqual(approvals(), []);
  server.result(); assert.equal((await running).outcome, 'completed');
});

test('normal Claude turns direct necessary questions to the desktop and preserve the native stdio handler', async t => {
  const launch = { command: '/app/electron', args: ['/app/mcp.cjs'] };
  const { harness, server } = await fixture(t, undefined, { desktopMcp: () => launch });
  const running = harness.run('/work/questions', 'Resolve the request.', { freshThread: true }); await started(server);
  const instructions = server.args[server.args.indexOf('--append-system-prompt') + 1];
  assert.match(instructions, /agent_git\.ask_user/);
  assert.match(instructions, /wait for the actual user response/);
  assert.match(instructions, /Never invent an answer/);
  assert.equal(server.args[server.args.indexOf('--permission-prompt-tool') + 1], 'stdio');
  assert.equal(server.args[server.args.indexOf('--permission-mode') + 1], 'manual');
  assert.equal(server.args.includes('--tools'), false);
  server.result(); assert.equal((await running).outcome, 'completed');
});

test('only the connected desktop ask_user tool skips a redundant permission prompt', async t => {
  const launch = { command: '/app/electron', args: ['/app/mcp.cjs'] };
  const { harness, server, approvals } = await fixture(t, undefined, { desktopMcp: () => launch });
  const running = harness.run('/work/ask-user', 'Resolve the request.', { freshThread: true }); await started(server);
  const input = { question: 'Which target?', options: [{ label: 'Desktop' }] };
  server.send({ type: 'control_request', request_id: 'desktop-question', request: { subtype: 'can_use_tool', tool_name: 'mcp__agent_git__ask_user', input } });
  assert.deepEqual(server.packets.find(packet => packet.response?.request_id === 'desktop-question')?.response.response, { behavior: 'allow', updatedInput: input });
  assert.deepEqual(approvals(), []);
  for (const name of ['mcp__agent_git__ask_user_extra', 'mcp__other__ask_user', 'mcp__agent_git__agent_approval_answer']) {
    server.send({ type: 'control_request', request_id: name, request: { subtype: 'can_use_tool', tool_name: name, input } });
    assert.equal(server.packets.some(packet => packet.response?.request_id === name), false);
    await harness.approve(approvals().at(-1)!.id, 'decline');
  }
  server.result(); assert.equal((await running).outcome, 'completed');
});

test('ask_user is not automatically permitted without a desktop connection', async t => {
  const { harness, server, approvals } = await fixture(t);
  const running = harness.run('/work/no-desktop', 'Resolve the request.', { freshThread: true }); await started(server);
  server.send({ type: 'control_request', request_id: 'untrusted-question', request: { subtype: 'can_use_tool', tool_name: 'mcp__agent_git__ask_user', input: { question: 'Which target?' } } });
  assert.equal(server.packets.some(packet => packet.response?.request_id === 'untrusted-question'), false);
  assert.equal(approvals()[0].kind, 'approval');
  await harness.approve(approvals()[0].id, 'decline');
  server.result(); assert.equal((await running).outcome, 'completed');
});

test('Claude approval targets preserve full original inputs and parse MCP names without guessing', async t => {
  const { harness, server, approvals, events } = await fixture(t);
  const running = harness.run('/work/metadata', 'Review tools', { freshThread: true }); await started(server);
  const long = `${'x'.repeat(18000)}original-tail`;
  const cases = [
    { name: 'Bash', input: { command: `printf '${long}'`, description: 'Display-only explanation' }, target: { kind: 'command', command: `printf '${long}'`, cwd: '/work/metadata' } },
    { name: 'mcp__my_server__read_file', input: { path: 'file.ts', text: long }, target: { kind: 'mcp', server: 'my_server', tool: 'read_file', arguments: { path: 'file.ts', text: long } } },
    { name: 'Write', input: { file_path: 'file.ts', content: long }, target: { kind: 'tool', tool: 'Write', input: { file_path: 'file.ts', content: long } } },
    { name: 'Bash', input: { command: ['git', 'status'] }, target: undefined },
    { name: 'Bash', input: { description: 'git status' }, target: undefined },
    { name: 'mcp__server__ambiguous__tool', input: {}, target: undefined },
    { name: 'mcp____tool', input: {}, target: undefined },
    { name: 'mcp__server__tool', input: undefined, target: undefined },
  ];
  for (const [index, entry] of cases.entries()) {
    const requestId = `metadata-${index}`;
    server.send({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: entry.name, input: entry.input, decision_reason: 'Do not parse this reason as a tool input.' } });
    const approval = approvals().at(-1)!;
    assert.deepEqual(approval.target, entry.target);
    if (index < 3) assert.equal(approval.detail.includes('original-tail'), false);
    await harness.approve(approval.id, 'accept');
    assert.deepEqual(server.packets.find(packet => packet.response?.request_id === requestId)?.response.response.updatedInput, entry.input ?? {});
    assert.equal(events.filter(event => event.type === 'approval-resolved' && event.id === approval.id).length, 1);
  }
  server.result(); assert.equal((await running).outcome, 'completed');
});

test('Claude control cancellation resolves only matching requests, deduplicates replays and advances the queue', async t => {
  const { harness, server, approvals, events } = await fixture(t);
  const running = harness.run('/work/cancel-approval', 'Review tools', { freshThread: true }); await started(server);
  const ask = (id: string, tool: string, input: object) => server.send({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: tool, input } });
  ask('first', 'Bash', { command: 'pwd' });
  const first = approvals()[0];
  ask('first', 'Bash', { command: 'pwd' });
  ask('questions', 'AskUserQuestion', { questions: [{ question: 'First answer?' }, { question: 'Second answer?' }] });
  ask('questions', 'AskUserQuestion', { questions: [{ question: 'First answer?' }, { question: 'Second answer?' }] });
  ask('questions:0', 'Read', { file_path: 'other.ts' });
  server.send({ type: 'control_cancel_request', request_id: 'unknown' });
  assert.equal(approvals().length, 1); assert.equal(events.filter(event => event.type === 'approval-resolved').length, 0);
  server.send({ type: 'control_cancel_request', request_id: 'first' });
  const question = approvals()[1];
  assert.equal(question.kind, 'question');
  assert.equal(events.filter(event => event.type === 'approval-resolved' && event.id === first.id).length, 1);
  await assert.rejects(harness.approve(first.id, 'accept'), /no longer pending/);
  await harness.approve(question.id, 'The first answer');
  const second = approvals()[2];
  assert.equal(second.kind, 'question');
  server.send({ type: 'control_cancel_request', request_id: 'questions' });
  const other = approvals()[3];
  assert.equal(other.target?.kind, 'tool');
  assert.notEqual(other.id, question.id, 'A provider request ID containing a question suffix must not reuse a question view ID.');
  assert.equal(events.some(event => event.type === 'approval-resolved' && event.id === other.id), false);
  server.send({ type: 'control_cancel_request', request_id: 'questions' });
  ask('questions', 'AskUserQuestion', { questions: [{ question: 'Replayed question?' }] });
  assert.equal(approvals().length, 4);
  await harness.approve(other.id, 'accept');
  assert.equal(server.packets.some(packet => ['first', 'questions'].includes(packet.response?.request_id)), false, 'Cancelled approvals must not receive a later response.');
  assert.equal(server.packets.filter(packet => packet.response?.request_id === 'questions:0').length, 1);
  assert.equal(new Set(approvals().map(approval => approval.id)).size, approvals().length);
  for (const approval of approvals()) assert.equal(events.filter(event => event.type === 'approval-resolved' && event.id === approval.id).length, 1);
  server.result(); assert.equal((await running).outcome, 'completed');
});

test('Claude completion, cancellation and disposal invalidate every queued approval exactly once', async t => {
  for (const operation of ['finish', 'cancel', 'dispose'] as const) {
    const { harness, server, approvals, events } = await fixture(t);
    const running = harness.run(`/work/${operation}-approvals`, 'Review tools', { freshThread: true }); await started(server);
    for (const id of ['first', 'queued']) server.send({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: id } } });
    const first = approvals()[0];
    if (operation === 'finish') server.result();
    else if (operation === 'cancel') await harness.cancel();
    else await harness.dispose();
    await running;
    assert.equal(approvals().length, 1, 'Finishing must not briefly display the next queued approval.');
    const resolved = events.filter(event => event.type === 'approval-resolved');
    assert.equal(resolved.length, 2); assert.equal(new Set(resolved.map(event => event.id)).size, 2);
    assert.equal(resolved.filter(event => event.id === first.id).length, 1);
    await assert.rejects(harness.approve(first.id, 'accept'), /no longer pending/);
    assert.equal(server.packets.some(packet => ['first', 'queued'].includes(packet.response?.request_id)), false);
  }
});

test('live steering sends priority input, waits for echo, and settles each guidance by its result UUID', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/steer', 'Do the task', { freshThread: true }); await started(server);
  const guidance = harness.steer('Preserve the API');
  const packet = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  assert.equal(packet.priority, 'now');
  let ended = false; void running.then(() => { ended = true; });
  // An interrupted subturn result arrives before the priority message is handled;
  // it names no producer and must not end the turn or settle the guidance.
  server.result({ subtype: 'error_during_execution', is_error: true, queued_turn_count: 1 });
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  server.send({ type: 'user', uuid: packet.uuid, message: packet.message }); await guidance;
  const nextGuidance = harness.steer('Keep the tests');
  const nextPacket = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  server.send({ type: 'command_lifecycle', command_uuid: nextPacket.uuid, state: 'queued' }); await nextGuidance;
  // The first guidance is still outstanding, so a result that names only the second
  // must not end the turn; the first guidance would otherwise be stranded.
  server.result({ result: 'Kept the tests', queued_turn_count: 0, user_message_uuid: nextPacket.uuid });
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  // The producer UUID of the remaining guidance settles it and ends the turn.
  server.result({ result: 'Preserved the API', queued_turn_count: 0, user_message_uuid: packet.uuid });
  const result = await running;
  assert.equal(result.outcome, 'completed'); assert.equal(result.text, 'Preserved the API');
});

test('cancellation escalates to kill, completes once, and the next turn resumes the same session', async t => {
  const one = new FakeClaude(), two = new FakeClaude();
  const { harness, events } = await fixture(t, [one, two], { signalServer: (child, signal) => { const server = child as unknown as FakeClaude; server.signals.push(signal); if (signal === 'SIGKILL') queueMicrotask(() => server.close()); } });
  const running = harness.run('/work/cancel', 'Wait here', { freshThread: true }); await started(one);
  await harness.cancel(); assert.equal((await running).outcome, 'interrupted');
  assert.deepEqual(one.signals, ['SIGTERM', 'SIGKILL']);
  const id = one.sessionId(); assert.equal(one.packets.some(packet => packet.request?.subtype === 'interrupt' && packet.request.cancel_queued), true);
  const resumed = harness.run('/work/cancel', 'Continue with the changes', { threadId: id }); await started(two);
  assert.equal(two.args[two.args.indexOf('--resume') + 1], id);
  two.result({ result: 'Continued', session_id: id }); assert.equal((await resumed).outcome, 'completed');
  assert.equal(events.filter(event => event.type === 'turn' && event.turnId === null).length, 2);
});

test('read-only review denies host permissions and does not attach desktop MCP or persist a session', async t => {
  const { harness, server, directory } = await fixture(t, undefined, { desktopMcp: () => ({ command: 'must-not-launch', args: [] }) });
  const running = harness.run('/work/review', 'Review files', { readOnly: true, schema: { type: 'object' } }); await started(server);
  assert.ok(server.args.includes('plan')); assert.ok(server.args.includes('--no-session-persistence')); assert.ok(server.args.includes('Read,Glob,Grep'));
  assert.deepEqual(JSON.parse(server.args[server.args.indexOf('--settings') + 1]), { disableAllHooks: true });
  assert.deepEqual(JSON.parse(server.args[server.args.indexOf('--mcp-config') + 1]), { mcpServers: {} });
  assert.doesNotMatch(server.args[server.args.indexOf('--append-system-prompt') + 1], /ask_user|necessary clarification/);
  server.send({ type: 'control_request', request_id: 'write', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'secret.txt', content: 'changed' } } });
  assert.equal(server.packets.find(packet => packet.response?.request_id === 'write')?.response.response.behavior, 'deny');
  server.result({ structured_output: { comments: [] } });
  assert.deepEqual(JSON.parse((await running).text), { comments: [] }); assert.deepEqual(await readdir(directory), []);
});

test('temporary explanation exposes only scoped MCP, allows its tools, and denies other permissions', async t => {
  const launch = { command: '/app/electron', args: ['/app/mcp.cjs', '--connection', '/tmp/scoped.json'] };
  const { harness, server, directory, approvals, events } = await fixture(t, undefined, { desktopMcp: () => { throw new Error('Full desktop tools must not be registered.'); } });
  await assert.rejects(harness.run('/work/explain', 'Invalid persistent request', { readOnlyMcp: launch }), /temporary read-only/);
  const running = harness.run('/work/explain', 'Explain the supplied diff.', { readOnly: true, readOnlyMcp: launch }); await started(server);
  assert.ok(server.args.includes('--no-session-persistence')); assert.ok(server.args.includes('--strict-mcp-config'));
  assert.equal(server.args[server.args.indexOf('--tools') + 1], '');
  assert.equal(server.args[server.args.indexOf('--allowedTools') + 1], 'mcp__agent_git__*');
  assert.equal(server.args[server.args.indexOf('--permission-mode') + 1], 'manual');
  assert.doesNotMatch(server.args[server.args.indexOf('--append-system-prompt') + 1], /ask_user|necessary clarification/);
  assert.deepEqual(JSON.parse(server.args[server.args.indexOf('--mcp-config') + 1]), { mcpServers: { agent_git: { type: 'stdio', ...launch } } });
  for (const [id, tool, expected] of [
    ['read', 'mcp__agent_git__diff_explanation_read', 'allow'], ['add', 'mcp__agent_git__diff_explanation_add', 'allow'],
    ['other', 'mcp__user_tools__run', 'deny'], ['write', 'Write', 'deny'], ['shell', 'Bash', 'deny'], ['question', 'AskUserQuestion', 'deny'],
  ]) {
    server.send({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: tool, input: { text: 'Context' } } });
    const response = server.packets.find(packet => packet.response?.request_id === id)?.response.response;
    assert.equal(response.behavior, expected, tool);
    if (expected === 'allow') assert.deepEqual(response.updatedInput, { text: 'Context' });
  }
  assert.equal(approvals().length, 0);
  server.result({ result: 'Saved the explanation through MCP.' });
  assert.equal((await running).outcome, 'completed');
  assert.deepEqual(await readdir(directory), []);
  assert.equal(events.some(event => event.type === 'thread'), false);
});

test('cancelling a temporary request before executable discovery completes never spawns Claude', async t => {
  let resolveExecutable!: (value: string) => void;
  let spawned = false;
  const { harness } = await fixture(t, undefined, { resolveExecutable: () => new Promise(resolve => { resolveExecutable = resolve; }), spawnServer: () => { spawned = true; throw new Error('Cancelled discovery must not spawn.'); } });
  const running = harness.run('/work/early-cancel', 'Explain this change.', { readOnly: true });
  await harness.cancel(); resolveExecutable('/fake/claude');
  assert.equal((await running).outcome, 'interrupted');
  assert.equal(spawned, false);
});

test('an accepted guidance input holds the turn open until a result accounts for its work', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/late-echo', 'Start', { freshThread: true }); await started(server);
  const guidance = harness.steer('Explain the final change');
  const packet = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  let ended = false; void running.then(() => { ended = true; });
  // A result that names no producer precedes the echo. It is the pre-guidance
  // turn's output and must not stand in for the guidance the provider just took in.
  server.result({ result: 'Pre-guidance output', queued_turn_count: 0 });
  server.send({ type: 'user', uuid: packet.uuid, message: packet.message });
  await guidance;
  // The guidance is acknowledged but its work is not settled, so the stale buffered
  // result must not have ended the turn.
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  // Only a result whose producer is the guidance UUID settles it and ends the turn.
  server.result({ result: 'Finished the guidance', queued_turn_count: 0, user_message_uuid: packet.uuid });
  const result = await running;
  assert.equal(result.outcome, 'completed'); assert.equal(result.text, 'Finished the guidance');
});

test('DF-024: a guidance acknowledgement never lets an older buffered result end the turn', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/df024', 'Work on the task', { freshThread: true }); await started(server);
  let ended = false; void running.then(() => { ended = true; });
  // The pre-guidance turn produces a result while the guidance is still in flight.
  const guidance = harness.steer('Also keep the public API');
  const steer = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  server.result({ result: 'Original turn output', queued_turn_count: 0, user_message_uuid: 'original-turn' });
  // The provider confirms receipt of the guidance (queued), then starts the new
  // turn well after. Acknowledgement alone must not release the older result.
  server.send({ type: 'command_lifecycle', command_uuid: steer.uuid, state: 'queued' }); await guidance;
  server.send({ type: 'system', subtype: 'session_state_changed', state: 'running' });
  await new Promise(done => setTimeout(done, 10));
  assert.equal(ended, false); assert.equal(server.closed, false);
  // The guidance turn works and only then produces its own settling result.
  server.send({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'Kept the API.' }] } });
  server.send({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
  server.result({ result: 'Kept the API.', queued_turn_count: 0, user_message_uuids: ['original-turn', steer.uuid] });
  const result = await running;
  assert.equal(result.outcome, 'completed'); assert.equal(result.text, 'Kept the API.');
});

test('a failing result that names the guidance settles it and fails the turn', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/guidance-failure', 'Start', { freshThread: true }); await started(server);
  const guidance = harness.steer('Revise the approach');
  const steer = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  server.send({ type: 'command_lifecycle', command_uuid: steer.uuid, state: 'started' }); await guidance;
  let ended = false; void running.then(() => { ended = true; });
  // A failure that names an unrelated producer must not settle the guidance work.
  server.result({ is_error: true, subtype: 'error_during_execution', errors: ['Unrelated failure'], queued_turn_count: 0, user_message_uuid: 'other' });
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  // The guidance's own failing result settles it and fails the turn.
  server.result({ is_error: true, subtype: 'error_during_execution', errors: ['Guidance failed'], queued_turn_count: 0, user_message_uuids: [steer.uuid] });
  const result = await running;
  assert.equal(result.outcome, 'failed'); assert.match(result.error!, /Guidance failed/);
});

test('a CLI that never names a producer holds the turn and fails with an actionable note on close', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/legacy-cli', 'Start', { freshThread: true }); await started(server);
  const guidance = harness.steer('Keep the output directory');
  const steer = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  server.send({ type: 'user', uuid: steer.uuid, message: steer.message }); await guidance;
  let ended = false; void running.then(() => { ended = true; });
  // A terminal result that names no producer must not stand in for the outstanding
  // guidance: a synthetic turn looks identical, so the turn is held, never completed
  // as a success the guidance did not earn.
  server.result({ result: 'Finished without naming the guidance', queued_turn_count: 0 });
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  // Only a definitive signal resolves it. The connection closing fails the turn with
  // an actionable hint that this CLI cannot confirm live steering.
  server.close(1);
  const result = await running;
  assert.equal(result.outcome, 'failed'); assert.match(result.error!, /steering could not be confirmed/);
});

test('a refused guidance releases a buffered result without waiting for settlement', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/refused-guidance', 'Start', { freshThread: true }); await started(server);
  const guidance = harness.steer('A guidance the provider refuses');
  const steer = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  let ended = false; void running.then(() => { ended = true; });
  // The pre-guidance result is buffered while the guidance is outstanding.
  server.result({ result: 'Original output', queued_turn_count: 0, user_message_uuid: 'original' });
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  // The provider refuses the guidance; it will never drive a turn, so the buffered
  // result is free to settle the turn.
  server.send({ type: 'command_lifecycle', command_uuid: steer.uuid, state: 'refused' });
  await assert.rejects(guidance, /did not accept the guidance/);
  const result = await running;
  assert.equal(result.outcome, 'completed'); assert.equal(result.text, 'Original output');
});

test('a refusal re-settles from the newest failing result, never replaying an earlier success', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/refuse-newest', 'Start', { freshThread: true }); await started(server);
  const g1 = harness.steer('First guidance');
  const first = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  server.send({ type: 'command_lifecycle', command_uuid: first.uuid, state: 'queued' }); await g1;
  const g2 = harness.steer('Second guidance');
  const second = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  server.send({ type: 'command_lifecycle', command_uuid: second.uuid, state: 'queued' }); await g2;
  let ended = false; void running.then(() => { ended = true; });
  // R0 names no producer and is buffered behind the outstanding guidance.
  server.result({ result: 'Earlier success', queued_turn_count: 0 });
  // R1 settles the first guidance but reports a failure with another turn still
  // queued, so it is held rather than completing.
  server.result({ is_error: true, subtype: 'error_during_execution', errors: ['First guidance failed'], queued_turn_count: 1, user_message_uuid: first.uuid });
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  // The second guidance is refused,
  // collapsing its queued turn. The turn must settle from the newest result (the
  // failure), never replay the earlier buffered success.
  server.send({ type: 'command_lifecycle', command_uuid: second.uuid, state: 'refused' });
  const result = await running;
  assert.equal(result.outcome, 'failed'); assert.match(result.error!, /First guidance failed/);
});

test('refusing one observed guidance never clears unknown queued provider work', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/refuse-unknown-queue', 'Start', { freshThread: true }); await started(server);
  const g1 = harness.steer('First guidance');
  const first = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  server.send({ type: 'command_lifecycle', command_uuid: first.uuid, state: 'queued' }); await g1;
  const g2 = harness.steer('Second guidance');
  const second = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  server.send({ type: 'command_lifecycle', command_uuid: second.uuid, state: 'queued' }); await g2;
  let ended = false; void running.then(() => { ended = true; });
  // This result accounts for G1 but reports two queued turns. Only G2 is known to
  // the App; the other queue entry remains unknown and must hold the turn.
  server.result({ result: 'G1 finished', queued_turn_count: 2, user_message_uuid: first.uuid });
  server.send({ type: 'command_lifecycle', command_uuid: second.uuid, state: 'refused' });
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  server.close(1);
  assert.equal((await running).outcome, 'failed');
});

test('a queued acknowledgement arriving after its result can release that result when refused', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/late-queued-ack', 'Start', { freshThread: true }); await started(server);
  const guidance = harness.steer('Queue then refuse this guidance');
  const input = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  // The result establishes a single queued turn before the lifecycle ACK arrives.
  server.result({ result: 'Earlier work', queued_turn_count: 1 });
  server.send({ type: 'command_lifecycle', command_uuid: input.uuid, state: 'queued' }); await guidance;
  server.send({ type: 'command_lifecycle', command_uuid: input.uuid, state: 'refused' });
  const result = await running;
  assert.equal(result.outcome, 'completed'); assert.equal(result.text, 'Earlier work');
});

test('guidance sent after a queued result cannot claim its older unknown queue slot', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/future-guidance-queue', 'Start', { freshThread: true }); await started(server);
  // This queue entry belongs to provider work that predates the new guidance.
  server.result({ result: 'Older queued work', queued_turn_count: 1 });
  const guidance = harness.steer('Later guidance');
  const input = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  server.send({ type: 'command_lifecycle', command_uuid: input.uuid, state: 'queued' }); await guidance;
  server.send({ type: 'command_lifecycle', command_uuid: input.uuid, state: 'refused' });
  let ended = false; void running.then(() => { ended = true; });
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  // A result for the original provider queue is still required to finish the turn.
  server.result({ result: 'Older queued work completed' });
  assert.equal((await running).text, 'Older queued work completed');
});

test('a success received during background work cannot revive after guidance refusal', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/background-stale-result', 'Start', { freshThread: true }); await started(server);
  server.send({ type: 'system', subtype: 'task_started', task_id: 'job', description: 'Background work' });
  const guidance = harness.steer('Apply the follow-up');
  const input = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  server.result({ result: 'Foreground success while background runs' });
  server.send({ type: 'system', subtype: 'task_notification', task_id: 'job', status: 'completed', summary: 'Done' });
  server.send({ type: 'command_lifecycle', command_uuid: input.uuid, state: 'refused' });
  await assert.rejects(guidance, /did not accept the guidance/);
  let ended = false; void running.then(() => { ended = true; });
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  server.result({ result: 'Background follow-up completed' });
  assert.equal((await running).text, 'Background follow-up completed');
});

test('an acknowledgement timeout fails the turn rather than assuming delivery or completion', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/ack-timeout', 'Start', { freshThread: true }); await started(server);
  let ended = false; void running.then(() => { ended = true; });
  // Guidance is registered as outstanding the moment steer is called, before its
  // acknowledgement; a result then arrives and is buffered behind it.
  const guidance = harness.steer('Guidance that is never acknowledged');
  void guidance.catch(() => {});
  server.result({ result: 'Earlier success', queued_turn_count: 0, user_message_uuid: 'original' });
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  // The acknowledgement never arrives (requestTimeoutMs is 200 in the fixture). A
  // timeout cannot prove the provider did not receive it, so the turn fails rather
  // than releasing the earlier buffered result as a success.
  await assert.rejects(guidance, /did not acknowledge the guidance in time/);
  const result = await running;
  assert.equal(result.outcome, 'failed'); assert.match(result.error!, /delivery is unconfirmed/);
});

test('protocol failures and mismatched sessions fail the turn and terminate the process', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/protocol', 'Start', { freshThread: true }); await started(server);
  server.send({ type: 'system', subtype: 'init', session_id: 'wrong-session' });
  const result = await running; assert.equal(result.outcome, 'failed'); assert.match(result.error!, /different conversation/); assert.equal(server.closed, true);
});

test('local history fork copies discussion without a model invocation and prepares an isolated native fork', async t => {
  const one = new FakeClaude(), two = new FakeClaude(); const { harness } = await fixture(t, [one, two]);
  const running = harness.run('/work/source', 'Original discussion', { freshThread: true }); await started(one); one.result({ result: 'Original response' }); await running;
  const fork = await harness.forkThread('/work/source', one.sessionId(), '/work/destination');
  assert.notEqual(fork.thread.id, one.sessionId()); assert.equal(fork.messages.length, 2); assert.equal(two.args.length, 0);
  const followup = harness.run('/work/destination', 'Continue the fork', { threadId: fork.thread.id }); await started(two);
  assert.ok(two.args.includes('--fork-session')); assert.equal(two.args[two.args.indexOf('--resume') + 1], one.sessionId());
  two.result(); assert.equal((await followup).outcome, 'completed');
});

test('background tasks keep the process alive through foreground results and guidance', async t => {
  const { harness, server, events } = await fixture(t);
  const running = harness.run('/work/background', 'Build the application', { freshThread: true }); await started(server);
  let ended = false; void running.then(() => { ended = true; });
  server.send({ type: 'assistant', message: { id: 'launch', content: [{ type: 'tool_use', id: 'bash-build', name: 'Bash', input: { command: 'npm run build', description: 'Build application', run_in_background: true } }] } });
  server.send({ type: 'system', subtype: 'task_started', task_id: 'build-1', tool_use_id: 'bash-build', description: 'Build application', task_type: 'local_bash', session_id: server.sessionId() });
  server.send({ type: 'user', tool_use_result: { backgroundTaskId: 'build-1' }, message: { content: [{ type: 'tool_result', tool_use_id: 'bash-build', content: 'Command running in background with ID: build-1.' }] } });
  server.result({ result: 'The build is running.' });
  const guidance = harness.steer('Keep the existing output directory');
  const input = server.packets.filter(packet => packet.type === 'user').at(-1)!;
  server.send({ type: 'user', uuid: input.uuid, message: input.message }); await guidance;
  server.result({ result: 'The build is still running.', queued_turn_count: 0 });
  await new Promise(done => setTimeout(done, 10));
  assert.equal(ended, false); assert.equal(server.closed, false); assert.deepEqual(server.signals, []);
  assert.equal(events.filter(event => event.type === 'turn' && event.turnId === null).length, 0);
  assert.equal(notifications(events).get('bash-build')?.status, 'running');
  server.send({ type: 'system', subtype: 'task_progress', task_id: 'build-1', tool_use_id: 'bash-build', description: 'Build application', last_tool_name: 'Bash' });
  server.send({ type: 'system', subtype: 'task_notification', task_id: 'build-1', status: 'completed', output_file: '/tmp/build-1.output', summary: 'Build completed' });
  assert.equal(notifications(events).get('bash-build')?.status, 'completed');
  assert.deepEqual(notifications(events).get('bash-build')?.backgroundTask, { id: 'build-1', outputFile: '/tmp/build-1.output' });
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  server.result({ result: 'The build completed successfully.', user_message_uuid: input.uuid });
  assert.equal((await running).outcome, 'completed');
  assert.equal(events.filter(event => event.type === 'turn' && event.turnId === null).length, 1);
  const history = await harness.readThread('/work/background', server.sessionId());
  assert.equal(history.notifications.find(item => item.id === 'bash-build')?.status, 'completed');
});

test('automatic Bash backgrounding remains running and failed or stopped tasks retain terminal status', async t => {
  const { harness, server, events } = await fixture(t);
  const running = harness.run('/work/background-failures', 'Run checks', { freshThread: true }); await started(server);
  for (const [id, content] of [
    ['auto', 'Command did not complete within its 180s timeout and was moved to the background (ID: auto).'],
    ['explicit', 'Command running in background with ID: explicit.'],
  ]) {
    server.send({ type: 'assistant', message: { id, content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'run-checks' } }] } });
    server.send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
    assert.equal(notifications(events).get(id)?.status, 'running');
    assert.equal(notifications(events).get(id)?.backgroundTask?.id, id);
  }
  server.result(); assert.equal(server.closed, false);
  server.send({ type: 'system', subtype: 'task_notification', task_id: 'auto', status: 'failed', summary: 'Check failed' });
  server.result(); assert.equal(server.closed, false);
  server.send({ type: 'system', subtype: 'task_notification', task_id: 'explicit', status: 'stopped', summary: 'Check stopped' });
  server.send({ type: 'system', subtype: 'task_started', task_id: 'auto', description: 'Replayed start' });
  server.send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'auto', content: 'Command running in background with ID: auto.' }] } });
  server.send({ type: 'system', subtype: 'task_progress', task_id: 'explicit', description: 'Replayed progress' });
  assert.equal(notifications(events).get('auto')?.status, 'failed');
  assert.equal(notifications(events).get('explicit')?.status, 'failed');
  server.result(); assert.equal((await running).outcome, 'completed');
});

test('stopping a turn with background tasks closes the process and marks tasks failed', async t => {
  const { harness, server, events } = await fixture(t);
  const running = harness.run('/work/background-stop', 'Start a task', { freshThread: true }); await started(server);
  server.send({ type: 'system', subtype: 'task_started', task_id: 'agent-1', task_type: 'local_agent', description: 'Inspect changes' });
  server.result();
  await harness.cancel();
  assert.equal((await running).outcome, 'interrupted'); assert.equal(server.closed, true);
  const task = [...notifications(events).values()].find(item => item.backgroundTask?.id === 'agent-1');
  assert.equal(task?.category, 'agent'); assert.equal(task?.status, 'failed');
  assert.ok(server.packets.some(packet => packet.request?.subtype === 'interrupt'));
});

test('fatal provider errors with background tasks still fail and close the turn', async t => {
  const { harness, server, events } = await fixture(t);
  const running = harness.run('/work/background-error', 'Start a task', { freshThread: true }); await started(server);
  server.send({ type: 'system', subtype: 'task_started', task_id: 'job-1', description: 'Long check' });
  server.result({ is_error: true, subtype: 'error_during_execution', errors: ['Provider failed'] });
  const result = await running;
  assert.equal(result.outcome, 'failed'); assert.match(result.error!, /Provider failed/); assert.equal(server.closed, true);
  assert.equal([...notifications(events).values()].find(item => item.backgroundTask)?.status, 'failed');
});

test('foreground, awaited, and ambient tasks do not hold a completed turn open', async t => {
  const { harness, server, events } = await fixture(t);
  const running = harness.run('/work/foreground-tasks', 'Inspect files', { freshThread: true }); await started(server);
  for (const task of [
    { task_id: 'foreground', is_backgrounded: false },
    { task_id: 'awaited', is_backgrounded: true, awaited: true },
    { task_id: 'ambient', is_backgrounded: true, ambient: true },
  ]) {
    server.send({ type: 'system', subtype: 'task_started', description: 'Inspect', ...task });
    server.send({ type: 'system', subtype: 'task_progress', task_id: task.task_id, description: 'Inspecting' });
  }
  server.result(); assert.equal((await running).outcome, 'completed');
  assert.equal([...notifications(events).values()].filter(item => item.backgroundTask).length, 0);
});

test('background snapshots replace the live set and task runs reject late events', async t => {
  const { harness, server, events } = await fixture(t);
  const running = harness.run('/work/task-snapshots', 'Run the agent', { freshThread: true }); await started(server);
  server.send({ type: 'system', subtype: 'task_started', task_id: 'agent', run_id: '01', task_type: 'local_agent', is_backgrounded: false, description: 'Inspect files' });
  server.send({ type: 'system', subtype: 'task_updated', task_id: 'agent', run_id: '01', patch: { is_backgrounded: true } });
  server.result(); assert.equal(server.closed, false);
  server.send({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'agent', run_id: '01', task_type: 'local_agent', description: 'Inspect files' }] });
  server.send({ type: 'system', subtype: 'task_notification', task_id: 'agent', run_id: '01', status: 'completed', summary: 'First run finished' });
  server.send({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  server.send({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'agent', run_id: '02', task_type: 'local_agent', description: 'Continue inspecting' }] });
  server.send({ type: 'system', subtype: 'task_started', task_id: 'agent', run_id: '02', is_backgrounded: true, description: 'Continue inspecting' });
  server.send({ type: 'system', subtype: 'task_notification', task_id: 'agent', run_id: '01', status: 'completed', summary: 'Late first-run notification' });
  assert.equal([...notifications(events).values()].filter(item => item.backgroundTask?.id === 'agent' && item.status === 'running').length, 1);
  server.result(); assert.equal(server.closed, false);
  server.send({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  assert.equal([...notifications(events).values()].filter(item => item.backgroundTask && item.status === 'running').length, 0);
  server.send({ type: 'system', subtype: 'task_notification', task_id: 'agent', run_id: '02', status: 'completed', summary: 'Inspection finished' });
  server.result(); assert.equal((await running).outcome, 'completed');
  assert.equal([...notifications(events).values()].find(item => item.text === 'Inspection finished')?.status, 'completed');
});

test('a late live snapshot cannot revive a completed task or discard its final result', async t => {
  const { harness, server, events } = await fixture(t);
  const running = harness.run('/work/task-order', 'Run a check', { freshThread: true }); await started(server);
  const task = { task_id: 'build', run_id: '01', task_type: 'local_bash', description: 'Build application' };
  server.send({ type: 'assistant', message: { id: 'launch', content: [{ type: 'tool_use', id: 'bash', name: 'Bash', input: { command: 'npm run build' } }] } });
  server.send({ type: 'system', subtype: 'background_tasks_changed', tasks: [task] });
  server.send({ type: 'system', subtype: 'task_started', ...task, tool_use_id: 'bash', is_backgrounded: true });
  assert.equal(notifications(events).get('bash')?.status, 'completed');
  assert.equal([...notifications(events).values()].filter(item => item.status === 'running').length, 1);
  server.result(); assert.equal(server.closed, false);
  server.send({ type: 'system', subtype: 'task_notification', ...task, status: 'completed', summary: 'Build finished' });
  server.send({ type: 'system', subtype: 'background_tasks_changed', tasks: [task] });
  server.result({ result: 'Build complete' });
  assert.equal((await running).outcome, 'completed');
});

test('a task starting after an empty snapshot keeps the turn alive before its next snapshot', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/task-start-order', 'Start a build', { freshThread: true }); await started(server);
  server.send({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  server.send({ type: 'system', subtype: 'task_started', task_id: 'build', is_backgrounded: true, description: 'Build application' });
  server.result(); assert.equal(server.closed, false);
  server.send({ type: 'system', subtype: 'task_notification', task_id: 'build', status: 'completed', summary: 'Build complete' });
  server.result(); assert.equal((await running).outcome, 'completed');
});

test('provider turn-over prevents a short task from losing its completion follow-up', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/task-followup', 'Run a quick check', { freshThread: true }); await started(server);
  server.send({ type: 'system', subtype: 'session_state_changed', state: 'running' });
  server.send({ type: 'system', subtype: 'task_started', task_id: 'short', is_backgrounded: true, description: 'Quick check' });
  server.send({ type: 'system', subtype: 'task_notification', task_id: 'short', status: 'completed', summary: 'Check finished' });
  server.result({ result: 'The check was started.' });
  let ended = false; void running.then(() => { ended = true; });
  await new Promise(done => setTimeout(done, 10)); assert.equal(ended, false);
  server.send({ type: 'system', subtype: 'session_state_changed', state: 'running' });
  server.send({ type: 'assistant', message: { id: 'followup', content: [{ type: 'text', text: 'The check passed.' }] } });
  server.result({ result: 'The check passed.' });
  server.send({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
  assert.equal((await running).outcome, 'completed');
});

test('late task metadata preserves the final result waiting for provider idle', async t => {
  const { harness, server } = await fixture(t);
  const running = harness.run('/work/task-late-metadata', 'Build once', { freshThread: true }); await started(server);
  const task = { task_id: 'build', run_id: '01', task_type: 'local_bash', description: 'Build application' };
  server.send({ type: 'system', subtype: 'session_state_changed', state: 'running' });
  server.send({ type: 'system', subtype: 'task_started', ...task, is_backgrounded: true });
  server.result();
  server.send({ type: 'system', subtype: 'task_notification', ...task, status: 'completed', summary: 'Build finished' });
  server.result({ result: 'The build completed.' });
  server.send({ type: 'system', subtype: 'task_started', ...task, is_backgrounded: true });
  server.send({ type: 'system', subtype: 'task_progress', ...task, summary: 'Late progress' });
  server.send({ type: 'system', subtype: 'background_tasks_changed', tasks: [task] });
  server.send({ type: 'system', subtype: 'task_notification', ...task, status: 'completed', summary: 'Build finished' });
  server.send({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
  assert.equal((await running).outcome, 'completed');
});

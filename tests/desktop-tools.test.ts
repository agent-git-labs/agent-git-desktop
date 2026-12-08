import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopTools, validateToolArguments } from '../src/main/desktop-tools';

test('archive recovery is discoverable and cannot bypass desktop confirmation', () => {
  const tool = desktopTools.find(item => item.name === 'conversation_recover')!;
  assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
  assert.match(tool.description, /human confirmation/);
  assert.deepEqual(validateToolArguments('conversation_recover', {}), {});
  assert.deepEqual(validateToolArguments('conversation_recover', { id: 'conversation-1', workspacePath: '/worktree' }), { id: 'conversation-1', workspacePath: '/worktree' });
  for (const key of ['confirm', 'force', 'archive']) assert.throws(() => validateToolArguments('conversation_recover', { [key]: true }), /Unknown argument/);
});

test('MCP accepts branch naming and scoped prompts, including explicit inheritance', () => {
  const input = { workspacePath: '/work/repository', kind: 'branch-name', utterance: 'Improve navigation' };
  assert.deepEqual(validateToolArguments('ai_generate', input), input);
  const update = { draftSettings: { explanationPrompt: 'Explain the behavior by method.', branchPrompt: 'Use a feature prefix.' }, projectDraftSettings: { explanationPrompt: null, commitPrompt: null, branchPrompt: 'Use the ticket number.' } };
  assert.deepEqual(validateToolArguments('settings_write', update), update);
  for (const value of [false, 42, [], {}]) assert.throws(() => validateToolArguments('settings_write', { projectDraftSettings: { branchPrompt: value } }), /branchPrompt/);
  assert.throws(() => validateToolArguments('settings_write', { draftSettings: { branchPrompt: null } }), /branchPrompt/);
  assert.throws(() => validateToolArguments('settings_write', { draftSettings: { explanationPrompt: null } }), /explanationPrompt/);
  assert.throws(() => validateToolArguments('settings_write', { projectDraftSettings: { explanationPrompt: false } }), /explanationPrompt/);
});

test('the public tool catalog accepts complete desktop workflow arguments', () => {
  const examples: Record<string, Record<string, unknown>> = {
    ai_generate: { workspacePath: '/work/repository', kind: 'step-summary', stepIds: ['step-1'] }, ai_cancel: {},
    sidecar_settings_read: {}, sidecar_settings_write: { tier: 'smart', harness: 'claude', model: 'sonnet', effort: 'high' },
    diff_explain: { workspacePath: '/work/repository', target: { path: 'src/app.ts', stepIds: ['step-1'], mode: 'diff', side: 'after', startLine: 1, endLine: 3 } },
    diff_explanations: { workspacePath: '/work/repository' },
    diff_explanation_add: { workspacePath: '/work/repository', threadId: 'explanation-1', text: 'Explains the selected code.' },
    diff_explanation_create: { workspacePath: '/work/repository', turnId: 'turn-1', path: 'src/app.ts', text: 'Explains the main-turn change.' },
    diff_explanation_diff: { workspacePath: '/work/repository', threadId: 'explanation-1' },
    desktop_state: {}, desktop_info: {}, desktop_windows: {}, desktop_window_new: {}, desktop_capture: {}, conversation_attach: { path: '/tmp/reference.png' }, repository_list: {}, repository_open: { path: '/work/repository' },
    repository_open_project: { path: '/work/another-project' }, repository_navigate: { direction: 'previous' }, repository_clone: { url: 'https://github.com/example/repository.git', destination: '/work/clone' },
    repository_refresh: { workspacePath: '/work/repository' }, branch_list: {}, branch_create: { name: 'feature/mcp' }, branch_switch: { name: 'main', mode: 'carry' },
    conversation_list: {}, conversation_new: {}, conversation_select: { id: 'conversation-1' }, conversation_recover: { id: 'conversation-1' }, conversation_read: {},
    conversation_fork: { stepId: 'step-1' }, conversation_delete: { id: 'conversation-1', removeWorktree: false },
    step_list: {}, step_select: { stepIds: ['step-1'], path: 'src/app.ts' }, step_navigate: { direction: 'last' }, step_create: { title: 'Record edits' },
    step_summary_set: { stepId: 'step-1', summary: 'Explain the desktop API' }, diff_read: { stepIds: [], path: 'src/app.ts' },
    diff_read_through: { stepId: 'step-1' },
    diff_comment_set: { stepId: 'step-1', path: 'src/app.ts', comment: 'Adds desktop control.' }, diff_comment_generate: { stepIds: ['step-1'] },
    file_read: { path: 'src/app.ts' }, file_open: { path: 'src/app.ts', mode: 'diff' },
    git_commit: { stepIds: ['step-1'], message: 'Add desktop controls' }, git_operation: { operation: 'push' },
    pull_request_list: {}, pull_request_create: { title: 'Add desktop controls', body: 'Expose the application through MCP.', draft: true },
    agent_send: { prompt: 'Review this change.', model: 'codex', effort: 'high', attachmentIds: ['image-1'], snippets: [{ path: 'src/app.ts', side: 'after', stepIds: ['step-1'], startLine: 3, endLine: 4, text: 'const value = 1;\nexport { value };', question: 'Why is this exported?' }] },
    agent_steer: { prompt: 'Keep the current API.', queuedId: 'queued-1' }, agent_resolve_conflict: { workspacePath: '/work/repository', stepId: 'step-1' }, agent_rebase: { workspacePath: '/work/repository' },
    agent_stop: {}, agent_queue_remove: { id: 'queued-1' }, operation_list: {}, operation_cancel: { id: 'operation-1' },
    agent_queue_edit: { id: 'queued-1', prompt: 'Updated guidance', attachmentIds: [] }, agent_queue_move: { id: 'queued-2', beforeId: 'queued-1' }, caffeine_set: { enabled: true },
    branch_delete: { name: 'feature/old', deleteRemote: true }, conversation_runtimes: {}, pull_request_resolve: { workspacePath: '/work/repository', number: 42 },
    commit_signing_read: { workspacePath: '/work/repository' }, commit_signing_write: { workspacePath: '/work/repository', enabled: true, format: 'ssh', key: '/Users/me/.ssh/signing.pub', program: '' },
    memory_list: { scope: 'global' }, memory_read: { scope: 'repo', key: 'architecture' },
    memory_write: { scope: 'conversation', key: 'decisions', content: 'Use the desktop MCP.', expectedUpdatedAt: '2026-12-04T10:00:00.000Z' },
    memory_delete: { scope: 'conversation', key: 'obsolete' }, settings_read: {},
    secret_list: {}, secret_set: { name: 'DISCORD_BOT_TOKEN', value: 'token' }, secret_env_file: { workspacePath: '/work/repository', names: ['DISCORD_BOT_TOKEN'] },
    settings_write: { language: 'zh-CN', theme: 'dark', customCss: ':root { --color-accent: #abcdef; }', sendShortcut: 'enter', draftSettings: { commitPrompt: 'Write in Chinese.', prPrompt: 'Write in German.' } },
    view_show: { panel: 'settings' }, ask_user: { question: 'Which target branch should I use?', options: [{ label: 'main', description: 'The default branch.' }] },
    repository_forget: { path: '/work/old' }, conversation_search: { query: 'implementation' }, conversation_rename: { id: 'conversation-1', title: 'Review workflow' }, conversation_export: {},
    step_expand: { stepId: 'commit:abc', expanded: true }, file_list: { query: 'src/' }, file_preview: { path: 'image.png' }, editor_tabs: {}, editor_tab_select: { path: 'src/app.ts' }, editor_tab_close: { others: true }, editor_save: {}, file_quick_open: { query: 'App' },
    github_hosts: {}, github_host_add: { host: 'github.example.com' }, github_login_start: { host: 'github.com' }, github_login_status: { id: 'login-1' }, github_login_cancel: { id: 'login-1' }, github_cli: { args: ['pr', 'list'], intent: 'read' },
    pipeline_list: {}, pipeline_read: { id: '12' }, pipeline_logs: { id: '12', failedOnly: true }, pull_request_checks: { number: '42' },
    agent_models: { harness: 'claude' }, agent_harness_set: { harness: 'claude' }, agent_settings_read: {}, agent_settings_write: { model: 'model-a', effort: 'high' }, agent_queue_hold: { id: 'queue-1', editing: true }, agent_approval_read: {}, agent_approval_answer: { id: 'question-1', answer: 'Use the existing API.' }, caffeine_read: {},
    bridge_list: {}, bridge_configure: { name: 'Development', provider: 'slack', channelId: 'C123', credentialEnv: 'SLACK_BOT_TOKEN', workspacePath: '/work/conversation', conversationId: 'conversation-1' }, bridge_remove: { id: 'bridge-1' }, bridge_test: { id: 'bridge-1' }, bridge_sync: { id: 'bridge-1' }, bridge_messages: { id: 'bridge-1' }, bridge_send: { id: 'bridge-1', text: 'The review is ready.' }, bridge_import: { id: 'bridge-1', messageId: 'message-1', action: 'queue' }, bridge_edit: { id: 'bridge-1', externalId: '123456789012345678', text: 'Updated message.' }, bridge_sync_status: {}, bridge_listen: { id: 'bridge-1', listening: true },
    bridge_discord_guilds: { credentialEnv: 'DISCORD_BOT_TOKEN' },
    bridge_discord_channels: { credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '123456789012345678' },
    bridge_discord_channel_ensure: { credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '123456789012345678', name: 'agent-git', create: false },
    bridge_discord_settings_read: {},
    bridge_discord_settings_write: { credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '123456789012345678', mode: 'compact', channelId: '987654321098765432', includeHistory: true },
    bridge_discord_connect: { workspacePath: '/work/conversation', conversationId: 'conversation-1' },
    bridge_discord_disconnect: { workspacePath: '/work/conversation', conversationId: 'conversation-1' },
    bridge_discord_status: { workspacePath: '/work/conversation', conversationId: 'conversation-1' },
  };
  assert.deepEqual(desktopTools.map(tool => tool.name).sort(), Object.keys(examples).sort());
  for (const [name, args] of Object.entries(examples)) {
    assert.deepEqual(validateToolArguments(name, args), args, name);
    assert.deepEqual(validateToolArguments(name, { ...args, windowId: 42 }), { ...args, windowId: 42 }, `${name} accepts an explicit window`);
    for (const windowId of [0, -1, 1.5, '42', null, false, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => validateToolArguments(name, { ...args, windowId }), /arguments.windowId/, `${name}: ${String(windowId)}`);
    }
  }
});

test('catalog entries are uniquely named and expose strict serializable MCP schemas', () => {
  assert.equal(new Set(desktopTools.map(tool => tool.name)).size, desktopTools.length);
  for (const tool of desktopTools) {
    assert.match(tool.name, /^[a-z][a-z0-9_]+$/);
    assert.ok(tool.description.trim(), tool.name);
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.deepEqual(JSON.parse(JSON.stringify(tool)), tool);
    for (const name of tool.inputSchema.required as string[]) assert.ok(Object.hasOwn(tool.inputSchema.properties as object, name), `${tool.name}.${name}`);
  }
});

test('inspection tools are marked read-only and publishing tools disclose external effects', () => {
  const annotation = (name: string) => desktopTools.find(tool => tool.name === name)!.annotations;
  for (const name of ['desktop_state', 'desktop_windows', 'repository_list', 'branch_list', 'conversation_list', 'conversation_read', 'step_list', 'diff_read', 'file_read', 'operation_list', 'memory_list', 'memory_read', 'settings_read', 'sidecar_settings_read']) {
    assert.deepEqual(annotation(name), { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, name);
  }
  for (const name of ['repository_clone', 'git_operation', 'pull_request_create', 'agent_send']) {
    assert.deepEqual(annotation(name), { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, name);
  }
  assert.deepEqual(annotation('pull_request_list'), { readOnlyHint: true, destructiveHint: false, openWorldHint: true });
  assert.deepEqual(annotation('desktop_window_new'), { readOnlyHint: false, destructiveHint: false, openWorldHint: false });
  for (const name of ['step_summary_set', 'diff_comment_set', 'memory_write', 'memory_delete', 'settings_write']) assert.equal(annotation(name).readOnlyHint, false, name);
});

test('tools added for desktop parity disclose their effects and validate their inputs', () => {
  const annotation = (name: string) => desktopTools.find(tool => tool.name === name)!.annotations;
  assert.deepEqual(annotation('conversation_runtimes'), { readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  for (const name of ['branch_delete', 'pull_request_resolve', 'agent_resolve_conflict', 'agent_rebase']) {
    assert.deepEqual(annotation(name), { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, name);
  }
  for (const number of [0, -1, 1.5, '42', null]) assert.throws(() => validateToolArguments('pull_request_resolve', { number }), /arguments.number/, String(number));
  assert.throws(() => validateToolArguments('branch_delete', { name: 'feature/old', deleteRemote: 'yes' }), /arguments.deleteRemote/);
  assert.throws(() => validateToolArguments('agent_resolve_conflict', {}), /arguments.stepId is required/);
  assert.throws(() => validateToolArguments('agent_queue_move', { beforeId: 'queued-1' }), /arguments.id is required/);
  const snippet = { path: 'src/app.ts', side: 'file', startLine: 1, endLine: 1, text: 'value' };
  assert.deepEqual(validateToolArguments('agent_steer', { prompt: 'Look here.', snippets: [snippet], attachmentIds: ['image-1'] }), { prompt: 'Look here.', snippets: [snippet], attachmentIds: ['image-1'] });
  for (const invalid of [{ ...snippet, side: 'middle' }, { ...snippet, startLine: 0 }, { ...snippet, id: 'caller-chosen' }, { path: 'src/app.ts', side: 'file', startLine: 1, endLine: 1 }]) {
    assert.throws(() => validateToolArguments('agent_send', { prompt: 'Review.', snippets: [invalid] }), /snippets/, JSON.stringify(invalid));
  }
  assert.throws(() => validateToolArguments('agent_send', { prompt: 'Review.', snippets: Array.from({ length: 21 }, () => snippet) }), /at most 20/);
  for (const panel of ['approvals', 'appearance', 'profile']) assert.deepEqual(validateToolArguments('view_show', { panel }), { panel });
});

test('MCP has no direct file write, so an agent edit is never recorded as a human Step', () => {
  // An MCP write recorded a human Step per call even when the turn's agent made it. Agents edit with their
  // native tools instead, and the turn's single agent Step records the changes.
  const names = new Set(desktopTools.map(tool => tool.name));
  for (const name of ['file_write', 'file_save', 'file_edit', 'file_create']) assert.equal(names.has(name), false, name);
  assert.throws(() => validateToolArguments('file_write', { path: 'src/app.ts', content: 'x' }), /Unknown desktop tool/);
});

test('Discord MCP settings use the shared defaults and separate local configuration from external publication', () => {
  const annotation = (name: string) => desktopTools.find(tool => tool.name === name)!.annotations;
  for (const name of ['bridge_discord_settings_read', 'bridge_discord_status', 'bridge_list', 'bridge_sync_status']) {
    assert.deepEqual(annotation(name), { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, name);
  }
  assert.deepEqual(annotation('bridge_discord_settings_write'), { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
  for (const name of ['bridge_discord_connect', 'bridge_discord_disconnect', 'bridge_listen', 'bridge_edit']) {
    assert.deepEqual(annotation(name), { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, name);
  }
  const settings = { credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '123456789012345678', mode: 'channel' };
  assert.deepEqual(validateToolArguments('bridge_discord_settings_write', settings), settings);
  const compact = { ...settings, mode: 'compact', channelId: '987654321098765432', includeHistory: false };
  assert.deepEqual(validateToolArguments('bridge_discord_settings_write', compact), compact);
  for (const required of ['credentialEnv', 'guildId', 'mode']) {
    const missing: Record<string, unknown> = { ...settings };
    delete missing[required];
    assert.throws(() => validateToolArguments('bridge_discord_settings_write', missing), /is required/, required);
  }
  for (const patch of [{ mode: 'thread' }, { mode: 'inbound' }, { includeHistory: 'true' }, { channelId: 123 }, { guildId: 123 }]) {
    assert.throws(() => validateToolArguments('bridge_discord_settings_write', { ...settings, ...patch }), /Invalid argument/);
  }
  for (const extra of [{ token: 'secret' }, { autoSync: { enabled: true } }, { uploadState: 'enabled' }, { confirmed: true }]) {
    assert.throws(() => validateToolArguments('bridge_discord_settings_write', { ...settings, ...extra }), /Unknown argument/);
  }
});

test('Discord connection calls require an exact local conversation and cannot supply remote consent or names', () => {
  const context = { workspacePath: '/work/conversation', conversationId: 'conversation-1' };
  for (const name of ['bridge_discord_connect', 'bridge_discord_disconnect', 'bridge_discord_status']) {
    assert.deepEqual(validateToolArguments(name, context), context);
    for (const input of [{}, { workspacePath: context.workspacePath }, { conversationId: context.conversationId }]) {
      assert.throws(() => validateToolArguments(name, input), /is required/, name);
    }
    for (const extra of [{ title: 'Remote title' }, { projectName: 'Other project' }, { confirmed: true }, { confirmation: 'upload' }, { uploadState: 'enabled' }, { guildId: '123' }, { channelId: '456' }]) {
      assert.throws(() => validateToolArguments(name, { ...context, ...extra }), /Unknown argument/, name);
    }
  }
});

test('legacy bridge configuration cannot create a second Discord binding or enable its former approval relay', () => {
  const legacy = { name: 'Development', credentialEnv: 'SLACK_BOT_TOKEN', channelId: 'C123' };
  for (const provider of ['slack', 'teams', 'teams-webhook']) {
    const input = { ...legacy, provider };
    assert.deepEqual(validateToolArguments('bridge_configure', input), input);
  }
  assert.throws(() => validateToolArguments('bridge_configure', { ...legacy, provider: 'discord' }), /arguments.provider/);
  assert.throws(() => validateToolArguments('bridge_configure', { ...legacy, provider: 'slack', approvalRelay: { enabled: true } }), /Unknown argument: arguments.approvalRelay/);
});

test('unknown tools, extra arguments, and missing required values are rejected', () => {
  assert.throws(() => validateToolArguments('shell_execute', {}), /Unknown desktop tool/);
  assert.throws(() => validateToolArguments('approval_mode_set', { mode: 'approve-for-me' }), /Unknown desktop tool/);
  assert.throws(() => validateToolArguments('approval_default_set', { defaultMode: 'approve-for-me' }), /Unknown desktop tool/);
  assert.throws(() => validateToolArguments('desktop_state', { command: 'git reset' }), /Unknown argument: arguments.command/);
  assert.throws(() => validateToolArguments('git_operation', { operation: 'push', force: true }), /Unknown argument: arguments.force/);
  assert.throws(() => validateToolArguments('branch_switch', { name: 'main' }), /arguments.mode is required/);
  assert.throws(() => validateToolArguments('memory_read', { key: 'notes' }), /arguments.scope is required/);
  assert.throws(() => validateToolArguments('memory_read', { scope: 'repo' }), /arguments.key is required/);
  assert.throws(() => validateToolArguments('repository_open', Object.create({ path: '/inherited' })), /arguments.path is required/);
  assert.throws(() => validateToolArguments('settings_read', JSON.parse('{"__proto__":{}}')), /Unknown argument/);
  assert.throws(() => validateToolArguments('settings_write', { defaultMode: 'approve-for-me' }), /Unknown argument: arguments.defaultMode/);
  assert.throws(() => validateToolArguments('settings_write', { approvalMode: 'approve-for-me' }), /Unknown argument: arguments.approvalMode/);
  assert.throws(() => validateToolArguments('sidecar_settings_write', { harness: 'claude' }), /arguments.tier is required/);
  assert.throws(() => validateToolArguments('sidecar_settings_write', { harness: 'codex', tier: 'fast' }), /arguments.tier/);
  assert.throws(() => validateToolArguments('sidecar_settings_write', { tier: 'smart', harness: 'other' }), /arguments.harness/);
});

test('DF-033: MCP has no permission-mode or default-permission writer', () => {
  const names = new Set(desktopTools.map(tool => tool.name));
  for (const name of ['approvals_mode', 'approval_mode_write', 'approval_settings_write', 'default_permission_write', 'conversation_permission_write']) assert.equal(names.has(name), false, name);
  // `settings_write` is deliberately a narrow appearance/input schema. Unknown keys must fail
  // before router dispatch, so it cannot become a generic preference or policy write channel.
  for (const input of [
    { mode: 'approve-for-me' },
    { approvalMode: 'approve-for-me' },
    { permissionMode: 'approve-for-me' },
    { defaultPermission: 'approve-for-me' },
    { defaultApprovalMode: 'approve-for-me' },
  ]) assert.throws(() => validateToolArguments('settings_write', input), /Unknown argument/, JSON.stringify(input));
});

test('arguments must be objects and values are never coerced', () => {
  for (const input of [[], 'settings', true, 1]) assert.throws(() => validateToolArguments('settings_read', input), /must be an object/);
  for (const path of [null, undefined, 42, false, [], {}, new String('src/file.ts')]) assert.throws(() => validateToolArguments('file_read', { path }), /Invalid argument/);
  assert.throws(() => validateToolArguments('pull_request_create', { title: 'Title', body: '', draft: 'false' }), /arguments.draft/);
  assert.deepEqual(validateToolArguments('pull_request_create', { title: 'Title', body: '', draft: false }), { title: 'Title', body: '', draft: false });
  assert.deepEqual(validateToolArguments('settings_read', undefined), {});
});

test('navigation, branch behavior, memory scopes, and settings only accept documented enums', () => {
  const invalid: [string, Record<string, unknown>][] = [
    ['repository_navigate', { direction: 'first' }], ['step_navigate', { direction: 'back' }],
    ['branch_switch', { name: 'main', mode: 'discard' }], ['file_open', { path: 'src/app.ts', mode: 'write' }],
    ['git_operation', { operation: 'force-push' }], ['memory_list', { scope: 'workspace' }],
    ['memory_write', { scope: 'session', key: 'notes', content: '' }],
    ['settings_write', { language: 'fr' }], ['settings_write', { theme: 'blue' }], ['settings_write', { sendShortcut: 'shift-enter' }],
    ['view_show', { panel: 'terminal' }],
  ];
  for (const [name, input] of invalid) assert.throws(() => validateToolArguments(name, input), /Invalid argument/, name);
  for (const scope of ['conversation', 'repo', 'global']) assert.deepEqual(validateToolArguments('memory_list', { scope }), { scope });
  for (const mode of ['carry', 'hide']) assert.deepEqual(validateToolArguments('branch_switch', { name: 'main', mode }), { name: 'main', mode });
  for (const panel of ['pipelines', 'prs', 'github']) assert.deepEqual(validateToolArguments('view_show', { panel }), { panel });
});

test('Step arrays are bounded and each ID must be text', () => {
  assert.deepEqual(validateToolArguments('step_select', { stepIds: [] }), { stepIds: [] });
  const maximum = Array.from({ length: 256 }, (_, index) => `step-${index}`);
  assert.deepEqual(validateToolArguments('step_select', { stepIds: maximum }), { stepIds: maximum });
  assert.throws(() => validateToolArguments('step_select', { stepIds: [...maximum, 'extra'] }), /at most 256/);
  for (const stepIds of ['step-1', null, {}, [1], ['step-1', false], [undefined]]) assert.throws(() => validateToolArguments('step_select', { stepIds }), /array|Invalid argument/);
});

test('branch creation accepts independent optional base and carry choices without coercion', () => {
  for (const base of [undefined, 'current', 'main']) for (const carry of [undefined, true, false]) {
    const args = { name: 'feature/mcp', ...(base === undefined ? {} : { base }), ...(carry === undefined ? {} : { carry }) };
    assert.deepEqual(validateToolArguments('branch_create', args), args);
  }
  for (const base of ['HEAD', 'origin/main', 'feature/other', '', null, false]) {
    assert.throws(() => validateToolArguments('branch_create', { name: 'feature/mcp', base }), /arguments.base/);
  }
  for (const carry of ['false', 0, null]) {
    assert.throws(() => validateToolArguments('branch_create', { name: 'feature/mcp', carry }), /arguments.carry/);
  }
});

test('PR creation accepts a target branch and requires an explicit draft choice', () => {
  for (const draft of [true, false]) {
    const args = { title: 'Add desktop controls', body: 'Expose the application through MCP.\n\nValidation: local tests.', base: 'release/2026', draft, workspacePath: '/work/repository' };
    assert.deepEqual(validateToolArguments('pull_request_create', args), args);
  }
  assert.throws(() => validateToolArguments('pull_request_create', { title: 'Title', body: '' }), /arguments.draft is required/);
  assert.throws(() => validateToolArguments('pull_request_create', { title: 'Title', body: '', draft: false, base: true }), /arguments.base/);
});

test('sidecar action assignments accept empty sets and reject unknown or duplicate actions', () => {
  for (const actions of [[], ['explanation'], ['step-review', 'conversation-title', 'commit-message']]) {
    const args = { harness: 'codex', tier: 'smart', actions };
    assert.deepEqual(validateToolArguments('sidecar_settings_write', args), args);
  }
  for (const actions of [['unknown'], ['explanation', 'explanation'], [false], null]) {
    assert.throws(() => validateToolArguments('sidecar_settings_write', { harness: 'codex', tier: 'smart', actions }));
  }
});

test('sidecar automatic settings validate every boolean map entry', () => {
  for (const automatic of [{}, { explanation: true }, { 'step-review': false, 'conversation-title': true }]) {
    const args = { harness: 'codex', tier: 'smart', automatic };
    assert.deepEqual(validateToolArguments('sidecar_settings_write', args), args);
  }
  for (const value of ['true', 1, null, [], {}, undefined]) {
    assert.throws(() => validateToolArguments('sidecar_settings_write', {
      harness: 'codex', tier: 'smart', automatic: { explanation: true, 'step-review': value },
    }), /Invalid argument: arguments.automatic.step-review/);
  }
  assert.throws(() => validateToolArguments('sidecar_settings_write', {
    harness: 'codex', tier: 'smart', automatic: { explanation: true }, extra: true,
  }), /Unknown argument: arguments.extra/);
});

test('text payloads preserve Unicode and newlines but reject NUL and oversized content', () => {
  const args = { scope: 'conversation', key: '决定', content: '通过 MCP 操作桌面。\nMemory is read on demand.' };
  assert.deepEqual(validateToolArguments('memory_write', args), args);
  for (const input of [{ path: 'src/\0app.ts' }, { path: 'src/app.ts', workspacePath: '/work/\0repo' }]) assert.throws(() => validateToolArguments('file_read', input), /Invalid argument/);
  assert.throws(() => validateToolArguments('step_select', { stepIds: ['step\0one'] }), /Invalid argument/);
  assert.throws(() => validateToolArguments('memory_write', { ...args, content: 'x'.repeat(6 * 1024 * 1024 + 1) }), /arguments.content/);
});

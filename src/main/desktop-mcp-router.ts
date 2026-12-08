import { validateToolArguments } from './desktop-tools';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { t } from './i18n';
import type { ConversationRegistry } from './conversation-registry';
import type { ConversationRuntime } from './conversation-runtime';
import type { DesktopMcpContext } from './mcp-bridge';
import type { UserQuestionInput } from './user-questions';
import type { AgentEvent, ApprovalRequest, Repository } from '../shared/types';
import type { ApprovalTarget } from '../shared/approval-types';

// Above this canonical argument size the rule and Smart target is omitted, since remembered
// exact rules and Smart evidence must be based on the complete input. Full permission retains
// its existing user-authorized behavior for targets that cannot be automatically evaluated.
const MAX_EXTERNAL_TARGET_BYTES = 8_000;

const navigation = new Set(['repository_open', 'repository_navigate', 'repository_clone', 'branch_create', 'branch_switch', 'branch_delete', 'conversation_new', 'conversation_select', 'conversation_recover', 'conversation_fork', 'conversation_delete', 'pull_request_resolve']);
const humanNavigation = new Set(['conversation_new', 'conversation_select', 'conversation_recover', 'repository_open', 'repository_navigate', 'pull_request_resolve']);
const idleTools = new Set([...navigation, 'step_create', 'diff_comment_generate', 'git_commit', 'git_operation', 'pull_request_create']);
const discordConversationTools = new Set(['bridge_discord_connect', 'bridge_discord_status', 'bridge_discord_disconnect']);
const liveTools = new Set(['desktop_state', 'desktop_capture', 'branch_list', 'conversation_list', 'conversation_read', 'step_list', 'step_select', 'step_navigate', 'step_summary_set', 'diff_read', 'diff_read_through', 'diff_comment_set', 'diff_explanation_create', 'file_read', 'file_open', 'memory_list', 'memory_read', 'memory_write', 'memory_delete', 'view_show', 'pull_request_list', 'file_list', 'file_preview', 'editor_tabs', 'editor_tab_select', 'editor_tab_close', 'editor_save', 'step_expand', 'conversation_search', 'conversation_rename', 'conversation_export', 'conversation_attach', 'pipeline_list', 'pipeline_read', 'pipeline_logs', 'pull_request_checks', 'secret_list', 'secret_set', 'secret_env_file']);
const operationTools = new Set(['operation_list', 'operation_cancel']);
/** Local window discovery and creation never save an editor or wait for an agent turn. */
const windowTools = new Set(['desktop_windows', 'desktop_window_new', 'repository_open_project']);
/**
 * Navigation and selection tools that are not themselves gated but whose renderer handler calls
 * saveEditor first (App.tsx `open` and the `select`/`save`/`tab-close` view actions). With a dirty
 * editor they would silently persist that text and record a human Step. An untrusted external
 * caller is therefore refused while the captured view is dirty, so no write happens without
 * confirmation; the trusted harness, whose own tool call is already CLI-confirmed, is unaffected.
 */
const navigationMayPersist = new Set(['repository_open', 'repository_navigate', 'conversation_new', 'conversation_select', 'conversation_recover', 'pull_request_resolve', 'step_select', 'step_navigate', 'agent_resolve_conflict', 'file_open', 'view_show']);
/**
 * Control-plane tools that drive or inspect the turn, approvals, and queue. They must stay
 * reachable even while a non-agent initialization holds `busy` with an idle agent phase, so a
 * human can always relay an answer or cancel; blocking them would reproduce the DF-017 deadlock.
 */
const controlPlane = new Set(['agent_stop', 'agent_steer', 'agent_send', 'agent_approval_answer', 'agent_queue_remove', 'agent_queue_edit', 'agent_queue_hold', 'agent_queue_move', 'ai_cancel']);
/**
 * Genuinely read-only observation. These never change code, local data, or an external
 * system, so they stay usable even while a non-agent workspace initialization or capture
 * holds `busy` with an idle agent phase (DF-017), and they never require external confirmation.
 */
const readOnlyTools = new Set(['bridge_discord_settings_read', 'bridge_discord_status', 'desktop_state', 'desktop_info', 'desktop_windows', 'desktop_capture', 'repository_list', 'branch_list', 'conversation_list', 'conversation_runtimes', 'conversation_read', 'conversation_search', 'step_list', 'diff_read', 'diff_read_through', 'diff_explanations', 'diff_explanation_diff', 'file_read', 'file_list', 'file_preview', 'editor_tabs', 'memory_list', 'memory_read', 'settings_read', 'agent_models', 'commit_signing_read', 'agent_settings_read', 'sidecar_settings_read', 'caffeine_read', 'github_hosts', 'github_login_status', 'pull_request_list', 'pull_request_checks', 'pipeline_list', 'pipeline_read', 'pipeline_logs', 'bridge_list', 'bridge_test', 'bridge_messages', 'operation_list', 'agent_approval_read', 'secret_list', 'bridge_sync_status', 'bridge_discord_guilds', 'bridge_discord_channels']);
/**
 * Mutations that change code, local data, or an external system. An external MCP client has
 * no harness `can_use_tool` gate of its own, so these are confirmed through the desktop
 * approval coordinator before they run. Included are the editor tools that persist text
 * (`editor_save`, `editor_tab_close`, `editor_tab_select` all save first) and
 * `repository_forget`, which changes stored preferences. Navigation and selection whose renderer
 * handler saves a dirty editor is absent here but guarded separately by `navigationMayPersist`,
 * which refuses an untrusted caller while the view is dirty rather than writing on its behalf.
 * Agent turn/queue control owns its own guards, so gating it would risk the read/answer/state
 * deadlock DF-017 warns against. `github_cli` is confirmed only when its intent is `write`.
 */
const gatedMutations = new Set(['bridge_discord_settings_write', 'bridge_discord_connect', 'bridge_discord_disconnect', 'ai_generate', 'diff_explain', 'diff_explanation_add', 'diff_explanation_create', 'repository_clone', 'repository_forget', 'branch_create', 'branch_switch', 'branch_delete', 'pull_request_resolve', 'conversation_rename', 'conversation_export', 'conversation_attach', 'conversation_fork', 'conversation_delete', 'step_create', 'step_summary_set', 'diff_comment_set', 'diff_comment_generate', 'editor_tab_select', 'editor_tab_close', 'editor_save', 'git_commit', 'git_operation', 'pull_request_create', 'github_host_add', 'github_login_start', 'commit_signing_write', 'agent_settings_write', 'sidecar_settings_write', 'agent_harness_set', 'caffeine_set', 'bridge_configure', 'bridge_listen', 'bridge_remove', 'bridge_sync', 'bridge_send', 'bridge_import', 'memory_write', 'memory_delete', 'settings_write', 'secret_set', 'secret_env_file', 'file_write', 'bridge_edit', 'bridge_discord_channel_ensure']);

/** Archived data may be inspected and copied, but cannot resume an editable timeline. */
const archiveMutations = new Set(['ai_generate', 'diff_explain', 'diff_explanation_add', 'diff_explanation_create', 'branch_create', 'branch_delete', 'pull_request_resolve', 'conversation_rename', 'conversation_attach', 'conversation_fork', 'step_create', 'step_summary_set', 'diff_comment_set', 'diff_comment_generate', 'editor_save', 'git_commit', 'git_operation', 'pull_request_create', 'commit_signing_write', 'agent_harness_set', 'agent_send', 'agent_steer', 'agent_resolve_conflict', 'agent_rebase', 'bridge_import', 'secret_env_file']);
export function assertArchiveMcpAccess(archived: unknown, name: string, args: Record<string, any>): void {
  if (archived && (archiveMutations.has(name) || name === 'branch_switch' && args.mode === 'carry' || name === 'github_cli' && args.intent === 'write' || ['memory_write', 'memory_delete'].includes(name) && args.scope === 'conversation')) throw new Error(t('repo.archivedReadOnly'));
}

interface RouterDependencies {
  runtimes: ConversationRegistry;
  execute(name: string, args: Record<string, any>, options?: { noSaveNavigation?: boolean }): Promise<unknown>;
  emit(event: AgentEvent): void;
  idle(runtime: ConversationRuntime): void;
  /** True when the MCP context carries the capability of a desktop-launched, already CLI-gated harness. */
  trusted(context?: DesktopMcpContext): boolean;
  /** Resolves a registered Discord target without changing the caller or foreground selection. */
  validateDiscordTarget?(expected: { workspacePath: string; conversationId: string }): Promise<void>;
}
/** Validates and schedules MCP calls without coupling the transport to Electron handlers. */
export class DesktopMcpRouter {
  constructor(private readonly deps: RouterDependencies) {}

  dispatch = async (name: string, input: Record<string, unknown>, context?: DesktopMcpContext, signal?: AbortSignal): Promise<unknown> => {
    const { runtimes } = this.deps;
    const current = context?.workspacePath ? runtimes.get(context.workspacePath) : runtimes.selected;
    if (context?.workspacePath && !current) throw new Error(t('system.conversationChanged'));
    return runtimes.within(current, () => this.scoped(name, input, context, signal));
  };

  private async scoped(name: string, input: Record<string, unknown>, context?: DesktopMcpContext, signal?: AbortSignal): Promise<unknown> {
    const { runtimes, execute, emit } = this.deps;
    const args = validateToolArguments(name, input);
    // A desktop-launched agent may not relay its own answer. A session capability without a
    // workspace is not trusted for mutations, but it is still agent-originated for this rule.
    if (name === 'agent_approval_answer' && (context?.workspacePath || context?.session)) throw new Error('The active agent cannot approve or answer its own pending human request. Use the desktop or a human-operated external client.');
    if (discordConversationTools.has(name)) return this.discordTarget(name, args, context, signal);
    if (context?.workspacePath && args.workspacePath && context.workspacePath !== args.workspacePath) throw new Error(t('system.conversationChanged'));
    const expected = context?.workspacePath ?? args.workspacePath;
    const current = runtimes.current;
    const checkArchive = () => assertArchiveMcpAccess(current?.conversations.repository.archived, name, args);
    const checkWorkspace = () => {
      if (!operationTools.has(name) && expected && expected !== runtimes.workspace.repository.currentPath) throw new Error(t('system.conversationChanged'));
    };
    checkWorkspace();
    checkArchive();
    const trusted = this.deps.trusted(context);
    // Navigation whose renderer handler saves a dirty editor would persist text without
    // confirmation. An untrusted caller is refused while the captured view is dirty, matching the
    // existing deferred-mutation stale-editor guard, rather than silently writing on its behalf.
    if (!trusted && navigationMayPersist.has(name) && current?.view.workspacePath === current?.conversations.repository.currentPath && current?.view.dirty) throw new Error(t('repo.staleEditor'));
    // A caller is trusted only if it presents the desktop-launched harness capability, never
    // merely by supplying a workspace context, which any bearer-token client can self-assert.
    // Every mutation from an untrusted client is confirmed; a read or UI navigation is not.
    const mutation = gatedMutations.has(name) || (name === 'github_cli' && args.intent === 'write');
    if (mutation && !trusted) {
      // A mutation with no live conversation would otherwise reach the global execute path
      // below and run unconfirmed. There is no approval context to confirm against, so it is
      // refused outright; a desktop-launched harness always runs inside a conversation.
      if (!current) throw new Error(t('system.approvalRequiresConversation'));
      const decision = await current.approvalCoordinator.gate(buildExternalRequest(name, args), signal);
      if (decision !== 'allow') throw new Error(t('system.approvalDeclined'));
      if (!runtimes.contains(current)) throw new Error(t('system.conversationChanged'));
      checkWorkspace();
      checkArchive();
    }
    if (!current) {
      if (signal?.aborted) throw new Error(t('system.conversationChanged'));
      return execute(name, args);
    }
    if (context?.workspacePath && name === 'operation_list') return current.operations.list();
    if (context?.workspacePath && name === 'operation_cancel') return current.operations.cancel(args.id);
    if (name === 'ask_user') {
      if (current.stopRequested || !['starting', 'running'].includes(current.agentSession.state.phase)) throw new Error('Questions require an active agent turn.');
      return current.userQuestions.ask(args as unknown as UserQuestionInput, current.conversations.context(), signal);
    }
    const captured = current.conversations.repository.currentPath;
    // Re-checked at the moment of execution, not only when the gate resolved: a deferred operation
    // can drain long afterwards, by which time the runtime may be removed or the caller gone.
    const stillValid = () => {
      if (signal?.aborted) throw new Error(t('system.conversationChanged'));
      if (!runtimes.contains(current)) throw new Error(t('system.conversationChanged'));
    };
    const run = async () => {
      stillValid();
      checkWorkspace();
      checkArchive();
      const result = await execute(name, args, { noSaveNavigation: !trusted && navigationMayPersist.has(name) });
      if (context?.workspacePath && name === 'desktop_state' && result && typeof result === 'object') {
        return { ...result, operations: current.operations.list() };
      }
      if (result && typeof result === 'object' && 'path' in result && 'steps' in result) {
        const presented = runtimes.workspace.present(result as Repository);
        if (!navigation.has(name)) emit({ type: 'repository', repository: presented });
        return presented;
      }
      return result;
    };
    if (windowTools.has(name) || !context?.workspacePath && humanNavigation.has(name)) return run();
    // Removing a different conversation neither changes this caller's workspace nor needs its
    // agent to be idle. The main process protects the target runtime instead; queueing here
    // would make cleanup waits look like foreground agent work.
    const deleteTarget = name === 'conversation_delete'
      ? await runtimes.workspace.worktrees.get(runtimes.workspace.root, args.id)
      : undefined;
    const backgroundConversationDelete = name === 'conversation_delete'
      && !!deleteTarget
      && deleteTarget.id !== current.conversations.context().conversationId;
    if (backgroundConversationDelete) return run();
    if (idleTools.has(name) || (name === 'github_cli' && args.intent === 'write')) {
      // The queue may drain from another window's event. Retain the originating window
      // scope as well as the runtime so a deferred operation cannot navigate that window.
      const restoreScope = AsyncLocalStorage.snapshot();
      const work = () => restoreScope(() => runtimes.within(current, async () => {
        stillValid();
        if (captured !== current.conversations.repository.currentPath) throw new Error(t('system.conversationChanged'));
        if (current.view.workspacePath === captured && current.view.dirty) throw new Error(t('repo.staleEditor'));
        return run();
      }));
      if (current.active || current.agentSession.state.queue.length) return { deferred: true, operation: current.operations.enqueue(name, work) };
      return work();
    }
    // Non-agent workspace initialization or capture can hold `busy` while the agent phase is
    // idle. Genuine read-only observation must remain possible then (DF-017); write operations
    // still fall through to serialization and the live-operation limit below.
    if (current.busy && current.agentSession.state.phase === 'idle' && !operationTools.has(name) && !readOnlyTools.has(name) && !controlPlane.has(name)) throw new Error(t('system.busy'));
    if (!liveTools.has(name)) return run();
    ++current.liveMcpOperations;
    try { return await run(); }
    finally { --current.liveMcpOperations; this.deps.idle(current); }
  }

  private async discordTarget(name: string, args: Record<string, any>, context?: DesktopMcpContext, signal?: AbortSignal): Promise<unknown> {
    const { runtimes } = this.deps, caller = runtimes.current;
    const callerIdentity = caller?.conversations.context();
    const expected = { workspacePath: args.workspacePath as string, conversationId: args.conversationId as string };
    const capturedTarget = runtimes.get(expected.workspacePath);
    const checkRuntime = () => {
      if (signal?.aborted || caller && (!runtimes.contains(caller) || caller.conversations.context().conversationId !== callerIdentity?.conversationId)) throw new Error(t('system.conversationChanged'));
      const target = runtimes.get(expected.workspacePath);
      if (capturedTarget && target !== capturedTarget || target && target.conversations.context().conversationId !== expected.conversationId) throw new Error(t('system.conversationChanged'));
      return target;
    };
    const validate = async () => {
      const target = checkRuntime();
      if (this.deps.validateDiscordTarget) await this.deps.validateDiscordTarget(expected);
      else if (!target) throw new Error(t('system.conversationChanged'));
      checkRuntime();
    };
    await validate();
    const mutation = name !== 'bridge_discord_status';
    if (mutation && !this.deps.trusted(context)) {
      if (!caller) throw new Error(t('system.approvalRequiresConversation'));
      if (await caller.approvalCoordinator.gate(buildExternalRequest(name, args), signal) !== 'allow') throw new Error(t('system.approvalDeclined'));
      await validate();
    }
    const target = runtimes.get(expected.workspacePath);
    if (target && mutation && target.busy && target.agentSession.state.phase === 'idle') throw new Error(t('system.busy'));
    if (target) ++target.liveMcpOperations;
    try {
      await validate();
      return await this.deps.execute(name, args, { noSaveNavigation: false });
    } finally {
      if (target) { --target.liveMcpOperations; this.deps.idle(target); }
    }
  }
}

/**
 * Build the approval request for one external mutation. The rule and Smart target carries the
 * complete arguments so a remembered rule or automatic review can never be satisfied by a
 * different request that merely shares a truncated prefix. When the arguments are too large to
 * represent fully, the target is omitted so no rule or Smart decision can auto-approve it. The
 * detail is explicitly marked as not fully reviewed; Full permission retains its existing
 * user-authorized behavior for such requests.
 */
function buildExternalRequest(name: string, args: Record<string, any>): ApprovalRequest {
  let target: ApprovalTarget | undefined;
  let detail: string;
  // A secret value must not appear in the dialog, the approval history, or a remembered rule. Without
  // a target, no rule or Smart review can approve it either; only a human or Full permission can.
  if (name === 'secret_set') {
    detail = `Store secret ${JSON.stringify(String(args.name))}. The value is hidden.`;
    return { id: `mcp-external:${randomUUID()}`, kind: 'approval', title: `External MCP · ${name}`, detail, choices: ['accept', 'decline'] };
  }
  try {
    const canonical = JSON.stringify(args);
    if (canonical !== undefined && canonical.length <= MAX_EXTERNAL_TARGET_BYTES) {
      target = { kind: 'mcp', server: 'agent_git', tool: name, arguments: args };
      detail = canonical.length > 4000 ? `${canonical.slice(0, 4000)}…` : canonical;
    } else {
      detail = `This operation is too large to review automatically (${canonical?.length ?? 0} characters). A truncated preview is shown; it has not been reviewed in full.\n${(canonical ?? '').slice(0, 4000)}…`;
    }
  } catch {
    detail = 'The arguments could not be serialized for review; approve only with explicit intent.';
  }
  return {
    id: `mcp-external:${randomUUID()}`,
    kind: 'approval',
    title: `External MCP · ${name}`,
    detail,
    choices: ['accept', 'decline'],
    ...(target ? { target } : {}),
  };
}

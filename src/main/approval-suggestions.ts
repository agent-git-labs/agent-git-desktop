import type { ApprovalSuggestion } from '../shared/approval-types';
import type { AgentEvent, ApprovalRequest } from '../shared/types';
import type { AiQueue } from './ai-queue';
import type { ConversationRuntime } from './conversation-runtime';
import type { WorkspaceConversations } from './workspace-conversations';
import { t } from './i18n';

type Context = ReturnType<WorkspaceConversations['context']>;
interface Dependencies {
  queue: AiQueue;
  contains(owner: ConversationRuntime): boolean;
  closing(): boolean;
}
interface Pending { owner: ConversationRuntime; requestId: string; context: Context }

/** Keeps read-only advice attached to one pending approval, independently of its main turn. */
export class ApprovalSuggestions {
  private sequence = 0;
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly deps: Dependencies) {}

  private request({ owner, requestId, context }: Pending): ApprovalRequest {
    if (this.deps.closing()) throw new Error('The desktop is closing.');
    if (!this.deps.contains(owner)) throw new Error(t('system.conversationChanged'));
    const current = owner.conversations.context();
    if (Object.keys(context).some(key => context[key as keyof Context] !== current[key as keyof Context])) throw new Error(t('system.conversationChanged'));
    // A provider approval normally belongs to a busy main turn. Only that turn may
    // overlap advice; initialization, capture, storage moves and harness switches may not.
    if (owner.deleting || owner.harnessSwitching || (owner.busy && !['starting', 'running'].includes(owner.agentSession.state.phase))) throw new Error(t('system.workspaceBusy'));
    const request = owner.providerApproval;
    if (owner.stopRequested || !request || request.id !== requestId || request.kind === 'question' || owner.userQuestions.has(requestId)) throw new Error('This request is no longer pending.');
    if (!request.target || request.kind !== 'approval') throw new Error('This request cannot be remembered as a rule.');
    return request;
  }

  run(owner: ConversationRuntime, requestId: string, work: (request: ApprovalRequest, context: Context, signal: AbortSignal) => Promise<ApprovalSuggestion>): Promise<ApprovalSuggestion> {
    const pending = { owner, requestId, context: { ...owner.conversations.context() } };
    this.request(pending);
    const id = `approval-suggestion-${++this.sequence}`;
    this.pending.set(id, pending);
    return this.deps.queue.run(id, async signal => {
      const request = structuredClone(this.request(pending));
      const result = await work(request, pending.context, signal);
      // A caller can resolve or cancel the approval while its temporary provider exits.
      // Never return that result to a replacement request or a moved workspace.
      signal.throwIfAborted();
      this.request(pending);
      return result;
    }, pending.context.workspacePath).finally(() => { this.pending.delete(id); });
  }

  observe(event: AgentEvent): void {
    for (const [id, pending] of this.pending) {
      if (event.workspacePath !== pending.context.workspacePath || event.conversationId !== pending.context.conversationId) continue;
      if ((event.type === 'approval-resolved' && event.id === pending.requestId)
        || (event.type === 'approval' && event.request.id !== pending.requestId)
        || event.type === 'finished'
        || (event.type === 'state' && ['saving', 'stopping'].includes(event.state.phase))) this.deps.queue.cancel(id);
    }
  }

  remove(owner: ConversationRuntime): void {
    for (const [id, pending] of this.pending) if (pending.owner === owner) this.deps.queue.cancel(id);
  }
}

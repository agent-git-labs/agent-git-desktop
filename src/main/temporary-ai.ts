import type { AiQueue } from './ai-queue';
import type { ConversationRuntime } from './conversation-runtime';
import { t } from './i18n';

export interface TemporaryAiScope {
  queue: AiQueue;
  closing(): boolean;
  current(): ConversationRuntime | undefined;
  contains(runtime: ConversationRuntime): boolean;
  get(workspacePath: string): ConversationRuntime | undefined;
}

/**
 * A main turn holds busy for its whole run, so a busy runtime whose session is working
 * belongs to that turn. Busy with an idle session means a mutation, storage move or
 * harness switch owns the worktree, and a sidecar request must not cross it.
 */
export const heldOutsideTurn = (runtime: ConversationRuntime | undefined) => !!runtime?.busy && runtime.agentSession.state.phase === 'idle';

/** Runs one read-only sidecar request through the shared queue, alongside a main turn but never across a move. */
export async function runTemporaryAi<T>(scope: TemporaryAiScope, id: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (scope.closing()) throw new Error('The desktop is closing.');
  const current = scope.current();
  if (current && !scope.contains(current)) throw new Error(t('system.workspaceBusy'));
  if (heldOutsideTurn(current)) throw new Error(t('system.busy'));
  const owner = current?.view.workspacePath ?? '';
  return scope.queue.run(id, async signal => {
    // Queued requests re-check when they actually start, after any earlier work has
    // completed. This prevents a request accepted while idle from crossing a move.
    if (heldOutsideTurn(scope.current()) || heldOutsideTurn(scope.get(owner))) throw new Error(t('system.busy'));
    return work(signal);
  }, owner);
}

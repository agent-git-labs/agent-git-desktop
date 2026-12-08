import type { ConversationRuntimeStatus } from './types';

// A conversation needs user input when it has an outstanding human approval or
// question — that is, an approval that is not currently being auto-reviewed.
// Auto-reviewing approvals are the agent's own in-progress work, not a user prompt,
// so they must not jump the conversation to the top of the list.
export function needsUserInput(runtime?: ConversationRuntimeStatus | null): boolean {
  return !!runtime?.approval && !runtime.approval.reviewing;
}

// Parse an ISO timestamp into a comparable number. Missing or invalid values sort
// last within their group (represented here as negative infinity) while keeping
// their incoming order, because the sort below is stable.
function timestampValue(value?: string): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

// Order conversation rows for the list: rows awaiting user input come first, the
// rest follow, and both groups sort by updatedAt descending (newest first). The
// sort is stable, so equal or invalid timestamps retain their incoming order. The
// runtime status is read dynamically on every call, so a conversation drops back to
// plain time ordering as soon as its approval or question is resolved, and the
// currently selected conversation is never pinned. Returns a new array; the input
// array is never mutated.
export function sortConversationRows<T>(
  rows: T[],
  runtimeOf: (row: T) => ConversationRuntimeStatus | undefined,
  updatedAtOf: (row: T) => string | undefined,
): T[] {
  return rows
    .map((row, index) => ({ row, index, waiting: needsUserInput(runtimeOf(row)), time: timestampValue(updatedAtOf(row)) }))
    .sort((a, b) => {
      if (a.waiting !== b.waiting) return a.waiting ? -1 : 1;
      if (a.time !== b.time) return b.time - a.time;
      return a.index - b.index;
    })
    .map(entry => entry.row);
}

import type { AgentEvent, AgentSelection, HarnessId } from '../shared/types';
import type { Locale } from '../shared/i18n';
import { CodexHarness, type CodexRunOptions, type DesktopMcpLaunch } from './harness';
import { ClaudeHarness } from './claude-harness';

export interface QuickAiInput {
  cwd: string;
  harness: HarnessId;
  prompt: string;
  schema?: object;
  mcp?: DesktopMcpLaunch;
  selection?: AgentSelection;
  locale: Locale;
  signal: AbortSignal;
  /** Cumulative assistant preview, limited to 20,000 characters. */
  onText?: (text: string) => void;
}

interface QuickHarness {
  run(cwd: string, prompt: string, options: CodexRunOptions): Promise<{ outcome: 'completed' | 'interrupted' | 'failed'; text: string; error?: string }>;
  cancel(): Promise<void>;
  dispose(): Promise<void>;
}
export interface QuickAiDependencies {
  createHarness?: (harness: HarnessId, emit: (event: AgentEvent) => void) => QuickHarness;
  timeoutMs?: number;
}

/** Runs a temporary request without adding messages or sessions to the active conversation. */
export async function runQuickAi(input: QuickAiInput, dependencies: QuickAiDependencies = {}): Promise<string> {
  if (input.signal.aborted) throw new Error('The AI request was cancelled.');
  const maxPreview = 20_000;
  const messages = new Map<string, string>();
  let preview = '', settled = false, receivedText = false;
  let stopped: Error | undefined;
  let stopping: Promise<unknown> | undefined;
  const publish = (text: string) => {
    if (settled || stopped || input.signal.aborted || !input.onText) return;
    const next = text.slice(0, maxPreview);
    if (next === preview) return;
    preview = next;
    try { input.onText(next); } catch { /* Preview consumers cannot fail the isolated request. */ }
  };
  const emit = (event: AgentEvent) => {
    if (settled || stopped || input.signal.aborted || !input.onText) return;
    if (event.type !== 'delta' && (event.type !== 'message' || event.message.role !== 'assistant')) return;
    const id = event.type === 'delta' ? event.messageId : event.message.id;
    const text = event.type === 'delta' ? event.text : event.message.text;
    if (typeof id !== 'string' || typeof text !== 'string') return;
    if (!text && !messages.has(id)) return;
    receivedText = true;
    const previous = messages.get(id) ?? '';
    // Bound each retained part as well as the snapshot; corrections keep their original position.
    const next = (event.type === 'delta' ? previous + text : text).slice(0, maxPreview);
    messages.set(id, next);
    let snapshot = '';
    for (const part of messages.values()) {
      if (snapshot) snapshot += '\n\n'.slice(0, maxPreview - snapshot.length);
      snapshot += part.slice(0, Math.max(0, maxPreview - snapshot.length));
      if (snapshot.length >= maxPreview) break;
    }
    publish(snapshot);
  };
  const harness = dependencies.createHarness?.(input.harness, emit) ?? (input.harness === 'claude' ? new ClaudeHarness(emit) : new CodexHarness(emit));
  const stop = (reason: Error) => {
    if (stopped) return;
    stopped = reason;
    // Dispose immediately as well as cancelling: initialization can be waiting for a CLI response.
    stopping = Promise.allSettled([harness.cancel(), harness.dispose()]);
  };
  const abort = () => stop(new Error('The AI request was cancelled.'));
  input.signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => stop(new Error('The AI request timed out.')), dependencies.timeoutMs ?? 180_000);
  try {
    if (input.signal.aborted) { abort(); throw stopped; }
    const result = await harness.run(input.cwd, input.prompt, {
      ...input.selection,
      locale: input.locale,
      readOnly: true,
      freshThread: true,
      ...(input.schema ? { schema: input.schema } : {}),
      ...(input.mcp ? { readOnlyMcp: input.mcp } : {}),
    });
    if (stopped) throw stopped;
    if (result.outcome !== 'completed') throw new Error(result.error || (result.outcome === 'interrupted' ? 'The AI request was cancelled.' : 'The AI request failed.'));
    if (!result.text.trim() && !input.mcp) throw new Error('The AI request returned an empty result.');
    if (!receivedText) publish(result.text);
    return result.text;
  } finally {
    settled = true;
    clearTimeout(timer);
    input.signal.removeEventListener('abort', abort);
    await stopping;
    await harness.dispose();
  }
}

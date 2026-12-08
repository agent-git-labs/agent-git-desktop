import { randomUUID } from 'node:crypto';

export interface DeferredAction { id: string; name: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'; createdAt: string; result?: unknown; error?: string }

/** Keeps workspace mutations out of the active turn without blocking its MCP call. */
export class DeferredActions {
  private entries = new Map<string, { state: DeferredAction; work: () => Promise<unknown> }>();
  private draining = false;
  private closed = false;
  enqueue(name: string, work: () => Promise<unknown>): DeferredAction {
    if (this.closed) throw new Error('The conversation is closed.');
    if ([...this.entries.values()].filter(entry => entry.state.status === 'queued').length >= 32) throw new Error('Too many pending desktop operations.');
    const state: DeferredAction = { id: randomUUID(), name, status: 'queued', createdAt: new Date().toISOString() };
    this.entries.set(state.id, { state, work });
    for (const [id, entry] of this.entries) if (this.entries.size > 128 && !['queued', 'running'].includes(entry.state.status)) this.entries.delete(id);
    return structuredClone(state);
  }
  list(): DeferredAction[] { return [...this.entries.values()].map(entry => structuredClone(entry.state)); }
  cancel(id: string): DeferredAction {
    const entry = this.entries.get(id);
    if (!entry || entry.state.status !== 'queued') throw new Error('Only queued desktop operations can be cancelled.');
    entry.state.status = 'cancelled'; return structuredClone(entry.state);
  }
  close(): void {
    this.closed = true;
    for (const entry of this.entries.values()) if (entry.state.status === 'queued') entry.state.status = 'cancelled';
  }
  async drain(canRun: () => boolean): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (const entry of this.entries.values()) {
        if (!canRun()) break;
        if (entry.state.status !== 'queued') continue;
        entry.state.status = 'running';
        try {
          const result = await entry.work();
          const bytes = Buffer.byteLength(JSON.stringify(result) ?? 'null');
          entry.state.result = bytes <= 64 * 1024 ? result : { truncated: true, bytes, message: 'The operation completed. Read desktop_state or the relevant inspection tool for current data.' };
          entry.state.status = 'completed';
        }
        catch (error) { entry.state.status = 'failed'; entry.state.error = (error instanceof Error ? error.message : String(error)).slice(0, 2000); }
      }
    } finally { this.draining = false; }
  }
}

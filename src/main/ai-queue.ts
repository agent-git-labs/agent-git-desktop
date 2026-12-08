/** Serializes quick-AI requests so a second request waits instead of being rejected, with per-id cancellation. */
export class AiQueue {
  private tail: Promise<void> = Promise.resolve();
  private requests = new Map<string, { controller: AbortController; owner: string }>();
  private closed = false;

  run<T>(id: string, work: (signal: AbortSignal) => Promise<T>, owner = ''): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The AI queue is closed.'));
    if (!id || this.requests.has(id)) return Promise.reject(new Error('Invalid or duplicate AI request ID.'));
    const controller = new AbortController();
    this.requests.set(id, { controller, owner });
    const result = this.tail.then(async () => {
      controller.signal.throwIfAborted();
      const value = await work(controller.signal);
      controller.signal.throwIfAborted();
      return value;
    }).finally(() => { this.requests.delete(id); });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  cancel(id: string): void {
    this.requests.get(id)?.controller.abort();
  }

  cancelOwner(owner: string): void {
    for (const request of this.requests.values()) if (request.owner === owner) request.controller.abort();
  }

  hasOwner(owner: string): boolean {
    return [...this.requests.values()].some(request => request.owner === owner);
  }

  close(): Promise<void> {
    this.closed = true;
    for (const request of this.requests.values()) request.controller.abort();
    return this.tail;
  }

  get pending(): boolean { return this.requests.size > 0; }
}

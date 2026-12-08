import { randomUUID } from 'node:crypto';
import type { AgentRequest, AgentState, QueuedAgentContent, QueuedAgentRequest } from '../shared/types';
import { t } from './i18n';

interface SessionActions {
  run(input: AgentRequest): Promise<'completed' | 'interrupted' | 'failed'>;
  steer(input: Pick<AgentRequest, 'prompt' | 'attachments' | 'snippets'>): Promise<void>;
  cancel(): Promise<void>;
  changed(state: AgentState): void;
}

/** Owns one conversation's pending prompts and advances them after the current turn has saved its Step. */
export class AgentSession {
  private phase: AgentState['phase'] = 'idle';
  private canSteer = false;
  private queue: QueuedAgentRequest[] = [];
  private stopped = false;
  private continuationReady = false;
  private steering?: Promise<void>;

  constructor(private readonly actions: SessionActions) {}

  get state(): AgentState { return { phase: this.phase, canSteer: this.canSteer && !this.steering, queue: structuredClone(this.queue) }; }
  private publish() { this.actions.changed(this.state); }

  setTurn(turnId: string | null) {
    if (this.phase === 'idle' || this.phase === 'stopping') return;
    this.phase = turnId ? 'running' : 'saving';
    this.canSteer = !!turnId;
    this.publish();
  }

  start(input: AgentRequest): void {
    if (this.phase !== 'idle') throw new Error(t('system.busy'));
    this.stopped = false; this.continuationReady = false;
    this.phase = 'starting'; this.canSteer = false; this.publish();
    void this.execute(structuredClone(input));
  }

  enqueue(input: AgentRequest): void {
    this.queue.push({ id: randomUUID(), request: structuredClone(input), createdAt: new Date().toISOString() });
    this.publish(); this.resumeHeld();
  }

  remove(id: string): void {
    const entry = this.queue.find(item => item.id === id);
    if (!entry || entry.sending) throw new Error(t('system.queuedUnavailable'));
    this.queue = this.queue.filter(item => item.id !== id); this.publish(); this.resumeHeld();
  }

  move(id: string, beforeId: string | null): void {
    const entry = this.queue.find(item => item.id === id);
    const target = beforeId === null ? undefined : this.queue.find(item => item.id === beforeId);
    if (!entry || entry.sending || entry.editing || (beforeId !== null && (!target || target.sending))) throw new Error(t('system.queuedUnavailable'));
    if (id === beforeId) return;
    const reordered = this.queue.filter(item => item !== entry);
    const index = target ? reordered.indexOf(target) : reordered.length;
    reordered.splice(index, 0, entry);
    this.queue = reordered; this.publish(); this.resumeHeld();
  }

  edit(id: string, prompt: string): void {
    const entry = this.queue.find(item => item.id === id);
    if (!entry || entry.sending) throw new Error(t('system.queuedUnavailable'));
    if (typeof prompt !== 'string' || (!prompt.trim() && !entry.request.attachments?.length && !entry.request.snippets?.length) || prompt.length > 2_000_000) throw new Error(t('system.validTask'));
    entry.request = { ...entry.request, prompt }; this.publish();
  }
  saveEdit(id: string, content: QueuedAgentContent): void {
    const entry = this.queue.find(item => item.id === id);
    if (!entry || entry.sending || !entry.editing) throw new Error(t('system.queuedUnavailable'));
    if (!content || typeof content.prompt !== 'string' || (!content.prompt.trim() && !content.attachments?.length && !content.snippets?.length) || content.prompt.length > 2_000_000) throw new Error(t('system.validTask'));
    const { prompt, attachments, snippets } = structuredClone(content);
    entry.request = { ...entry.request, prompt, attachments, snippets };
    entry.editing = false;
    this.publish(); this.resumeHeld();
  }
  hold(id: string, editing: boolean): QueuedAgentRequest {
    const entry = this.queue.find(item => item.id === id);
    if (!entry || entry.sending || typeof editing !== 'boolean') throw new Error(t('system.queuedUnavailable'));
    entry.editing = editing; this.publish();
    if (!editing) this.resumeHeld();
    return structuredClone(entry);
  }
  private takeNext(): QueuedAgentRequest | undefined {
    const index = this.queue.findIndex(entry => entry.deliveryUnconfirmed || (!entry.editing && !entry.sending));
    return index < 0 || this.queue[index].deliveryUnconfirmed ? undefined : this.queue.splice(index, 1)[0];
  }
  private resumeHeld() {
    if (!this.continuationReady || this.phase !== 'idle' || this.stopped) return;
    const next = this.takeNext();
    if (next) this.start(next.request);
    else if (!this.queue.length) this.continuationReady = false;
  }

  async steer(prompt: string, queuedId?: string, extras: Pick<AgentRequest, 'attachments' | 'snippets'> = {}): Promise<void> {
    const entry = queuedId ? this.queue.find(item => item.id === queuedId) : undefined;
    if (queuedId && (!entry || entry.sending || entry.editing)) throw new Error(t('system.queuedUnavailable'));
    if (entry && this.phase === 'idle') {
      this.queue = this.queue.filter(item => item !== entry);
      this.start(entry.request);
      return;
    }
    if (!this.canSteer || this.phase !== 'running' || this.steering) throw new Error(t('harness.noActiveTurn'));
    if (entry) entry.sending = true;
    const input = entry
      ? structuredClone({ prompt: entry.request.prompt, attachments: entry.request.attachments, snippets: entry.request.snippets })
      : structuredClone({ prompt, ...(extras.attachments?.length ? { attachments: extras.attachments } : {}), ...(extras.snippets?.length ? { snippets: extras.snippets } : {}) });
    const pending = Promise.resolve().then(() => this.actions.steer(input));
    this.steering = pending; this.publish();
    try {
      await pending;
      if (entry) this.queue = this.queue.filter(item => item !== entry);
    } catch (error) {
      // A missing acknowledgement does not prove that the provider rejected the input.
      if (entry) entry.deliveryUnconfirmed = true;
      throw error;
    } finally {
      if (entry) entry.sending = false;
      this.steering = undefined; this.publish();
    }
  }

  async cancel(): Promise<void> {
    if (this.phase === 'idle') return;
    this.stopped = true; this.phase = 'stopping'; this.canSteer = false; this.publish();
    await this.actions.cancel();
  }

  private async execute(input: AgentRequest): Promise<void> {
    let outcome: 'completed' | 'interrupted' | 'failed' = 'failed';
    try { outcome = await this.actions.run(input); }
    catch { /* Failed turns retain pending prompts for an explicit retry. */ }
    if (this.steering) { try { await this.steering; } catch { /* A rejected steer remains queued. */ } }
    this.canSteer = false;
    this.continuationReady = outcome === 'completed' && !this.stopped && this.queue.length > 0;
    const next = this.continuationReady ? this.takeNext() : undefined;
    if (next) {
      this.continuationReady = false;
      this.phase = 'starting'; this.publish();
      void this.execute(next.request);
    } else {
      this.phase = 'idle'; this.publish();
    }
  }
}

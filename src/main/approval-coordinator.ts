import type { ApprovalContext, ApprovalHistoryEntry, ApprovalRemember, ApprovalSettings } from '../shared/approval-types';
import type { ApprovalAnswer, ApprovalRequest } from '../shared/types';
import type { ApprovalPolicyStore } from './approval-policy';

export interface SmartApprovalDecision { decision: 'allow' | 'ask'; reason: string }
interface Dependencies {
  store: ApprovalPolicyStore;
  context(): ApprovalContext;
  approve(id: string, choice: ApprovalAnswer): Promise<void>;
  show(request: ApprovalRequest): void;
  resolved(id: string): void;
  changed(): void;
  report(message: string): void;
  judge(request: ApprovalRequest, settings: ApprovalSettings, signal: AbortSignal): Promise<SmartApprovalDecision>;
}
interface Pending { request: ApprovalRequest; context: ApprovalContext; controller: AbortController; answering: boolean }
/**
 * A request from an external MCP client that has no provider permission layer of its own.
 * `waiting` holds the card once the gate needs the human; `owner` tracks the one gate currently
 * on the shared approval surface so clears and resolutions restore the next request in order.
 */
interface Gate { request: ApprovalRequest; context: ApprovalContext; controller: AbortController; settle: (decision: 'allow' | 'deny' | 'cancel') => void; settled: boolean; answering: boolean; reviewing: boolean; refreshing: boolean; waiting?: { reviewReason?: string; reviewing?: boolean } }
const sameContext = (a: ApprovalContext, b: ApprovalContext) => a.repositoryPath === b.repositoryPath && a.workspacePath === b.workspacePath && a.conversationId === b.conversationId;

/** Applies desktop policy without letting the active agent answer its own approval. */
export class ApprovalCoordinator {
  private pending?: Pending;
  private suspensions = 0;
  /** Invalidates automatic work that began before this coordinator's settings refresh. */
  private suspensionGeneration = 0;
  /**
   * External MCP mutations lack the harness `can_use_tool` gate that governs the bound
   * agent's own tool calls, so they are confirmed here. Gates form an insertion-ordered queue
   * independent of the provider `pending` slot; the decision is the only side effect, never a
   * harness callback, so awaiting a gate never re-enters a mutation lock.
   */
  private readonly gates = new Map<string, Gate>();
  /** The id currently shown on the single human-facing surface, provider or gate. */
  private owner?: string;
  constructor(private deps: Dependencies) {}
  /** Includes gates still being automatically reviewed and not yet shown in the UI. */
  get hasPendingRequests() { return !!this.pending || this.gates.size > 0; }

  receive(request: ApprovalRequest) {
    if (this.pending?.request.id === request.id) return;
    this.clearPending();
    const context = this.deps.context();
    const pending: Pending = { request: { ...request, context }, context, controller: new AbortController(), answering: false };
    this.pending = pending;
    void this.evaluate(pending);
  }
  resolve(id: string) {
    if (this.pending?.request.id === id) this.clearPending();
    this.cancelGate(id);
  }
  /** Reset the provider slot only; external gates live independently of provider turns. */
  private clearPending() {
    if (!this.pending) return;
    const id = this.pending.request.id;
    this.pending.controller.abort(); this.pending = undefined;
    if (this.owner === id) this.owner = undefined;
    this.deps.resolved(id);
    this.present();
  }
  clear() {
    this.clearGates();
    this.clearPending();
  }
  refresh() {
    if (this.suspensions || !this.pending || this.pending.answering) return;
    const request = this.pending.request;
    this.pending.controller.abort(); this.pending = undefined;
    this.receive(request);
  }
  suspend() {
    ++this.suspensions;
    ++this.suspensionGeneration;
    if (this.pending && !this.pending.answering) {
      this.display(this.pending, 'Approval review is paused while guidance or settings are updated.');
      this.pending.controller.abort();
    }
    // Stop every non-human decision, including Full and rule paths that have not yet reached
    // their decision. They are re-evaluated after the write, rather than using stale settings.
    for (const gate of this.gates.values()) if (!gate.answering) this.pauseGate(gate);
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      if (--this.suspensions === 0) {
        this.refresh();
        for (const gate of this.gates.values()) if (gate.refreshing && !gate.answering) {
          gate.refreshing = false;
          gate.controller = new AbortController();
          gate.waiting = undefined;
          void this.evaluateGate(gate);
        }
        this.present();
      }
    };
  }
  private current(pending: Pending) {
    if (this.pending !== pending || pending.controller.signal.aborted) return false;
    try { return sameContext(pending.context, this.deps.context()); } catch { return false; }
  }
  /** A gate stays live while it is unsettled and its captured conversation is still selected. */
  private liveGate(gate: Gate) {
    if (gate.settled) return false;
    try { return sameContext(gate.context, this.deps.context()); } catch { return false; }
  }
  private display(pending: Pending, reviewReason?: string, reviewing = false) {
    if (this.current(pending)) {
      this.owner = pending.request.id;
      this.deps.show({ ...pending.request, reviewing, reviewReason });
    }
  }
  private async evaluate(pending: Pending) {
    try {
      if (this.suspensions) { this.display(pending, 'Approval review is paused while guidance or settings are updated.'); return; }
      await this.deps.store.waitForPolicyWrites();
      if (this.suspensions || !this.current(pending)) return;
      const revision = this.deps.store.revision;
      const { request, context } = pending;
      if (request.kind !== 'approval' || !request.choices.includes('accept')) { this.display(pending); return; }
      const settings = this.deps.store.read(context);
      if (settings.mode === 'approve-for-me') {
        await this.answerPending(pending, 'accept', 'approve-for-me', 'Approved by the current conversation’s Full permission mode.'); return;
      }
      const rule = request.target && this.deps.store.match(context, request.target);
      if (rule) {
        const choice = rule.decision === 'allow' ? 'accept' : 'decline';
        if (request.choices.includes(choice)) await this.answerPending(pending, choice, 'rule', `Matched ${rule.scope} rule: ${rule.label}`);
        else this.display(pending);
        return;
      }
      if (settings.mode !== 'smart' || !request.target) { this.display(pending); return; }
      this.display(pending, undefined, true);
      const decision = await this.deps.judge(request, settings, pending.controller.signal);
      // A remembered project/global rule may have been persisted by another runtime while
      // the guardrail was running. Re-enter from policy matching so its old allow cannot
      // overtake the shared write; the same pending identity still owns this evaluation.
      await this.deps.store.waitForPolicyWrites();
      if (!this.current(pending) || pending.answering) return;
      if (revision !== this.deps.store.revision) return void this.evaluate(pending);
      if (decision.decision === 'allow') await this.answerPending(pending, 'accept', 'smart', decision.reason);
      else this.display(pending, decision.reason);
    } catch (error) {
      if (this.current(pending) && !pending.answering) this.display(pending, `Automatic review was unavailable. ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async answer(id: string, choice: ApprovalAnswer, remember?: ApprovalRemember) {
    if (this.gates.has(id)) return this.answerGate(id, choice, remember);
    const pending = this.pending;
    if (!pending || pending.request.id !== id || !this.current(pending) || pending.answering || this.suspensions) throw new Error('This request is no longer pending or its guidance or settings are being updated.');
    const { request } = pending;
    const answers = Array.isArray(choice) ? choice : [choice];
    if (!answers.length || answers.length > 20 || answers.some(answer => typeof answer !== 'string' || !answer.trim() || answer.includes('\0')) || answers.join('').length > 12_000 || new Set(answers).size !== answers.length || (Array.isArray(choice) && (request.kind !== 'question' || !request.multiSelect))) throw new Error('Enter a valid approval response.');
    if (request.kind === 'approval' && (typeof choice !== 'string' || !request.choices.includes(choice))) throw new Error('Choose one of the available responses.');
    if (remember !== undefined && (request.kind !== 'approval' || typeof choice !== 'string' || !['accept', 'decline'].includes(choice) || !remember || Object.keys(remember).some(key => !['scope', 'match', 'prefix', 'patterns'].includes(key)) || !['conversation', 'project', 'global'].includes(remember.scope) || !this.deps.store.matchable(request.target, remember.match, remember.prefix, remember.patterns))) throw new Error('This request cannot be remembered with that rule.');
    await this.answerPending(pending, choice, 'human', 'Answered by the user.', remember);
  }
  private async answerPending(pending: Pending, choice: ApprovalAnswer, source: ApprovalHistoryEntry['source'], reason: string, remember?: ApprovalRemember) {
    if (!this.current(pending) || pending.answering) return;
    pending.answering = true;
    const ruleWrite = source === 'human' && pending.request.kind === 'approval' ? this.deps.store.beginPolicyWrite() : undefined;
    if (ruleWrite) await ruleWrite.previous;
    try {
      await this.deps.approve(pending.request.id, choice);
    } catch (error) {
      ruleWrite?.finish();
      pending.answering = false;
      if (source !== 'human') this.display(pending);
      throw error;
    }
    // A provider may synchronously publish the next request while answering this one.
    this.resolve(pending.request.id); this.deps.resolved(pending.request.id);
    if (pending.request.kind !== 'approval') return;
    const decision = choice === 'accept' ? 'allow' : choice === 'decline' ? 'deny' : 'cancel';
    try {
      if (remember && pending.request.target && decision !== 'cancel') await this.deps.store.remember(pending.context, pending.request.target, decision, remember);
      await this.deps.store.record(pending.context, pending.request, decision, source, reason);
      this.deps.changed();
      if (source !== 'human') this.deps.report(`${decision === 'allow' ? 'Automatically approved' : 'Automatically declined'}: ${pending.request.title}\n${reason}`);
    } catch (error) {
      this.deps.report(`The approval was answered, but its rule or history could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    } finally { ruleWrite?.finish(); }
  }

  /**
   * Confirm one external MCP mutation. Reuses the same mode, rules, Guardrail review, and
   * history as provider approvals, then resolves to a decision. Routine reads and UI
   * navigation never reach this path, so they stay usable; the gate holds no mutation lock,
   * so a re-entrant human answer cannot deadlock the operation that awaits it.
   */
  async gate(request: ApprovalRequest, signal?: AbortSignal): Promise<'allow' | 'deny'> {
    if (request.kind !== 'approval' || !request.choices.includes('accept') || !request.choices.includes('decline')) throw new Error('An external confirmation must offer accept and decline.');
    const context = this.deps.context();
    const controller = new AbortController();
    const gate: Gate = { request: { ...request, context }, context, controller, settle: () => {}, settled: false, answering: false, reviewing: false, refreshing: false };
    // Registered before any await so clear, dispose, resolve, and an aborted caller signal can
    // all find and cancel the gate while it waits for Smart review or the human.
    this.gates.set(gate.request.id, gate);
    const abort = () => this.settleGate(gate, 'cancel');
    if (signal) {
      if (signal.aborted) { this.gates.delete(gate.request.id); throw new Error('The external MCP call was cancelled.'); }
      signal.addEventListener('abort', abort, { once: true });
    }
    try {
      const decision = await new Promise<'allow' | 'deny' | 'cancel'>(resolve => { gate.settle = resolve; void this.evaluateGate(gate); });
      if (decision === 'cancel') throw new Error('The external confirmation was cancelled.');
      return decision;
    } finally { signal?.removeEventListener('abort', abort); }
  }
  /**
   * The single resolution point for a gate: settle its promise once, drop it from the queue,
   * stop any Smart review, and if it held the shared surface, release it and present the next
   * waiting request or provider approval.
   */
  private settleGate(gate: Gate, decision: 'allow' | 'deny' | 'cancel') {
    if (gate.settled) return;
    gate.settled = true;
    gate.controller.abort();
    this.gates.delete(gate.request.id);
    const wasOwner = this.owner === gate.request.id;
    gate.settle(decision);
    if (wasOwner) { this.owner = undefined; this.deps.resolved(gate.request.id); }
    this.present();
  }
  /**
   * Recompute the single human-facing surface. A pending provider request always owns it; a
   * waiting gate is shown FIFO only when no provider request is pending, keeping the current
   * owner if it is still waiting so a second gate never displaces the first.
   */
  private present() {
    if (this.pending || this.suspensions) return;
    const owner = this.owner ? this.gates.get(this.owner) : undefined;
    const next = owner && this.liveGate(owner) && owner.waiting ? owner : [...this.gates.values()].find(gate => gate.waiting && this.liveGate(gate));
    this.owner = next?.request.id;
    if (next?.waiting) this.deps.show({ ...next.request, ...next.waiting });
  }
  private async evaluateGate(gate: Gate) {
    const controller = gate.controller;
    const revision = this.deps.store.revision, suspensionGeneration = this.suspensionGeneration;
    try {
      const { request, context } = gate;
      const auto = async (decision: 'allow' | 'deny', source: ApprovalHistoryEntry['source'], reason: string) => {
        // A stale callback must never touch a newer controller. Only the current owner can
        // restart for a new policy generation; superseded evaluations simply disappear.
        const state = this.automaticState(gate, controller, revision, suspensionGeneration);
        if (state === 'obsolete') return;
        if (state === 'restart') return this.restartGate(gate);
        this.settleGate(gate, decision);
        // Persist/report only after the decision is irrevocably settled. A suspended stale
        // decision therefore creates neither an incorrect allow history entry nor a success
        // notification. Persistence intentionally does not own the gate/controller lifecycle.
        void this.recordGate(gate, decision, source, reason);
      };
      if (this.suspensions) return this.pauseGate(gate);
      if (!this.currentGate(gate, controller)) return;
      await this.deps.store.waitForPolicyWrites();
      if (this.suspensions) return this.pauseGate(gate);
      if (!this.currentGate(gate, controller)) return;
      const settings = this.deps.store.read(context);
      if (settings.mode === 'approve-for-me') return void auto('allow', 'approve-for-me', 'Approved by the current conversation’s Full permission mode.');
      const rule = request.target && this.deps.store.match(context, request.target);
      if (rule) return void auto(rule.decision, 'rule', `Matched ${rule.scope} rule: ${rule.label}`);
      if (settings.mode === 'smart' && request.target) {
        this.waitGate(gate, undefined, true);
        gate.reviewing = true;
        let judged;
        try { judged = await this.deps.judge(request, settings, controller.signal); }
        finally { gate.reviewing = false; }
        // A different coordinator can be persisting a project/global remembered rule. Wait for
        // the store-wide barrier before comparing the shared revision and deciding this gate.
        await this.deps.store.waitForPolicyWrites();
        if (this.suspensions) return this.pauseGate(gate);
        if (!this.currentGate(gate, controller)) return;
        // A remembered rule may have been written while the guardrail was running. Re-enter
        // evaluation rather than letting an older Smart allow outrun that new deny rule.
        if (revision !== this.deps.store.revision || suspensionGeneration !== this.suspensionGeneration) return this.restartGate(gate);
        if (judged.decision === 'allow') return void auto('allow', 'smart', judged.reason);
        this.waitGate(gate, judged.reason);
      } else {
        this.waitGate(gate);
      }
      // Otherwise the gate stays registered and the human answers it through answer().
      if (!this.currentGate(gate, controller)) return;
    } catch (error) {
      if (this.suspensions) return this.pauseGate(gate);
      if (!this.currentGate(gate, controller)) return;
      this.waitGate(gate, `Automatic review was unavailable. ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  private async answerGate(id: string, choice: ApprovalAnswer, remember?: ApprovalRemember) {
    const gate = this.gates.get(id);
    if (!gate || !this.liveGate(gate) || gate.answering || this.suspensions) throw new Error('This request is no longer pending or its guidance or settings are being updated.');
    if (typeof choice !== 'string' || !gate.request.choices.includes(choice)) throw new Error('Choose one of the available responses.');
    if (remember !== undefined && (!['accept', 'decline'].includes(choice) || !remember || Object.keys(remember).some(key => !['scope', 'match', 'prefix', 'patterns'].includes(key)) || !['conversation', 'project', 'global'].includes(remember.scope) || !this.deps.store.matchable(gate.request.target, remember.match, remember.prefix, remember.patterns))) throw new Error('This request cannot be remembered with that rule.');
    // `answering` latches so a duplicate answer cannot write the rule or history twice; the gate
    // stays registered across the write so a concurrent cancel still wins and suppresses the allow.
    gate.answering = true;
    const decision = choice === 'accept' ? 'allow' : 'deny';
    const ruleWrite = this.deps.store.beginPolicyWrite();
    try {
      await ruleWrite.previous;
      await this.recordGate(gate, decision, 'human', 'Answered by the user.', remember);
    } catch (error) { gate.answering = false; throw error; }
    finally { ruleWrite.finish(); }
    this.settleGate(gate, this.liveGate(gate) && !this.suspensions ? decision : 'cancel');
  }
  private async recordGate(gate: Gate, decision: 'allow' | 'deny', source: ApprovalHistoryEntry['source'], reason: string, remember?: ApprovalRemember) {
    try {
      if (remember && gate.request.target && source === 'human') await this.deps.store.remember(gate.context, gate.request.target, decision, remember);
      await this.deps.store.record(gate.context, gate.request, decision, source, reason);
      this.deps.changed();
      if (source !== 'human') this.deps.report(`${decision === 'allow' ? 'Automatically approved' : 'Automatically declined'}: ${gate.request.title}\n${reason}`);
    } catch (error) {
      this.deps.report(`The external operation was ${decision === 'allow' ? 'approved' : 'declined'}, but its rule or history could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  /** Mark a gate as awaiting the human with its card, then recompute the shared surface. */
  private waitGate(gate: Gate, reviewReason?: string, reviewing = false) {
    if (!this.liveGate(gate)) return;
    gate.waiting = { reviewReason, reviewing };
    this.present();
  }
  private currentGate(gate: Gate, controller: AbortController) {
    return this.liveGate(gate) && !gate.answering && gate.controller === controller && !controller.signal.aborted;
  }
  private automaticState(gate: Gate, controller: AbortController, revision: number, suspensionGeneration: number): 'current' | 'restart' | 'obsolete' {
    if (!this.currentGate(gate, controller)) return 'obsolete';
    return revision === this.deps.store.revision && suspensionGeneration === this.suspensionGeneration && !this.suspensions ? 'current' : 'restart';
  }
  private pauseGate(gate: Gate) {
    if (!this.liveGate(gate) || gate.answering) return;
    gate.refreshing = true;
    gate.reviewing = false;
    gate.controller.abort();
    gate.waiting = { reviewReason: 'Approval review is paused while guidance or settings are updated.' };
    this.present();
  }
  /** Abandon a stale automatic evaluation and calculate from the newest policy snapshot. */
  private restartGate(gate: Gate) {
    if (!this.liveGate(gate) || gate.answering) return;
    gate.controller.abort();
    if (this.suspensions) return this.pauseGate(gate);
    gate.reviewing = false;
    gate.waiting = undefined;
    gate.controller = new AbortController();
    void this.evaluateGate(gate);
  }
  private cancelGate(id: string) {
    const gate = this.gates.get(id);
    if (gate) this.settleGate(gate, 'cancel');
  }
  private clearGates() {
    for (const gate of [...this.gates.values()]) this.settleGate(gate, 'cancel');
  }
}

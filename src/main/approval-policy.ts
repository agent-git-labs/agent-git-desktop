import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { ApprovalContext, ApprovalDefaults, ApprovalHistoryEntry, ApprovalMatch, ApprovalMode, ApprovalRemember, ApprovalRule, ApprovalSettings, ApprovalTarget } from '../shared/approval-types';
import type { ApprovalRequest } from '../shared/types';
import { approvalCommand, approvalCommandKey, approvalCommandMatch, approvalGlobLabel, approvalGlobMatches, approvalGlobTargetKey, approvalMatchable, approvalPrefixLabel, approvalPrefixTargetKey, approvalTargetLabel, canonicalApprovalJson as canonical, checkedApprovalTarget as targetValue, commandConstraint, commandConstraintContains } from '../shared/approval-matching';
export { approvalCommand, approvalMatchable, approvalTargetLabel } from '../shared/approval-matching';

const MAX_RULES = 1000, MAX_HISTORY = 500, MAX_MODES = 10_000;
const MAX_STORE = 16 * 1024 * 1024;
const MAX_GLOB_TOKENS = 64;
const modes = ['default', 'approve-for-me', 'smart'];
const scopes = ['conversation', 'project', 'global'];
const matches = ['exact', 'command', 'prefix', 'glob', 'tool'];
const decisions = ['allow', 'deny'];
const sources = ['human', 'rule', 'approve-for-me', 'smart'];
const member = (value: unknown, options: string[]) => typeof value === 'string' && options.includes(value);
type ModeEntry = { repositoryPath: string; conversationId: string; mode: ApprovalMode };
interface StoredPolicy { version: 1; modes: ModeEntry[]; rules: ApprovalRule[]; history: ApprovalHistoryEntry[]; smartInstructions: string; defaultMode: ApprovalMode }
const emptyPolicy = (): StoredPolicy => ({ version: 1, modes: [], rules: [], history: [], smartInstructions: '', defaultMode: 'default' });

function recordObject(value: unknown, allowed: string[], required = allowed): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('Invalid approval settings object.');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(value).some(key => typeof key !== 'string' || !allowed.includes(key) || !descriptors[key].enumerable || !Object.hasOwn(descriptors[key], 'value')) || required.some(key => !Object.hasOwn(value, key))) throw new Error('Invalid approval settings fields.');
}
function text(value: unknown, name: string, max: number, empty = false, multiline = false): asserts value is string {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim()) || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(value)) throw new Error(`Invalid approval ${name}.`);
}
function path(value: unknown): asserts value is string {
  text(value, 'path', 4096);
  if (!isAbsolute(value) || value.trim() !== value) throw new Error('Approval paths must be absolute.');
}
function identifier(value: unknown): asserts value is string {
  text(value, 'identifier', 256);
  if (value.trim() !== value) throw new Error('Invalid approval identifier.');
}
function contextValue(value: unknown): ApprovalContext {
  recordObject(value, ['repositoryPath', 'workspacePath', 'conversationId']);
  path(value.repositoryPath); path(value.workspacePath); identifier(value.conversationId);
  return { repositoryPath: value.repositoryPath, workspacePath: value.workspacePath, conversationId: value.conversationId };
}
function date(value: unknown) {
  text(value, 'timestamp', 32);
  if (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new Error('Invalid approval timestamp.');
}
/** Structural check for an editable glob pattern array. Deeper matchability is verified against the target by approvalMatchable. */
const globTokenPattern = /^[a-zA-Z0-9_.,:=@/+*?-]{1,256}$/;
function globPatterns(value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_GLOB_TOKENS || value.some(token => typeof token !== 'string' || !globTokenPattern.test(token))) throw new Error('Invalid approval match pattern.');
}

function ruleLabel(target: ApprovalTarget, match: ApprovalMatch, prefix?: number, patterns?: string[]) {
  if (match === 'command' && target.kind === 'command') {
    const identity = approvalCommand(target.command)!;
    return approvalCommandMatch(target.command)?.workspaceBound ? `${identity} *` : identity;
  }
  if (match === 'prefix' && target.kind === 'command' && prefix !== undefined) return approvalPrefixLabel(target.command, prefix)!;
  if (match === 'glob' && target.kind === 'command' && patterns !== undefined) return approvalGlobLabel(target.command, patterns)!;
  return approvalTargetLabel(target);
}
function targetKey(target: ApprovalTarget, match: ApprovalMatch, prefix?: number, patterns?: string[]): string | undefined {
  if (match === 'exact') return canonical(target);
  if (match === 'command') return target.kind === 'command' ? approvalCommandKey(target) : undefined;
  if (match === 'prefix') return target.kind === 'command' && prefix !== undefined ? approvalPrefixTargetKey(target, prefix) : undefined;
  if (match === 'glob') return target.kind === 'command' && patterns !== undefined ? approvalGlobTargetKey(target, patterns) : undefined;
  if (match === 'tool') return target.kind === 'mcp' ? canonical({ kind: target.kind, server: target.server, tool: target.tool }) : target.kind === 'tool' ? canonical({ kind: target.kind, tool: target.tool }) : undefined;
  return undefined;
}
function visible(rule: ApprovalRule, context: ApprovalContext) {
  return rule.scope === 'global' || (rule.repositoryPath === context.repositoryPath && (rule.scope === 'project' || rule.conversationId === context.conversationId));
}
const scopeRank = { conversation: 3, project: 2, global: 1 } as const;
/** Stable display order for the settings list. This orders rules for presentation only and never decides an approval; match() resolves decisions by scope, exact precedence, and request-set containment. */
function displayOrder(left: ApprovalRule, right: ApprovalRule) {
  return scopeRank[right.scope] - scopeRank[left.scope]
    || Number(right.match === 'exact') - Number(left.match === 'exact')
    || Number(right.decision === 'deny') - Number(left.decision === 'deny')
    || right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id);
}
/** Resolve the effective rule for a request from the rules that match it, without ever comparing specificity across match types by a numeric score. Scope strictly dominates: only the narrowest scope that has any match is considered. Within that scope, an exact rule (a single concrete request) decides, deny winning ties; otherwise an allow may win over a deny only when the allow's request-set is provably a strict subset of that deny, so an equivalent, broad, or unproven allow can never silently override a deny. */
function resolve(matched: ApprovalRule[]): ApprovalRule | undefined {
  if (!matched.length) return undefined;
  const topScope = Math.max(...matched.map(rule => scopeRank[rule.scope]));
  const pool = matched.filter(rule => scopeRank[rule.scope] === topScope);
  const exact = pool.filter(rule => rule.match === 'exact');
  if (exact.length) return exact.sort(displayOrder).find(rule => rule.decision === 'deny') ?? exact.sort(displayOrder)[0];
  const denies = pool.filter(rule => rule.decision === 'deny');
  const allows = pool.filter(rule => rule.decision === 'allow');
  if (!denies.length) return allows.sort(displayOrder)[0];
  // An allow prevails only if it is strictly narrower than every deny it coexists with; otherwise any deny wins.
  const safeAllow = allows.sort(displayOrder).find(allow => {
    const allowC = commandConstraint(allow.match, allow.target, allow.prefix, allow.patterns);
    return !!allowC && denies.every(deny => {
      const denyC = commandConstraint(deny.match, deny.target, deny.prefix, deny.patterns);
      return !!denyC && commandConstraintContains(allowC, denyC) && !commandConstraintContains(denyC, allowC);
    });
  });
  return safeAllow ?? denies.sort(displayOrder)[0];
}
function snapshot(policy: StoredPolicy, context: ApprovalContext): ApprovalSettings {
  return structuredClone({ context, mode: policy.modes.find(item => item.repositoryPath === context.repositoryPath && item.conversationId === context.conversationId)?.mode ?? 'default', rules: policy.rules.filter(rule => visible(rule, context)).sort(displayOrder), history: policy.history.filter(item => item.repositoryPath === context.repositoryPath).slice(-100).reverse(), smartInstructions: policy.smartInstructions, defaultMode: policy.defaultMode });
}

function validateStore(value: unknown): asserts value is StoredPolicy {
  recordObject(value, ['version', 'modes', 'rules', 'history', 'smartInstructions', 'defaultMode'], ['version', 'modes', 'rules', 'history', 'smartInstructions']);
  if (value.version !== 1 || !Array.isArray(value.modes) || value.modes.length > MAX_MODES || !Array.isArray(value.rules) || value.rules.length > MAX_RULES || !Array.isArray(value.history) || value.history.length > MAX_HISTORY) throw new Error('Invalid approval policy storage.');
  text(value.smartInstructions, 'instructions', 20_000, true, true);
  // Older policy files predate the persisted default; treat a missing value as the Default mode.
  if (value.defaultMode === undefined) (value as Record<string, unknown>).defaultMode = 'default';
  else if (!member(value.defaultMode, modes)) throw new Error('Invalid stored default approval mode.');
  const modeKeys = new Set<string>(), ruleIds = new Set<string>(), historyIds = new Set<string>();
  for (const entry of value.modes) {
    recordObject(entry, ['repositoryPath', 'conversationId', 'mode']); path(entry.repositoryPath); identifier(entry.conversationId);
    const key = JSON.stringify([entry.repositoryPath, entry.conversationId]);
    if (!member(entry.mode, modes) || modeKeys.has(key)) throw new Error('Invalid stored approval mode.');
    modeKeys.add(key);
  }
  for (const rule of value.rules) {
    recordObject(rule, ['id', 'scope', 'repositoryPath', 'conversationId', 'match', 'prefix', 'patterns', 'target', 'decision', 'label', 'createdAt'], ['id', 'scope', 'match', 'target', 'decision', 'label', 'createdAt']);
    identifier(rule.id); date(rule.createdAt);
    if (ruleIds.has(rule.id) || !member(rule.scope, scopes) || !member(rule.match, matches) || !member(rule.decision, decisions)) throw new Error('Invalid stored approval rule.');
    ruleIds.add(rule.id);
    if (rule.match === 'prefix') { if (!Number.isInteger(rule.prefix) || (rule.prefix as number) < 1 || (rule.prefix as number) > 10_000) throw new Error('Invalid stored approval prefix.'); }
    else if (rule.prefix !== undefined) throw new Error('Only prefix approval rules may define a prefix length.');
    if (rule.match === 'glob') { globPatterns(rule.patterns); }
    else if (rule.patterns !== undefined) throw new Error('Only glob approval rules may define match patterns.');
    if (rule.scope === 'global') { if (rule.repositoryPath !== undefined || rule.conversationId !== undefined) throw new Error('Global approval rules cannot contain a project or conversation.'); }
    else { path(rule.repositoryPath); if (rule.scope === 'conversation') identifier(rule.conversationId); else if (rule.conversationId !== undefined) throw new Error('Project approval rules cannot contain a conversation.'); }
    const target = targetValue(rule.target);
    if ((target.kind === 'command' || target.kind === 'file' || target.kind === 'permissions') && target.cwd === undefined) throw new Error('Stored approval targets require an explicit working directory.');
    if (!approvalMatchable(target, rule.match as ApprovalMatch, rule.prefix as number | undefined, rule.patterns as string[] | undefined) || rule.label !== ruleLabel(target, rule.match as ApprovalMatch, rule.prefix as number | undefined, rule.patterns as string[] | undefined)) throw new Error('Invalid stored approval match.');
  }
  for (const entry of value.history) {
    recordObject(entry, ['id', 'requestId', 'repositoryPath', 'conversationId', 'target', 'title', 'decision', 'source', 'reason', 'createdAt'], ['id', 'requestId', 'repositoryPath', 'conversationId', 'title', 'decision', 'source', 'reason', 'createdAt']);
    identifier(entry.id); identifier(entry.requestId); path(entry.repositoryPath); identifier(entry.conversationId); date(entry.createdAt); text(entry.title, 'title', 4000); text(entry.reason, 'reason', 8000, true, true);
    if (historyIds.has(entry.id) || !member(entry.decision, [...decisions, 'cancel']) || !member(entry.source, sources)) throw new Error('Invalid stored approval history.');
    historyIds.add(entry.id);
    if (entry.target !== undefined) targetValue(entry.target);
  }
}

/** Persist explicit human rules separately from the audit history of human and automated decisions. */
export class ApprovalPolicyStore {
  private state = emptyPolicy();
  private queue: Promise<void> = Promise.resolve();
  private policyWrites: Promise<void> = Promise.resolve();
  private policyRevision = 0;
  private readonly file: string;
  constructor(private readonly directory: string) { path(directory); this.file = join(directory, 'approval-policy.json'); }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(work);
    this.queue = pending.then(() => {}, () => {});
    return pending;
  }
  load(): Promise<void> {
    return this.serial(async () => {
      let handle;
      let next: StoredPolicy;
      try {
        handle = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_STORE) throw new Error('The approval policy file is invalid or too large.');
        const contents = await handle.readFile('utf8');
        if (Buffer.byteLength(contents) > MAX_STORE) throw new Error('The approval policy file is too large.');
        const parsed: unknown = JSON.parse(contents); validateStore(parsed);
        next = parsed;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') next = emptyPolicy();
        else throw error;
      } finally { await handle?.close(); }
      this.state = next;
    });
  }
  private change<T>(mutate: (next: StoredPolicy) => T, changesPolicy = false): Promise<T> {
    return this.serial(async () => {
      const next = structuredClone(this.state), result = structuredClone(mutate(next));
      validateStore(next);
      const contents = JSON.stringify(next, null, 2);
      if (Buffer.byteLength(contents) > MAX_STORE) throw new Error('The approval policy has reached its size limit.');
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, contents, { mode: 0o600, flag: 'wx' });
        await rename(temporary, this.file);
      } catch (error) { await rm(temporary, { force: true }).catch(() => {}); throw error; }
      this.state = next;
      if (changesPolicy) ++this.policyRevision;
      return result;
    });
  }
  /** A shared barrier for human rule writes; automatic decisions must wait behind it. */
  beginPolicyWrite() {
    const previous = this.policyWrites.catch(() => {});
    let release: (() => void) | undefined;
    const own = new Promise<void>(resolve => { release = resolve; });
    const barrier = previous.then(() => own);
    this.policyWrites = barrier;
    let finished = false;
    return {
      previous,
      finish: () => {
        if (finished) return;
        finished = true;
        release?.();
        if (this.policyWrites === barrier) this.policyWrites = Promise.resolve();
      },
    };
  }
  waitForPolicyWrites(): Promise<void> { return this.policyWrites.catch(() => {}); }
  get revision() { return this.policyRevision; }
  matchable(target: unknown, match: ApprovalMatch, prefix?: number, patterns?: string[]): boolean { return approvalMatchable(target, match, prefix, patterns); }
  read(context: ApprovalContext): ApprovalSettings { return snapshot(this.state, contextValue(context)); }
  /** The persisted default for conversations created from now on; never applied to existing conversations. */
  defaults(): ApprovalDefaults { return { defaultMode: this.state.defaultMode }; }
  async setDefaultMode(mode: ApprovalMode): Promise<ApprovalDefaults> {
    if (!modes.includes(mode)) throw new Error('Unknown approval mode.');
    return this.change(next => { next.defaultMode = mode; return { defaultMode: mode }; });
  }
  /**
   * Record an explicit starting mode for a brand-new conversation so later default
   * changes never silently alter it, and so legacy conversations with no stored
   * entry continue to resolve to Default. No-op when the default is Default or an
   * entry already exists for this conversation.
   */
  async seedMode(context: ApprovalContext): Promise<void> {
    const checked = contextValue(context);
    await this.queue;
    const mode = this.state.defaultMode;
    if (mode === 'default' || this.state.modes.some(item => item.repositoryPath === checked.repositoryPath && item.conversationId === checked.conversationId)) return;
    await this.change(next => {
      if (next.defaultMode === 'default' || next.modes.some(item => item.repositoryPath === checked.repositoryPath && item.conversationId === checked.conversationId)) return;
      if (next.modes.length >= MAX_MODES) throw new Error('The approval mode limit has been reached.');
      next.modes.push({ repositoryPath: checked.repositoryPath, conversationId: checked.conversationId, mode: next.defaultMode });
    }, true);
  }
  async setMode(context: ApprovalContext, mode: ApprovalMode): Promise<ApprovalSettings> {
    const checked = contextValue(context);
    if (!modes.includes(mode)) throw new Error('Unknown approval mode.');
    return this.change(next => {
      next.modes = next.modes.filter(item => item.repositoryPath !== checked.repositoryPath || item.conversationId !== checked.conversationId);
      if (mode !== 'default') next.modes.push({ repositoryPath: checked.repositoryPath, conversationId: checked.conversationId, mode });
      return snapshot(next, checked);
    }, true);
  }
  async setInstructions(context: ApprovalContext, instructions: string): Promise<ApprovalSettings> {
    const checked = contextValue(context); text(instructions, 'instructions', 20_000, true, true);
    return this.change(next => { next.smartInstructions = instructions; return snapshot(next, checked); }, true);
  }
  async removeRule(context: ApprovalContext, id: string): Promise<ApprovalSettings> {
    const checked = contextValue(context); identifier(id);
    return this.change(next => {
      const rule = next.rules.find(item => item.id === id);
      if (!rule || !visible(rule, checked)) throw new Error('This approval rule is unavailable in the current conversation.');
      next.rules = next.rules.filter(item => item.id !== id);
      return snapshot(next, checked);
    }, true);
  }
  async remember(context: ApprovalContext, target: ApprovalTarget, decision: ApprovalRule['decision'], remember: ApprovalRemember): Promise<ApprovalRule> {
    const checked = contextValue(context), selected = targetValue(target, checked);
    recordObject(remember, ['scope', 'match', 'prefix', 'patterns'], ['scope', 'match']);
    if (remember.match !== 'prefix' && remember.prefix !== undefined) throw new Error('Only prefix approval rules may define a prefix length.');
    if (remember.match === 'glob') globPatterns(remember.patterns);
    else if (remember.patterns !== undefined) throw new Error('Only glob approval rules may define match patterns.');
    if (!scopes.includes(remember.scope) || !matches.includes(remember.match) || !decisions.includes(decision) || !approvalMatchable(selected, remember.match, remember.prefix, remember.patterns)) throw new Error('This approval cannot be remembered with the selected scope or match.');
    const scope = remember.scope, match = remember.match, prefix = match === 'prefix' ? remember.prefix : undefined, patterns = match === 'glob' ? remember.patterns : undefined;
    return this.change(next => {
      const key = targetKey(selected, match, prefix, patterns);
      const existing = next.rules.find(item => item.scope === scope && item.match === match && item.prefix === prefix && item.decision === decision && (scope === 'global' || item.repositoryPath === checked.repositoryPath) && (scope !== 'conversation' || item.conversationId === checked.conversationId) && targetKey(item.target, match, item.prefix, item.patterns) === key);
      if (existing) return existing;
      if (next.rules.length >= MAX_RULES) throw new Error('The approval rule limit has been reached. Remove an unused rule first.');
      const rule: ApprovalRule = { id: randomUUID(), scope, ...(scope === 'global' ? {} : { repositoryPath: checked.repositoryPath }), ...(scope === 'conversation' ? { conversationId: checked.conversationId } : {}), match, ...(prefix !== undefined ? { prefix } : {}), ...(patterns !== undefined ? { patterns } : {}), target: selected, decision, label: ruleLabel(selected, match, prefix, patterns), createdAt: new Date().toISOString() };
      next.rules.push(rule); return rule;
    }, true);
  }
  /** Atomically replace a visible saved rule. The existing target and decision are retained, so editing cannot turn a deny into an allow or silently leave the old scope active. */
  async updateRule(context: ApprovalContext, id: string, remember: ApprovalRemember): Promise<ApprovalSettings> {
    const checked = contextValue(context); identifier(id);
    recordObject(remember, ['scope', 'match', 'prefix', 'patterns'], ['scope', 'match']);
    if (remember.match !== 'prefix' && remember.prefix !== undefined) throw new Error('Only prefix approval rules may define a prefix length.');
    if (remember.match === 'glob') globPatterns(remember.patterns);
    else if (remember.patterns !== undefined) throw new Error('Only glob approval rules may define match patterns.');
    if (!scopes.includes(remember.scope) || !matches.includes(remember.match)) throw new Error('This approval rule cannot use the selected scope or match.');
    return this.change(next => {
      const existing = next.rules.find(item => item.id === id);
      if (!existing || !visible(existing, checked)) throw new Error('This approval rule is unavailable in the current conversation.');
      const target = targetValue(existing.target, checked);
      if (!approvalMatchable(target, remember.match, remember.prefix, remember.patterns)) throw new Error('This approval rule cannot use the selected scope or match.');
      const match = remember.match, prefix = match === 'prefix' ? remember.prefix : undefined, patterns = match === 'glob' ? remember.patterns : undefined, scope = remember.scope;
      const key = targetKey(target, match, prefix, patterns);
      if (next.rules.some(item => item.id !== id && item.scope === scope && item.match === match && item.prefix === prefix && item.decision === existing.decision && (scope === 'global' || item.repositoryPath === checked.repositoryPath) && (scope !== 'conversation' || item.conversationId === checked.conversationId) && targetKey(item.target, match, item.prefix, item.patterns) === key)) throw new Error('An equivalent approval rule already exists.');
      const replacement: ApprovalRule = { id: existing.id, scope, ...(scope === 'global' ? {} : { repositoryPath: checked.repositoryPath }), ...(scope === 'conversation' ? { conversationId: checked.conversationId } : {}), match, ...(prefix === undefined ? {} : { prefix }), ...(patterns === undefined ? {} : { patterns }), target, decision: existing.decision, label: ruleLabel(target, match, prefix, patterns), createdAt: existing.createdAt };
      next.rules = next.rules.map(item => item.id === id ? replacement : item);
      return snapshot(next, checked);
    }, true);
  }
  async saveHistoryRule(context: ApprovalContext, historyId: string, remember: ApprovalRemember): Promise<ApprovalSettings> {
    const checked = contextValue(context); identifier(historyId);
    recordObject(remember, ['scope', 'match', 'prefix', 'patterns'], ['scope', 'match']);
    const selection = structuredClone(remember);
    await this.queue;
    const entry = this.state.history.find(item => item.id === historyId && item.repositoryPath === checked.repositoryPath);
    if (!entry?.target || (entry.decision !== 'allow' && entry.decision !== 'deny')) throw new Error('This decision cannot be saved as an approval rule.');
    await this.remember(checked, entry.target, entry.decision, selection);
    return this.read(checked);
  }
  async record(context: ApprovalContext, request: ApprovalRequest, decision: ApprovalHistoryEntry['decision'], source: ApprovalHistoryEntry['source'], reason: string): Promise<void> {
    const checked = contextValue(context);
    recordObject(request, ['id', 'title', 'detail', 'choices', 'kind', 'target', 'context', 'reviewing', 'reviewReason'], ['id', 'title', 'detail', 'choices']);
    identifier(request.id); text(request.title, 'title', 4000); text(request.detail, 'detail', 200_000, true, true); text(reason, 'reason', 8000, true, true);
    if (!Array.isArray(request.choices) || request.choices.length > 100) throw new Error('Invalid approval choices.');
    canonical(request.choices);
    request.choices.forEach(choice => text(choice, 'choice', 4000));
    if ((request.kind !== undefined && !['approval', 'question'].includes(request.kind)) || (request.reviewing !== undefined && typeof request.reviewing !== 'boolean') || ![...decisions, 'cancel'].includes(decision) || !sources.includes(source)) throw new Error('Invalid approval history decision.');
    if (request.reviewReason !== undefined) text(request.reviewReason, 'review reason', 8000, true, true);
    if (request.context !== undefined && canonical(contextValue(request.context)) !== canonical(checked)) throw new Error('The approval request belongs to another context.');
    if (request.kind === 'question' && source !== 'human') throw new Error('Questions require a human response.');
    const target = request.target === undefined || request.kind === 'question' ? undefined : targetValue(request.target, checked);
    const entry: ApprovalHistoryEntry = { id: randomUUID(), requestId: request.id, repositoryPath: checked.repositoryPath, conversationId: checked.conversationId, ...(target ? { target } : {}), title: request.title, decision, source, reason, createdAt: new Date().toISOString() };
    return this.change(next => { next.history.push(entry); next.history = next.history.slice(-MAX_HISTORY); });
  }
  match(context: ApprovalContext, target: ApprovalTarget | undefined): ApprovalRule | undefined {
    const checked = contextValue(context);
    if (target === undefined) return undefined;
    const selected = targetValue(target, checked);
    const found = this.state.rules.filter(rule => {
      if (!visible(rule, checked)) return false;
      // Glob rules match by evaluating the candidate against the rule's own pattern, never by key equality.
      if (rule.match === 'glob') return rule.target.kind === 'command' && selected.kind === 'command' && approvalGlobMatches(rule.target, rule.patterns, selected);
      const ruleKey = targetKey(rule.target, rule.match, rule.prefix);
      return ruleKey !== undefined && targetKey(selected, rule.match, rule.prefix) === ruleKey;
    });
    const resolved = resolve(found);
    return resolved ? structuredClone(resolved) : undefined;
  }
}

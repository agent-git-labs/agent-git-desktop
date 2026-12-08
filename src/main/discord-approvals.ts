import { randomBytes } from 'node:crypto';
import type { ApprovalRemember, ApprovalTarget } from '../shared/approval-types';
import { approvalMatchable } from '../shared/approval-matching';

/** What a Discord user may choose for one relayed approval. Global scope is never offered from chat. */
export type RelayChoice = 'once' | 'conversation' | 'project' | 'deny';
export interface RelayAnswer { choice: 'accept' | 'decline'; remember?: ApprovalRemember }

export interface RelayedApproval {
  token: string;
  requestId: string;
  endpointId: string;
  workspacePath: string;
  conversationId: string;
  channelId: string;
  messageId?: string;
  choices: RelayChoice[];
  title: string;
  createdAt: number;
  resolved?: string;
}

const HIGH_RISK_COMMAND = /(^|[\s;&|(])(rm\s+-[a-z]*[rf]|git\s+(push|reset\s+--hard|clean\b|checkout\s+--|branch\s+-D|tag\s+-d)|sudo\b|chmod\s+-R|chown\s+-R|dd\s|mkfs|shutdown|reboot|kill(all)?\s+-9|npm\s+publish|gh\s+(pr\s+merge|release|repo\s+delete)|curl\b[^\n]*\|\s*(ba|z)?sh|wget\b[^\n]*\|\s*(ba|z)?sh)/i;
const HIGH_RISK_TOOL = /(push|publish|delete|remove|merge|send|post|deploy|release|secret|credential|token|commit|reset|force|bridge_send|bridge_edit|github)/i;

/**
 * Conservative risk check for chat answers. Anything destructive, publishing, or network-facing is high risk;
 * high-risk requests can only be allowed once or declined from chat, never remembered.
 */
export function highRisk(target: ApprovalTarget | undefined): boolean {
  if (!target) return true;
  if (target.kind === 'command') return HIGH_RISK_COMMAND.test(target.command) || /[;&|`$<>]/.test(target.command);
  if (target.kind === 'mcp') return HIGH_RISK_TOOL.test(`${target.server} ${target.tool}`);
  if (target.kind === 'tool') return HIGH_RISK_TOOL.test(target.tool);
  return true; // file and permission changes are reviewed in the app
}

export function relayChoices(target: ApprovalTarget | undefined): RelayChoice[] {
  if (highRisk(target) || !approvalMatchable(target, 'exact')) return ['once', 'deny'];
  return ['once', 'conversation', 'project', 'deny'];
}

export function relayAnswer(choice: RelayChoice): RelayAnswer {
  if (choice === 'deny') return { choice: 'decline' };
  if (choice === 'once') return { choice: 'accept' };
  return { choice: 'accept', remember: { scope: choice, match: 'exact' } };
}

const LABELS: Record<RelayChoice, { label: string; style: number }> = {
  once: { label: 'Allow once', style: 3 },
  conversation: { label: 'Allow · this conversation', style: 1 },
  project: { label: 'Allow · this project', style: 1 },
  deny: { label: 'Deny', style: 4 },
};
const OUTCOME: Record<RelayChoice, string> = {
  once: 'Allowed once', conversation: 'Allowed and remembered for this conversation', project: 'Allowed and remembered for this project', deny: 'Declined',
};

/** Strip mentions and code fences so request text cannot ping people or break out of its block. */
function safe(text: string, max: number): string {
  const clean = text.replace(/@(everyone|here)/gi, '@​$1').replace(/<@[!&]?\d+>/g, '@user').replace(/```/g, '`​``');
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
const customId = (token: string, choice: RelayChoice) => `agit:appr:${token}:${choice}`;

export function parseCustomId(id: unknown): { token: string; choice: RelayChoice } | undefined {
  const match = typeof id === 'string' ? /^agit:appr:([a-f0-9]{8}):(once|conversation|project|deny)$/.exec(id) : null;
  return match ? { token: match[1], choice: match[2] as RelayChoice } : undefined;
}

/** A text fallback reply: "allow a1b2c3d4", "allow a1b2c3d4 project", "deny a1b2c3d4". A bare "allow" never answers. */
export function parseReply(text: string): { token: string; choice: RelayChoice } | undefined {
  const match = /^\s*(allow|approve|deny|decline)\s+([a-f0-9]{8})(?:\s+(once|conversation|project))?\s*$/i.exec(text);
  if (!match) return undefined;
  const verb = match[1].toLowerCase();
  if (verb === 'deny' || verb === 'decline') return match[3] ? undefined : { token: match[2].toLowerCase(), choice: 'deny' };
  return { token: match[2].toLowerCase(), choice: (match[3]?.toLowerCase() as RelayChoice | undefined) ?? 'once' };
}

export function approvalMessage(approval: RelayedApproval, detail: string, cwd: string) {
  const location = cwd.split('/').filter(Boolean).at(-1) ?? cwd;
  const fallback = approval.choices.map(choice => choice === 'deny' ? `deny ${approval.token}` : choice === 'once' ? `allow ${approval.token}` : `allow ${approval.token} ${choice}`).join(' · ');
  return {
    content: safe(`🔐 **Approval needed** \`${approval.token}\` · ${location}\n**${approval.title}**\n\`\`\`\n${detail}\n\`\`\`\nOr reply: ${fallback}`, 1990),
    allowed_mentions: { parse: [] },
    components: [{ type: 1, components: approval.choices.map(choice => ({ type: 2, style: LABELS[choice].style, label: LABELS[choice].label, custom_id: customId(approval.token, choice) })) }],
  };
}

export function resolvedMessage(approval: RelayedApproval, outcome: string) {
  return {
    content: safe(`🔐 \`${approval.token}\` **${approval.title}**\n${outcome}`, 1990),
    allowed_mentions: { parse: [] },
    components: [{ type: 1, components: approval.choices.map(choice => ({ type: 2, style: 2, label: LABELS[choice].label, custom_id: customId(approval.token, choice), disabled: true })) }],
  };
}

export function outcomeText(choice: RelayChoice, by: string): string { return `${OUTCOME[choice]} by ${safe(by, 80)}.`; }

const EXPIRY_MS = 6 * 60 * 60 * 1000;

/** In-memory map from short tokens to pending requests. Tokens never contain paths or secrets and expire. */
export class RelayedApprovals {
  private readonly byToken = new Map<string, RelayedApproval>();
  constructor(private readonly now: () => number = Date.now) {}

  create(input: Omit<RelayedApproval, 'token' | 'createdAt' | 'choices'> & { target?: ApprovalTarget }): RelayedApproval {
    this.prune();
    let token: string;
    do token = randomBytes(4).toString('hex'); while (this.byToken.has(token));
    const { target, ...rest } = input;
    const approval: RelayedApproval = { ...rest, token, createdAt: this.now(), choices: relayChoices(target) };
    this.byToken.set(token, approval);
    return approval;
  }
  get(token: string): RelayedApproval | undefined { this.prune(); return this.byToken.get(token); }
  forRequest(requestId: string, conversationId: string): RelayedApproval[] {
    return [...this.byToken.values()].filter(item => item.requestId === requestId && item.conversationId === conversationId);
  }
  pending(endpointId?: string): RelayedApproval[] { this.prune(); return [...this.byToken.values()].filter(item => !item.resolved && (!endpointId || item.endpointId === endpointId)); }
  resolve(token: string, outcome: string): RelayedApproval | undefined {
    const approval = this.byToken.get(token);
    if (!approval || approval.resolved) return undefined;
    approval.resolved = outcome;
    return approval;
  }
  clear() { this.byToken.clear(); }
  private prune() {
    const cutoff = this.now() - EXPIRY_MS;
    for (const [token, approval] of this.byToken) if (approval.createdAt < cutoff) this.byToken.delete(token);
  }
}

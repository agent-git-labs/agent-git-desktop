import type { ApprovalContext, ApprovalMatch, ApprovalTarget } from './approval-types';

const MAX_TARGET = 64_000;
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
  if (!(/^(?:\/|[a-zA-Z]:[\\/]|\\\\)/.test(value)) || value.trim() !== value) throw new Error('Approval paths must be absolute.');
}
function identifier(value: unknown): asserts value is string {
  text(value, 'identifier', 256);
  if (value.trim() !== value) throw new Error('Invalid approval identifier.');
}
/** Canonical JSON rejects values that JSON.stringify would silently discard or transform. */
export function canonicalApprovalJson(value: unknown): string {
  let nodes = 0;
  const ancestors = new Set<object>();
  const visit = (item: unknown, depth: number): string => {
    if (++nodes > 10_000 || depth > 32) throw new Error('Approval input is too complex.');
    if (item === null || typeof item === 'boolean') return JSON.stringify(item);
    if (typeof item === 'string') { if (item.length > MAX_TARGET) throw new Error('Approval input is too large.'); return JSON.stringify(item); }
    if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item);
    if (!item || typeof item !== 'object' || ancestors.has(item)) throw new Error('Approval input must contain only finite JSON values.');
    ancestors.add(item);
    let result: string;
    if (Array.isArray(item)) {
      if (item.length > 10_000 || Reflect.ownKeys(item).length !== item.length + 1) throw new Error('Invalid approval input array.');
      result = '[';
      for (let index = 0; index < item.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error('Invalid approval input array.');
        result += `${index ? ',' : ''}${visit(descriptor.value, depth + 1)}`;
        if (result.length > MAX_TARGET) throw new Error('Approval input is too large.');
      }
      result += ']';
    } else {
      const keys = Object.keys(item).sort();
      recordObject(item, keys);
      result = '{';
      for (const key of keys) {
        if (key.length > MAX_TARGET) throw new Error('Approval input is too large.');
        result += `${result.length > 1 ? ',' : ''}${JSON.stringify(key)}:${visit(item[key], depth + 1)}`;
        if (result.length > MAX_TARGET) throw new Error('Approval input is too large.');
      }
      result += '}';
    }
    ancestors.delete(item);
    if (result.length > MAX_TARGET) throw new Error('Approval input is too large.');
    return result;
  };
  return visit(value, 0);
}

export function checkedApprovalTarget(value: unknown, context?: ApprovalContext): ApprovalTarget {
  if (!value || typeof value !== 'object') throw new Error('This request has no matchable approval target.');
  const kind = Object.getOwnPropertyDescriptor(value, 'kind')?.value;
  let result: ApprovalTarget;
  if (kind === 'command') {
    recordObject(value, ['kind', 'command', 'cwd'], ['kind', 'command']);
    text(value.command, 'command', 16_000, false, true);
    if (value.cwd !== undefined) path(value.cwd);
    result = { kind, command: value.command, ...(value.cwd !== undefined || context ? { cwd: (value.cwd ?? context?.workspacePath) as string } : {}) };
  } else if (kind === 'mcp') {
    recordObject(value, ['kind', 'server', 'tool', 'arguments']); identifier(value.server); identifier(value.tool);
    result = { kind, server: value.server, tool: value.tool, arguments: JSON.parse(canonicalApprovalJson(value.arguments)) };
  } else if (kind === 'tool') {
    recordObject(value, ['kind', 'tool', 'input']); identifier(value.tool);
    result = { kind, tool: value.tool, input: JSON.parse(canonicalApprovalJson(value.input)) };
  } else if (kind === 'file' || kind === 'permissions') {
    const field = kind === 'file' ? 'changes' : 'permissions';
    recordObject(value, ['kind', field, 'cwd'], ['kind', field]);
    if (value.cwd !== undefined) path(value.cwd);
    const cwd = value.cwd ?? context?.workspacePath;
    const input = JSON.parse(canonicalApprovalJson(value[field]));
    result = kind === 'file' ? { kind, changes: input, ...(cwd === undefined ? {} : { cwd: cwd as string }) } : { kind, permissions: input, ...(cwd === undefined ? {} : { cwd: cwd as string }) };
  } else throw new Error('Unknown approval target.');
  canonicalApprovalJson(result);
  return result;
}

const plainExecutables = new Set(['ls', 'cat', 'rg', 'grep', 'pwd', 'head', 'tail', 'wc', 'diff', 'sort', 'uniq', 'mkdir', 'rmdir', 'rm', 'cp', 'mv', 'touch', 'stat', 'file', 'du', 'df', 'echo', 'printf', 'true', 'false', 'sleep', 'which', 'whoami']);
const wrappers = new Set(['env', 'sudo', 'doas', 'su', 'runuser', 'command', 'builtin', 'exec', 'eval', 'source', '.', 'time', 'nohup', 'nice', 'timeout', 'setsid', 'ionice', 'chrt', 'stdbuf', 'watch', 'xargs', 'find', 'ssh', 'parallel', 'npx']);
const interpreters = /^(?:(?:ba|da|z|fi|c|tc|k)?sh|shell|pwsh|powershell|cmd|python|pypy|node(?:js)?|ruby|perl|php|lua|luajit|deno|bun|awk|gawk|mawk|sed|osascript|rscript|tclsh|wish|java|js|ts-node|tsx)(?:\d+(?:\.\d+)*)?$/;
const shellWrappers = new Set(['sh', 'bash', 'dash', 'zsh']);

export interface ApprovalCommandMatch {
  /** Tokens used by command and prefix rules, never shell syntax. */
  tokens: string[];
  /** The number of pinned tokens in the broad command/script identity. */
  identityLength: number;
  /** Script rules retain the workspace because a relative script is workspace-specific. */
  workspaceBound: boolean;
}

function words(command: string): string[] | undefined {
  if (typeof command !== 'string' || !command.trim() || command.length > 16_000 || /[\u0000-\u001f\u007f$`\\;&|<>(){}\[\]*?!~#]/.test(command)) return undefined;
  const result: string[] = [];
  let word = '', quote = '', started = false;
  for (const char of command) {
    if (quote) { if (char === quote) quote = ''; else word += char; started = true; }
    else if (char === '"' || char === "'") { quote = char; started = true; }
    else if (char === ' ') { if (started) { result.push(word); word = ''; started = false; } }
    else { word += char; started = true; }
  }
  if (quote) return undefined;
  if (started) result.push(word);
  return result;
}

function executableName(executable: string): string | undefined {
  if (!/^[a-zA-Z0-9_./+-]+$/.test(executable) || executable.startsWith('-')) return undefined;
  return executable.split('/').at(-1)!.toLowerCase().replace(/\.exe$/, '');
}

function plainMatch(command: string): ApprovalCommandMatch | undefined {
  const tokens = words(command), executable = tokens?.[0];
  if (!tokens || !executable) return undefined;
  const name = executableName(executable);
  if (!name || wrappers.has(name) || interpreters.test(name)) return undefined;
  if (plainExecutables.has(name) || tokens.length === 1) return { tokens, identityLength: 1, workspaceBound: false };
  const subcommand = tokens[1];
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(subcommand)) return undefined;
  if ((['npm', 'pnpm', 'yarn'].includes(name) && ['exec', 'dlx', 'node', 'env'].includes(subcommand)) || (name === 'git' && ['-c', 'config'].includes(subcommand))) return undefined;
  return { tokens, identityLength: 2, workspaceBound: false };
}

/** Parse one deliberately narrow shell wrapper around one Node script invocation. */
function nodeScriptMatch(inner: string[], wrapper: string[] = []): ApprovalCommandMatch | undefined {
  if (!inner || inner.length < 2) return undefined;
  const node = executableName(inner[0]);
  if (!node || !/^node(?:js)?(?:\d+(?:\.\d+)*)?$/.test(node)) return undefined;
  // A file path is required: node -e/eval, flags, nested shells, and dynamic code stay exact-only.
  if (inner[1].startsWith('-') || !/^(?:[a-zA-Z0-9_./+-]+)\.(?:[cm]?js)$/i.test(inner[1]) || inner[1].startsWith('/dev/') || interpreters.test(executableName(inner[1]) ?? '')) return undefined;
  return { tokens: [...wrapper, ...inner], identityLength: wrapper.length + 2, workspaceBound: true };
}

function wrappedScriptMatch(command: string): ApprovalCommandMatch | undefined {
  const outer = words(command);
  if (!outer) return undefined;
  const direct = nodeScriptMatch(outer);
  if (direct) return direct;
  if (outer.length !== 3) return undefined;
  const shell = executableName(outer[0]);
  if (!shell || !shellWrappers.has(shell) || !['-c', '-lc'].includes(outer[1])) return undefined;
  const inner = words(outer[2]);
  if (!inner) return undefined;
  // A wrapper around one plain command matches as that command: the wrapper adds no
  // argv of its own, and plainMatch still rejects nested shells, interpreters and wrappers.
  return nodeScriptMatch(inner, outer.slice(0, 2)) ?? plainMatch(outer[2]);
}

/** Whether the command is a single-command `sh|bash|dash|zsh -c|-lc '…'` wrapper whose inner command is matchable. */
export function isShellWrappedCommand(command: string): boolean {
  const outer = words(command);
  return !!outer && outer.length === 3 && shellWrappers.has(executableName(outer[0]) ?? '') && ['-c', '-lc'].includes(outer[1]) && approvalCommandMatch(command) !== undefined;
}

/** Return the conservative rule representation for a plain command or one safe shell wrapper. */
export function approvalCommandMatch(command: string): ApprovalCommandMatch | undefined {
  return plainMatch(command) ?? wrappedScriptMatch(command);
}

/** Tokenize a command into argv words, or undefined when it is not a plain, safely matchable invocation. */
export function commandTokens(command: string): string[] | undefined {
  return approvalCommandMatch(command)?.tokens;
}

/** Return a conservative executable/subcommand identity, never a shell expression. */
export function approvalCommand(command: string): string | undefined {
  const match = approvalCommandMatch(command);
  if (!match) return undefined;
  const words = match.tokens, executable = words[0];
  if (match.workspaceBound) return words.slice(0, match.identityLength).map(displayToken).join(' ');
  const name = executable.split('/').at(-1)!.toLowerCase().replace(/\.exe$/, '');
  if (plainExecutables.has(name) || words.length === 1) return executable;
  const subcommand = words[1];
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(subcommand)) return undefined;
  if ((['npm', 'pnpm', 'yarn'].includes(name) && ['exec', 'dlx', 'node', 'env'].includes(subcommand)) || (name === 'git' && ['-c', 'config'].includes(subcommand))) return undefined;
  return `${executable} ${subcommand}`;
}

/** The number of leading tokens the `command` match pins (1 for plain executables, 2 for a subcommand). */
export function approvalCommandLength(command: string): number | undefined {
  return approvalCommandMatch(command)?.identityLength;
}

export function approvalMatchable(target: unknown, match: ApprovalMatch, prefix?: number, patterns?: string[]): boolean {
  try {
    const checked = checkedApprovalTarget(target);
    if (match === 'exact') return true;
    if (match === 'command') return checked.kind === 'command' && approvalCommand(checked.command) !== undefined;
    if (match === 'prefix') {
      if (checked.kind !== 'command' || !Number.isInteger(prefix)) return false;
      const tokens = commandTokens(checked.command), min = approvalCommandLength(checked.command);
      return !!tokens && min !== undefined && prefix! > min && prefix! <= tokens.length;
    }
    if (match === 'glob') return checked.kind === 'command' && approvalGlobTokens(checked.command, patterns) !== undefined;
    return match === 'tool' && (checked.kind === 'mcp' || checked.kind === 'tool');
  } catch { return false; }
}
function displayToken(token: string): string { return token === '' || /[\s"'\\]/.test(token) ? JSON.stringify(token) : token; }

const GLOB_MAX_TOKENS = 64;
const GLOB_REST = '**';
/** True when the token uses in-token wildcards and must be glob-matched rather than compared literally. */
function globWildcard(pattern: string): boolean { return pattern.includes('*') || pattern.includes('?'); }
/** Reject pattern tokens that are structurally invalid: oversized, out of charset, or an `**` that is not the final token. `*` may appear inside a token or as a lone single-token wildcard anywhere. */
function validGlobToken(pattern: unknown, isLast: boolean): pattern is string {
  if (typeof pattern !== 'string' || pattern.length < 1 || pattern.length > 256) return false;
  if (pattern === GLOB_REST) return isLast;
  // `*` is permitted within a token; every other character must be in the safe argv charset.
  return /^[a-zA-Z0-9_.,:=@/+*?-]+$/.test(pattern) && !pattern.includes(GLOB_REST);
}

/** Validate and normalize an editable glob pattern: the pinned identity tokens followed by bounded wildcard tokens. Returns the identity and pattern tokens, or undefined when the structure is unsupported. */
export function approvalGlobTokens(command: string, patterns: unknown): { identity: string[]; patterns: string[]; workspaceBound: boolean } | undefined {
  const parsed = approvalCommandMatch(command);
  if (!parsed || !Array.isArray(patterns) || patterns.length < 1 || patterns.length > GLOB_MAX_TOKENS) return undefined;
  for (let index = 0; index < patterns.length; index++) if (!validGlobToken(patterns[index], index === patterns.length - 1)) return undefined;
  // Require at least one wildcard overall, otherwise this is an exact request expressed verbosely.
  if (!patterns.some(pattern => pattern === GLOB_REST || pattern === '*' || globWildcard(pattern))) return undefined;
  return { identity: parsed.tokens.slice(0, parsed.identityLength), patterns: patterns as string[], workspaceBound: parsed.workspaceBound };
}

/** Match one argument token against one pattern token in bounded O(len * patternLength) time with linear backtracking, never exponential. `*` matches any run of characters within the single token; `?` matches one character. */
function globTokenMatches(pattern: string, value: string): boolean {
  let p = 0, v = 0, star = -1, mark = 0;
  while (v < value.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === value[v])) { p++; v++; }
    else if (p < pattern.length && pattern[p] === '*') { star = p++; mark = v; }
    else if (star !== -1) { p = star + 1; v = ++mark; }
    else return false;
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

/** A normalized command-family rule: the pinned identity tokens, a per-position argument constraint list, and whether a trailing `**` absorbs any further arguments. Each slot is a single-token constraint string. */
export interface CommandConstraint { identity: string[]; slots: string[]; rest: boolean; workspaceBound: boolean; cwd?: string }

/** Normalize a command / prefix / glob rule into an argument-position constraint model, or undefined when the rule is not a supported command-family shape. */
export function commandConstraint(match: ApprovalMatch, target: ApprovalTarget, prefix?: number, patterns?: string[]): CommandConstraint | undefined {
  if (target.kind !== 'command') return undefined;
  const parsed = approvalCommandMatch(target.command);
  if (!parsed) return undefined;
  const base = { identity: parsed.tokens.slice(0, parsed.identityLength), workspaceBound: parsed.workspaceBound, cwd: target.cwd };
  if (match === 'command') return { ...base, slots: [], rest: true };
  if (match === 'prefix') {
    if (!Number.isInteger(prefix) || prefix! <= parsed.identityLength || prefix! > parsed.tokens.length) return undefined;
    // Prefix pins literal tokens beyond the identity, then allows any trailing arguments.
    return { ...base, slots: parsed.tokens.slice(parsed.identityLength, prefix!), rest: true };
  }
  if (match === 'glob') {
    const glob = approvalGlobTokens(target.command, patterns);
    if (!glob) return undefined;
    const rest = glob.patterns[glob.patterns.length - 1] === GLOB_REST;
    return { ...base, slots: rest ? glob.patterns.slice(0, -1) : glob.patterns, rest, workspaceBound: glob.workspaceBound };
  }
  return undefined;
}

/** True when every single argument value accepted by slot `a` is also accepted by slot `b` (a's constraint is contained in b's). Conservative: unprovable cases return false so an allow never silently escapes a deny. */
function slotContains(a: string, b: string): boolean {
  if (a === b) return true;
  const aWild = a === '*' || globWildcard(a), bWild = b === '*' || globWildcard(b);
  // A literal `a` is contained in `b` when `b` accepts that exact value.
  if (!aWild) return b === '*' ? true : bWild ? globTokenMatches(b, a) : a === b;
  // A wildcard `a` accepts more than one value; it is contained only in a `*` that accepts everything.
  return b === '*';
}

/** True when rule A's matched request-set is a subset of rule B's (A is strictly or equally narrow). Both must be the same command identity. Conservative: any shape it cannot prove contained returns false. */
export function commandConstraintContains(a: CommandConstraint, b: CommandConstraint): boolean {
  if (a.identity.length !== b.identity.length || a.identity.some((token, index) => token !== b.identity[index])) return false;
  if (a.workspaceBound !== b.workspaceBound || (a.workspaceBound && a.cwd !== b.cwd)) return false;
  const bn = b.slots.length;
  // A can never match fewer argument positions than B pins, or B would accept requests A does not represent.
  if (a.slots.length < bn) return false;
  for (let index = 0; index < bn; index++) if (!slotContains(a.slots[index], b.slots[index])) return false;
  // Positions beyond B's pinned slots, or a trailing-rest in A, must be absorbed by B's trailing rest.
  if ((a.slots.length > bn || a.rest) && !b.rest) return false;
  return true;
}

/** Match a candidate command's argv against a stored glob rule, using the rule's own identity to avoid trusting the candidate's parse. */
function globMatchesArgv(ruleIdentity: string[], rulePatterns: string[], candidate: string): boolean {
  const tokens = commandTokens(candidate);
  if (!tokens || tokens.length < ruleIdentity.length) return false;
  for (let index = 0; index < ruleIdentity.length; index++) if (tokens[index] !== ruleIdentity[index]) return false;
  const args = tokens.slice(ruleIdentity.length);
  const rest = rulePatterns[rulePatterns.length - 1] === GLOB_REST;
  const fixed = rest ? rulePatterns.slice(0, -1) : rulePatterns;
  if (rest ? args.length < fixed.length : args.length !== fixed.length) return false;
  // Each fixed pattern pins exactly one argument token: a lone `*` matches any single token, otherwise glob within the token.
  return fixed.every((pattern, index) => pattern === '*' ? true : globWildcard(pattern) ? globTokenMatches(pattern, args[index]) : pattern === args[index]);
}

/** Claude-style prefix label for a pinned-token rule, e.g. `git commit -m *`. */
export function approvalPrefixLabel(command: string, prefix: number): string | undefined {
  const tokens = commandTokens(command);
  if (!tokens || !Number.isInteger(prefix) || prefix < 1 || prefix > tokens.length) return undefined;
  return `${tokens.slice(0, prefix).map(displayToken).join(' ')} *`;
}

/** Canonical match key for a pinned-token prefix, distinct from the exact-target key. */
export function approvalPrefixKey(command: string, prefix: number): string | undefined {
  const tokens = commandTokens(command);
  if (!tokens || !Number.isInteger(prefix) || prefix < 1 || prefix > tokens.length) return undefined;
  return canonicalApprovalJson({ kind: 'command', prefix: tokens.slice(0, prefix) });
}

/** Stable key for a broad command/script rule. Legacy plain-command keys intentionally remain unchanged. */
export function approvalCommandKey(target: Extract<ApprovalTarget, { kind: 'command' }>): string | undefined {
  const match = approvalCommandMatch(target.command);
  if (!match) return undefined;
  if (!match.workspaceBound) return approvalCommand(target.command);
  return canonicalApprovalJson({ kind: 'wrapped-script', cwd: target.cwd, tokens: match.tokens.slice(0, match.identityLength) });
}

/** Stable key for a pinned command/script prefix. Wrapped scripts retain their workspace. */
export function approvalPrefixTargetKey(target: Extract<ApprovalTarget, { kind: 'command' }>, prefix: number): string | undefined {
  const match = approvalCommandMatch(target.command);
  if (!match || !Number.isInteger(prefix) || prefix < 1 || prefix > match.tokens.length) return undefined;
  if (!match.workspaceBound) return approvalPrefixKey(target.command, prefix);
  return canonicalApprovalJson({ kind: 'wrapped-script-prefix', cwd: target.cwd, tokens: match.tokens.slice(0, prefix) });
}

/** Display label for an editable glob rule, e.g. `git commit -m * --signoff`. */
export function approvalGlobLabel(command: string, patterns: unknown): string | undefined {
  const glob = approvalGlobTokens(command, patterns);
  if (!glob) return undefined;
  return [...glob.identity.map(displayToken), ...glob.patterns.map(pattern => globWildcard(pattern) ? pattern : displayToken(pattern))].join(' ');
}

/** Stable key for an editable glob rule. Wrapped scripts retain their workspace; the identity and pattern tokens together form the identity. */
export function approvalGlobTargetKey(target: Extract<ApprovalTarget, { kind: 'command' }>, patterns: unknown): string | undefined {
  const glob = approvalGlobTokens(target.command, patterns);
  if (!glob) return undefined;
  return canonicalApprovalJson({ kind: 'glob', ...(glob.workspaceBound ? { cwd: target.cwd } : {}), identity: glob.identity, patterns: glob.patterns });
}

/** True when a candidate command satisfies a stored glob rule, honoring the wrapper/workspace binding of the rule's own target. */
export function approvalGlobMatches(rule: Extract<ApprovalTarget, { kind: 'command' }>, patterns: unknown, candidate: Extract<ApprovalTarget, { kind: 'command' }>): boolean {
  const glob = approvalGlobTokens(rule.command, patterns);
  if (!glob) return false;
  if (glob.workspaceBound && rule.cwd !== candidate.cwd) return false;
  return globMatchesArgv(glob.identity, glob.patterns, candidate.command);
}

/** Presentation data for a rule, kept separate from a shell command so token patterns are not copy-pasted as executable syntax. */
export function approvalCommandPattern(target: Extract<ApprovalTarget, { kind: 'command' }>, match: 'command' | 'prefix' | 'glob', prefix?: number, patterns?: string[]): { wrapper?: string; argv: string; cwd?: string } | undefined {
  const parsed = approvalCommandMatch(target.command);
  if (!parsed) return undefined;
  if (match === 'glob') {
    const glob = approvalGlobTokens(target.command, patterns);
    if (!glob) return undefined;
    const pinned = glob.identity;
    const display = (tokens: string[], asPattern: boolean) => tokens.map(token => asPattern && globWildcard(token) ? token : displayToken(token)).join(' ');
    if (!glob.workspaceBound) return { argv: `${display(pinned, false)} ${display(glob.patterns, true)}`.trim() };
    const hasWrapper = pinned.length >= 2 && shellWrappers.has(executableName(pinned[0]) ?? '') && ['-c', '-lc'].includes(pinned[1]);
    const wrapper = hasWrapper ? pinned.slice(0, 2).map(displayToken).join(' ') : undefined;
    return { ...(wrapper ? { wrapper } : {}), argv: `${display(pinned.slice(hasWrapper ? 2 : 0), false)} ${display(glob.patterns, true)}`.trim(), cwd: target.cwd };
  }
  const length = match === 'command' ? parsed.identityLength : prefix;
  if (!Number.isInteger(length) || length! < 1 || length! > parsed.tokens.length) return undefined;
  const pinned = parsed.tokens.slice(0, length);
  if (!parsed.workspaceBound) return { argv: `${pinned.map(displayToken).join(' ')} *` };
  const hasWrapper = pinned.length >= 2 && shellWrappers.has(executableName(pinned[0]) ?? '') && ['-c', '-lc'].includes(pinned[1]);
  const wrapper = hasWrapper ? pinned.slice(0, 2).map(displayToken).join(' ') : undefined;
  return { ...(wrapper ? { wrapper } : {}), argv: `${pinned.slice(hasWrapper ? 2 : 0).map(displayToken).join(' ')} *`, cwd: target.cwd };
}

export function approvalTargetLabel(target: ApprovalTarget): string {
  const checked = checkedApprovalTarget(target);
  return (checked.kind === 'command' ? checked.command : checked.kind === 'mcp' ? `${checked.server}: ${checked.tool}` : checked.kind === 'tool' ? checked.tool : checked.kind === 'file' ? 'File changes' : 'Additional permissions').slice(0, 1000);
}

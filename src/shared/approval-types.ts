export type ApprovalMode = 'default' | 'approve-for-me' | 'smart';
export type ApprovalScope = 'conversation' | 'project' | 'global';
export type ApprovalMatch = 'exact' | 'command' | 'prefix' | 'glob' | 'tool';
export interface ApprovalContext { repositoryPath: string; workspacePath: string; conversationId: string }
export type ApprovalTarget =
  | { kind: 'command'; command: string; cwd?: string }
  | { kind: 'mcp'; server: string; tool: string; arguments: unknown }
  | { kind: 'tool'; tool: string; input: unknown }
  | { kind: 'file'; changes: unknown; cwd?: string }
  | { kind: 'permissions'; permissions: unknown; cwd?: string };
export interface ApprovalRemember { scope: ApprovalScope; match: ApprovalMatch; prefix?: number; patterns?: string[] }
export interface ApprovalRule {
  id: string; scope: ApprovalScope; repositoryPath?: string; conversationId?: string;
  match: ApprovalMatch; prefix?: number; patterns?: string[]; target: ApprovalTarget; decision: 'allow' | 'deny'; label: string; createdAt: string;
}
/** An AI-drafted recommendation for how to remember an approval, by command type and risk. */
export interface ApprovalSuggestion {
  category: string; risk: 'low' | 'medium' | 'high'; decision: 'allow' | 'deny';
  match: ApprovalMatch; prefix?: number; patterns?: string[];
  /** `once` recommends answering this request without saving a rule. */
  scope: 'once' | ApprovalScope; reason: string;
  /** Set when the app narrowed the advisor's match or scope to one that can be stored for this request. */
  adjusted?: true;
}
export interface ApprovalHistoryEntry {
  id: string; requestId: string; repositoryPath: string; conversationId: string;
  target?: ApprovalTarget; title: string; decision: 'allow' | 'deny' | 'cancel';
  source: 'human' | 'rule' | 'approve-for-me' | 'smart'; reason: string; createdAt: string;
}
export interface ApprovalSettings {
  context: ApprovalContext; mode: ApprovalMode; rules: ApprovalRule[]; history: ApprovalHistoryEntry[]; smartInstructions: string; defaultMode: ApprovalMode;
}
/** The persisted default applied only to conversations created after it is set. */
export interface ApprovalDefaults { defaultMode: ApprovalMode }
export interface ApprovalApi {
  read(): Promise<ApprovalSettings | null>;
  readDefaults(): Promise<ApprovalDefaults>;
  setMode(context: ApprovalContext, mode: ApprovalMode): Promise<ApprovalSettings>;
  setDefaultMode(mode: ApprovalMode): Promise<ApprovalDefaults>;
  removeRule(context: ApprovalContext, id: string): Promise<ApprovalSettings>;
  updateRule(context: ApprovalContext, id: string, remember: ApprovalRemember): Promise<ApprovalSettings>;
  setInstructions(context: ApprovalContext, text: string): Promise<ApprovalSettings>;
  saveHistoryRule(context: ApprovalContext, historyId: string, remember: ApprovalRemember): Promise<ApprovalSettings>;
  suggestHistoryRule(context: ApprovalContext, historyId: string): Promise<ApprovalSuggestion>;
}

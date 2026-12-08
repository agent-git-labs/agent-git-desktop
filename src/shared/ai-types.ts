import type { AgentSelection, ChatMessage, HarnessId } from './types';

export type SidecarTier = 'smart' | 'quick';
export type SidecarProfileKey = SidecarTier | 'guardrail';
export type SidecarAction = 'explanation' | 'step-review' | 'step-summary' | 'conversation-title' | 'commit-message' | 'pr-description' | 'branch-name';
export type SidecarAssignments = Record<SidecarAction, SidecarTier>;
export type SidecarAutomatic = Partial<Record<SidecarAction, boolean>>;
export type SidecarProfile = AgentSelection;
export type SidecarProfiles = Record<SidecarTier, SidecarProfile> & { guardrail?: SidecarProfile; assignments?: SidecarAssignments; automatic?: SidecarAutomatic };
export type SidecarUpdate = SidecarProfile & { actions?: SidecarAction[]; automatic?: SidecarAutomatic; inherit?: true };
export type SidecarSettings = Record<HarnessId, SidecarProfiles>;
export interface SidecarApi {
  read(): Promise<SidecarSettings>;
  write(harness: HarnessId, tier: SidecarProfileKey, update: SidecarUpdate): Promise<SidecarSettings>;
}

export type AiDraftKind = 'step-summary' | 'commit-message' | 'pr-description' | 'conversation-title' | 'branch-name';
export interface AiDraftRequest { kind: AiDraftKind; workspacePath: string; stepIds?: string[]; base?: string; utterance?: string }
export interface AiDraftResult { title?: string; summary?: string; message?: string; body?: string; branchName?: string }
export interface ExplanationTarget {
  path: string;
  stepIds: string[];
  mode: 'edit' | 'diff';
  side: 'before' | 'after';
  startLine: number;
  endLine: number;
}
export type EditorExplainSelection = Omit<ExplanationTarget, 'path' | 'stepIds' | 'mode'>;
export interface ExplanationThread {
  id: string;
  conversationId: string;
  workspacePath: string;
  target: ExplanationTarget;
  messages: ChatMessage[];
  createdAt: string;
  updatedAt: string;
  sourceSnapshot?: { beforeTree: string; afterTree: string; turnId?: string; binding?: 'bound' | 'unbound' };
}
export interface MainTurnExplanationRequest { workspacePath: string; turnId: string; path: string; text: string; beforeTree?: string }
export interface ExplainRequest { workspacePath: string; target?: ExplanationTarget; threadId?: string; prompt?: string; requestId?: string }
export type ExplanationProgress = { requestId: string; workspacePath: string; threadId: string } & (
  | { phase: 'started'; thread: ExplanationThread }
  | { phase: 'streaming'; text: string }
);
export interface AiActionsApi {
  generate(input: AiDraftRequest, automaticStepId?: string): Promise<AiDraftResult>;
  explain(input: ExplainRequest): Promise<ExplanationThread>;
  explanations(workspacePath: string, path?: string): Promise<ExplanationThread[]>;
  explanationDiff(workspacePath: string, threadId: string): Promise<{ path: string; before: string; after: string; binary: boolean; additions: number; deletions: number }>;
  cancel(): Promise<void>;
}

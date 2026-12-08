import type { PullRequest } from './types';

export interface GitHubAccount { host: string; login: string; active: boolean; authenticated: boolean; gitProtocol: string; error?: string }
export interface GitHubAccounts { installed: boolean; accounts: GitHubAccount[]; currentHost?: string; targetBranch?: string; targetRemote?: string; error?: string }
export interface GitHubLogin { id: string; host: string; state: 'starting' | 'waiting' | 'completed' | 'failed' | 'cancelled'; deviceCode?: string; verificationUrl?: string; detail?: string; startedAt: string }
export interface WorkflowRun { databaseId: number; displayTitle: string; workflowName: string; headBranch: string; headSha: string; status: string; conclusion: string; event: string; url: string; createdAt: string; updatedAt: string }
export interface WorkflowAnnotation { level: 'failure' | 'warning' | 'notice'; message: string; title: string; path: string }
export interface WorkflowJob { databaseId: number; name: string; status: string; conclusion: string; url: string; steps: { name: string; status: string; conclusion: string; number: number }[]; annotations: WorkflowAnnotation[]; annotationError?: string }
export interface WorkflowRunDetail extends WorkflowRun { jobs: WorkflowJob[] }
export interface PullRequestCheck { name: string; state: string; bucket: 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel'; link: string; workflow: string }
export interface GitHubCommandInput { args: string[]; host?: string; confirmWrite?: boolean }
export interface GitHubCommandResult { output: string; exitCode: number; readOnly: boolean; host: string }
export interface GitHubApi {
  githubAccounts(): Promise<GitHubAccounts>;
  githubLoginStart(host: string): Promise<GitHubLogin>;
  githubLoginStatus(id: string): Promise<GitHubLogin>;
  githubLoginCancel(id: string): Promise<GitHubLogin>;
  githubRuns(branch?: string): Promise<WorkflowRun[]>;
  githubRun(runId: number): Promise<WorkflowRunDetail>;
  githubRunLogs(runId: number, failedOnly?: boolean): Promise<{ path: string; size: number }>;
  githubChecks(pr: number): Promise<PullRequestCheck[]>;
  githubExecute(input: GitHubCommandInput): Promise<GitHubCommandResult>;
  pullRequests(): Promise<PullRequest[]>;
  openExternal(url: string): Promise<void>;
}

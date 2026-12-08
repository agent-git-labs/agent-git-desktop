import type { PullRequest } from './types';

/** The task sent to the conversation that resolves a listed pull request's conflicts, from the desktop or MCP. */
export function pullRequestConflictPrompt(pr: Pick<PullRequest, 'number' | 'url' | 'headRefName' | 'baseRefName'>): string {
  return `Resolve conflicts\n\nPull request #${pr.number}: ${pr.url}\nHead branch: ${pr.headRefName}${pr.baseRefName ? `\nBase branch: ${pr.baseRefName}` : ''}`;
}

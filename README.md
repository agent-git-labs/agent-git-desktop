# Agent Git

**Your code, coding agents, and Git history in one workspace.**

Agent Git is a macOS desktop app for working with Codex and Claude Code. Edit alongside an agent, review each round of changes, and explore another approach from a saved checkpoint. Each conversation has its own Git worktree, so several tasks can progress independently.

[Download for macOS](https://github.com/agent-git-labs/agent-git-desktop/releases/latest) · [Website](https://agent-git-labs.github.io/agent-git-desktop/) · [Documentation](https://agent-git-labs.github.io/agent-git-desktop/docs/) · [Report an issue](https://github.com/agent-git-labs/agent-git-desktop/issues)

[![Agent Git showing a code diff, the agent conversation, and three reviewable Steps](website/assets/screenshots/review-dark.png)](website/assets/screenshots/review-dark.png)

*The editor, conversation, and Step history stay together. Screenshots show the desktop app with controlled sample data; click an image for full size.*

## What makes it different

### A separate workspace for each conversation

Work on a feature with Codex while Claude Code investigates a bug in another conversation. Each conversation keeps its own working files, discussion, Steps, and approvals. Switch tasks or open another window while agents continue in the background.

### Review progress before it becomes a commit

Human edits and agent turns become **Steps**: saved snapshots you can inspect individually or combine in a diff. Explanations stay with the changed files, so you can return to what changed and why. Choose the reviewed Steps to commit when you are ready.

Want to try a different approach? **Fork from a Step** to restore its code and discussion in a new conversation. The original conversation and its later work remain available.

### Give feedback on the exact code

Select lines in the editor or either side of a diff, attach a comment or question, and send the selection to your agent. You can make your own edits during a turn, steer the active task, or queue a follow-up with code and image attachments.

<table>
  <tr>
    <td width="50%"><strong>Understand the change</strong></td>
    <td width="50%"><strong>Guide the next edit</strong></td>
  </tr>
  <tr>
    <td><a href="website/assets/screenshots/explanation-dark.png"><img src="website/assets/screenshots/explanation-dark.png" alt="Step details explaining the previous behavior, new behavior, and purpose of a code change" width="100%"></a></td>
    <td><a href="website/assets/screenshots/question-dark.png"><img src="website/assets/screenshots/question-dark.png" alt="A selected line of code attached to a comment for the agent" width="100%"></a></td>
  </tr>
  <tr>
    <td>Read a saved explanation beside the Step and its file list.</td>
    <td>Keep your feedback attached to the source it refers to.</td>
  </tr>
</table>

## Features

- **Codex and Claude Code.** Use your installed CLIs and existing accounts, with model selection, reasoning controls, live tool activity, and cancellation.
- **Editing and review.** Monaco editor, split and unified diffs, searchable file tabs, and image previews with zoom and fit-to-window controls.
- **GitHub in the workspace.** Browse pull requests, workflow runs, checks, and failure logs. Commit reviewed Steps, push, and create draft or ready-for-review PRs. GitHub.com and GitHub Enterprise are supported through GitHub CLI.
- **AI help for smaller tasks.** Generate Step summaries, code explanations, commit messages, and PR drafts. Configure separate Sidecar models and project-specific writing preferences.
- **Continue in Discord.** Connect a conversation to a channel or thread, send follow-ups, inspect tool activity, and answer execution approvals while Agent Git runs on your Mac. History sharing starts after confirmation in Discord.
- **Desktop MCP.** Let agents inspect Steps, read diffs, and operate supported workspace controls through the app's approval flow.
- **A workspace you can customize.** Multiple windows, resizable panels, light and dark themes, custom CSS, and English, Chinese, and German interfaces.

Workspace files and conversation history are stored locally. Agent requests use the selected provider and its account settings.

## Get started

1. **Install the app.** Download the latest [macOS release](https://github.com/agent-git-labs/agent-git-desktop/releases/latest): choose **arm64** for Apple Silicon or **x64** for Intel. Open the disk image and copy Agent Git into Applications.
2. **Connect your tools.** Install Git and authenticate Codex, Claude Code, or both. Add GitHub CLI (`gh`) to use pull requests and workflow panels. Agent Git uses their existing local authentication.
3. **Open a repository.** Start a conversation, give the agent a task, and review the resulting Step. The built-in sample workspace lets you explore the interface first.

Current macOS builds are unsigned and not notarized. See the [installation guide](https://agent-git-labs.github.io/agent-git-desktop/docs/installation/) for first-launch instructions. The packaged app includes its runtime; Node.js is needed for source development and any CLI installation that requires it.

## Documentation

- [Your first conversation](https://agent-git-labs.github.io/agent-git-desktop/docs/quickstart/) — from a task to a reviewed change.
- [Conversations and worktrees](https://agent-git-labs.github.io/agent-git-desktop/docs/conversations/) · [Steps and review](https://agent-git-labs.github.io/agent-git-desktop/docs/steps/) — checkpoints, forks, and commits.
- [Agents and approvals](https://agent-git-labs.github.io/agent-git-desktop/docs/agents/) · [Settings](https://agent-git-labs.github.io/agent-git-desktop/docs/settings/) — models, permissions, and preferences.
- [GitHub](https://agent-git-labs.github.io/agent-git-desktop/docs/github/) · [Discord](https://agent-git-labs.github.io/agent-git-desktop/docs/discord/) · [Desktop MCP](https://agent-git-labs.github.io/agent-git-desktop/docs/mcp/) — connected workflows.
- [Troubleshooting](https://agent-git-labs.github.io/agent-git-desktop/docs/troubleshooting/) · [Workspace reference](docs/workspace-reference.md) — storage, recovery, and current limitations.

## Development

From a source checkout, use **Node.js 24**, npm, and Git:

```sh
npm ci
npm run build
npm start
```

Use `npm run dev` for development. Agent Git is built with Electron, React, TypeScript, and Monaco, with native Git and local agent CLIs.

See the [development guide](docs/development.md) for tests, packaging, version checks, and website maintenance, or [application architecture](docs/architecture.md) for module responsibilities and conversation isolation.

## License

[MIT](LICENSE). Third-party licenses and notices are included in the application bundle.

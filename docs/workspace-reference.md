# Workspace reference

Operational details for reviewing, saving, and integrating work in Agent Git. Start with [Conversations and worktrees](https://agent-git-labs.github.io/agent-git-desktop/docs/conversations/) and [Steps and review](https://agent-git-labs.github.io/agent-git-desktop/docs/steps/) for the normal workflow.

## Steps and commits

A Step stores a Git tree using a private temporary index. Recording it does not create a branch commit or change the user's staging area. Local `refs/agent-git/*` references retain the snapshots; Step metadata and temporary indexes live outside the worktree.

Combined previews apply selected patches in creation order. Nonconsecutive selections may conflict when an omitted Step supplied a dependency. Committing requires the earliest consecutive pending Steps. Staged changes, unrecorded edits, unresolved conflicts, or an unexpected HEAD block the operation. Commit signatures follow the repository's `commit.gpgsign` configuration.

Step commits use Git plumbing and **do not run commit hooks**. Run the repository's checks before committing. Snapshots include nonignored tracked and untracked content, so maintain `.gitignore` accordingly. Large repositories and Git LFS filters can make snapshots expensive. A Step's commit badge records its original commit and is not remapped by a later reset or rebase.

Text carry conflicts are resolved in subsequent Steps. Select the conflict Step and its resolution together when committing. Binary and structural carry conflicts currently block Step commits because explicit resolution confirmation is not available. Arbitrary cherry-picking of Steps into commits and commit-level diff navigation are not supported.

## Editing and diagnostics

Switching files or Steps saves editor changes. During an agent turn, two seconds without manual edits or an agent edit to the same file also triggers saving. Detected disk changes are compared with the version originally loaded; conflicting saves are rejected. This is an optimistic check, not an atomic filesystem compare-and-swap.

The embedded Monaco editor receives individual files and Diff snapshots, without the repository's dependency graph or TypeScript configuration. TypeScript and JavaScript diagnostics therefore cover syntax; project type checking must use the repository's own tools. Syntax errors retain the **Fix in conversation** action.

Image previews support zoom, actual size, and fit to window. Unsupported, oversized, or undecodable files show available file metadata. Automatic diff explanations apply to changed text files; binary files and diffs exceeding 36,000 characters are not automatically summarized.

## Conversation isolation and recovery

Each conversation has its own worktree, private working branch, transcript, and Steps. Git objects, references, repository configuration, and remotes remain shared. Keep desktop-managed worktree directories and branches intact.

**New conversation** starts at the selected logical branch's local reference, or its locally fetched remote-tracking reference. It does not fetch or inherit another conversation's private work. **Fork** restores a Step's code snapshot and the discussion through that point. If older history cannot be matched reliably, the original conversation remains open.

An external history rewrite can invalidate the correspondence between Steps and Git history. The app asks before archiving the affected conversation as read-only and creating a replacement at the current HEAD with the uncommitted files. Archived discussion, diffs, and snapshots remain available. Committed Step records retain their original commit IDs. An external branch switch requires restoring the expected working branch.

Pull and Push validate Step history before proceeding. If recovery is needed, review the replacement conversation and retry the operation explicitly. Running conversations, conversations with queued prompts, and conversations open in another window cannot be deleted.

## Pull, push, and pull requests

Pull fetches the selected upstream branch. A clean fast-forward updates normally. Pending changes or diverged history are merged into a reviewable Pull Step while preserving the current HEAD, existing Steps, and staging area. A conflicting Pull Step offers **AI Resolve**; resolution edits become another Step. Committing a Pull Step and its resolution records the fetched remote commit as a merge parent.

Push publishes the conversation's HEAD to its logical branch's configured remote, respecting `pushRemote` and `remote.pushDefault`. It does not publish the private worktree branch name or force-push. A rejected non-fast-forward push can offer agent-assisted rebase for a clean, committed workspace; review the result before pushing again.

PR creation requires the logical branch to be published at the conversation's current commit. It supports a target base branch and draft status and does not push implicitly. GitHub operations use GitHub CLI authentication for the repository's host, including GitHub Enterprise.

## Storage and runtime boundaries

Conversation data normally lives under `~/.agent-git/<conversation-id>/`, including `worktree/`, `steps/`, `history.json`, `memory/`, and `tmp/`. Application preferences and shared memory use the application data directory, normally `~/Library/Application Support/agent-git-desktop` on macOS. `AGENT_GIT_DATA_DIRECTORY` can override the conversation root. Native provider histories remain managed by their CLIs; Agent Git also keeps local transcript data.

Windows keep separate drafts and view caches while sharing conversations and their runtimes. Switching the selected conversation does not stop background agent work. Prompt queues, pending approvals, and deferred operations are in-memory state and do not resume after a process crash. A forced termination can lose unsaved edits and recent view state. Use the desktop's conversation controls for storage operations and recovery.

## MCP, permissions, and credentials

The bundled `agent_git` MCP server exposes the desktop's supported operations. Built-in agents are bound to their conversation worktree. External clients use the generated `<userData>/mcp/client.json` configuration after starting the app; the packaged server uses Electron's runtime. See the [MCP guide](https://agent-git-labs.github.io/agent-git-desktop/docs/mcp/) for connection and targeting details.

Workspace-bound agent mutations that must wait for an idle conversation are deferred until the turn and pending prompts finish. Deferred operations recheck the target workspace and editor state. An agent cannot answer its own approval or change approval policy through MCP. Questions require a human response in every approval mode.

Memory is read only when requested and has explicit conversation, repository, or global scope. Credentials belong in **Settings → Secrets** or the Discord credential panel. Stored values use macOS Keychain protection; listings return names rather than values. `secret_env_file` supplies named secrets through a private environment file without placing them in conversation text.

For sharing behavior and approval controls, see [Discord](https://agent-git-labs.github.io/agent-git-desktop/docs/discord/) and [Settings and approvals](https://agent-git-labs.github.io/agent-git-desktop/docs/settings/). Discord history upload requires confirmation in the connected destination; attachments and hidden reasoning are not uploaded. Legacy Slack and Teams connections support configuration, testing, and explicit sending rather than the managed Discord conversation workflow.

# Agent Git

A local macOS desktop workspace for alternating between human edits and agent turns. Built with Electron, React, Monaco, native Git, GitHub CLI, Codex app-server, and Claude Code stream-json.

[Website](https://agent-git-labs.github.io/agent-git-desktop/) · [Documentation](https://agent-git-labs.github.io/agent-git-desktop/docs/) · [Download for macOS](https://github.com/agent-git-labs/agent-git-desktop/releases/latest)

## License and About

Agent Git is available under the [MIT License](LICENSE). Third-party components retain their respective licenses and notices, which are included in the application bundle.

Choose **Help → About Agent Git** (or **Agent Git → About Agent Git** on macOS) to view the application version, copyright, license information, and contact details. **Help → MIT License…** displays the complete bundled license without an internet connection.

The Help menu also provides **View on GitHub** and **Contact by Email** shortcuts to the [project repository](https://github.com/agent-git-labs/agent-git-desktop) and [licheng5625@gmail.com](mailto:licheng5625@gmail.com).

## Website and documentation

The product website and user documentation live in `website/`. They use static HTML, CSS, and JavaScript with no browser dependencies. Run `node website/build.mjs` to regenerate the documentation and search index. To preview the GitHub Pages project path, create a temporary parent directory containing an `agent-git-desktop` symlink to `website/`, serve that parent with a local HTTP server, and open `/agent-git-desktop/`. The **Publish website** workflow generates the documentation and deploys this directory to GitHub Pages when website changes reach `main`; it can also be run manually.

The homepage includes a gallery captured from the English desktop application, while the documentation provides searchable guides with direct links, code copying, and a responsive table of contents. Download links point to the verified macOS release assets. After building the app, `node scripts/capture-website.mjs` refreshes the screenshots from its built-in sample workspace using a temporary profile and the default dark theme. With Google Chrome installed, `node scripts/render-discord-showcase.mjs` renders the Discord artwork using the bridge's English card labels and existing controls.

The desktop gallery follows Start, Prompt, Review, Steer, and What if with short scroll intervals and directional transitions. The captures show a continuous sample workflow: a task entered with two Codex Steps and a connected Discord indicator, a third Step added for review, code selected for guidance, and the second Step's conversation fork control. Clicking a tab or using its arrow keys updates the same sequence. Compact screens and reduced-motion settings retain the standard gallery. The separate explanation section shows native Step details and its saved explanation. Captures use an isolated profile and controlled sample data, including a local connection status fixture; no agent task or Discord message is sent.

## Run

Open `release/mac-arm64/Agent Git.app` to use the packaged Apple Silicon application. This local build is not signed with a Developer ID or notarized. It includes its own Electron runtime. Node.js is required to develop or rebuild the source, and for CLI installations that use it, such as Codex installed through npm.

Use Node.js 24 and npm. Git must be available. Codex, Claude Code, and GitHub CLI use their existing local authentication; the app does not store API tokens.

```sh
npm ci
npm run build
npm start
```

For development: `npm run dev`. To create the macOS application bundle: `npm run package:mac`.

## Multiple windows

Selecting or opening another project creates a new window and preserves the original project's conversation, editor, and unsent draft. The welcome window opens its first project in place. Use **File → New Window**, the window button, or **Cmd+Shift+N** on macOS for another window on the same project. A second process launch with the same profile also opens another window. Clicking the Dock icon or switching back with **Cmd+Tab** focuses the existing window. Windows share project conversations, live messages, approvals, settings, and Discord bindings; each window can select a different conversation. A conversation has only one provider runtime and Discord connection, regardless of how many windows display it.

Each window keeps its own unsent draft and view cache. Closing a window saves its editor with a stale-content check, then merges only that window's cache into `window-cache.json`. Reopening restores saved drafts without replacing another window's draft. Conversation history and settings continue to persist during normal operations. A forced termination can lose cache changes made since the last normal close. A conversation must be closed in other windows before it can be deleted or its storage moved.

Quitting freezes the windows until their caches have been committed together. A save failure cancels the quit and restores editing; a committed quit continues through service cleanup without reopening already released drafts.

MCP clients can call `desktop_windows`, `desktop_window_new`, and `repository_open_project`. The project-opening tool returns the destination `windowId`; existing `repository_open` and `repository_navigate` retain explicit navigation in the targeted window. Every tool accepts an optional `windowId` to target a specific window; omitted IDs use the focused window, while workspace-bound agent calls retain their original conversation. Window IDs do not grant access outside an agent's workspace capability.

## Build pipeline and version checks

The **PR checks** workflow (`.github/workflows/pr.yml`) runs for pull requests targeting `main`. It validates the version against the PR base first, then installs the lockfile dependencies, runs the unit and Git regression tests once on macOS Apple Silicon, and typechecks and builds the application. It does not create application packages.

The **Package macOS** workflow (`.github/workflows/package.yml`) runs on pushes to `main`, `v*` tags, and manual dispatch. It validates the version first, then uses a matrix of native Apple Silicon and Intel runners to typecheck, build, and package the application. Each architecture verifies the bundle and exercises the packaged desktop MCP approval flow with simulated model processes. This workflow does not repeat the PR's unit and Git regression suite; its tests check the packaged application on each architecture. Each runner builds from its own checkout and lockfile dependencies rather than reusing PR artifacts.

Download `Agent-Git-<version>-macOS-arm64` for Apple Silicon or `Agent-Git-<version>-macOS-x64` for Intel from the workflow run's artifacts. Each artifact contains a ZIP preserving the `.app` bundle and a SHA-256 checksum. Artifacts remain available for 14 days. These builds are unsigned and not notarized; the workflow does not publish a GitHub Release.

`npm run check:version` requires a strict semantic version and exact agreement between `package.json`, the lockfile's top-level version, and `package-lock.json`'s root package version. Pull requests compare against their base commit; `main` pushes compare against the previous commit. Equal versions are allowed, but lower semantic precedence is rejected. A tag must exactly equal `v<package version>`, including any prerelease or build metadata. Change versions with `npm version patch --no-git-tag-version` (or `minor`, `major`, or an explicit version) to update both manifests.

Run the checks locally with `npm run check:version -- --base origin/main` or `npm run check:version -- --tag v0.1.0`. After `npm run build`, `npm run package:ci -- --arm64` creates the native Apple Silicon bundle, and `npm run check:package -- "release/mac-arm64/Agent Git.app" arm64` verifies its version, architecture, and every file under `dist/`. Intel runners use `--x64` and `release/mac/Agent Git.app`. Packaging must run on the corresponding native runner when reusing the installed Electron distribution.

## Workflow

1. Open a local Git repository, or use the clearly labeled sample workspace.
2. Browse changes, files, commit history, pipelines, and GitHub pull requests in the left sidebar.
3. Edit in Monaco. Switching files or Steps saves automatically and creates a human Step. During an agent turn, two seconds without edits or an agent edit to the same file also triggers saving. External changes are captured automatically.
4. Select Codex or Claude Code before sending the first message. Replies, tool activity, permission requests, steering, and cancellation appear in the same chat. Human editing remains available during an agent turn. The app records changes at turn completion, failure, or interruption.
5. Review a Step, or Command-click several Steps to inspect their combined changes. Commit cards keep their earlier Steps in an expandable stack. Fork from any Step to restore its snapshot in a new conversation while retaining the previous discussion.
6. Select the earliest consecutive uncommitted Steps and create a Git commit. Each selected Step displays the resulting commit SHA. Later Steps remain in the working directory.
7. Fetch, review Pull changes as Steps when local changes or diverged history require a merge, push explicitly, and create a pull request with GitHub CLI.

Chat messages render Markdown, including lists, task lists, code blocks, and tables. Links to files in the original repository or the active conversation worktree open the corresponding worktree file in the editor, with optional `:line:column` or `#Lline` positions. File switches use the normal automatic save behavior. HTTPS links open in the default browser. Raw HTML is shown as text, and Markdown images are displayed as links without loading remote content. Pending messages render Markdown while retaining their original text for editing.

After an exchange finishes, its reasoning, commands, file edits, and other activities collapse into one **Execution details** section showing the total activity and failure counts. Expand it to inspect the original groups and event details. Replies stay visible, and the active exchange continues to display live activity. Restored history uses the same collapsed presentation.

## Quick AI actions

The sparkle button on a Step generates its title and summary from that Step's snapshot. The conversation header also offers a generated title based on its discussion. Commit and pull request dialogs can generate editable drafts; generation does not create a commit or publish a pull request. AI drafts for commits and pull requests use formal English by default. In **Settings → Sidecar agent → Sidecar writing prompts**, choose **Global** or **Project** and edit the commit, PR, and branch-name prompts independently. Project overrides apply only to the current repository; fields without an override continue to follow Global. **Use Global** removes an individual project override. These settings are shared by Codex and Claude Code, saved when a field loses focus, and apply to the next draft. Commit messages and pull request titles and descriptions accept any language, including mixed-language text, without a language validation check. PR context covers committed changes from the selected base's merge base to HEAD, excluding uncommitted edits.

Select code in the file editor or either side of a diff, then choose **Add comment or question** from the selection's gutter button or context menu. Enter a comment or question and choose **Attach to conversation**. Each attachment keeps the file, exact selected text, line range, diff side, Step IDs, and its comment together. Attach up to 20 snippets across files, review or edit their comments, and send them together in the main conversation. Attaching a snippet does not invoke a model. Sent messages and queued requests retain the code attachments for review.

Configure **Settings → Sidecar agent** to choose separate **Smart model**, **Simple model**, and **Guardrail agent** settings for Codex and Claude Code. The current conversation automatically selects its provider's profiles. Guardrail handles Smart approval reviews and approval-rule suggestions; it inherits Smart until explicitly configured, and can return to inheritance with **Follow Smart model**. By default, Smart handles diff explanations and their follow-up replies; Simple handles code explanations, Step reviews, Step summaries, conversation titles, commit messages, PR drafts, and branch names. Each profile has an action dropdown with multiple selection. Selecting an action moves it from the other profile, so every action belongs to exactly one tier. Sidecar model, reasoning, and action assignments are saved separately from the main chat. The same settings panel provides Global and Project writing prompts for commit messages, PR drafts, and branch names. MCP clients can read global `draftSettings` and resolved `draftSettingsState` with `settings_read`. With `settings_write`, update `commitPrompt`, `prPrompt`, or `branchPrompt` under `draftSettings` for Global, or under `projectDraftSettings` for the current project. A project field set to `null` resumes Global inheritance; omitted fields are retained. Unconfigured models use that provider's local defaults.

Sidecar actions do not create another conversation or worktree, or append to the main chat. Explanation requests receive a private MCP bridge exposing only `diff_explanation_add`, and must use it to save their answer. Other configured MCP servers are disabled for these requests. Each request has a three-minute timeout and cleans up its bridge and harness on completion. Context larger than 200,000 characters is rejected with a request to select a smaller scope. All actions are available through the public `ai_generate`, `diff_explain`, `diff_explanations`, `diff_explanation_add`, and `ai_cancel` MCP tools. Use `sidecar_settings_read` to inspect both profiles and `sidecar_settings_write` with required `harness` (`codex` or `claude`) and `tier` (`quick`, `smart`, or `guardrail`), plus optional `model`, `effort`, and `actions` fields to configure future Sidecar requests. The persisted/API tier `quick` is displayed as **Simple model**. The `actions` array replaces the selected tier's actions and moves deselected actions to the other tier. Guardrail accepts model and effort settings independently of action assignments; `{ "inherit": true }` restores its Smart inheritance.

## Conversation worktrees

If an external history rewrite invalidates a conversation's Steps, opening it asks before archiving the conversation and its Steps as read-only. Confirmation starts a new conversation at the current HEAD and carries the current uncommitted files into a new Step. The original working files and Git index remain intact. Archived conversations retain their discussion, Step details, diffs, and saved file snapshots; they cannot edit files, change Steps, commit, or run an agent. Cancelling preserves the existing conversation. MCP exposes the archive metadata through `conversation_list` and `desktop_state`; `conversation_recover` retries the same recovery flow with desktop confirmation, while `conversation_select`, `step_list`, and diff tools remain available for archived content. MCP mutations also enforce the archive's read-only state.

Pull and Push check the Step history before changing local or remote history. After a rebase or other rewrite, they offer the same archive confirmation even when every old Step was committed. Recovery opens the replacement conversation and reports that the requested Git operation was not performed; review the new state and explicitly retry it. Archived conversations cannot be forked. If creating the replacement fails after archiving, reopening the conversation resumes the pending recovery; a different HEAD requires another confirmation.

Every new conversation gets a separate Git worktree and a private local working branch. The branch selector groups conversations by their target branch. **New conversation** starts clean at the selected logical branch's current local reference, using its fetched remote-tracking reference when the selected branch is remote. It does not fetch or inherit the previous conversation's private commits, uncommitted files, Steps, or discussion. The previous conversation remains available unchanged. Use **Fork** from a Step to continue its work together with the discussion. The **New branch** dialog defaults to **main**, or the **current branch** when neither local `main` nor locally fetched `origin/main` is available. The dialog defaults to **Do not carry changes** each time it opens. Both choices can be changed before creating the branch. Current uses the conversation's committed HEAD; main uses local `main`, falling back to the locally fetched `origin/main` when necessary. Carrying from current copies individual Steps, snapshots, titles, comments, commit groups, and working files. Carrying to main applies only uncommitted changes as one combined Step, recording a conflict Step if needed. Without carrying, the new conversation starts clean at the chosen commit. The source conversation and its changes remain available in every case. Existing `branch_create` MCP calls retain their current-HEAD-and-carry behavior. Switching branches with **Carry changes** always creates a new conversation and imports all uncommitted changes as one Step. **Hide changes** preserves the source conversation in place and resumes the most recently used conversation on the target branch, creating one when none exists.

The `branch_create` MCP tool accepts `name`, optional `base` (`current` or `main`), optional `carry` (boolean), and `workspacePath` from `desktop_state`. For example, `{ "name": "feature/review", "base": "main", "carry": false, "workspacePath": "/path/to/conversation" }` starts a clean branch from main. Omitted options default independently to `base: "current"` and `carry: true` for compatibility. Agents should confirm unspecified choices with the user before creating a branch. Options remain attached to queued operations, which are rejected if the active worktree changes before execution.

The conversation registry lives under the application's data directory, and worktrees live under `~/.agent-git/<conversation-id>/`, outside the original checkout. Reopening a repository restores the selected conversation, including its files, Step scope, and saved Codex history. On first use, a legacy conversation is forked to its new worktree; its current shared checkout contents are copied as one Step. Earlier shared checkouts cannot reconstruct different historical file states for each conversation. The original checkout and history remain available.

Commits advance the conversation's private working branch. Explicit Push publishes its HEAD to the target branch's configured remote branch, or to the same branch name on `origin`. The branch's `pushRemote` and `remote.pushDefault` are respected for fork workflows. It never force-pushes or publishes the private branch name. A rejected non-fast-forward push offers to ask AI to rebase the current conversation; this requires a clean, committed workspace and explicit confirmation. Review the result and click Push again yourself. Pull updates the conversation worktree through a clean fast-forward or a reviewable Pull Step without changing the original checkout. PR creation uses the published target branch and verifies that its remote HEAD matches the conversation.

The `pull_request_create` MCP tool requires a single-line `title` and a `body` in the requested language, plus an explicit boolean `draft` (`true` for a draft, `false` for review). Its optional `base` is the PR target branch, such as `main` or `release/2026`, independently of the starting point used by `branch_create`. Omitting it preserves `gh` base selection through Git configuration or the repository default. Pass `workspacePath` from `desktop_state` to reject stale conversation requests. The tool uses the published logical branch and its publishing remote, including Enterprise hosts and push URLs; it checks the remote commit before creating the PR and does not push automatically.

Conversations can be created and selected while agents are running or awaiting approval. Each conversation owns its agent session, pending prompts, live messages, and approvals; switching the desktop does not stop background work. A spinner marks running conversations, an exclamation mark indicates a pending approval or question, and a clock indicates queued prompts. **Review later** dismisses an approval without answering it; select the conversation or its approval indicator to return to the request. Running conversations and conversations with queued prompts cannot be deleted. Worktree isolation protects files and indexes; Git objects, refs, repository configuration, and remotes remain shared. An interrupted worktree setup retains its files and a recovery manifest rather than deleting them or resuming an incomplete migration. Empty repositories require a Git version that supports `git worktree add --orphan`.

## Desktop MCP

For module ownership, conversation isolation, event flow, and verification commands, see [Application architecture](docs/architecture.md).

Conversation data lives at `~/.agent-git/<conversation-id>/`, alongside the default Codex and Claude directories. Each conversation has a stable local ID, a `worktree/`, `steps/`, `history.json`, `memory/`, and `tmp/`. Claude conversations also keep an application transcript copy in `claude/`; native Claude session files remain managed by Claude Code in its configured directory. Existing application worktrees migrate when opened; saved Codex threads are forked to their new working directory. Native Codex history remains managed by Codex, while the application keeps a local copy. Repository/global memory and application settings remain shared application data. `AGENT_GIT_DATA_DIRECTORY` can override the conversation root; isolated tests use their own data directory.

The first conversation message and the model input identify the stable conversation ID. Requests longer than 12,000 characters are stored as temporary text files. Uploaded, pasted, or dropped PNG, JPEG, WebP, and GIF images are stored in the same temporary directory, with a 12 MiB limit per image. The agent receives their paths and reads or inspects them on demand. Pending user messages can be edited before sending. The coffee button prevents application sleep until disabled or the application exits.

`diff_read` accepts one Step ID to inspect its individual patch; omitting `path` returns the complete patch. `diff_read_through` reads the cumulative patch through a Step. Large results are returned as temporary file references. `conversation_fork` restores both the chosen code snapshot and the discussion through that Step in a fresh agent session. New Steps save explicit history checkpoints; older Steps use a unique saved request/answer pair or reliable message timestamps, and ambiguous history leaves the original conversation open. Commit cards use the last included Step’s discussion checkpoint. `conversation_delete` requires an explicit worktree choice; history, attachments, and the private branch are retained for recovery. External fast-forward commits are represented as commit cards, including reconciliation of pending Step snapshots. External resets and unrelated history rewrites offer confirmation to archive the previous conversation and continue from the current HEAD. An external branch switch requires restoring the expected working branch.

Agent Git provides a stdio MCP server named `agent_git`. Both harnesses register it for each conversation, bound to that conversation's worktree, without editing global CLI configuration. The harness instructions describe when to use it. Each turn sends Agent Git's own context, such as the conversation ID, in one leading `<agent-git-remind>` block ahead of the user's request; a reminder to save diff explanations, which is optional for the agent, is added only when automatic explanations are enabled. Before the final answer, the agent may inspect and show complex or important diffs through MCP and explain the behavior changes and reasons in the conversation; straightforward changes can skip this optional step. Memory contents are never injected automatically; the agent reads them when needed. The read-only diff reviewer cannot use desktop controls.

The tools cover repository opening, cloning and navigation; branches and isolated conversations; Step selection, navigation and summaries; diffs and file comments; editor reads and writes; explicit Git and PR operations; agent messages, steering and stopping; settings; and scoped memory. Tools share the desktop's operation handlers and update the visible application. Approval answers must come from the human; the built-in workspace-bound agent cannot approve its own request.

Approval mode appears on the left of the composer, opposite the model and effort selectors. **Default** follows saved approval rules and asks for unmatched requests. **Full permission** allows approval requests in the current conversation. **Smart approve** follows rules first, then uses the configured Guardrail agent to assess the current task, explicit approval instructions, and human decision history. Uncertain, failed, or timed-out reviews return to manual confirmation. Questions still require a human answer in every mode.

Approval dialogs show the command or MCP tool and its arguments. Their compact dropdowns can remember an allow or decline for the conversation, project, or globally, matching the complete operation, a simple command, or an MCP tool. Command rules preserve the executable and subcommand; shell compositions and interpreter payloads support exact matching only. Conversation rules take precedence over project rules, then global rules; exact matches take precedence over broader matches within a scope, with denials winning ties. Settings expose rules, removal, global Smart instructions, and the current project's approval history. Choose **Save as rule** on a past allow or decline to reuse its recorded decision and target, then select the match and scope. The default is the exact request in the current conversation. Cancelled requests and questions cannot become rules; saving a rule does not rerun the operation. History is saved locally, and rules remain available after restarting the application. Automatic decisions are recorded separately and never become human approval evidence. Resolved requests are removed, and pending confirmations survive renderer reloads. MCP forms requiring additional fields and URL confirmations remain manual and cannot be automatically approved.

`agent_models` describes the model catalog and supported reasoning efforts. `agent_settings_read` and `agent_settings_write` control the same persisted selection as the composer; changes apply to future tasks, not an active turn. `caffeine_read` and `caffeine_set` control the application-wide sleep prevention button. `desktop_state` includes both settings, open editor tabs, expanded Commit stacks, pending approvals, and queued operations.

Navigation is also available through MCP: `file_list`, `file_quick_open`, `editor_tabs`, `editor_tab_select`, `editor_tab_close`, `editor_save`, `conversation_search`, `conversation_rename`, and `step_expand`. Search uses locally saved conversation contents in the active repository. `conversation_export` saves a Markdown file under that conversation's temporary directory. `desktop_capture` saves a PNG of the application window; `conversation_attach` copies a local image into the same conversation directory. Pass their returned IDs to `agent_send.attachmentIds` to include up to 12 images in a task; IDs from other conversations are rejected.

The desktop's AI actions have MCP equivalents. `pull_request_resolve` resolves a conflicting pull request in the conversation that owns its head, like the Pull Requests conflict button. `agent_resolve_conflict` resolves a conflict Step, and `agent_rebase` rebases onto the publish target after a diverged push. `agent_send`, `agent_steer`, and `agent_queue_edit` accept the same code `snippets` the editor attaches, and `agent_steer` also accepts images. `agent_queue_move` reorders pending messages, and `conversation_runtimes` reports every open conversation, including background ones. `branch_delete` deletes a local branch, and optionally its upstream, with its conversations.

Some desktop operations are deliberately not available through MCP. Approval policy (mode, default mode, rules, history rules, Smart instructions, and AI rule suggestions) is the gate on agent actions, so only a human can read or change it (DF-033); `view_show` can open the Approvals settings tab for the user. Storage migration and recovery, native file pickers, the clipboard, opening a browser, the demo repository, and the signing setup shortcut also stay with the desktop. There is no MCP file write: it recorded a human Step for every call, even when the turn's agent made it, so agents edit files with their native tools and each turn is saved as one agent Step. Each handler in `src/main/index.ts` declares its MCP tools, or why it is not exposed, in a `// MCP:` comment, and `tests/mcp-coverage.test.ts` keeps those comments consistent with the catalog.

Start the application before connecting an external MCP client. Each launch writes a ready-to-use `mcpServers` configuration to `<userData>/mcp/client.json`. On macOS, the default data directory is `~/Library/Application Support/agent-git-desktop`. The generated configuration uses the application's Electron executable with `ELECTRON_RUN_AS_NODE=1`, so the packaged server does not require a separate Node installation. Development clients can also use:

```json
{
  "mcpServers": {
    "agent_git": {
      "command": "node",
      "args": [
        "/absolute/path/to/agent-git-desktop/dist/main/mcp-stdio.cjs",
        "--connection",
        "/absolute/path/to/userData/mcp/connection.json"
      ]
    }
  }
}
```

The connection descriptor contains a per-launch token and is readable only by its owner. Stdio clients connect through an authenticated loopback bridge; stdout contains only MCP messages. Set `AGENT_GIT_WORKSPACE` to an absolute conversation worktree path to bind calls to that conversation, including while it runs in the background. The built-in harness always sets this binding. Background view requests do not take focus from the selected conversation. External clients without it operate on the current desktop selection.

Human-operated clients can create and select conversations immediately during a turn. Other workspace changes and navigation requested by a workspace-bound agent during its turn return `{ "deferred": true, "operation": ... }` immediately. They run after the current turn and pending user messages finish. Use `operation_list` to inspect completion or failure, and `operation_cancel` to remove a queued request. The queue is held in memory and does not survive an application restart. A workspace mismatch or unsaved editor content rejects a deferred operation instead of applying it elsewhere. File writes require the previously read text in `expectedContent`; omitting it permits creation only.

Memory tools require an explicit `conversation`, `repo`, or `global` scope. Conversation memory uses a stable identity across Codex thread binding and lives in its conversation directory; repository/global memory is shared under `<userData>/memory`. Entries have a 64 KiB content limit, 512 entries and 4 MiB serialized storage per scope. `memory_write.expectedUpdatedAt` rejects stale updates. No memory is loaded into a prompt automatically.

## GitHub accounts, pipelines, and pull requests

Pipelines and Pull Requests are workspace panels in the left sidebar. The GitHub button in the title bar opens account management, with separate GitHub.com and GitHub Enterprise choices. Enterprise sign-in accepts a hostname such as `github.example.com` and defaults to the current repository host. The app runs `gh auth login` and displays the device code and verification URL; credentials remain in GitHub CLI. Authentication must be completed by the user. Accounts for multiple hosts can coexist, and repository operations use the selected publish remote's push URL, including its host.

The branch toolbar shows the current branch's open PR number as a clickable link and summarizes its checks. Clicking the check status opens individual checks and their GitHub links. PR status refreshes every 30 seconds while visible and when the window regains focus. Branch changes discard results from earlier requests, and PRs without checks display an explicit empty state. The pipeline panel refreshes every 30 seconds while visible, shows workflow jobs and steps, and saves failed logs to a conversation temporary file. The PR form supports a target base branch and draft status. Creating a PR requires the selected head to already exist remotely at the same commit; it does not push implicitly.

MCP exposes `github_hosts`, `github_host_add`, `github_login_start/status/cancel`, `pipeline_list/read/logs`, `pull_request_checks`, and the existing PR tools. `github_cli` accepts a bounded argv array, an optional host, and `intent: "read" | "write"`. It supports common inspection commands, read-only REST API queries, and explicit issue/PR/workflow changes. It does not invoke a shell or expose extensions, aliases, credential output, interactive editors, or arbitrary local file inputs. Use the dedicated PR creation tool for new PRs. GitHub publication text is not filtered by language.

## Chat bridges

The title-bar Chat bridges button opens Discord settings for the bot credential, server, and connection mode. Tokens can be saved directly to the Keychain in this panel. In channel mode, the Discord button below the conversation input reuses the conversation's saved channel or creates one from its title. In compact mode, each conversation uses a thread inside the selected text channel; if no parent channel is selected or it was deleted, Agent Git creates a channel named after the project. Saved destination IDs are reused, including archived threads, and a confirmed missing destination is recreated on reconnect. Access failures are reported without creating duplicate channels.

Connecting posts an Upload / Not now card in Discord. Any human member who can access that channel or thread may confirm it. No local message text is uploaded before confirmation. By default, confirmation uploads the latest ten user/assistant messages and their tool calls, then continues publishing local messages and tool updates. Attachments and hidden reasoning are not uploaded. New text messages from human members in the exact bound Discord channel or thread enter the local conversation through the normal agent turn and approval flow. Bot, webhook, system, and other-channel messages are ignored. Received messages are persisted and deduplicated; busy or unopened conversations retain pending messages for retry, and reconnects catch up after the stored receive cursor. The first connection starts after its confirmation card; existing connections without a receive cursor catch up after their earliest saved publication, or start at the latest remote message when no saved publication exists. Incoming text cannot answer an approval. Discord-origin messages are not echoed back to their source, while the resulting local reply and tool cards are published normally. Discord cards distinguish user messages, progress, replies, tools, questions, execution approvals, notices, and errors by title and color. Tool calls use one compact card by default, showing the tool name, status, and a short summary. Streamed activity is coalesced within a fixed 1.2-second window; chat messages and pending approvals are prioritized ahead of tool backlogs. MCP connection startup and ready notices are not published as tool calls; connection failures remain visible. Publication reads the locally saved transcript and live updates without waiting for a native provider history refresh. Discord rate-limit headers pace subsequent requests before the next request exhausts a known bucket. **Expand details** and **Collapse** edit the same channel message for everyone; long details use **Previous** / **Next** pages, preserving inputs, output, file changes, and exit codes. The current display state survives restarts, and streaming updates preserve it. Saved tool details remain available for a registered conversation without selecting it; display controls do not execute or approve tools. State changes update the existing card. Live execution approval cards offer **Allow once** and **Deny** to any human member who can access the connected channel or thread. These buttons use the same desktop approval coordinator and answer only the specific pending request; they do not save approval rules. Duplicate clicks, mismatched destinations, and buttons from a resolved request, paused connection, previous connection, or previous application session cannot authorize an operation. Answers in either Discord or Agent Git retire the original card. Questions remain answerable in Agent Git, and password prompts are omitted. With Embed Links, card bodies split at 4,096 characters; without it, labeled text falls back to Discord's 2,000-character limit. Saved message IDs allow subsequent updates without reposting completed chunks. Pausing stops subsequent requests after an in-flight request finishes. Discord rate limits show a waiting state and retry automatically after the server-provided interval; the retry deadline survives restarts. Provider tests use mocked Discord responses.

The Slack / Teams tab in Chat bridges manages Slack and Microsoft Teams connections. These connections store a channel, optional workspace/conversation binding, and the name of an environment variable containing the credential. Tokens and webhook URLs are not stored in preferences or exposed by MCP. The credential is read from Settings → Secrets first, so a token never has to be pasted into a conversation or set with `launchctl setenv`; otherwise it comes from the app's launch environment, which requires a restart to change.

### Secrets

Settings → Secrets stores passwords, tokens, and API keys under environment variable names. Values are encrypted with Electron `safeStorage` (the macOS Keychain), saved in `<userData>/secrets/secrets.json`, and never shown again or returned by any listing. Through MCP, `secret_list` returns names and update times, and `secret_set` stores a value. `secret_set`'s value is hidden in approval dialogs, approval history, and saved tool-call notifications, and only a human or Full permission can approve it for an external client. `secret_env_file` writes the requested secrets to a private `0600` environment file in the conversation's temporary directory and returns only its path, for `set -a; . <path>; set +a` or a tool's `--env-file`. Removing a secret is available only in Settings. A conversation's first turn reminds the agent, in one sentence, to ask for secrets this way instead of in the chat.

Discord uses a bot token with channel access and message-content permission; Slack uses a bot token with channel history/read and `chat:write` scopes; Teams uses a Microsoft Graph token with channel read/send permissions. Teams Workflows webhooks are a separate send-only option. Administrators may need to grant the service permissions before connecting.

The Slack / Teams tab manages and tests legacy channel connections and provides an explicit send action. Selecting, saving, and switching connections only load connection details. Discord publishing is initiated from the button below the conversation input. Provider adapter tests use mocked responses; live authentication depends on the user's configured services.

MCP uses the same Discord workflow as Chat bridges:

- `bridge_discord_settings_read` and `bridge_discord_settings_write` read or replace the bot credential name, server, `channel` / `compact` mode, optional shared channel, and history preference. Saving defaults does not connect or publish; credential values are never returned.
- `bridge_discord_connect`, `bridge_discord_status`, and `bridge_discord_disconnect` require the target `workspacePath` and stable `conversationId` from `conversation_list` or `desktop_state.context`. The target can be a different registered conversation, including one that is not open; these tools do not change the foreground selection or wait for the caller turn to finish. Legacy conversations requiring storage migration must be opened once before connecting. Both identifiers are revalidated after approval, and external mutation approval remains attached to the caller. Connect derives the title and project name from that conversation, reuses or creates its destination, and posts the remote confirmation card. Disconnect pauses receiving and uploads while preserving the destination. Reconnecting requires a new Discord confirmation.
- `bridge_list` and `bridge_sync_status` include managed conversation connections alongside legacy bindings. `managed: true` identifies conversation synchronization; `uploadState`, `mode`, `channelUrl`, and `uploading` describe its state. `rateLimited` and `retryAt` identify an automatic upload retry after a Discord rate limit. `receiving`, `receiveState`, `receivePending`, `receiveUncertain`, `receiveError`, `receiveRetryAt`, and `receiveCursor` expose the independent receive path. `bridge_messages` reads its locally stored receive records; uncertain deliveries are not automatically replayed. `view_show` with `panel: "bridges"` opens the unified Discord configuration.
- `bridge_discord_channels` includes the guild-level thread permissions needed by compact mode. Channel-specific overrides can still restrict access.

`bridge_configure` now accepts only Slack and Teams. Existing low-level channel and message tools remain available for legacy bindings; they do not replace the managed Discord workflow or bypass its remote confirmation. Discord tools that mutate state use the same external MCP approval gate as other write operations, and conversation operations recheck their bound workspace and conversation after approval. No MCP operation accepts an upload-confirmation flag or grants itself Keychain access.

## Workspace navigation

Open files remain in a horizontally scrollable tab strip with their edit/diff mode and selected Steps. Switching or closing a tab saves current changes first; a save conflict leaves the tab open. Use Command/Control-P to find a file, Command/Control-W to close it, and Control-Tab to cycle files. The branch menu searches both local and fetched remote branch names. If no branch matches, its small plus button opens branch creation with the search text filled in. Fetch updates the available remote branches. MCP keeps `branch_create` and `branch_switch` separate: `branch_switch` accepts the exact `name` and `ref` from `branch_list`, checks the supplied `workspacePath`, and returns the selected conversation path for subsequent calls. It never creates a missing branch. When sending a message on `main`, the app offers to create a clean branch first. After confirmation, the branch-name sidecar generates a name automatically when its **Automatic** switch is enabled; otherwise, enter a name or use **Generate branch name**. Creating the branch switches to its new conversation and sends the original message, including copied image attachments and code snippets. Cancelling retains the original draft; a failed send retains it in the new conversation for retry. Conversation search matches titles, branch names, IDs, and locally saved message text; a pencil beside the conversation title renames it without changing its identity.

Step and commit cards show two lines of their title. Click a title or its explanation icon to read the full title, Markdown summary, and file list in a scrollable details dialog. Human Step titles can be renamed from that dialog. The commit disclosure control expands the available child Steps and brings the first child into view; its count excludes unavailable references.

## Step storage

Step snapshots use Git trees and a private temporary index. They do not create commits on the current branch or modify the user's staging area. Trees are retained with local `refs/agent-git/*` refs. Step metadata and temporary indexes live in the conversation's `steps/` directory, outside its worktree.

Nonconsecutive Step previews apply only the selected patches, in creation order. Missing dependencies produce a conflict instead of silently including omitted Steps. Commits currently require a consecutive prefix of pending Steps. Existing staged changes, unrecorded edits, and a changed HEAD block committing. Commit signatures respect the repository's existing `commit.gpgsign` configuration.

The Step commit implementation uses Git plumbing and **does not run commit hooks**. Run repository checks before committing. External history rewrites require confirmation to archive the previous conversation and its Steps; an external branch switch requires restoring the expected working branch. Step snapshots retain all nonignored tracked/untracked working-tree content; use `.gitignore` appropriately. Large repositories and LFS filters can make snapshots expensive.

Editor saves compare the version originally loaded with the current disk content and reject detected conflicts. A second check before replacement catches concurrent edits during snapshot creation; this is an optimistic check, not an atomic filesystem compare-and-swap. A Step's commit badge records the commit that included it; it does not track later external resets or rebases.

Carried text conflicts must be resolved in subsequent Steps, and those Steps must be selected together with the original conflict Step when committing. The selected final snapshot is checked for unresolved markers. Binary and structural carry conflicts currently block Step commits because explicit resolution confirmation is not yet available.

Pull fetches the selected upstream branch first. A clean fast-forward updates normally. With pending changes or diverged history, the application merges snapshots into a Pull Step while preserving the current HEAD, existing Steps, and staging area. A conflicting Pull Step exposes **AI Resolve**, which opens its diff and asks the selected Codex or Claude agent to edit the conflicting files. Resolution edits become another Step; committing the Pull Step and its resolution includes the fetched remote commit as a merge parent. Pull and AI Resolve do not automatically commit or push.

Both agents can call `ask_user` during a normal task to display a question and wait for the user's answer. The popup supports option descriptions, multiple selections when requested, and free text. Native Codex and Claude question requests use the same popup. Approval modes never answer questions automatically. Cancelling the task or disconnecting its MCP call closes outstanding questions. The desktop MCP server allows up to 24 hours for a human response; read-only sidecar sessions do not expose this interaction.

## Appearance and custom CSS

Open the paintbrush button or press Command-comma. Choose System, Light, or Dark; load a `.css` file or paste overrides. The content is copied into preferences and applied on demand; the source CSS file is not watched.

Public tokens live in `src/renderer/tokens.css`. Stable `data-part` attributes support region-specific overrides. Custom CSS cannot execute JavaScript; the renderer's content policy blocks external stylesheet and font downloads.

```css
:root,
:root[data-theme='dark'] {
  --color-accent: #a079d4;
  --sidebar-width: 250px;
  --chat-width: 380px;
  --font-size-code: 13px;
  --radius: 10px;
}

[data-part='step-card'] {
  border-radius: 12px;
}
```

Monaco reads the editor, syntax, and diff color tokens. Panel drag handles also support keyboard arrows. Reduced motion, reduced transparency, and increased contrast are supported.

The interface follows the principles in [apple-design](https://github.com/emilkowalski/skills/blob/main/skills/apple-design/SKILL.md): platform typography, immediate feedback, direct resizing, restrained depth, and adaptive materials. Native Git and process management are isolated from the renderer.

## Languages and i18n

Choose English, Chinese, German, or System under Appearance > Interface language. The choice is applied immediately and saved separately from the appearance draft. The default follows the operating system and falls back to English. Switching languages preserves the workspace, selection, and unsaved editor content.

`src/shared/i18n/index.ts` is the framework-independent translation API. It exposes typed keys, named interpolation, locale resolution, and `Intl` date/number formatting. Translation catalogs are split by language and domain under `src/shared/i18n/locales/{en,zh-CN,de}/`. UI components use `useI18n()` from `src/renderer/i18n.tsx`; native menus and services use the thin adapter in `src/main/i18n.ts`. Business code contains semantic keys rather than translated sentences. Catalog tests verify key and placeholder parity.

Application menus, dialogs, navigation, diagnostics, and agent activity labels are localized. New Codex and Claude turns and generated diff explanations use the selected language. Existing Step titles, user content, chat history, and external Git/CLI output remain unchanged. Commit and PR drafts follow their configurable writing prompts, independently of the interface language; their default is formal English. User-entered commit and PR text may use any language. Monaco's built-in command menus remain in English; application-provided editor labels are localized.

## Current boundaries

- Codex and Claude Code are integrated. Conversations retain their selected harness after the first message; create a new conversation to switch. Models and effort levels come from each installed CLI and are saved separately. Claude requires a CLI version supporting stream-json control requests; this integration was checked against 2.1.321.
- Saved Codex conversations can be restored across restarts; each conversation has its own worktree and Step scope.
- Diff explanations are per changed text file. Binary files and diffs larger than 36,000 characters are not automatically summarized; no fabricated comments are shown.
- Clone and branch carry are available. Carry conflicts expose a Resolve action for the agent, including snapshot metadata for binary conflicts. Commit-level diff navigation and arbitrary cherry-picking of Steps into commits are not yet available.
- The renderer has `contextIsolation: true`, `nodeIntegration: false`, a sandboxed preload, and a limited IPC API. Git/process work remains in the main process.
- New PRs use an already-pushed branch. GitHub authentication errors direct the user to `gh auth login` for the selected host.

## Verification

```sh
npm test
npm run build
npm run smoke
npm run smoke:mcp
npm run smoke:mcp-queue
npm run smoke:mcp-approval
npm run smoke:head-archive
npm run smoke:claude
npm run smoke:claude-ui
npm run smoke:ai
npm run smoke:ai-drafts
npm run smoke:quick-ai
npm run smoke:sidecar
npm run smoke:navigation
npm run smoke:integrations
npm run smoke:worktrees
node scripts/smoke-background-conversations.mjs
npm run smoke:i18n
```

Repository tests use isolated temporary repositories. The Electron smoke test creates an isolated sample workspace, checks Step diff composition and custom CSS, and writes screenshots under `artifacts/`. `scripts/probe-codex.mjs` verifies only app-server initialization and account state. `scripts/probe-harness.ts` exercises a real model turn in an isolated temporary repository and can incur model usage.

Set `AGENT_GIT_MODEL_SMOKE=1` when running the smoke test to also exercise real model diff comments and a complete Codex editing turn. Set `AGENT_GIT_EXECUTABLE` to the packaged executable path to test the application bundle. Model checks can incur usage. The i18n smoke test checks all three languages, native menus, unsaved edits during language changes, and persistence across an application restart. The automated suite covers Git history, file/index races, GitHub validation, harness cancellation/approval protocol behavior, and language catalog/persistence behavior.

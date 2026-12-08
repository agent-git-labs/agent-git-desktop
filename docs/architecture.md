# Application architecture

Agent Git separates the selected desktop conversation from the conversations that are executing. A selection changes the visible repository and history; it does not transfer an agent, queue, approval, or asynchronous request to another worktree.

```mermaid
flowchart TD
    UI[React components and hooks] --> Preload[Typed preload API]
    Preload --> Entry[Electron composition and operation handlers]
    MCP[Authenticated MCP bridge] --> Router[DesktopMcpRouter]
    Router --> Entry
    Entry --> Registry[ConversationRegistry]
    Router --> Registry
    Registry --> Runtime[ConversationRuntime per worktree]
    Runtime --> Session[AgentSession]
    Runtime --> Providers[Codex and Claude harnesses]
    Runtime --> Approval[ApprovalCoordinator and UserQuestions]
    Runtime --> Workspace[Retained WorkspaceConversations]
    Workspace --> Repository[RepositoryService per worktree]
    Workspace --> Data[ConversationWorktrees and ConversationData]
    Entry --> Shared[Preferences, GitHub, bridges, memory, and AI queue]
```

Each renderer owns its draft and view cache, while a single Electron main process owns providers, history persistence, preferences, and Discord. Navigation events target one window; live conversation events fan out to all windows and are filtered by worktree. Closing flushes the renderer before merging its own cache entry, never a whole history snapshot. MCP window targeting captures the window at dispatch, including deferred operations.

## Main process ownership

| Module | Responsibility and boundary |
| --- | --- |
| `src/main/index.ts` | Composes services, registers desktop operations, connects Electron IPC and MCP, manages the window and application lifecycle. Domain code does not import this entry point. Each operation's `// MCP:` comment names the `desktop-tools.ts` tools that reach it or states why it is deliberately not exposed; `tests/mcp-coverage.test.ts` enforces it. |
| `conversation-registry.ts` | Owns shared runtime identities and resolves the selected runtime for each window. `within()` captures an operation's runtime with `AsyncLocalStorage`; `navigate()` serializes navigation and rejects a caller whose selection has changed. `require()` rejects unregistered runtime instances, including an old instance whose worktree was reopened. Explicitly captured absence of a runtime remains absent after an `await`. |
| `conversation-runtime.ts` | Owns one conversation's harnesses, reviewers, live history, approvals, questions, deferred operations, and view snapshot. `runTurn()` prepares the prompt, runs the provider, checkpoints the result, and saves history before the session advances. `reviewSteps()` uses this same retained worktree. `cancel()` stops only this runtime's providers. |
| `agent-session.ts` | Owns a single conversation's prompt queue and turn phases. Steering removes a queued request only after provider acknowledgement. Failed or stopped turns retain pending prompts for explicit continuation. It does not select repositories. |
| `desktop-mcp-router.ts` | Validates tool arguments, selects the bound runtime, rejects workspace mismatches and agent self-approval, and applies live/deferred scheduling. Deferred callbacks explicitly restore their owner before execution. Bound agents can inspect and cancel only their own deferred operations; unbound human clients retain a desktop-wide list. Tool execution uses the same operation handlers as IPC. |
| `workspace-conversations.ts` | Opens, selects, forks, and migrates conversation worktrees. `forkCurrent()` retains one selection while sharing registry records, history caches, and repository services. Native thread IDs can change without changing the stable local conversation ID. |
| `repository.ts` | Serializes worktree mutations and implements Step snapshots, diff composition, commits, and Git reconciliation. Snapshots use private temporary indexes, preserving the user's staging area. Git refs, objects, configuration, and remotes remain shared across worktrees. |
| `conversation-worktrees.ts`, `conversation-data.ts` | Store worktree registrations, transcripts, attachments, and temporary context files. They retain the existing migration and recovery formats. |
| `ai-queue.ts`, `ai-actions.ts`, `quick-ai.ts` | Serialize auxiliary AI work, build bounded source contexts, validate results, and manage temporary providers. Queue entries have a worktree owner. Desktop cancellation affects that owner's active and queued requests; shutdown closes the queue, cancels every entry, and waits for cleanup. |
| `process.ts` | Resolves CLI environments and runs bounded commands. On timeout or excessive output it sends `SIGTERM`, then escalates after two seconds. POSIX commands run in a separate process group so descendants retaining stdout/stderr can also be stopped; Windows signals the direct child. |

Each window's `WorkspaceConversations` is used for navigation. Runtime-owned copies are used for work already assigned to a conversation. New operations must choose between these two responsibilities explicitly. A background action must not read the focused window's selection after an `await` to find its repository.

## Events and renderer state

`ConversationRuntime.emit()` attaches the stable `conversationId` and `workspacePath` to events and maintains live messages, notifications, activity, and the pending human request. Repository and conversation activation events additionally use `selected: true`; background output must not select a conversation.

`src/renderer/useConversationRuntimes.ts` owns the runtime status cache. It merges background events and initial snapshots, rejecting older reads when a newer event has arrived. `App.tsx` derives the selected conversation's agent state, activity, and approval from this cache. Its synchronous refs support asynchronous editor work without introducing another displayed state store.

`useConversations.ts` owns conversation lists and selected history. `ConversationPicker` renders running, approval, and queued indicators from runtime status. Dismissing `ApprovalPanel` with **Review later** changes only its visibility; the backend request remains unanswered.

`Sheet`, `IconButton`, `ResizeHandle`, `StepCard`, and `Welcome` have separate presentation responsibilities. `GitHubPanel` owns account, workflow, and pull-request loading; the PR sidebar uses that implementation rather than a second list in `App`.

## Execution and cleanup

1. IPC captures the sender's window and selected runtime with independent asynchronous scopes; a workspace-bound MCP call resolves its registered runtime independently of selection.
2. A human can create or select another conversation during a turn. Agent-requested navigation and mutations requiring an idle worktree enter that runtime's deferred queue.
3. A turn records its result as a Step and attempts to save history before `AgentSession` advances queued prompts. A history-save failure is reported as activity; it is not silently treated as persisted history.
4. Deferred operations start only after active work and queued prompts have finished. They recheck the worktree and unsaved editor state when executed.
5. Runtime removal unregisters it, cancels pending deferred mutations, and disposes its providers. Application shutdown stops watchers, rejects pending view acknowledgements, closes the auxiliary AI queue, disposes providers, flushes preferences, and stops the MCP bridge.

Background selection requests update the owning runtime's view snapshot without taking foreground focus. Other commands requiring visible desktop controls, such as saving an editor tab or opening a dialog, fail until that conversation is opened; they do not report a successful action that was skipped.

Prompt queues, pending approvals, and deferred operations are in-memory state. They are not durable job queues and do not resume after a process crash. Editor saves use optimistic conflict checks rather than an atomic filesystem compare-and-swap. Process-group termination does not cover descendants that deliberately create a new session.

## Verification

- `npm run typecheck` includes unused-local and unused-parameter checks.
- `npm test` covers the domain modules, Git behavior, provider protocols, and persistence. Registry and router tests cover ownership across asynchronous selection changes, deferred execution, and rejected stale requests.
- `npm run build` verifies TypeScript and bundles both Electron and React.
- `node scripts/smoke-background-conversations.mjs` runs Electron, IPC, and MCP with local provider fixtures. It checks concurrent conversations, background history, approval and queue isolation, and cancellation without real model calls.
- `npm run smoke:multiwindow` verifies a second application launch, shared messages and approvals, independent selections, stale-editor rejection, close persistence, and draft restoration with local provider fixtures.
- `npm run smoke:conversations`, `npm run smoke:approvals`, and `npm run smoke:integrations` exercise the renderer with mocked desktop APIs. MCP smoke scripts exercise the real desktop transport and operation handlers.

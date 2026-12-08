# Running npm in an existing conversation

A native Codex or Claude session retains its original working directory. Agent Git does not move a bound conversation or take over another client's writer lease to fix an older directory containing a colon.

For such a conversation, the desktop displays an npm launcher command with a compatible prefix. Copy the full command when running a script:

```sh
'/private/tmp/agent-git-npm-501/launcher-<toolchain-key>/npm' --prefix '/private/tmp/agent-git-npm-501/<workspace-key>' run build
```

The private alias points to the same worktree. Files, Steps, attachments, conversation IDs, and provider bindings stay in place. The launcher loads the installed npm CLI using the installed Node.js executable. Immediately before npm starts a lifecycle script, it replaces npm's generated local binary paths with compatible aliases in the same package-to-parent order. The original shell and working directory remain unchanged, and ordinary Node child processes do not inherit the launcher hook.

Scripts can invoke npm recursively using `npm --prefix`, `npm -w`, `cd package && npm run`, or `node "$npm_execpath"`. The launcher directory follows the package binary paths in `PATH`, so package-local tools keep precedence. The main agent receives the full command before each turn. For a package below the root, append its relative directory inside the quoted prefix:

```sh
'/private/tmp/agent-git-npm-501/launcher-<toolchain-key>/npm' --prefix '/private/tmp/agent-git-npm-501/<workspace-key>/packages/my package' run build
```

The desktop recreates a missing temporary alias on the next inspection or turn and refuses an alias that points elsewhere. Keep the explicit launcher and quoted prefix when invoking npm from an external terminal or login shell. Scripts that deliberately reset `PATH`, call an absolute external npm executable, or invoke a package-local replacement for npm must use the full launcher command themselves. The launcher requires a standard Node.js npm CLI installation, and is tested with Node.js 22 and npm 10. It applies to npm lifecycle scripts, not other package managers or arbitrary shell commands.

## Moving an unbound draft

The explicit storage move remains available for conversations without a native provider binding. Before copying data or moving the Git worktree, Agent Git writes a migration journal outside both conversation directories. A later activation checks an interrupted migration before opening the worktree:

- If the central registry still names the source, it moves the worktree back when necessary and archives the interrupted destination beside the destination directory.
- If the registry already names the destination, it reopens that destination and finishes the journal.
- If both worktrees exist, the branch or Git registration changed, or a provider was bound before rollback, it retains the files and reports that manual recovery is needed.

Interrupted copies use a `.interrupted-<id>` suffix and are retained for inspection. Caught write failures still attempt an immediate rollback. Tests cover termination after the Git move, committed destination recovery, and conflicting recovery paths. Filesystem corruption, power loss, and every platform-specific interruption inside Git are not covered.

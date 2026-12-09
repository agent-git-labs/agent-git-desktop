# Development guide

This guide covers building, verifying, and packaging Agent Git. For the product overview and screenshots, see the [README](../README.md). For module ownership and runtime behavior, see [Application architecture](architecture.md).

## Run from source

Use Node.js 24, npm, and Git. Install and authenticate Codex or Claude Code to exercise agent features, and GitHub CLI for GitHub operations. The packaged application includes Electron; a separate Node.js installation is needed only for source development or CLIs that require it.

```sh
npm ci
npm run build
npm start
```

`npm run dev` builds the main process, starts Vite, and launches Electron against the development renderer. Build outputs go to `dist/`.

## Verify a change

Run the checks appropriate to the affected code:

| Command | Coverage |
| --- | --- |
| `npm test` | Domain modules, Git behavior, provider protocols, persistence, and language catalogs. Repository tests use isolated temporary repositories. |
| `npm run build` | TypeScript checks, renderer bundle, main-process bundle, and bundled notices. |
| `npm run smoke` | Desktop sample workspace, Step diffs, commits, and appearance. |
| `npm run smoke:files` | File previews, image decoding, metadata fallback, and editor saves. |
| `npm run smoke:editor-diagnostics` | Monaco import false positives, syntax diagnostics, and conversation quick fixes. |
| `npm run smoke:mcp-approval` | Desktop MCP transport and approval flow. |
| `npm run smoke:head-archive` | Recovery after an external history rewrite. |
| `npm run smoke:multiwindow` | Window state, shared conversations, and editor isolation. |
| `node scripts/smoke-background-conversations.mjs` | Concurrent runtimes, queues, approvals, and cancellation with local provider fixtures. |
| `npm run smoke:i18n` | All three interface languages, native menus, unsaved edits, and persistence. |

Build before running smoke checks that use `dist/`. Browser smoke scripts use Google Chrome by default; scripts supporting `AGENT_GIT_CHROMIUM` accept a Chromium executable path. Electron smoke scripts supporting `AGENT_GIT_EXECUTABLE` can target a packaged executable. Screenshots and reports are written under `artifacts/`. Additional focused checks are listed in [package.json](../package.json).

Real-model checks can incur provider usage. `AGENT_GIT_MODEL_SMOKE=1 npm run smoke` adds model-generated explanations and a Codex editing turn. `scripts/probe-harness.ts` also runs a real model turn in a temporary repository; `scripts/probe-codex.mjs` checks app-server initialization and account state only.

## Package for macOS

```sh
npm run package:mac
```

The application bundle is created under `release/`: `mac-arm64/Agent Git.app` for Apple Silicon or `mac/Agent Git.app` for Intel. Current builds are unsigned and not notarized.

CI packages on a native runner for each architecture using the installed Electron distribution. For example, on Apple Silicon:

```sh
npm run build
npm run package:ci -- --arm64
npm run check:package -- "release/mac-arm64/Agent Git.app" arm64
npm run package:dmg -- --arm64 --prepackaged "release/mac-arm64/Agent Git.app"
```

On Intel, use `--x64` and `release/mac/Agent Git.app`. The package check verifies the application version, executable architecture, and files under `dist/`.

## Versions and CI

The version must be a strict semantic version and match in three places: `package.json`, the top level of `package-lock.json`, and the lockfile's root package entry. Update both manifests without creating a Git commit or tag:

```sh
npm version patch --no-git-tag-version
npm run check:version -- --base origin/main
```

An explicit version such as `npm version 0.1.2 --no-git-tag-version` is also supported. Release tags must exactly match the manifest, including any prerelease or build metadata. Validate a candidate with `npm run check:version -- --tag v0.1.2` when the package version is `0.1.2`.

| Workflow | Trigger and result |
| --- | --- |
| [PR checks](../.github/workflows/pr.yml) | Pull requests targeting `main`: version validation, unit and Git regression tests, then typecheck and build on macOS. |
| [Package macOS](../.github/workflows/package.yml) | Pushes to `main`, `v*` tags, and manual dispatch: native Apple Silicon and Intel builds, package verification, and packaged MCP/recovery smoke checks. |
| [Publish website](../.github/workflows/pages.yml) | Website changes on `main` or manual dispatch: generate documentation and deploy GitHub Pages. |

Package workflow artifacts contain a DMG, a ZIP of the application, and SHA-256 checksums, retained for 14 days. A successful tag build publishes the DMGs and their checksums to a GitHub Release. Builds on branch references provide workflow artifacts without publishing a release. Version checks reject downgrades against the configured base commit; PRs may retain the base version.

## Website and screenshots

The website is static HTML, CSS, and JavaScript under [website/](../website/). Edit documentation in [website/docs-content.mjs](../website/docs-content.mjs), then regenerate the pages and search index:

```sh
node website/build.mjs
```

Preview under `/agent-git-desktop/` to match GitHub Pages: create a temporary parent directory with an `agent-git-desktop` symlink pointing to `website/`, then serve that parent with a local HTTP server.

After building the app, `node scripts/capture-website.mjs` refreshes the desktop screenshots in `website/assets/screenshots/`. It uses the built-in sample workspace, an isolated profile, and controlled conversation data, including a connection-status fixture. It does not send an agent task or a Discord message. `node scripts/render-discord-showcase.mjs` renders the separate Discord illustration using the bridge's labels and controls; it requires Google Chrome.

## Related references

- [Application architecture](architecture.md) — service ownership, events, and cleanup.
- [Workspace reference](workspace-reference.md) — Step storage, commit constraints, and recovery.
- [Artwork](../build/README.md) — icons and shared product assets.
- [Legacy npm storage](legacy-npm-storage.md) — npm launchers for older conversation paths.

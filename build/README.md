# Agent Git artwork

The Current design from `Agent-Git-Current.zip` is the shared product artwork.

- `icon.svg` is the editable 1024 × 1024 master, including the graphite tile.
- `icon.png` is the matching 1024 × 1024 raster used by Electron windows and the development Dock icon.
- `icon.icns` and `agent-git.iconset/` provide the macOS application icon at standard and Retina sizes.
- `mark.svg` is the standalone blue-to-purple gradient mark.
- `mark-monochrome.svg` uses `currentColor` when embedded inline.

`AppIcon` imports the vector assets for the title bar and welcome surfaces. The renderer HTML imports `icon.svg` as its favicon. `scripts/build-main.mjs` copies `icon.png` into `dist/assets/` for native windows and the About panel; electron-builder reads `icon.icns` directly from this directory. Replace these files together when updating the artwork. Functional branch, folder, and agent-action icons are separate from product branding.

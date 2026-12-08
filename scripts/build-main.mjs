import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
await build({ entryPoints: ['src/main/index.ts'], outfile: 'dist/main/index.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], sourcemap: true });
await build({ entryPoints: ['src/main/preload.ts'], outfile: 'dist/main/preload.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], sourcemap: true });
await build({ entryPoints: ['src/main/mcp-stdio.ts'], outfile: 'dist/main/mcp-stdio.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22', sourcemap: true });
await mkdir('dist/assets', { recursive: true });
await copyFile('build/icon.png', 'dist/assets/icon.png');

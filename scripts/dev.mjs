import { spawn } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
await import('./build-main.mjs');
const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js'], { stdio: 'inherit' });
let electron;
const close = () => { vite.kill('SIGTERM'); electron?.kill('SIGTERM'); };
process.on('SIGINT', close); process.on('SIGTERM', close);
for (let i = 0; i < 80; i++) {
  try { await fetch('http://127.0.0.1:5173'); break; } catch { await setTimeout(150); }
}
electron = spawn('node_modules/.bin/electron', ['.'], { stdio: 'inherit', env: { ...process.env, AGENT_GIT_DEV_URL: 'http://127.0.0.1:5173' } });
electron.on('exit', (code) => { close(); process.exitCode = code ?? 0; });

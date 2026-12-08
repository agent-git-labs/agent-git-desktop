import { spawn } from 'node:child_process';
import { access, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { t } from './i18n';

const nvmPaths = new Map<string, Promise<string[]>>();

async function commandPaths(env: NodeJS.ProcessEnv, command?: string): Promise<string[]> {
  const nvmRoot = join(env.NVM_DIR || join(homedir(), '.nvm'), 'versions/node');
  let versions = nvmPaths.get(nvmRoot);
  if (!versions) {
    versions = readdir(nvmRoot).then(names => names.reverse().map(name => join(nvmRoot, name, 'bin'))).catch(() => []);
    nvmPaths.set(nvmRoot, versions);
  }
  return [...new Set([
    ...(env.PATH ?? ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter)).split(delimiter),
    ...(command && isAbsolute(command) ? [dirname(command)] : []),
    '/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin'),
    ...await versions,
  ])];
}

/** Keep CLI discovery and child processes on the same PATH without changing the app environment. */
export async function getCommandEnvironment(command: string, overrides: NodeJS.ProcessEnv = {}): Promise<NodeJS.ProcessEnv> {
  const env = { ...process.env, ...overrides };
  return { ...env, PATH: (await commandPaths(env, command)).join(delimiter) };
}

export async function resolveCommand(command: string): Promise<string | null> {
  if (command.includes('/')) {
    try { await access(command, constants.X_OK); return command; } catch { return null; }
  }
  const paths = await commandPaths(process.env);
  if (command === 'codex') for (const base of [join(homedir(), '.vscode/extensions'), join(homedir(), '.cursor/extensions')]) {
    try { for (const name of (await readdir(base)).filter(n => n.startsWith('openai.chatgpt-')).sort().reverse()) paths.push(join(base, name, 'bin', process.arch === 'arm64' ? 'macos-aarch64' : 'macos-x86_64')); } catch {}
  }
  for (const root of paths) { const candidate = root ? join(root, command) : command; try { await access(candidate, constants.X_OK); return candidate; } catch {} }
  return null;
}

export async function runCommand(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string | Buffer; timeout?: number; maxBuffer?: number } = {}): Promise<string> {
  const env = await getCommandEnvironment(command, options.env);
  return new Promise((resolve, reject) => {
    const processGroup = process.platform !== 'win32';
    const child = spawn(command, args, { cwd: options.cwd, env, detached: processGroup, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = []; let bytes = 0; let failure: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const signal = (value: NodeJS.Signals) => {
      try {
        if (processGroup && child.pid) process.kill(-child.pid, value);
        else child.kill(value);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(value);
      }
    };
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      clearTimeout(timer);
      killTimer = setTimeout(() => signal('SIGKILL'), 2000); killTimer.unref();
      signal('SIGTERM');
    };
    const timer = setTimeout(() => stop(new Error(t('harness.processTimedOut', { command }))), options.timeout ?? 30000);
    const cleanup = () => { clearTimeout(timer); if (killTimer) clearTimeout(killTimer); };
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > (options.maxBuffer ?? 32 * 1024 * 1024)) stop(new Error(t('harness.processOutputLimit', { command })));
      else target.push(chunk);
    };
    child.stdout.on('data', collect(out)); child.stderr.on('data', collect(err));
    child.on('error', error => { cleanup(); reject(failure ?? error); });
    child.on('close', code => { cleanup(); if (failure) reject(failure); else if (code !== 0) reject(new Error(Buffer.concat(err).toString().trim() || t('harness.processExitCode', { command, code: String(code) }))); else resolve(Buffer.concat(out).toString()); });
    child.stdin.on('error', () => {}); child.stdin.end(options.input);
  });
}

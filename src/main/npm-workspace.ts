import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { isWorkingDirectoryPathSafe } from './conversation-storage';
import { npmLauncherSource } from './npm-workspace-launcher';
import { resolveCommand } from './process';

export interface NpmWorkspace { directory: string; command: string; launcher: string }

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function writeLauncher(path: string, content: string, mode: number): Promise<void> {
  if (await readFile(path, 'utf8').catch(() => undefined) === content) return;
  const temporary = `${path}.${randomUUID()}`;
  try {
    await writeFile(temporary, content, { mode, flag: 'wx' });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

/** Gives npm scripts safe binary paths without changing a provider's physical working directory. */
export async function prepareNpmWorkspace(cwd: string, parent = tmpdir()): Promise<NpmWorkspace | undefined> {
  if (isWorkingDirectoryPathSafe(cwd)) return undefined;
  const target = await realpath(cwd);
  const root = join(await realpath(parent), `agent-git-npm-${process.getuid?.() ?? 'user'}`);
  if (!isWorkingDirectoryPathSafe(root)) throw new Error('The temporary folder is not compatible with npm. Choose a temporary folder without the PATH separator.');
  await mkdir(root, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
    throw new Error(`The npm compatibility directory is not private to this user: ${root}`);
  }
  const directory = join(root, createHash('sha256').update(target).digest('hex'));
  try { await symlink(target, directory, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const entry = await lstat(directory);
  if (!entry.isSymbolicLink() || await realpath(directory) !== target) throw new Error(`The npm compatibility path belongs to another location: ${directory}`);
  const npm = await resolveCommand('npm'), node = await resolveCommand('node');
  if (!npm || !node) throw new Error('npm and Node.js must be installed to prepare the npm compatibility command.');
  const npmCli = await realpath(npm);
  const nodeExecutable = await realpath(node);
  if (basename(npmCli) !== 'npm-cli.js') throw new Error('The npm compatibility command requires a Node.js npm CLI installation on PATH.');
  const toolchain = join(root, `launcher-${createHash('sha256').update(`${npmCli}\0${nodeExecutable}`).digest('hex')}`);
  await mkdir(toolchain, { mode: 0o700, recursive: true });
  const toolchainInfo = await lstat(toolchain);
  if (!toolchainInfo.isDirectory() || toolchainInfo.isSymbolicLink() || (process.getuid && (toolchainInfo.uid !== process.getuid() || (toolchainInfo.mode & 0o077) !== 0))) {
    throw new Error(`The npm compatibility launcher is not private to this user: ${toolchain}`);
  }
  const launcher = join(toolchain, 'npm');
  await writeLauncher(join(toolchain, 'npm.cjs'), npmLauncherSource(npmCli, root), 0o600);
  await writeLauncher(launcher, `#!/bin/sh\nexec ${shellQuote(nodeExecutable)} ${shellQuote(join(toolchain, 'npm.cjs'))} "$@"\n`, 0o700);
  return { directory, launcher, command: `${shellQuote(launcher)} --prefix ${shellQuote(directory)} run` };
}

export function npmWorkspaceInstructions(workspace: NpmWorkspace | undefined): string {
  if (!workspace) return '';
  return `\nThis existing conversation retains its provider working directory. For npm scripts, use the full compatible launcher command ${workspace.command} <script>. The launcher also repairs local binary paths for scripts that invoke npm recursively, including npm --prefix, npm -w, and node "$npm_execpath". For a package in a subdirectory, use ${shellQuote(workspace.launcher)} --prefix ${shellQuote(join(workspace.directory, 'packages', 'my package'))} run <script>. Keep both paths quoted and retain the explicit launcher when using a login shell or a fresh terminal. This alias points to the same files; do not move the worktree or change the provider session binding.\n`;
}

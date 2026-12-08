import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type { ProfileInfo, ProfileSummary } from '../shared/types';

const MAX_REGISTRY_BYTES = 4 * 1024 * 1024;
const registryPath = (directory: string) => join(directory, 'conversation-worktrees', 'conversations.json');
type RegistryRecord = { repositoryPath?: unknown; pending?: unknown };
type Registry = { version?: unknown; records?: unknown; selected?: unknown };

function shellArgument(value: string): string {
  if (!value || /[\0\r\n]/.test(value)) throw new Error('The profile path cannot be used in a launch command.');
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** Builds a POSIX command only for a packaged macOS application. */
export function profileLaunchCommand(executable: string, directory: string): string { return `${shellArgument(executable)} --user-data-dir=${shellArgument(directory)}`; }

/** Reads the current app's bounded worktree registry without opening histories or provider data. */
export async function inspectProfile(directory: string): Promise<ProfileSummary> {
  if (typeof directory !== 'string' || !isAbsolute(directory) || resolve(directory) !== directory || directory.length > 4096 || directory.includes('\0')) throw new Error('Choose an absolute profile directory.');
  let canonical: string;
  try { canonical = await realpath(directory); }
  catch { throw new Error('Choose an existing profile directory.'); }
  if (!(await stat(canonical)).isDirectory()) throw new Error('Choose a profile directory.');
  const path = registryPath(canonical);
  let info: Awaited<ReturnType<typeof stat>>;
  try { info = await stat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { path: canonical, registry: 'missing', repositories: 0, conversations: 0 }; throw new Error('The selected profile registry is unavailable.'); }
  if (!info.isFile() || info.size > MAX_REGISTRY_BYTES) throw new Error('The selected profile registry is not a supported size or file type.');
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new Error('The selected profile has an unreadable conversation registry.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('The selected profile has an invalid conversation registry.');
  const registry = parsed as Registry;
  if (registry.version !== 1 || !Array.isArray(registry.records) || !registry.selected || typeof registry.selected !== 'object' || Array.isArray(registry.selected) || registry.records.length > 10_000) throw new Error('The selected profile has an invalid conversation registry.');
  const conversations = (registry.records as RegistryRecord[]).filter(record => record && typeof record === 'object' && record.pending !== true && typeof record.repositoryPath === 'string' && record.repositoryPath.length > 0);
  return { path: canonical, registry: 'found', repositories: new Set(conversations.map(record => record.repositoryPath as string)).size, conversations: conversations.length };
}

export function currentProfileInfo(directory: string, explicit: boolean, executable: string, packaged: boolean, platform: NodeJS.Platform): ProfileInfo {
  const launchCommand = packaged && platform === 'darwin' ? profileLaunchCommand(executable, directory) : undefined;
  return { path: directory, explicit, ...(launchCommand ? { launchCommand } : {}) };
}

import { createHash } from 'node:crypto';
import { delimiter } from 'node:path';

/** Produces a bounded, injective-in-practice storage name without shell path separators. */
export function conversationStorageKey(id: string): string {
  return `conversation-${createHash('sha256').update(id, 'utf8').digest('hex')}`;
}

/**
 * Reports whether a path is safe to use as a child process working directory.
 *
 * `npm run` and other tools prepend `node_modules/.bin` directories to `PATH`
 * using the platform delimiter. A working directory that contains the delimiter
 * (for example a legacy `draft:UUID` folder on a colon-delimiter platform) splits
 * that entry into broken fragments, so locally installed binaries can no longer be
 * discovered. New conversations avoid this because `conversationStorageKey` is a
 * hexadecimal hash, but already-registered legacy paths keep the unsafe character.
 */
export function isWorkingDirectoryPathSafe(path: string): boolean {
  return typeof path === 'string' && path.length > 0 && !path.includes(delimiter) && !path.includes('\0');
}

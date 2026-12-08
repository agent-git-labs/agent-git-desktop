import type { CommitSigningSettings } from '../shared/types';
import { realpath } from 'node:fs/promises';

type Git = (args: string[]) => Promise<string>;
const programKey = (format: string) => format === 'ssh' ? 'gpg.ssh.program' : 'gpg.openpgp.program';
const transactions = new Map<string, Promise<unknown>>();

/** Serializes configuration reads, writes, and App commits that share Git's common config directory. */
export async function withCommitSigningTransaction<T>(git: Git, action: () => Promise<T>): Promise<T> {
  const configured = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  const domain = await realpath(configured).catch(() => configured);
  const previous = transactions.get(domain) ?? Promise.resolve();
  const result = previous.then(action);
  const queued = result.catch(() => undefined);
  transactions.set(domain, queued);
  try { return await result; }
  finally { if (transactions.get(domain) === queued) transactions.delete(domain); }
}

/** Reads inherited Git settings and writes repository overrides without handling private keys. */
export async function readCommitSigning(git: Git): Promise<CommitSigningSettings> {
  const get = async (key: string, fallback = '') => (await git(['config', '--default', fallback, '--get', key])).trim();
  const format = await get('gpg.format', 'openpgp');
  return {
    enabled: (await git(['config', '--type=bool', '--default', 'false', '--get', 'commit.gpgsign'])).trim() === 'true',
    format, key: await get('user.signingkey'),
    program: await get(programKey(format), format === 'openpgp' ? await get('gpg.program') : ''),
    hasDefaultKeyCommand: !!await get('gpg.ssh.defaultKeyCommand'),
  };
}

export async function writeCommitSigning(git: Git, settings: CommitSigningSettings): Promise<CommitSigningSettings> {
  if (!settings || typeof settings.enabled !== 'boolean' || !['openpgp', 'ssh'].includes(settings.format)
    || [settings.key, settings.program].some(value => typeof value !== 'string' || value.length > 4096 || /[\0\r\n]/.test(value))) {
    throw new Error('Invalid commit signing settings.');
  }
  if (settings.enabled && settings.format === 'ssh' && !settings.key.trim()
    && !(await git(['config', '--default', '', '--get', 'gpg.ssh.defaultKeyCommand'])).trim()) throw new Error('Choose an SSH signing public key or key path.');
  const entries = [['gpg.format', settings.format], ['user.signingkey', settings.key.trim()], [programKey(settings.format), settings.program.trim()], ['commit.gpgsign', String(settings.enabled)]];
  const local = (await git(['config', '--local', '--null', '--list'])).split('\0');
  const previous = entries.map(([key]) => local.filter(entry => entry.startsWith(`${key}\n`)).map(entry => entry.slice(key.length + 1)));
  const changed: number[] = [];
  try {
    for (const [index, [key, value]] of entries.entries()) {
      // An empty override inherits the user's global configuration.
      if (value) await git(['config', '--local', '--replace-all', key, value]);
      else if (previous[index].length) await git(['config', '--local', '--unset-all', key]);
      changed.push(index);
    }
    return await readCommitSigning(git);
  } catch (error) {
    try {
      for (const index of changed.reverse()) {
        const key = entries[index][0], values = previous[index];
        if (values.length) {
          await git(['config', '--local', '--replace-all', key, values[0]]);
          for (const value of values.slice(1)) await git(['config', '--local', '--add', key, value]);
        } else if (entries[index][1]) await git(['config', '--local', '--unset-all', key]);
      }
    } catch (rollback) { throw new Error(`Could not restore signing settings: ${String(rollback)}. Original error: ${String(error)}`); }
    throw error;
  }
}

/** Updates only the project-level signing switch, preserving every existing format-specific setting. */
export async function writeCommitSigningEnabled(git: Git, enabled: boolean): Promise<CommitSigningSettings> {
  if (typeof enabled !== 'boolean') throw new Error('Invalid commit signing setting.');
  const current = await readCommitSigning(git);
  if (current.enabled !== enabled) await git(['config', '--local', '--replace-all', 'commit.gpgsign', String(enabled)]);
  return current.enabled === enabled ? current : readCommitSigning(git);
}

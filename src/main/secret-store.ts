import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SecretInfo } from '../shared/types';

/** Encrypts values at rest. The app uses Electron safeStorage, which is backed by the macOS Keychain. */
export interface SecretCipher {
  available(): boolean;
  encrypt(value: string): Buffer;
  decrypt(data: Buffer): string;
}

export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_SECRETS = 200;
const MAX_VALUE = 16_384;
interface StoredSecret { name: string; value: string; updatedAt: string }
interface StoredSecrets { version: 1; secrets: StoredSecret[] }

export function validSecretName(name: unknown): name is string {
  return typeof name === 'string' && SECRET_NAME.test(name);
}

/**
 * Tool-call notifications are saved with the conversation history. A secret_set value is hidden there;
 * Codex reports the bare tool name and Claude its mcp__agent_git__ form.
 */
export function redactToolArguments(tool: unknown, args: unknown): unknown {
  if ((tool !== 'secret_set' && tool !== 'mcp__agent_git__secret_set') || !args || typeof args !== 'object' || Array.isArray(args)) return args;
  return { ...args as Record<string, unknown>, ...('value' in (args as object) ? { value: '[hidden]' } : {}) };
}

/** One environment-file line that both `source` and dotenv parsers read back unchanged. */
function envLine(name: string, value: string): string {
  return `${name}='${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Named secrets such as bot tokens and API keys. Values never leave the main process through a listing:
 * they are only decrypted for an app feature that needs one (a chat bridge) or written into a
 * conversation's private environment file on request.
 */
export class SecretStore {
  private records = new Map<string, StoredSecret>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly directory: string, private readonly cipher: SecretCipher, private readonly now: () => Date = () => new Date()) {}

  async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(join(this.directory, 'secrets.json'), 'utf8')) as StoredSecrets;
      if (!saved || saved.version !== 1 || !Array.isArray(saved.secrets) || saved.secrets.length > MAX_SECRETS) throw new Error('Invalid secret storage.');
      this.records = new Map(saved.secrets.map(item => {
        if (!validSecretName(item?.name) || typeof item.value !== 'string' || typeof item.updatedAt !== 'string') throw new Error('Invalid secret storage.');
        return [item.name, { name: item.name, value: item.value, updatedAt: item.updatedAt }];
      }));
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  list(): SecretInfo[] {
    return [...this.records.values()].map(({ name, updatedAt }) => ({ name, updatedAt })).sort((a, b) => a.name.localeCompare(b.name));
  }

  has(name: string): boolean { return this.records.has(name); }

  /** Decrypts one value for the main process. Returns undefined when the name is not stored. */
  read(name: string): string | undefined {
    const record = this.records.get(name);
    if (!record) return undefined;
    try { return this.cipher.decrypt(Buffer.from(record.value, 'base64')); }
    catch { throw new Error(`Secret ${name} could not be decrypted. Store it again in Settings → Secrets.`); }
  }

  set(name: string, value: string): Promise<SecretInfo> {
    return this.serial(async () => {
      if (!validSecretName(name)) throw new Error('Use an environment variable name for the secret, such as DISCORD_BOT_TOKEN.');
      if (typeof value !== 'string' || !value.trim() || value.length > MAX_VALUE || /[\r\n\0]/.test(value)) throw new Error(`A secret value must be a single line of at most ${MAX_VALUE} characters.`);
      if (!this.records.has(name) && this.records.size >= MAX_SECRETS) throw new Error(`At most ${MAX_SECRETS} secrets can be stored.`);
      if (!this.cipher.available()) throw new Error('Secure storage is unavailable, so the secret was not saved. Unlock the login keychain and try again.');
      const record = { name, value: this.cipher.encrypt(value).toString('base64'), updatedAt: this.now().toISOString() };
      const next = new Map(this.records); next.set(name, record);
      await this.persist(next);
      return { name, updatedAt: record.updatedAt };
    });
  }

  delete(name: string): Promise<boolean> {
    return this.serial(async () => {
      if (!this.records.has(name)) return false;
      const next = new Map(this.records); next.delete(name);
      await this.persist(next);
      return true;
    });
  }

  /** Environment-file contents for the requested names, each as NAME='value'. */
  envFile(names: string[]): string {
    const unique = [...new Set(names)];
    if (!unique.length) throw new Error('Choose at least one secret.');
    const missing = unique.filter(name => !this.records.has(name));
    if (missing.length) throw new Error(`These secrets are not stored: ${missing.join(', ')}. Ask the user to add them in Settings → Secrets.`);
    return unique.map(name => envLine(name, this.read(name)!)).join('\n') + '\n';
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async persist(next: Map<string, StoredSecret>): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const file = join(this.directory, 'secrets.json'), temporary = `${file}.${randomUUID()}.tmp`;
    const saved: StoredSecrets = { version: 1, secrets: [...next.values()] };
    try { await writeFile(temporary, JSON.stringify(saved, null, 2), { mode: 0o600, flag: 'wx' }); await rename(temporary, file); }
    finally { await rm(temporary, { force: true }); }
    this.records = next;
  }
}

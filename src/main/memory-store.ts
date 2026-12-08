import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';

export type MemoryScope = 'conversation' | 'repo' | 'global';
export interface MemoryContext { repositoryPath?: string; conversationId?: string }
export interface MemoryEntry { key: string; content: string; scope: MemoryScope; createdAt: string; updatedAt: string }
interface MemoryBucket extends MemoryContext { version: 1; scope: MemoryScope; entries: MemoryEntry[] }

const MAX_CONTENT_BYTES = 64 * 1024;
const MAX_BUCKET_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 512;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const validKey = (key: unknown): key is string => typeof key === 'string' && key.length <= 128 && /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]*$/u.test(key) && key === key.trim();
const validTimestamp = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const validIdentifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f/\\]/.test(value) && value === value.trim();

/** Stores application-owned memories without writing into repository worktrees. */
export class MemoryStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly directory: string;

  constructor(directory: string) {
    if (typeof directory !== 'string' || !isAbsolute(directory) || /[\x00-\x1f\x7f]/.test(directory)) throw new Error('Memory storage requires an absolute directory path.');
    this.directory = normalize(directory);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private bucket(scope: MemoryScope, context: MemoryContext): MemoryBucket {
    if (!['conversation', 'repo', 'global'].includes(scope)) throw new Error('Invalid memory scope.');
    if (!object(context) || Object.keys(context).some(key => !['repositoryPath', 'conversationId'].includes(key))) throw new Error('Invalid memory context.');
    const { repositoryPath, conversationId } = context;
    if (repositoryPath !== undefined && (typeof repositoryPath !== 'string' || repositoryPath.length > 4096 || !isAbsolute(repositoryPath) || /[\x00-\x1f\x7f]/.test(repositoryPath))) throw new Error('Memory repository context requires an absolute path.');
    if (conversationId !== undefined && !validIdentifier(conversationId)) throw new Error('Invalid memory conversation identifier.');
    if (scope !== 'global' && !repositoryPath) throw new Error('Repository memory context is required.');
    if (scope === 'conversation' && !conversationId) throw new Error('Conversation memory context is required.');
    return { version: 1, scope, ...(scope !== 'global' ? { repositoryPath: normalize(repositoryPath!) } : {}), ...(scope === 'conversation' ? { conversationId } : {}), entries: [] };
  }

  private location(bucket: MemoryBucket): string {
    const identity = JSON.stringify([bucket.scope, bucket.repositoryPath ?? null, bucket.conversationId ?? null]);
    return join(this.directory, `${bucket.scope}-${createHash('sha256').update(identity).digest('hex')}.json`);
  }

  private async load(expected: MemoryBucket): Promise<MemoryBucket> {
    const path = this.location(expected);
    try {
      const directoryInfo = await lstat(this.directory);
      if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Invalid memory storage directory.');
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BUCKET_BYTES) throw new Error('Invalid memory storage file.');
      const bytes = await readFile(path);
      if (bytes.byteLength > MAX_BUCKET_BYTES) throw new Error('Memory storage exceeds its size limit.');
      const value: unknown = JSON.parse(bytes.toString('utf8'));
      if (!object(value) || value.version !== 1 || value.scope !== expected.scope || value.repositoryPath !== expected.repositoryPath || value.conversationId !== expected.conversationId || !Array.isArray(value.entries) || value.entries.length > MAX_ENTRIES || Object.keys(value).some(key => !['version', 'scope', 'repositoryPath', 'conversationId', 'entries'].includes(key))) throw new Error('Invalid memory storage data.');
      const keys = new Set<string>();
      for (const entry of value.entries) {
        if (!object(entry) || Object.keys(entry).length !== 5 || !validKey(entry.key) || typeof entry.content !== 'string' || Buffer.byteLength(entry.content, 'utf8') > MAX_CONTENT_BYTES || entry.content.includes('\0') || entry.scope !== expected.scope || !validTimestamp(entry.createdAt) || !validTimestamp(entry.updatedAt) || entry.updatedAt < entry.createdAt || keys.has(entry.key)) throw new Error('Invalid memory entry data.');
        keys.add(entry.key);
      }
      return value as unknown as MemoryBucket;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return expected;
      throw error;
    }
  }

  private async persist(bucket: MemoryBucket): Promise<void> {
    const content = JSON.stringify(bucket, null, 2);
    if (Buffer.byteLength(content, 'utf8') > MAX_BUCKET_BYTES) throw new Error('Memory storage exceeds its size limit.');
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const directoryInfo = await lstat(this.directory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Invalid memory storage directory.');
    await chmod(this.directory, 0o700);
    const path = this.location(bucket), temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }

  list(scope: MemoryScope, context: MemoryContext): Promise<MemoryEntry[]> {
    return this.serial(async () => (await this.load(this.bucket(scope, context))).entries.sort((left, right) => left.key.localeCompare(right.key)).map(entry => ({ ...entry })));
  }

  read(scope: MemoryScope, key: string, context: MemoryContext): Promise<MemoryEntry | null> {
    return this.serial(async () => {
      if (!validKey(key)) throw new Error('Invalid memory key. Use up to 128 letters, numbers, spaces, periods, hyphens, or underscores.');
      const entry = (await this.load(this.bucket(scope, context))).entries.find(item => item.key === key);
      return entry ? { ...entry } : null;
    });
  }

  write(scope: MemoryScope, key: string, content: string, context: MemoryContext, options: { expectedUpdatedAt?: string } = {}): Promise<MemoryEntry> {
    return this.serial(async () => {
      if (!validKey(key)) throw new Error('Invalid memory key. Use up to 128 letters, numbers, spaces, periods, hyphens, or underscores.');
      if (typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) throw new Error('Memory content must be text of at most 64 KiB.');
      if (!object(options) || Object.keys(options).some(name => name !== 'expectedUpdatedAt') || (options.expectedUpdatedAt !== undefined && !validTimestamp(options.expectedUpdatedAt))) throw new Error('Invalid memory write options.');
      const bucket = await this.load(this.bucket(scope, context));
      const previous = bucket.entries.find(entry => entry.key === key);
      if (options.expectedUpdatedAt !== undefined && previous?.updatedAt !== options.expectedUpdatedAt) throw new Error('Memory changed since it was read. Read it again before writing.');
      if (!previous && bucket.entries.length >= MAX_ENTRIES) throw new Error('A memory scope can contain at most 512 entries.');
      // Ensure that consecutive replacements have distinct optimistic-lock tokens.
      const updatedAt = new Date(Math.max(Date.now(), previous ? Date.parse(previous.updatedAt) + 1 : 0)).toISOString();
      const entry: MemoryEntry = { key, content, scope, createdAt: previous?.createdAt ?? updatedAt, updatedAt };
      await this.persist({ ...bucket, entries: [...bucket.entries.filter(item => item.key !== key), entry] });
      return { ...entry };
    });
  }

  delete(scope: MemoryScope, key: string, context: MemoryContext): Promise<void> {
    return this.serial(async () => {
      if (!validKey(key)) throw new Error('Invalid memory key.');
      const bucket = await this.load(this.bucket(scope, context));
      if (!bucket.entries.some(entry => entry.key === key)) return;
      await this.persist({ ...bucket, entries: bucket.entries.filter(entry => entry.key !== key) });
    });
  }
}

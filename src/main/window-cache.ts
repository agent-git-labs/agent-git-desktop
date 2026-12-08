import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { CodeSnippet, ConversationAttachment, DesktopViewState, EditorTab, WindowCache } from '../shared/types';

const MAX_CACHES = 20;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_STORE_BYTES = MAX_CACHES * MAX_CACHE_BYTES + 64 * 1024;
type SavedCache = { id: string; order: number; cache: WindowCache };
type OpenCache = { cache?: WindowCache; sourceId?: string; closing?: Promise<void> };

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown, limit: number, empty = false): value is string {
  return typeof value === 'string' && (empty || !!value) && value.length <= limit && !value.includes('\0');
}
function ids(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 256 && value.every(id => text(id, 256));
}
function requireId(id: string): void {
  if (!text(id, 256)) throw new Error('Invalid window cache identifier.');
}
function editorTab(value: unknown): EditorTab {
  if (!object(value) || !text(value.path, 4096, true) || !['edit', 'diff'].includes(String(value.mode)) || !ids(value.stepIds)) throw new Error('Invalid cached editor tab.');
  return { path: value.path, mode: value.mode as EditorTab['mode'], stepIds: [...value.stepIds] };
}
function view(value: unknown, workspacePath: string): DesktopViewState {
  if (!object(value) || value.workspacePath !== workspacePath || !['changes', 'files', 'history', 'pipelines', 'prs'].includes(String(value.tab)) || typeof value.dirty !== 'boolean') throw new Error('Invalid cached desktop view.');
  const selected = editorTab(value);
  if (value.editorTabs !== undefined && (!Array.isArray(value.editorTabs) || value.editorTabs.length > 256)) throw new Error('Too many cached editor tabs.');
  if (value.expandedCommits !== undefined && !ids(value.expandedCommits)) throw new Error('Invalid cached commit selection.');
  return { ...selected, workspacePath, tab: value.tab as DesktopViewState['tab'], dirty: value.dirty,
    ...(value.editorTabs === undefined ? {} : { editorTabs: (value.editorTabs as unknown[]).map(editorTab) }),
    ...(value.expandedCommits === undefined ? {} : { expandedCommits: [...value.expandedCommits as string[]] }) };
}
function attachment(value: unknown): ConversationAttachment {
  if (!object(value) || !text(value.id, 256) || !text(value.name, 256) || !text(value.path, 4096) || !isAbsolute(value.path)
    || !['image', 'text'].includes(String(value.kind)) || !Number.isSafeInteger(value.size) || (value.size as number) < 0 || (value.size as number) > 100 * 1024 * 1024
    || value.dataUrl !== undefined && (typeof value.dataUrl !== 'string' || value.dataUrl.length > 17 * 1024 * 1024)) throw new Error('Invalid cached attachment.');
  // Attachments already live in conversation storage. Do not duplicate image bytes in the window cache.
  return { id: value.id, name: value.name, path: value.path, kind: value.kind as ConversationAttachment['kind'], size: value.size as number };
}
function snippet(value: unknown): CodeSnippet {
  if (!object(value) || !text(value.id, 256) || !text(value.path, 4096) || !text(value.text, 2_000_000) || !value.text.trim()
    || value.question !== undefined && (!text(value.question, 2_000_000) || !value.question.trim())
    || !['file', 'before', 'after'].includes(String(value.side)) || !ids(value.stepIds)
    || ![value.startLine, value.startColumn, value.endLine, value.endColumn].every(number => Number.isSafeInteger(number) && (number as number) > 0)
    || (value.endLine as number) < (value.startLine as number) || value.endLine === value.startLine && (value.endColumn as number) < (value.startColumn as number)) throw new Error('Invalid cached code snippet.');
  return { id: value.id, path: value.path, text: value.text, side: value.side as CodeSnippet['side'], startLine: value.startLine as number, startColumn: value.startColumn as number, endLine: value.endLine as number, endColumn: value.endColumn as number, stepIds: [...value.stepIds],
    ...(value.question === undefined ? {} : { question: value.question as string }) };
}
function normalize(value: unknown): WindowCache {
  if (!object(value) || Object.keys(value).some(key => !['workspacePath', 'prompt', 'attachments', 'snippets', 'view'].includes(key))
    || !text(value.workspacePath, 4096, true) || value.workspacePath !== '' && !isAbsolute(value.workspacePath)
    || !text(value.prompt, 2_000_000, true) || !Array.isArray(value.attachments) || value.attachments.length > 12 || !Array.isArray(value.snippets) || value.snippets.length > 20) throw new Error('Invalid window cache.');
  const cache: WindowCache = { workspacePath: value.workspacePath, prompt: value.prompt, attachments: value.attachments.map(attachment), snippets: value.snippets.map(snippet),
    ...(value.view === undefined ? {} : { view: view(value.view, value.workspacePath) }) };
  if (Buffer.byteLength(JSON.stringify(cache)) > MAX_CACHE_BYTES) throw new Error('The window cache exceeds 8 MiB.');
  return cache;
}
const hasDraft = (cache: WindowCache) => !!(cache.prompt.trim() || cache.attachments.length || cache.snippets.length);
const priority = (a: SavedCache, b: SavedCache) => Number(hasDraft(b.cache)) - Number(hasDraft(a.cache)) || b.order - a.order;

/** Keeps each renderer's draft separate and commits only that window when it closes. */
export class WindowCacheStore {
  private saved = new Map<string, SavedCache>();
  private readonly opened = new Map<string, OpenCache>();
  private readonly leased = new Set<string>();
  private writes: Promise<void> = Promise.resolve();
  private lastWrite: Promise<void> = Promise.resolve();
  private order = 0;
  private readonly path: string;

  constructor(private readonly directory: string) { this.path = join(directory, 'window-cache.json'); }

  async load(): Promise<void> {
    if (this.opened.size) throw new Error('Load window caches before opening a window.');
    try {
      const info = await stat(this.path);
      if (!info.isFile() || info.size > MAX_STORE_BYTES) throw new Error('Invalid window cache storage file.');
      const bytes = await readFile(this.path);
      if (bytes.length > MAX_STORE_BYTES) throw new Error('Window cache storage exceeds its size limit.');
      const data: unknown = JSON.parse(bytes.toString('utf8'));
      if (!object(data) || data.version !== 1 || !Array.isArray(data.caches) || data.caches.length > MAX_CACHES) throw new Error('Invalid window cache storage.');
      const saved = new Map<string, SavedCache>();
      for (const entry of data.caches) {
        if (!object(entry) || !text(entry.id, 256) || saved.has(entry.id) || !Number.isSafeInteger(entry.order) || (entry.order as number) < 1) throw new Error('Invalid stored window cache.');
        saved.set(entry.id, { id: entry.id, order: entry.order as number, cache: normalize(entry.cache) });
      }
      this.saved = saved;
      this.order = Math.max(0, ...[...saved.values()].map(entry => entry.order));
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  /** A saved draft is leased to one window, while its last committed copy remains crash-recoverable. */
  claim(id: string, restore = true): WindowCache | undefined {
    requireId(id);
    if (this.opened.has(id)) return this.read(id);
    const source = restore ? [...this.saved.values()].filter(entry => !this.leased.has(entry.id)).sort(priority)[0] : undefined;
    if (source) this.leased.add(source.id);
    this.opened.set(id, source ? { cache: structuredClone(source.cache), sourceId: source.id } : {});
    return this.read(id);
  }

  read(id: string): WindowCache | undefined {
    requireId(id);
    const cache = this.opened.get(id)?.cache;
    return cache ? structuredClone(cache) : undefined;
  }

  update(id: string, cache: WindowCache): void {
    requireId(id);
    const opened = this.opened.get(id);
    if (opened?.closing) throw new Error('The window cache is closing.');
    const validated = normalize(cache);
    if (opened) opened.cache = validated;
    else this.opened.set(id, { cache: validated });
  }

  close(id: string): Promise<void> { return this.closeMany([id]); }

  /** Commits a quit handshake as one transaction; a failed write retains every window and lease. */
  closeMany(ids: string[]): Promise<void> {
    if (!Array.isArray(ids)) throw new Error('Invalid window cache identifiers.');
    ids.forEach(requireId);
    const entries = [...new Set(ids)].flatMap(id => {
      const opened = this.opened.get(id);
      return opened ? [{ id, opened, cache: opened.cache && structuredClone(opened.cache) }] : [];
    });
    if (!entries.length) return Promise.resolve();
    const closing = entries.find(entry => entry.opened.closing)?.opened.closing;
    if (closing) {
      if (entries.every(entry => entry.opened.closing === closing)) return closing;
      return Promise.reject(new Error('A window cache is already closing in another transaction.'));
    }
    const write = this.writes.then(async () => {
      // Merge only these owners into the latest committed set, after earlier close transactions settle.
      const next = new Map(this.saved);
      let order = this.order;
      for (const { opened, cache } of entries) {
        if (opened.sourceId) next.delete(opened.sourceId);
        if (cache && (cache.workspacePath || hasDraft(cache))) {
          const entry = { id: randomUUID(), order: ++order, cache };
          next.set(entry.id, entry);
        }
      }
      const retained = [...next.values()].sort(priority).slice(0, MAX_CACHES);
      const content = JSON.stringify({ version: 1, caches: retained });
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      try { await writeFile(temporary, content, { mode: 0o600 }); await rename(temporary, this.path); }
      finally { await rm(temporary, { force: true }).catch(() => undefined); }
      this.saved = new Map(retained.map(entry => [entry.id, entry]));
      this.order = order;
      for (const { id, opened } of entries) {
        if (opened.sourceId) this.leased.delete(opened.sourceId);
        this.opened.delete(id);
      }
    });
    const committed = write.catch(error => {
      for (const { opened } of entries) opened.closing = undefined;
      throw error;
    });
    for (const { opened } of entries) opened.closing = committed;
    this.lastWrite = committed;
    this.writes = committed.catch(() => undefined);
    return committed;
  }

  /** Waits for close commits; active windows remain in memory until their own close handshake. */
  flush(): Promise<void> { return this.lastWrite; }
}

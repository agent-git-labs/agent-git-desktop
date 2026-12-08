import { useEffect, useRef } from 'react';
import type { BaseStatus, Repository } from '../shared/types';

/** A result is reused for this long; typing never checks more often than this. */
export const BASE_CHECK_INTERVAL_MS = 30_000;

interface Entry { workspacePath: string; at: number; status: BaseStatus | null; pending?: Promise<BaseStatus | null> }

/**
 * Checks whether a conversation is behind the remote default branch ahead of time, while the user types,
 * so sending does not wait for git network calls. `prefetch` runs at most once per interval; `resolve` returns
 * a fresh result at once, joins a check already in flight, or starts one when the last result is stale
 * (for example text that was pasted and sent immediately).
 */
export class BaseStatusCache {
  private entry: Entry | null = null;
  private repositoryKey = '';
  private generation = 0;
  constructor(private readonly check: (workspacePath: string) => Promise<BaseStatus | null>, private readonly now: () => number = Date.now, private readonly interval = BASE_CHECK_INTERVAL_MS) {}

  private run(workspacePath: string): Promise<BaseStatus | null> {
    const started = this.now(), generation = this.generation;
    let pending: Promise<BaseStatus | null>;
    try { pending = this.check(workspacePath).catch(() => null); } catch { pending = Promise.resolve(null); }
    pending = pending.then(status => generation === this.generation ? status : null);
    const previous = this.entry?.workspacePath === workspacePath ? this.entry.status : null;
    this.entry = { workspacePath, at: started, status: previous, pending };
    void pending.then(status => { if (this.entry?.pending === pending) this.entry = { workspacePath, at: started, status }; });
    return pending;
  }

  private fresh(workspacePath: string): Entry | undefined {
    const entry = this.entry;
    return entry?.workspacePath === workspacePath && (entry.pending || this.now() - entry.at < this.interval) ? entry : undefined;
  }

  prefetch(workspacePath: string | undefined): void { if (workspacePath && !this.fresh(workspacePath)) void this.run(workspacePath); }

  resolve(workspacePath: string): Promise<BaseStatus | null> {
    const entry = this.fresh(workspacePath);
    if (entry) return entry.pending ?? Promise.resolve(entry.status);
    return this.run(workspacePath);
  }

  /** Repository events invalidate cached and in-flight answers before another send can consume them. */
  observe(repository: Pick<Repository, 'path' | 'head' | 'steps'>): void {
    const key = JSON.stringify([repository.path, repository.head, repository.steps.flatMap(step => step.pull && !step.commitSha ? [[step.id, step.pull.remote, step.pull.branch, step.pull.head]] : [])]);
    if (key !== this.repositoryKey) { this.repositoryKey = key; this.invalidate(); }
  }

  /** After syncing or declining, the next send must not reuse the old "behind" answer. */
  invalidate(): void { this.entry = null; ++this.generation; }
}

/** One cache per component; the draft text drives throttled prefetching while the user types. */
export function useBaseStatus(check: (workspacePath: string) => Promise<BaseStatus | null>, workspacePath: string | undefined, draft: string, enabled: boolean): BaseStatusCache {
  const checkRef = useRef(check);
  checkRef.current = check;
  const cache = useRef<BaseStatusCache | null>(null);
  cache.current ??= new BaseStatusCache(path => checkRef.current(path));
  useEffect(() => { if (enabled && draft.trim()) cache.current!.prefetch(workspacePath); }, [workspacePath, draft, enabled]);
  return cache.current;
}

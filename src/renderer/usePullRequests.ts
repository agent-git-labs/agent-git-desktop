import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GitHubApi, PullRequestCheck } from '../shared/github-types';
import type { PullRequest } from '../shared/types';

export interface PullRequestChecksState { data?: PullRequestCheck[]; error?: string; loading: boolean }

export interface PullRequestsSource {
  prs: PullRequest[];
  loading: boolean;
  error: string;
  checks: Record<number, PullRequestChecksState>;
  /** Enroll a PR number so its checks are fetched now and on every poll. Ref-counted. */
  want(number: number): void;
  /** Withdraw one enrollment for a PR number. */
  unwant(number: number): void;
  /** Manually refetch the PR list and every wanted PR's checks. */
  refresh(): void;
}

/**
 * Single source of truth for the open pull-request list and their check runs. One list fetch,
 * one 30s poll, and one checks cache are shared by every consumer (the branch status pill and
 * the GitHub panel). Checks are fetched only for PRs that a consumer has enrolled with `want`,
 * so cost stays bounded to what is actually shown.
 */
export function usePullRequests(api: GitHubApi | undefined, repositoryPath: string | undefined, remote: string | undefined, hasRemote: boolean): PullRequestsSource {
  const scope = `${repositoryPath ?? ''}\0${remote ?? ''}`;
  const active = !!api && !!repositoryPath && !!remote && hasRemote;
  const [prs, setPrs] = useState<PullRequest[]>([]);
  const [checks, setChecks] = useState<Record<number, PullRequestChecksState>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const alive = useRef(true);
  const generation = useRef(0);
  const wanted = useRef(new Map<number, number>());
  const checkPromises = useRef(new Map<number, Promise<void>>());
  const openNumbers = useRef(new Set<number>());

  const loadChecks = useCallback((number: number) => {
    const existing = checkPromises.current.get(number);
    if (existing) return existing;
    if (!api) return Promise.resolve();
    setChecks(value => ({ ...value, [number]: { ...value[number], loading: true } }));
    const operation = (async () => {
      try {
        const result = await api.githubChecks(number);
        if (alive.current) setChecks(value => ({ ...value, [number]: { data: result, loading: false } }));
      } catch (cause) {
        if (alive.current) setChecks(value => ({ ...value, [number]: { error: String(cause), loading: false } }));
      } finally {
        checkPromises.current.delete(number);
      }
    })();
    checkPromises.current.set(number, operation);
    return operation;
  }, [api]);

  const refresh = useCallback(async () => {
    if (!active || !api) return;
    const request = ++generation.current;
    setLoading(true); setError('');
    try {
      const next = await api.pullRequests();
      if (!alive.current || request !== generation.current) return;
      setPrs(next);
      const visible = new Set(next.map(pr => pr.number));
      openNumbers.current = visible;
      // Forget enrollments and cached checks for PRs that are no longer open.
      for (const number of [...wanted.current.keys()]) if (!visible.has(number)) wanted.current.delete(number);
      setChecks(value => Object.fromEntries(Object.entries(value).filter(([number]) => visible.has(Number(number)))));
      await Promise.all([...wanted.current.keys()].filter(number => visible.has(number)).map(number => loadChecks(number)));
    } catch (cause) {
      if (alive.current && request === generation.current) setError(String(cause));
    } finally {
      if (alive.current && request === generation.current) setLoading(false);
    }
  }, [active, api, loadChecks]);

  // Reset and (re)start when the repository/remote scope changes.
  useEffect(() => {
    alive.current = true;
    wanted.current.clear(); checkPromises.current.clear(); openNumbers.current = new Set();
    setPrs([]); setChecks({}); setError('');
    if (!active) { setLoading(false); return () => { alive.current = false; ++generation.current; }; }
    void refresh();
    const tick = () => { if (document.visibilityState === 'visible') void refresh(); };
    const timer = setInterval(tick, 30000);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('focus', tick);
    return () => {
      alive.current = false; ++generation.current;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('focus', tick);
    };
  }, [scope, active, refresh]);

  const want = useCallback((number: number) => {
    wanted.current.set(number, (wanted.current.get(number) ?? 0) + 1);
    if (wanted.current.get(number) === 1 && openNumbers.current.has(number)) void loadChecks(number);
  }, [loadChecks]);

  const unwant = useCallback((number: number) => {
    const count = wanted.current.get(number);
    if (count === undefined) return;
    if (count <= 1) wanted.current.delete(number); else wanted.current.set(number, count - 1);
  }, []);

  const trigger = useCallback(() => { void refresh(); }, [refresh]);

  return useMemo(() => ({ prs, loading, error, checks, want, unwant, refresh: trigger }), [prs, loading, error, checks, want, unwant, trigger]);
}

import { CheckCircle2, ChevronDown, CircleAlert, Clock3, ExternalLink, GitPullRequest, LoaderCircle, MinusCircle, RefreshCw, XCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { GitHubApi, PullRequestCheck } from '../shared/github-types';
import type { PullRequestsSource } from './usePullRequests';
import { useI18n } from './i18n';
import './BranchPullRequest.css';

const labels = {
  en: { open: 'Open pull request', checks: 'PR checks', loading: 'Loading checks', pass: 'Checks passed', fail: 'Checks failed', pending: 'Checks running', cancel: 'Checks cancelled', skipping: 'Checks skipped', empty: 'No checks', error: 'Checks unavailable', refresh: 'Refresh PR status', missing: 'PR status unavailable', retry: 'Retry', draft: 'Draft' },
  'zh-CN': { open: '打开 Pull Request', checks: 'PR 检查', loading: '正在加载检查', pass: '检查通过', fail: '检查失败', pending: '检查运行中', cancel: '检查已取消', skipping: '检查已跳过', empty: '暂无检查', error: '无法获取检查', refresh: '刷新 PR 状态', missing: '无法获取 PR 状态', retry: '重试', draft: '草稿' },
  de: { open: 'Pull Request öffnen', checks: 'PR-Prüfungen', loading: 'Prüfungen werden geladen', pass: 'Prüfungen bestanden', fail: 'Prüfungen fehlgeschlagen', pending: 'Prüfungen laufen', cancel: 'Prüfungen abgebrochen', skipping: 'Prüfungen übersprungen', empty: 'Keine Prüfungen', error: 'Prüfungen nicht verfügbar', refresh: 'PR-Status aktualisieren', missing: 'PR-Status nicht verfügbar', retry: 'Erneut versuchen', draft: 'Entwurf' },
};

export function summarizeChecks(checks: PullRequestCheck[]): PullRequestCheck['bucket'] | 'empty' {
  if (!checks.length) return 'empty';
  if (checks.some(check => check.bucket === 'fail')) return 'fail';
  if (checks.some(check => check.bucket === 'pending')) return 'pending';
  if (checks.some(check => check.bucket === 'cancel')) return 'cancel';
  return checks.every(check => check.bucket === 'skipping') ? 'skipping' : 'pass';
}

function StatusIcon({ status }: { status: string }) {
  const Icon = status === 'pass' ? CheckCircle2 : status === 'fail' ? XCircle : status === 'pending' ? Clock3 : status === 'loading' ? LoaderCircle : status === 'error' ? CircleAlert : MinusCircle;
  return <Icon size={13} className={status === 'loading' ? 'spin' : ''} />;
}

export function BranchPullRequest({ api, source, branch }: { api: GitHubApi; source: PullRequestsSource; branch: string }) {
  const m = labels[useI18n().locale];
  const [open, setOpen] = useState(false);
  const control = useRef<HTMLDivElement>(null);

  const pr = branch ? source.prs.find(item => item.headRefName === branch) ?? null : null;
  const entry = pr ? source.checks[pr.number] : undefined;
  const checks = entry?.data ?? [];
  const status: ReturnType<typeof summarizeChecks> | 'loading' | 'error' =
    source.loading && !pr ? 'loading'
    : entry?.error ? 'error'
    : entry?.loading && !entry.data ? 'loading'
    : summarizeChecks(checks);
  const error = source.error || entry?.error || '';

  // Enroll the current branch's PR so its checks are fetched and kept polled.
  const { want, unwant } = source;
  useEffect(() => {
    if (!pr) return;
    const number = pr.number;
    want(number);
    return () => unwant(number);
  }, [pr?.number, want, unwant]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!control.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); control.current?.querySelector<HTMLButtonElement>('.branch-pr-status')?.focus(); } };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [open]);

  const openUrl = (url: string) => void api.openExternal(url).catch(() => {});
  if (!pr) return source.error ? <button className="branch-pr-unavailable" title={`${m.missing}: ${source.error}`} aria-label={`${m.missing}. ${m.retry}`} onClick={() => source.refresh()}><CircleAlert size={13} /></button> : null;
  return <div className="branch-pr" data-part="branch-pr" ref={control}>
    <button className="branch-pr-number" aria-label={`${m.open} #${pr.number}`} title={`#${pr.number} ${pr.title}`} onClick={() => openUrl(pr.url)}><GitPullRequest size={13} />#{pr.number}{pr.isDraft && <small>{m.draft}</small>}</button>
    <button className={`branch-pr-status ${status}`} aria-label={`${m.checks}: ${m[status]}`} aria-expanded={open} onClick={() => setOpen(value => !value)}><StatusIcon status={status} /><span>{m[status]}</span><ChevronDown size={10} /></button>
    {open && <div className="branch-pr-popover" role="region" aria-label={m.checks}>
      <div className="branch-pr-heading"><strong>{m.checks}</strong><button className="icon-button" aria-label={m.refresh} title={m.refresh} disabled={source.loading} onClick={() => source.refresh()}><RefreshCw size={13} className={source.loading ? 'spin' : ''} /></button></div>
      <button className="branch-pr-title" onClick={() => openUrl(pr.url)}>#{pr.number} {pr.title}<ExternalLink size={12} /></button>
      {error && <p role="alert">{error}</p>}
      {!checks.length && <p>{m[status]}</p>}
      {checks.map((check, index) => <button className={`branch-pr-check ${check.bucket}`} key={`${check.name}-${index}`} disabled={!check.link} onClick={() => openUrl(check.link)}><StatusIcon status={check.bucket} /><span><strong>{check.name}</strong><small>{check.workflow}{check.workflow ? ' · ' : ''}{m[check.bucket]}</small></span>{check.link && <ExternalLink size={11} />}</button>)}
    </div>}
  </div>;
}

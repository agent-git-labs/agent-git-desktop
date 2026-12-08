import { CheckCircle2, ChevronDown, CircleAlert, Clock3, ExternalLink, Github, GitMerge, GitPullRequest, LoaderCircle, RefreshCw, Sparkles, Workflow, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { HelpIconButton } from './HelpIconButton';
import type { GitHubAccounts, GitHubApi, GitHubLogin, WorkflowRun, WorkflowRunDetail } from '../shared/github-types';
import type { PullRequest } from '../shared/types';
import type { PullRequestsSource } from './usePullRequests';
import { useI18n } from './i18n';
import './GitHubPanel.css';

const messages = {
  en: { accounts: 'GitHub accounts', provider: 'GitHub service', enterpriseHost: 'Enterprise hostname', repositoryHost: 'Repository host', branch: 'Target branch', login: 'Sign in', cancel: 'Cancel sign-in', authorize: 'Authorize in GitHub', code: 'One-time code', waiting: 'Waiting for authorization…', connected: 'Connected', failed: 'Sign-in failed', cancelled: 'Sign-in cancelled', pipelines: 'Pipelines', prs: 'Pull requests', refresh: 'Refresh', create: 'Create PR', emptyRuns: 'No workflow runs found for this branch.', emptyPrs: 'No open pull requests.', open: 'Open in GitHub', details: 'Show jobs', logs: 'Failed logs', logsSaved: 'Log file', logsUnavailable: 'No logs are available for this run.', reason: 'Reported reason', emptyChecks: 'No checks', active: 'Active account', loginHelp: 'Connect GitHub.com or your GitHub Enterprise server. Your credentials stay in GitHub CLI.', missing: 'Install GitHub CLI (gh) to connect.', noRepo: 'Open a repository to see pull requests and pipelines.', noRemote: 'This repository has no GitHub remote.', unknownHost: 'No repository host', signedOut: 'Sign-in required', authHint: 'Finish authorization with the one-time code, then return here.', all: 'All branches', retry: 'Retry', draft: 'Draft' },
  'zh-CN': { accounts: 'GitHub 账号', provider: 'GitHub 服务', enterpriseHost: 'Enterprise 域名', repositoryHost: '仓库服务地址', branch: '目标分支', login: '登录', cancel: '取消登录', authorize: '前往 GitHub 授权', code: '一次性授权码', waiting: '等待授权…', connected: '已连接', failed: '登录失败', cancelled: '已取消登录', pipelines: '流水线', prs: 'Pull Requests', refresh: '刷新', create: '创建 PR', emptyRuns: '此分支还没有流水线记录。', emptyPrs: '没有待处理的 Pull Request。', open: '在 GitHub 打开', details: '查看任务', logs: '失败日志', logsSaved: '日志文件', logsUnavailable: '此次运行没有可用日志。', reason: '失败原因', emptyChecks: '暂无检查', active: '当前账号', loginHelp: '连接 GitHub.com 或你的 GitHub Enterprise 服务。凭据由 GitHub CLI 管理。', missing: '请安装 GitHub CLI（gh）后连接。', noRepo: '打开仓库后查看 PR 和流水线。', noRemote: '此仓库尚未配置 GitHub 远程地址。', unknownHost: '暂无仓库服务地址', signedOut: '需要登录', authHint: '使用一次性授权码完成授权后返回这里。', all: '所有分支', retry: '重试', draft: '草稿' },
  de: { accounts: 'GitHub-Konten', provider: 'GitHub-Dienst', enterpriseHost: 'Enterprise-Hostname', repositoryHost: 'Repository-Host', branch: 'Zielbranch', login: 'Anmelden', cancel: 'Anmeldung abbrechen', authorize: 'Bei GitHub autorisieren', code: 'Einmaliger Code', waiting: 'Warte auf Autorisierung…', connected: 'Verbunden', failed: 'Anmeldung fehlgeschlagen', cancelled: 'Anmeldung abgebrochen', pipelines: 'Pipelines', prs: 'Pull Requests', refresh: 'Aktualisieren', create: 'PR erstellen', emptyRuns: 'Keine Workflow-Ausführungen für diesen Branch.', emptyPrs: 'Keine offenen Pull Requests.', open: 'In GitHub öffnen', details: 'Jobs anzeigen', logs: 'Fehlerprotokolle', logsSaved: 'Protokolldatei', logsUnavailable: 'Für diese Ausführung sind keine Protokolle verfügbar.', reason: 'Gemeldeter Grund', emptyChecks: 'Keine Prüfungen', active: 'Aktives Konto', loginHelp: 'Verbinde GitHub.com oder deinen GitHub-Enterprise-Server. Zugangsdaten bleiben in GitHub CLI.', missing: 'Installiere GitHub CLI (gh), um dich zu verbinden.', noRepo: 'Öffne ein Repository für Pull Requests und Pipelines.', noRemote: 'Dieses Repository hat kein GitHub-Remote.', unknownHost: 'Kein Repository-Host', signedOut: 'Anmeldung erforderlich', authHint: 'Schließe die Autorisierung mit dem einmaligen Code ab und kehre hierher zurück.', all: 'Alle Branches', retry: 'Erneut versuchen', draft: 'Entwurf' },
};

function logsAreUnavailable(error: string): boolean {
  return /\b(?:log(?:s)? not found|no logs (?:are )?(?:available|found))\b/i.test(error);
}

interface Props {
  api: GitHubApi;
  source?: PullRequestsSource;
  repositoryPath?: string;
  branch?: string;
  view?: 'accounts' | 'runs' | 'prs';
  hasRemote?: boolean;
  onAccounts?: () => void;
  onCreatePr: () => void;
  disabled?: boolean;
  onConnected?: () => void;
  onResolvePr?: (pr: PullRequest) => void;
  resolveDisabled?: boolean;
}

function StateIcon({ status, conclusion }: { status: string; conclusion?: string }) {
  if (['failure', 'timed_out', 'action_required', 'fail'].includes(conclusion || status)) return <CircleAlert size={14} className="github-failed" />;
  if (['success', 'pass'].includes(conclusion || status)) return <CheckCircle2 size={14} className="github-passed" />;
  if (['in_progress', 'queued', 'pending', 'requested', 'waiting'].includes(status)) return <LoaderCircle size={14} className="spin" />;
  return <Clock3 size={14} />;
}

export function GitHubPanel(props: Props) {
  const key = JSON.stringify([props.repositoryPath, props.branch, props.view ?? 'accounts', props.hasRemote]);
  return props.view === 'runs' || props.view === 'prs' ? <RepositoryPanel key={key} {...props} view={props.view} /> : <AccountsPanel key={key} {...props} />;
}

function AccountsPanel({ api, onConnected }: Props) {
  const { locale } = useI18n();
  const m = messages[locale];
  const [accounts, setAccounts] = useState<GitHubAccounts>();
  const [provider, setProvider] = useState<'public' | 'enterprise'>('public');
  const [enterpriseHost, setEnterpriseHost] = useState('');
  const [login, setLogin] = useState<GitHubLogin>();
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const seeded = useRef(false), alive = useRef(true), pendingRef = useRef(false);
  const generation = useRef(0);
  const loginGeneration = useRef(0);
  const connected = useRef(onConnected);
  connected.current = onConnected;
  const host = provider === 'public' ? 'github.com' : enterpriseHost.trim();
  const loginRunning = !!login && ['starting', 'waiting'].includes(login.state);
  const loadAccounts = useCallback(async () => {
    const request = ++generation.current;
    setLoading(true);
    try {
      const result = await api.githubAccounts();
      if (!alive.current || request !== generation.current) return;
      setAccounts(result);
      if (!seeded.current) {
        seeded.current = true;
        const enterprise = result.currentHost && result.currentHost !== 'github.com' ? result.currentHost : '';
        setProvider(enterprise ? 'enterprise' : 'public'); setEnterpriseHost(enterprise);
      }
    } finally { if (alive.current && request === generation.current) setLoading(false); }
  }, [api]);
  useEffect(() => {
    alive.current = true;
    void loadAccounts().catch(cause => { if (alive.current) setError(String(cause)); });
    return () => { alive.current = false; ++generation.current; };
  }, [loadAccounts]);
  useEffect(() => {
    if (!login || !loginRunning) return;
    const expected = loginGeneration.current;
    let current = true, timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await api.githubLoginStatus(login.id);
        if (!current || expected !== loginGeneration.current) return;
        setLogin(next);
        if (next.state === 'completed') { await loadAccounts(); if (alive.current) connected.current?.(); }
        else if (['starting', 'waiting'].includes(next.state)) timer = setTimeout(poll, 1200);
      } catch (cause) { if (current && expected === loginGeneration.current) { setError(String(cause)); setLogin(value => value ? { ...value, state: 'failed' } : value); } }
    };
    timer = setTimeout(poll, 500);
    return () => { current = false; clearTimeout(timer); };
  }, [api, login?.id, loginRunning, loadAccounts]);
  const action = async (operation: () => Promise<void>) => {
    if (pendingRef.current) return;
    pendingRef.current = true; setPending(true); setError('');
    try { await operation(); } catch (cause) { if (alive.current) setError(String(cause)); }
    finally { pendingRef.current = false; if (alive.current) setPending(false); }
  };
  return <section className="github-panel github-accounts-panel" data-part="github-panel" data-view="accounts">
    <div className="github-panel-heading"><span className="github-account-context">{accounts?.currentHost ? <>{m.repositoryHost}: <strong>{accounts.currentHost}</strong></> : m.accounts}</span><button type="button" className="icon-button" title={m.refresh} aria-label={m.refresh} disabled={loading || pending || loginRunning} onClick={() => void action(loadAccounts)}><RefreshCw size={14} className={loading ? 'spin' : ''} /></button></div>
    <div className="github-accounts">
      {accounts?.installed === false && <p>{m.missing}</p>}
      {accounts?.error && <p className="github-account-error" role="status">{accounts.error}</p>}
      {!!accounts?.accounts.length && <div className="github-account-list">{accounts.accounts.map(account => <div className="github-account" key={`${account.host}/${account.login}`}><span className={`status-dot ${account.authenticated ? 'online' : ''}`} /><span><strong>{account.login}</strong><small>{account.host}{account.active ? ` · ${m.active}` : ''}</small></span><small>{account.authenticated ? m.connected : m.signedOut}</small></div>)}</div>}
      <p>{m.loginHelp}</p>
      <div className="github-provider-choice" role="group" aria-label={m.provider}>
        <button type="button" aria-pressed={provider === 'public'} disabled={loading || pending || loginRunning} onClick={() => { seeded.current = true; setProvider('public'); }}>GitHub.com</button>
        <button type="button" aria-pressed={provider === 'enterprise'} disabled={loading || pending || loginRunning} onClick={() => { seeded.current = true; setProvider('enterprise'); }}>GitHub Enterprise</button>
      </div>
      <div className="github-login-controls">
        {provider === 'enterprise' ? <label><span>{m.enterpriseHost}</span><input aria-label={m.enterpriseHost} list="github-enterprise-hosts" value={enterpriseHost} onChange={event => { seeded.current = true; setEnterpriseHost(event.target.value); }} disabled={loading || pending || loginRunning} placeholder="github.example.com" /><datalist id="github-enterprise-hosts">{[...new Set(accounts?.accounts.map(account => account.host).filter(value => value !== 'github.com') ?? [])].map(value => <option key={value} value={value} />)}</datalist></label> : <span className="github-public-host">github.com</span>}
        <button type="button" className="button compact" disabled={loading || pending || loginRunning || !host || accounts?.installed === false} onClick={() => void action(async () => { ++loginGeneration.current; const next = await api.githubLoginStart(host); if (alive.current) setLogin(next); })}>{m.login}</button>
      </div>
      {login && <div className="github-login-progress" role="status"><strong>{login.host}</strong>{loginRunning && <><span><LoaderCircle size={12} className="spin" />{m.waiting}</span>{login.deviceCode && <label>{m.code}<code>{login.deviceCode}</code></label>}{login.verificationUrl && <button type="button" className="text-button" disabled={pending} onClick={() => void action(() => api.openExternal(login.verificationUrl!))}>{m.authorize}<ExternalLink size={12} /></button>}<small>{m.authHint}</small><button type="button" className="text-button" disabled={pending} onClick={() => void action(async () => { const previous = loginGeneration.current; ++loginGeneration.current; try { const next = await api.githubLoginCancel(login.id); if (alive.current) setLogin(next); } catch (cause) { loginGeneration.current = previous; throw cause; } })}><X size={12} />{m.cancel}</button></>}{login.state === 'completed' && <span><CheckCircle2 size={13} />{m.connected}</span>}{login.state === 'failed' && <span>{m.failed}: {login.detail}</span>}{login.state === 'cancelled' && <span>{m.cancelled}</span>}</div>}
      {error && <div className="github-panel-error" role="alert">{error}</div>}
    </div>
  </section>;
}

function RepositoryPanel({ api, source, repositoryPath, branch, view, hasRemote = true, onAccounts, onCreatePr, disabled, onResolvePr, resolveDisabled }: Props & { view: 'runs' | 'prs' }) {
  const { locale, formatDate, t } = useI18n();
  const m = messages[locale];
  const [accounts, setAccounts] = useState<GitHubAccounts>();
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [details, setDetails] = useState<Record<number, WorkflowRunDetail>>({});
  const [expanded, setExpanded] = useState<number | null>(null);
  const [logFile, setLogFile] = useState('');
  const [logError, setLogError] = useState('');
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true), pendingRef = useRef(false);
  const generation = useRef(0);
  // The pull-request list and their checks come from the shared source (one fetch, one poll).
  const prs = source?.prs ?? [];
  const checks = source?.checks ?? {};
  const triggerPrs = source?.refresh;
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    if (!repositoryPath || !hasRemote) return;
    setLoading(true); setError('');
    if (view === 'prs') triggerPrs?.();
    const [account, content] = await Promise.allSettled([api.githubAccounts(), view === 'runs' ? api.githubRuns() : Promise.resolve(null)]);
    if (!alive.current || request !== generation.current) return;
    if (account.status === 'fulfilled') setAccounts(account.value);
    if (content.status === 'fulfilled' && view === 'runs') setRuns(content.value as WorkflowRun[]);
    if (content.status === 'rejected') setError(String(content.reason));
    else if (account.status === 'rejected') setError(String(account.reason));
    setLoading(false);
  }, [api, triggerPrs, repositoryPath, hasRemote, view]);
  useEffect(() => {
    alive.current = true; void refresh();
    const timer = repositoryPath && hasRemote ? setInterval(() => { if (document.visibilityState === 'visible') void refresh(); }, 30000) : undefined;
    return () => { alive.current = false; ++generation.current; clearInterval(timer); };
  }, [refresh, repositoryPath, hasRemote]);
  const action = async (operation: () => Promise<void>) => {
    if (pendingRef.current) return;
    pendingRef.current = true; setPending(true); setError('');
    try { await operation(); } catch (cause) { if (alive.current) setError(String(cause)); }
    finally { pendingRef.current = false; if (alive.current) setPending(false); }
  };
  const open = (url: string) => void action(() => api.openExternal(url));
  return <section className="github-panel github-repository-panel" data-part="github-panel" data-view={view}>
    <div className="github-panel-heading"><strong>{view === 'runs' ? <Workflow size={16} /> : <GitPullRequest size={16} />}{view === 'runs' ? m.pipelines : m.prs}</strong><div>{onAccounts && <button type="button" className="icon-button" title={m.accounts} aria-label={m.accounts} onClick={onAccounts}><Github size={14} /></button>}<button type="button" className="icon-button" title={m.refresh} aria-label={m.refresh} disabled={loading || pending || !repositoryPath || !hasRemote} onClick={() => void refresh()}><RefreshCw size={14} className={loading ? 'spin' : ''} /></button></div></div>
    <div className="github-repository-context"><span>{m.repositoryHost}<strong>{accounts?.currentHost || m.unknownHost}</strong></span><span>{m.branch}<strong>{accounts?.targetBranch || branch || m.all}</strong></span></div>
    {error && <div className="github-panel-error" role="alert"><strong>{accounts?.currentHost || m.unknownHost}</strong><span>{error}</span><div>{onAccounts && <button type="button" className="text-button" onClick={onAccounts}>{m.accounts}</button>}<button type="button" className="text-button" disabled={loading || pending} onClick={() => void refresh()}>{m.retry}</button></div></div>}
    {!repositoryPath || !hasRemote ? <p className="github-list-empty">{repositoryPath ? m.noRemote : m.noRepo}</p> : view === 'runs' ? <div className="github-runs">
      {runs.map(run => <div className="github-run" key={run.databaseId}>
        <button type="button" className="github-run-summary" aria-label={`${m.details}: ${run.displayTitle}`} aria-expanded={expanded === run.databaseId} disabled={pending} onClick={() => void action(async () => { if (expanded === run.databaseId) { setExpanded(null); return; } setLogError(''); setLogFile(''); if (!details[run.databaseId]) { const detail = await api.githubRun(run.databaseId); if (!alive.current) return; setDetails(value => ({ ...value, [run.databaseId]: detail })); } if (alive.current) setExpanded(run.databaseId); })}><StateIcon status={run.status} conclusion={run.conclusion} /><span><strong>{run.displayTitle || run.workflowName}</strong><small>{run.workflowName} · {run.conclusion || run.status}</small><small>{run.headBranch} · {run.headSha.slice(0, 7)} · {run.updatedAt && formatDate(run.updatedAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</small></span><ChevronDown size={12} /></button>
        {expanded === run.databaseId && details[run.databaseId] && <div className="github-run-details">{details[run.databaseId].jobs.map(job => <div className="github-job" key={job.databaseId}><StateIcon status={job.status} conclusion={job.conclusion} /><span><strong>{job.name}</strong>{job.steps.map(step => <small key={step.number}><StateIcon status={step.status} conclusion={step.conclusion} />{step.name}</small>)}{(job.annotations ?? []).map((annotation, index) => <small key={`annotation-${index}`} className="github-annotation" role="status"><CircleAlert size={12} className="github-failed" /><span><strong>{m.reason}</strong>{annotation.message}</span></small>)}{job.annotationError && <small className="github-annotation" role="alert"><CircleAlert size={12} className="github-failed" /><span><strong>{m.reason}</strong>{job.annotationError}</span></small>}</span></div>)}<div className="github-run-actions"><button type="button" className="text-button" disabled={pending} onClick={() => open(run.url)}>{m.open}<ExternalLink size={11} /></button><button type="button" className="text-button" disabled={pending || run.status !== 'completed'} onClick={() => void action(async () => { setLogError(''); try { const result = await api.githubRunLogs(run.databaseId, true); if (alive.current) { setLogFile(result.path); setLogError(''); } } catch (cause) { if (alive.current) setLogError(String(cause)); } })}>{m.logs}</button></div>{logError && expanded === run.databaseId && <p className="github-log-error" role="alert">{logsAreUnavailable(logError) ? m.logsUnavailable : logError}</p>}</div>}
      </div>)}{!runs.length && !loading && !error && <p className="github-list-empty">{m.emptyRuns}</p>}{logFile && <p className="github-log-file">{m.logsSaved}: <code>{logFile}</code></p>}
    </div> : <div className="github-pull-requests"><button type="button" className="button compact github-create-pr" disabled={disabled} onClick={onCreatePr}><GitPullRequest size={13} />{m.create}</button>{prs.map(pr => { const entry = checks[pr.number]; const isExpanded = expanded === pr.number; const conflicting = pr.mergeable === 'CONFLICTING' && !!onResolvePr; return <div className="github-pr" key={pr.number}><div className={conflicting ? 'github-pr-heading conflicting' : 'github-pr-heading'}>{conflicting && <span className="pr-conflict" data-part="pr-conflict"><HelpIconButton label={t('ui.pr.resolveWithAi')} help={t(pr.isCrossRepository ? 'ui.pr.resolveForkConflictsHelp' : 'ui.pr.resolveConflictsHelp', { number: pr.number, branch: pr.headRefName })} disabled={resolveDisabled || !pr.headRefOid} onClick={() => onResolvePr?.(pr)}><span className="pr-conflict-icon"><GitMerge size={14} /><Sparkles size={8} /></span></HelpIconButton></span>}<button type="button" className="github-pr-title" aria-expanded={isExpanded} onClick={() => { if (isExpanded) { setExpanded(null); source?.unwant(pr.number); } else { source?.want(pr.number); setExpanded(pr.number); } }}>{!conflicting && <GitPullRequest size={14} />}<span><strong>{pr.title}</strong><small>#{pr.number} · {pr.author} · {pr.headRefName}{pr.isDraft ? ` · ${m.draft}` : ''}</small></span>{entry?.loading && !entry.data ? <LoaderCircle size={12} className="spin" /> : <ChevronDown size={12} />}</button></div>{isExpanded && <div className="github-pr-checks-list">{entry?.error && <p className="github-check-error" role="alert">{entry.error}</p>}{entry?.data?.map((check, index) => <div className="github-check" key={`${check.name}-${index}`}><StateIcon status={check.bucket} /><span>{check.name}</span><small>{check.state}</small></div>)}{entry && !entry.loading && !entry.error && !entry.data?.length && <p className="github-list-empty">{m.emptyChecks}</p>}<button type="button" className="text-button" disabled={pending} onClick={() => open(pr.url)}>{m.open}<ExternalLink size={11} /></button></div>}</div>; })}{!prs.length && !loading && !source?.loading && !error && <p className="github-list-empty">{m.emptyPrs}</p>}</div>}
  </section>;
}

import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowRight, Check, ChevronRight, CircleCheck, Files, FolderOpen, GitBranch, Github, History, LoaderCircle, MessageSquare, Pencil, PlayCircle, Sparkles } from 'lucide-react';
import type { AppInfo } from '../shared/types';
import { useI18n } from './i18n';
import { AppIcon } from './AppIcon';
import './Welcome.css';

const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path;
const features = [
  { title: 'ui.welcome.collabTitle', help: 'ui.welcome.collabHelp', icon: MessageSquare },
  { title: 'ui.welcome.reviewTitle', help: 'ui.welcome.reviewHelp', icon: Files },
  { title: 'ui.welcome.forkTitle', help: 'ui.welcome.forkHelp', icon: GitBranch },
] as const;

type WelcomeProps = {
  info: AppInfo | null;
  loading: boolean;
  error: string;
  busy: string;
  onOpen: () => void;
  onDemo: () => void;
  onRecent: (path: string) => void;
};

export function Welcome({ info, loading, error, busy, onOpen, onDemo, onRecent }: WelcomeProps) {
  const { t } = useI18n();
  const id = useId();
  const [scene, setScene] = useState(0);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const recentPaths = info?.recentPaths.slice(0, 4) ?? [];
  const status = loading ? t('ui.status.loading') : error ? t('ui.status.unavailable') : undefined;
  const githubStatus = status ?? (info?.github.installed === false ? t('ui.status.notDetected') : info?.github.authenticated ? t('ui.status.signedIn') : t('ui.status.signedOut'));
  const installedAgents = (['codex', 'claude'] as const).filter(agent => info?.harnesses.find(harness => harness.id === agent)?.installed);
  const agentStatus = status ? t('ui.welcome.agentStatus', { agent: t('ui.welcome.agent'), status })
    : installedAgents.length === 2 ? t('ui.welcome.agentsConnected')
    : installedAgents.length === 1 ? t('ui.welcome.agentStatus', { agent: installedAgents[0] === 'claude' ? 'Claude Code' : 'Codex', status: t('ui.status.installed') })
    : t('ui.welcome.agentStatus', { agent: t('ui.welcome.agent'), status: t('ui.status.notDetected') });

  function selectScene(index: number) {
    setScene(index);
    tabs.current[index]?.focus();
  }

  function handleTabKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    switch (event.key) {
      case 'ArrowLeft': next = (index + features.length - 1) % features.length; break;
      case 'ArrowRight': next = (index + 1) % features.length; break;
      case 'Home': next = 0; break;
      case 'End': next = features.length - 1; break;
      default: return;
    }
    event.preventDefault();
    selectScene(next);
  }

  return <main className={`welcome${recentPaths.length ? ' welcome-has-recent' : ''}`} data-part="welcome">
    <div className="welcome-content">
      <section className="welcome-hero" aria-labelledby={`${id}-title`}>
        <div className="welcome-copy">
          <p className="welcome-eyebrow"><AppIcon size={32} />{t('ui.welcome.eyebrow')}</p>
          <h1 id={`${id}-title`}>{t('ui.welcome.title')}<br /><span>{t('ui.welcome.titleAccent')}</span></h1>
          <p className="welcome-intro">{t('ui.welcome.description')}<br />{t('ui.welcome.history')}</p>
          <div className="welcome-actions">
            <button className="button primary large" data-part="welcome-open" onClick={onOpen} disabled={!!busy}>
              <FolderOpen size={17} aria-hidden="true" />{t('ui.welcome.open')}<ArrowRight size={16} aria-hidden="true" />
            </button>
            <button className="welcome-demo" data-part="welcome-demo" onClick={onDemo} disabled={!!busy}>
              <PlayCircle size={17} aria-hidden="true" />{t('ui.welcome.demo')}
            </button>
          </div>
          {busy && <p className="welcome-progress" role="status"><LoaderCircle className="spin" size={14} aria-hidden="true" />{busy}</p>}
          {recentPaths.length > 0 && <section className="recent-workspaces" aria-labelledby={`${id}-recent`}>
            <h2 id={`${id}-recent`}>{t('ui.welcome.recent')}</h2>
            <ul>{recentPaths.map(path => <li key={path}>
              <button onClick={() => onRecent(path)} disabled={!!busy} title={path}>
                <FolderOpen size={19} aria-hidden="true" />
                <span className="welcome-recent-label"><strong>{basename(path)}</strong><small>{path}</small></span>
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </li>)}</ul>
          </section>}
        </div>

        <div className="welcome-feature-nav" role="tablist" aria-label={t('ui.welcome.storyTabs')}>
          {features.map(({ title, help, icon: Icon }, index) => <button
            key={title}
            ref={element => { tabs.current[index] = element; }}
            className="welcome-feature"
            data-part="welcome-feature-tab"
            id={`${id}-tab-${index}`}
            role="tab"
            aria-selected={scene === index}
            aria-controls={`${id}-panel-${index}`}
            tabIndex={scene === index ? 0 : -1}
            onClick={() => setScene(index)}
            onKeyDown={event => handleTabKey(event, index)}
          >
            <Icon className="welcome-feature-icon" size={22} aria-hidden="true" />
            <span className="welcome-feature-copy"><strong>{t(title)}</strong><span>{t(help)}</span></span>
            <span className="welcome-feature-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
          </button>)}
        </div>

        <div className="welcome-story-wrap" data-part="welcome-story">
          <div className="welcome-story-overline">
            <span>{t('ui.welcome.storyLabel')}</span>
            <span className="welcome-story-counter" aria-hidden="true">
              <span className="welcome-story-dots">{features.map((_, index) => <i key={index} className={scene === index ? 'active' : ''} />)}</span>
              <b>{String(scene + 1).padStart(2, '0')}</b> / 03
            </span>
          </div>
          <div className="welcome-story">
            <div className="welcome-story-header">
              <span className="welcome-project-icon"><FolderOpen size={15} aria-hidden="true" /></span>
              <span className="welcome-project-name">{t('ui.welcome.storyProject')}</span>
              <span className="welcome-story-slash" aria-hidden="true">/</span>
              <span className="welcome-story-task">{t('ui.welcome.storyTask')}</span>
              <span className="welcome-preview-tag">{t('ui.welcome.storyExample')}</span>
            </div>

            <section className="welcome-scene" data-part="welcome-story-panel" role="tabpanel" id={`${id}-panel-0`} aria-labelledby={`${id}-tab-0`} hidden={scene !== 0} tabIndex={0}>
              <div className="welcome-message welcome-human-message">
                <p className="welcome-human-bubble">{t('ui.welcome.request')}</p>
                <span className="welcome-avatar">{t('ui.welcome.you')}</span>
              </div>
              <div className="welcome-message welcome-agent-message">
                <span className="welcome-avatar welcome-agent-avatar"><AppIcon size={27} variant="mark" /></span>
                <div><p className="welcome-speaker">{t('ui.welcome.ai')}<span>{t('ui.welcome.justNow')}</span></p><p className="welcome-agent-copy">{t('ui.welcome.reply')}</p></div>
              </div>
              <div className="welcome-history">
                <div className="welcome-history-row"><CircleCheck size={15} className="welcome-complete" aria-hidden="true" /><span>{t('ui.welcome.aiChange')}</span><small>{t('ui.welcome.round', { count: 1 })}</small></div>
                <div className="welcome-history-row"><Pencil size={15} aria-hidden="true" /><span>{t('ui.welcome.humanChange')}</span><small>{t('ui.welcome.round', { count: 2 })}</small></div>
              </div>
              <div className="welcome-story-footer">
                <span><Check size={12} className="welcome-complete" aria-hidden="true" />{t('ui.welcome.bothSaved')}</span>
                <button onClick={() => selectScene(1)}>{t('ui.welcome.seeChanges')}<ArrowRight size={14} aria-hidden="true" /></button>
              </div>
            </section>

            <section className="welcome-scene welcome-review-scene" data-part="welcome-story-panel" role="tabpanel" id={`${id}-panel-1`} aria-labelledby={`${id}-tab-1`} hidden={scene !== 1} tabIndex={0}>
              <h2>{t('ui.welcome.reviewHeading')}</h2><p className="welcome-scene-subtitle">{t('ui.welcome.reviewSubtitle')}</p>
              <div className="welcome-review-block">
                <div className="welcome-review-file"><span>{t('ui.welcome.placeholder')}</span><small>{t('ui.welcome.oneChange')}</small></div>
                <div className="welcome-review-line welcome-before"><span className="welcome-line-label">{t('ui.welcome.before')}</span><span>{t('ui.welcome.oldPlaceholder')}</span></div>
                <div className="welcome-review-line welcome-after"><span className="welcome-line-label">{t('ui.welcome.after')}</span><span>{t('ui.welcome.newPlaceholder')}</span></div>
              </div>
              <p className="welcome-review-note"><MessageSquare size={15} aria-hidden="true" />{t('ui.welcome.reviewContext')}</p>
              <div className="welcome-story-footer">
                <span><History size={12} aria-hidden="true" />{t('ui.welcome.revisit')}</span>
                <button onClick={() => selectScene(2)}>{t('ui.welcome.explore')}<ArrowRight size={14} aria-hidden="true" /></button>
              </div>
            </section>

            <section className="welcome-scene welcome-fork-scene" data-part="welcome-story-panel" role="tabpanel" id={`${id}-panel-2`} aria-labelledby={`${id}-tab-2`} hidden={scene !== 2} tabIndex={0}>
              <h2>{t('ui.welcome.forkHeading')}</h2><p className="welcome-scene-subtitle">{t('ui.welcome.forkContext')}</p>
              <div className="welcome-fork-diagram">
                <div className="welcome-fork-start"><CircleCheck size={14} className="welcome-complete" aria-hidden="true" />{t('ui.welcome.forkStart')}</div>
                <svg className="welcome-fork-lines" viewBox="0 0 470 56" preserveAspectRatio="none" aria-hidden="true">
                  <path d="M235 0V10Q235 24 215 24H132Q112 24 112 39V56" /><path className="welcome-alternate-line" d="M235 0V10Q235 24 255 24H338Q358 24 358 39V56" />
                </svg>
                <div className="welcome-fork-options">
                  <div className="welcome-fork-card"><span className="welcome-fork-tag"><Check size={11} className="welcome-complete" aria-hidden="true" />{t('ui.welcome.originalKept')}</span><h3>{t('ui.welcome.originalTitle')}</h3><p>{t('ui.welcome.originalHelp')}</p></div>
                  <div className="welcome-fork-card welcome-alternate-card"><span className="welcome-fork-tag"><Sparkles size={11} aria-hidden="true" />{t('ui.welcome.alternateLabel')}</span><h3>{t('ui.welcome.alternateTitle')}</h3><p>{t('ui.welcome.alternateHelp')}</p></div>
                </div>
              </div>
              <div className="welcome-story-footer">
                <span><GitBranch size={12} aria-hidden="true" />{t('ui.welcome.forkFooter')}</span>
                <button onClick={() => selectScene(0)}>{t('ui.welcome.restart')}<ArrowRight size={14} aria-hidden="true" /></button>
              </div>
            </section>
          </div>
        </div>
      </section>

      <div className="welcome-integrations">
        <span title={installedAgents.map(agent => agent === 'claude' ? 'Claude Code' : 'Codex').join(' · ')}><span className={`status-dot ${!status && installedAgents.length ? 'online' : ''}`} />{agentStatus}</span>
        <span><Github size={13} aria-hidden="true" />{t('ui.welcome.githubStatus', { status: githubStatus })}</span>
      </div>
    </div>
  </main>;
}

import { useEffect, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { ConversationForkPhase } from '../shared/types';
import { useI18n } from './i18n';
import './ForkProgress.css';

export interface PendingFork {
  stepId: string; workspacePath: string; title: string; phase: ConversationForkPhase | 'saving';
}

export function ForkProgress({ pending }: { pending: PendingFork }) {
  const { t, formatNumber } = useI18n();
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  const phases = {
    saving: 'ui.steps.forkSaving', history: 'ui.steps.forkHistory', workspace: 'ui.steps.forkWorkspace',
    restore: 'ui.steps.forkRestore', activate: 'ui.steps.forkActivate',
  } as const;
  return <div className="fork-progress" data-part="fork-progress" data-phase={pending.phase}>
    <LoaderCircle size={18} className="spin" aria-hidden="true" />
    <div className="fork-progress-text"><strong>{t('ui.steps.forking')}</strong><span className="fork-progress-step" title={pending.title}>{pending.title}</span>
      <span role="status" aria-live="polite" aria-atomic="true">{t(phases[pending.phase])}</span>
      {seconds >= 10 && <small>{t('ui.steps.forkWaiting')}</small>}
    </div>
    <span className="fork-progress-time" aria-hidden="true">{t('ui.steps.forkElapsed', { seconds: formatNumber(seconds) })}</span>
  </div>;
}

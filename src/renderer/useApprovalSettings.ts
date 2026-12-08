import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApprovalMode, ApprovalRemember, ApprovalSettings } from '../shared/approval-types';

export function useApprovalSettings(workspacePath?: string, conversationId?: string) {
  const [settings, setSettings] = useState<ApprovalSettings | null>(null);
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  const version = useRef(0), scope = useRef('');
  scope.current = JSON.stringify([workspacePath, conversationId]);
  const refresh = useCallback(async () => {
    if (!window.desktop.approvals || !workspacePath) { setSettings(null); return; }
    const request = ++version.current, expected = scope.current;
    try {
      const next = await window.desktop.approvals.read();
      if (request === version.current && expected === scope.current) { setSettings(next); setError(''); }
    } catch (cause) { if (request === version.current) setError(String(cause)); }
  }, [workspacePath, conversationId]);
  useEffect(() => {
    ++version.current; setSettings(null); setError(''); setLoading(!!workspacePath);
    let alive = true;
    void refresh().finally(() => { if (alive) setLoading(false); });
    const unsubscribe = window.desktop.onAgentEvent(event => { if (event.type === 'approval-settings-changed') void refresh(); });
    return () => { alive = false; ++version.current; unsubscribe(); };
  }, [refresh]);
  const update = async (write: (settings: ApprovalSettings) => Promise<ApprovalSettings>) => {
    if (!settings || loading) throw new Error('Approval settings are not available.');
    const expected = scope.current;
    setLoading(true); setError('');
    try {
      await write(settings);
      if (expected === scope.current) await refresh();
    } catch (cause) { if (expected === scope.current) setError(cause instanceof Error ? cause.message : String(cause)); throw cause; }
    finally { if (expected === scope.current) setLoading(false); }
  };
  return { settings, loading, error,
    setMode: (mode: ApprovalMode) => update(current => window.desktop.approvals.setMode(current.context, mode)),
    remove: (id: string) => update(current => window.desktop.approvals.removeRule(current.context, id)),
    updateRule: (id: string, remember: ApprovalRemember) => update(current => window.desktop.approvals.updateRule(current.context, id, remember)),
    saveHistoryRule: (id: string, remember: ApprovalRemember) => update(current => window.desktop.approvals.saveHistoryRule(current.context, id, remember)),
    instructions: (text: string) => update(current => window.desktop.approvals.setInstructions(current.context, text)),
  };
}

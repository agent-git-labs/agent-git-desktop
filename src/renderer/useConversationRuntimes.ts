import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentEvent, AgentState, ConversationRuntimeStatus } from '../shared/types';

export const idleAgentState = (): AgentState => ({ phase: 'idle', canSteer: false, queue: [] });

/** Owns runtime state for every conversation, including those running in the background. */
export function useConversationRuntimes() {
  const values = useRef(new Map<string, ConversationRuntimeStatus>());
  const revisions = useRef(new Map<string, number>());
  const selection = useRef({ workspacePath: '', conversationId: '' });
  const selectionVersion = useRef(0);
  const readVersions = useRef({ state: 0, approval: 0 });
  const [statuses, setStatuses] = useState<ConversationRuntimeStatus[]>([]);
  const publish = useCallback((status: ConversationRuntimeStatus) => {
    values.current.set(status.workspacePath, status);
    revisions.current.set(status.workspacePath, (revisions.current.get(status.workspacePath) ?? 0) + 1);
    setStatuses([...values.current.values()]);
    return status;
  }, []);
  const select = useCallback((workspacePath: string, conversationId: string) => {
    if (selection.current.workspacePath !== workspacePath || selection.current.conversationId !== conversationId) ++selectionVersion.current;
    selection.current = { workspacePath, conversationId };
  }, []);
  const receive = useCallback((event: AgentEvent) => {
    if (event.type === 'conversation-removed') {
      values.current.delete(event.workspacePath);
      revisions.current.set(event.workspacePath, (revisions.current.get(event.workspacePath) ?? 0) + 1);
      setStatuses([...values.current.values()]);
      return;
    }
    const path = event.type === 'conversation-runtime' ? event.runtime.workspacePath : event.workspacePath ?? selection.current.workspacePath;
    const current = path === selection.current.workspacePath;
    if (current) {
      if (event.type === 'state' || event.type === 'conversation-runtime') ++readVersions.current.state;
      if (['approval', 'approval-resolved', 'finished', 'conversation-runtime'].includes(event.type)) ++readVersions.current.approval;
    }
    if (event.type === 'conversation-runtime') return publish(event.runtime);
    if (!path || !['state', 'approval', 'approval-resolved', 'activity', 'finished'].includes(event.type)) return;
    const previous = values.current.get(path) ?? { workspacePath: path, conversationId: event.conversationId ?? (current ? selection.current.conversationId : ''), state: idleAgentState(), approval: null, activity: '' };
    const next = { ...previous, conversationId: event.conversationId ?? previous.conversationId };
    if (event.type === 'state') next.state = event.state;
    if (event.type === 'approval') next.approval = event.request;
    if (event.type === 'approval-resolved') {
      if (next.approval?.id !== event.id) return;
      next.approval = null;
    }
    if (event.type === 'activity') next.activity = event.text;
    if (event.type === 'finished') { next.approval = null; next.activity = ''; }
    return publish(next);
  }, [publish]);

  // Selected-runtime reads recover an already running workspace on renderer reload.
  const restoreSelected = useCallback((onState: (state: AgentState) => void, onError: (cause: unknown) => void) => {
    let alive = true;
    const scope = { ...selection.current }, version = selectionVersion.current, before = { ...readVersions.current };
    const unchanged = (field: keyof typeof before) => alive && version === selectionVersion.current && before[field] === readVersions.current[field];
    void window.desktop.agentState().then(state => {
      if (!unchanged('state')) return;
      receive({ type: 'state', state, ...scope });
      onState(state);
    }).catch(cause => { if (alive) onError(cause); });
    void window.desktop.agentApproval?.().then(request => {
      if (!unchanged('approval') || !request) return;
      const workspacePath = request.context?.workspacePath ?? scope.workspacePath;
      if (!values.current.get(workspacePath)?.approval) receive({ type: 'approval', request, workspacePath, conversationId: request.context?.conversationId ?? scope.conversationId });
    }).catch(cause => { if (alive) onError(cause); });
    return () => { alive = false; };
  }, [receive]);

  useEffect(() => {
    if (!window.desktop?.conversationRuntimes) return;
    let alive = true;
    const before = new Map(revisions.current);
    void window.desktop.conversationRuntimes().then(snapshot => {
      if (!alive) return;
      for (const status of snapshot) {
        if (revisions.current.get(status.workspacePath) === before.get(status.workspacePath)) receive({ type: 'conversation-runtime', runtime: status });
      }
    }).catch(() => {});
    return () => { alive = false; };
  }, [receive]);
  const get = useCallback((workspacePath: string) => values.current.get(workspacePath), []);
  return { statuses, get, receive, select, restoreSelected };
}

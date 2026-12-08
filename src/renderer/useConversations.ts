import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentEvent, AgentNotification, ChatMessage, CodexThreadHistory, CodexThreadSummary } from '../shared/types';
import { useI18n } from './i18n';

const mergeById = <T extends { id: string },>(history: T[], live: T[]) => {
  const entries = new Map(history.map(item => [item.id, item]));
  for (const item of live) entries.set(item.id, item);
  return [...entries.values()];
};
const mergeMessages = (history: ChatMessage[], live: ChatMessage[]) => {
  const savedById = new Map(history.map(message => [message.id, message]));
  return mergeById(history, live.map(message => {
    const saved = savedById.get(message.id);
    const merged = !saved || message.text.startsWith(saved.text) ? message : { ...message, createdAt: saved.createdAt, text: saved.text.startsWith(message.text) || saved.text.endsWith(message.text) ? saved.text : saved.text + message.text };
    return saved?.harness && !merged.harness ? { ...merged, harness: saved.harness } : merged;
  }));
};
const mergeNotifications = (history: AgentNotification[], live: AgentNotification[]) => {
  const savedById = new Map(history.map(notification => [notification.id, notification]));
  return mergeById(history, live.map(notification => {
    const saved = savedById.get(notification.id);
    // A shared snapshot can retire a tool or approval already cached in another window.
    return saved && ((saved.status !== 'running' && notification.status === 'running') || (saved.request?.state === 'resolved' && notification.request?.state === 'pending')) ? saved : notification;
  }));
};

export function useConversations(repositoryPath?: string) {
  const { t } = useI18n();
  const mismatchMessage = useRef(t('ui.chat.conversationWorkspaceMismatch'));
  mismatchMessage.current = t('ui.chat.conversationWorkspaceMismatch');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [notifications, setNotifications] = useState<AgentNotification[]>([]);
  const [threads, setThreads] = useState<CodexThreadSummary[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [scopeId, setScopeId] = useState('');
  const [current, setCurrent] = useState<CodexThreadSummary | null>(null);
  const [readyPath, setReadyPath] = useState('');
  const [loading, setLoading] = useState(false);
  const [listLoading, setListLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [listError, setListError] = useState('');
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const workspace = useRef('');
  const worktree = useRef('');
  const worktreeRevision = useRef(0);
  const historyRequest = useRef(0);
  const listRequest = useRef(0);
  const listRefresh = useRef<Promise<void> | undefined>(undefined);
  const listRefreshQueued = useRef(false);
  const restoring = useRef(false);
  const liveMessages = useRef(new Map<string, ChatMessage>());
  const liveNotifications = useRef(new Map<string, AgentNotification>());
  const currentMessages = useRef<ChatMessage[]>([]);
  const currentNotifications = useRef<AgentNotification[]>([]);
  const activeThread = useRef<string | null>(null);

  const reset = useCallback((path: string) => {
    workspace.current = path; worktree.current = ''; ++worktreeRevision.current; ++historyRequest.current; ++listRequest.current;
    restoring.current = false; liveMessages.current.clear(); liveNotifications.current.clear(); currentMessages.current = []; currentNotifications.current = []; activeThread.current = null;
    setMessages([]); setNotifications([]); setThreads([]); setCurrentId(null); setScopeId(''); setCurrent(null);
    setReadyPath(''); setLoading(false); setListLoading(false); setHistoryError(''); setListError('');
  }, []);

  const applyHistory = useCallback((history: CodexThreadHistory | null, scope?: string) => {
    if (history && (history.thread.repositoryPath ?? history.thread.cwd) !== workspace.current) return false;
    if (history && worktree.current && history.thread.cwd !== worktree.current) return false;
    if (activeThread.current && history && activeThread.current !== history.thread.id && restoring.current && liveMessages.current.size) return false;
    currentMessages.current = mergeMessages(history?.messages ?? [], restoring.current ? [...liveMessages.current.values()] : []);
    setMessages(currentMessages.current);
    currentNotifications.current = mergeNotifications(history?.notifications ?? [], restoring.current ? [...liveNotifications.current.values()] : []);
    setNotifications(currentNotifications.current);
    activeThread.current = history?.thread.id ?? (liveMessages.current.size ? activeThread.current : null);
    setCurrentId(activeThread.current); setCurrent(history?.thread ?? null);
    setScopeId(scope ?? history?.thread.id ?? '');
    if (history) worktree.current = history.thread.cwd;
    if (history) setThreads(items => mergeById(items, [history.thread]));
    restoring.current = false; liveMessages.current.clear(); liveNotifications.current.clear();
    setReadyPath(workspace.current); setLoading(false); setHistoryError('');
    return true;
  }, []);

  const refreshList = useCallback(async () => {
    const path = workspace.current;
    if (!path) return;
    const request = ++listRequest.current;
    setListLoading(true); setListError('');
    try {
      const result = await window.desktop.listConversations();
      if (request === listRequest.current && path === workspace.current) {
        const matching = result.filter(item => (item.repositoryPath ?? item.cwd) === path);
        setThreads(matching);
        setCurrent(previous => previous ? matching.find(item => item.id === previous.id || item.localId && item.localId === previous.localId) ?? previous : previous);
      }
    } catch (cause) {
      if (request === listRequest.current && path === workspace.current) setListError(cause instanceof Error ? cause.message : String(cause));
    } finally { if (request === listRequest.current && path === workspace.current) setListLoading(false); }
  }, []);

  const scheduleListRefresh = useCallback(() => {
    if (listRefresh.current) { listRefreshQueued.current = true; return; }
    listRefresh.current = (async () => {
      do {
        listRefreshQueued.current = false;
        await refreshList();
      } while (listRefreshQueued.current);
    })().finally(() => { listRefresh.current = undefined; });
  }, [refreshList]);

  const restore = useCallback(async () => {
    const path = workspace.current;
    if (!path) return;
    const request = ++historyRequest.current, revision = worktreeRevision.current;
    restoring.current = true; liveMessages.current.clear(); liveNotifications.current.clear();
    setReadyPath(''); setLoading(true); setHistoryError('');
    try {
      const history = await window.desktop.currentConversation();
      const scope = await window.desktop.conversationScope();
      if (request !== historyRequest.current || path !== workspace.current || revision !== worktreeRevision.current) return;
      if (!applyHistory(history, scope)) throw new Error(mismatchMessage.current);
    } catch (cause) {
      if (request === historyRequest.current && path === workspace.current && revision === worktreeRevision.current) setHistoryError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (request === historyRequest.current && path === workspace.current && revision === worktreeRevision.current) { restoring.current = false; setLoading(false); }
    }
  }, [applyHistory]);

  const select = useCallback(async (threadId: string | null) => {
    const path = workspace.current;
    if (!path || restoring.current) return false;
    const request = ++historyRequest.current;
    restoring.current = true; liveMessages.current.clear(); liveNotifications.current.clear();
    setReadyPath(''); setLoading(true); setHistoryError('');
    try {
      const history = await window.desktop.selectConversation(threadId);
      const scope = await window.desktop.conversationScope();
      if (path !== workspace.current) return false;
      if (request !== historyRequest.current) return true;
      if (!applyHistory(history, scope)) throw new Error(mismatchMessage.current);
      void refreshList();
      return true;
    } catch (cause) {
      if (request === historyRequest.current && path === workspace.current) setHistoryError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      if (request === historyRequest.current && path === workspace.current) { restoring.current = false; setLoading(false); }
    }
  }, [applyHistory, refreshList]);

  const migrateStorage = useCallback(async () => {
    const path = workspace.current;
    if (!path || restoring.current) return false;
    const request = ++historyRequest.current;
    restoring.current = true; liveMessages.current.clear(); liveNotifications.current.clear();
    setReadyPath(''); setLoading(true); setHistoryError('');
    try {
      const result = await window.desktop.migrateStorage();
      if (result.outcome === 'recovery-required') {
        if (request === historyRequest.current && path === workspace.current) {
          setReadyPath('');
          setHistoryError(result.recovery?.error ?? 'The moved conversation could not be reopened.');
        }
        return result;
      }
      const { history } = result;
      const scope = await window.desktop.conversationScope();
      if (path !== workspace.current) return undefined;
      if (request !== historyRequest.current) return result;
      if (!applyHistory(history, scope)) throw new Error(mismatchMessage.current);
      void refreshList();
      return result;
    } catch (cause) {
      if (request === historyRequest.current && path === workspace.current) {
        // A rejected precondition normally leaves the selected worktree unchanged.
        setReadyPath(workspace.current);
        setHistoryError(cause instanceof Error ? cause.message : String(cause));
      }
      return undefined;
    } finally {
      if (request === historyRequest.current && path === workspace.current) { restoring.current = false; setLoading(false); }
    }
  }, [applyHistory, refreshList]);

  const recoverStorageMigration = useCallback(async () => {
    if (restoring.current) return undefined;
    const request = ++historyRequest.current;
    restoring.current = true; setLoading(true); setHistoryError('');
    try {
      const result = await window.desktop.recoverStorageMigration();
      const scope = await window.desktop.conversationScope();
      // activateWorkspace may already have delivered the same conversation and advanced
      // the generation. That is successful recovery, not a stale request.
      if (request !== historyRequest.current) return result;
      if (!applyHistory(result.history, scope)) throw new Error(mismatchMessage.current);
      void refreshList();
      return result;
    } catch (cause) {
      if (request === historyRequest.current) setHistoryError(cause instanceof Error ? cause.message : String(cause));
      return undefined;
    } finally { if (request === historyRequest.current) { restoring.current = false; setLoading(false); } }
  }, [applyHistory, refreshList]);

  const receive = useCallback((event: AgentEvent) => {
    if (!workspace.current) return;
    if (event.type === 'conversations-changed') {
      if (event.repositoryPath === workspace.current) scheduleListRefresh();
      return;
    }
    if (event.type === 'conversation-removed') {
      if (event.repositoryPath !== workspace.current) return;
      ++listRequest.current;
      setListLoading(false);
      setThreads(items => items.filter(thread => thread.id !== event.conversationId && thread.localId !== event.conversationId && thread.cwd !== event.workspacePath));
      return;
    }
    if (event.workspacePath && event.workspacePath !== worktree.current && !(event.type === 'repository' && event.selected)) {
      if (event.type === 'thread' || event.type === 'finished' || event.type === 'conversation') scheduleListRefresh();
      return;
    }
    if (event.type === 'repository') {
      const repository = event.repository;
      if ((repository.repositoryPath ?? repository.path) !== workspace.current) return;
      if (worktree.current && worktree.current !== repository.path) {
        ++worktreeRevision.current;
        restoring.current = true; liveMessages.current.clear(); liveNotifications.current.clear();
        currentMessages.current = []; currentNotifications.current = []; activeThread.current = null;
        setMessages([]); setNotifications([]); setCurrentId(null); setCurrent(null); setScopeId('');
        setReadyPath(''); setLoading(true); setHistoryError('');
      }
      worktree.current = repository.path;
    }
    if (event.type === 'conversation') {
      if (!restoring.current && activeThread.current === event.history?.thread.id) {
        restoring.current = true;
        for (const message of currentMessages.current) liveMessages.current.set(message.id, message);
        for (const notification of currentNotifications.current) liveNotifications.current.set(notification.id, notification);
      }
      if (applyHistory(event.history, event.scopeId)) { ++historyRequest.current; scheduleListRefresh(); }
    }
    if (event.type === 'thread') scheduleListRefresh();
    if (event.type === 'message') {
      if (restoring.current) liveMessages.current.set(event.message.id, event.message);
      currentMessages.current = mergeById(currentMessages.current, [event.message]); setMessages(currentMessages.current);
    }
    if (event.type === 'delta') {
      const existing = currentMessages.current.find(item => item.id === event.messageId);
      const message: ChatMessage = existing ? { ...existing, text: existing.text + event.text } : { id: event.messageId, role: 'assistant', text: event.text, createdAt: new Date().toISOString(), harness: event.harness };
      if (restoring.current) liveMessages.current.set(message.id, message);
      currentMessages.current = mergeById(currentMessages.current, [message]); setMessages(currentMessages.current);
    }
    if (event.type === 'notification') {
      if (restoring.current) liveNotifications.current.set(event.notification.id, event.notification);
      currentNotifications.current = mergeById(currentNotifications.current, [event.notification]); setNotifications(currentNotifications.current);
    }
    if (event.type === 'finished') scheduleListRefresh();
  }, [applyHistory, scheduleListRefresh]);

  const reopen = useCallback((path: string) => { reset(path); setWorkspaceRevision(value => value + 1); }, [reset]);

  useEffect(() => {
    reset(repositoryPath ?? '');
    if (repositoryPath) { void restore(); void refreshList(); }
    return () => { ++historyRequest.current; ++listRequest.current; };
  }, [repositoryPath, workspaceRevision, reset, restore, refreshList]);

  return { messages, notifications, threads: [...threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), currentId, scopeId, current, ready: !!repositoryPath && !!scopeId && readyPath === repositoryPath, loading, listLoading, historyError, listError, restore, refreshList, select, migrateStorage, recoverStorageMigration, receive, reopen };
}

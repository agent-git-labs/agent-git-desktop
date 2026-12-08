import { AsyncLocalStorage } from 'node:async_hooks';
import type { ConversationRuntime } from './conversation-runtime';
import type { WorkspaceConversations } from './workspace-conversations';
import { t } from './i18n';

interface RegistryDependencies {
  workspace(): WorkspaceConversations;
  /** Resolves the selection of the window captured by the caller's async scope. */
  selected?(): ConversationRuntime | undefined;
  setSelected?(runtime: ConversationRuntime | undefined): void;
  create(conversations: WorkspaceConversations): ConversationRuntime;
  created?(runtime: ConversationRuntime): void;
  removed?(runtime: ConversationRuntime): void;
}

/** Owns runtime identity and captures the conversation at each IPC or MCP entry. */
export class ConversationRegistry {
  private readonly entries = new Map<string, ConversationRuntime>();
  private readonly deleting = new Set<string>();
  private readonly context = new AsyncLocalStorage<{ runtime?: ConversationRuntime; navigation?: boolean }>();
  private navigation: Promise<unknown> = Promise.resolve();
  private foreground?: ConversationRuntime;

  constructor(private readonly deps: RegistryDependencies) {}

  get selected() { return this.deps.selected ? this.deps.selected() : this.foreground; }
  get current() {
    const scope = this.context.getStore();
    return scope ? scope.runtime : this.selected;
  }
  get workspace(): WorkspaceConversations {
    const scope = this.context.getStore();
    if (scope?.navigation || !scope?.runtime) return this.deps.workspace();
    return this.require().conversations;
  }
  get active() { return [...this.entries.values()].some(runtime => runtime.active); }
  get(path: string) { return this.deleting.has(path) ? undefined : this.entries.get(path); }
  values() { return this.entries.values(); }
  contains(runtime: ConversationRuntime) {
    const path = runtime.conversations.context().workspacePath;
    return !this.deleting.has(path) && this.entries.get(path) === runtime;
  }
  reserveDeletion(runtime: ConversationRuntime): boolean {
    const path = runtime.conversations.context().workspacePath;
    if (this.deleting.has(path) || this.entries.get(path) !== runtime) return false;
    this.deleting.add(path); runtime.setDeleting(true); return true;
  }
  releaseDeletion(runtime: ConversationRuntime): void {
    const path = runtime.conversations.context().workspacePath;
    if (!this.deleting.delete(path)) return;
    if (this.entries.get(path) === runtime) runtime.setDeleting(false);
  }

  require(): ConversationRuntime {
    const runtime = this.current;
    if (!runtime) throw new Error(t('system.openRepositoryFirst'));
    if (!this.contains(runtime)) throw new Error(t('system.conversationChanged'));
    return runtime;
  }

  select(): ConversationRuntime {
    const workspace = this.deps.workspace(), path = workspace.context().workspacePath;
    if (this.deleting.has(path)) throw new Error(t('system.workspaceBusy'));
    let runtime = this.entries.get(path);
    if (!runtime) {
      runtime = this.deps.create(workspace.forkCurrent());
      this.entries.set(path, runtime);
      this.deps.created?.(runtime);
    }
    this.setSelected(runtime);
    return runtime;
  }

  private setSelected(runtime: ConversationRuntime | undefined): void {
    if (this.deps.setSelected) this.deps.setSelected(runtime);
    else this.foreground = runtime;
  }

  within<T>(runtime: ConversationRuntime | undefined, work: () => T): T {
    return this.context.run({ runtime }, work);
  }

  navigate<T>(work: () => T | Promise<T>): Promise<T> {
    const captured = this.current;
    const pending = this.navigation.catch(() => {}).then(() => this.context.run({ runtime: captured, navigation: true }, () => {
      if (captured !== this.selected) throw new Error(t('system.conversationChanged'));
      return work();
    }));
    this.navigation = pending;
    return pending;
  }

  async remove(path: string): Promise<void> {
    const runtime = this.entries.get(path);
    this.deleting.delete(path);
    this.entries.delete(path);
    if (runtime && this.selected === runtime) this.setSelected(undefined);
    if (runtime) this.deps.removed?.(runtime);
    await runtime?.dispose();
  }

  async dispose(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    this.setSelected(undefined);
    for (const runtime of entries) this.deps.removed?.(runtime);
    await Promise.all(entries.map(runtime => runtime.dispose()));
  }
}

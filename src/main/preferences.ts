import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentSelection, HarnessId, InputSettings, ThemeSettings } from '../shared/types';
import type { SidecarAction, SidecarAssignments, SidecarAutomatic, SidecarProfile, SidecarProfileKey, SidecarProfiles, SidecarSettings, SidecarTier } from '../shared/ai-types';
import { assignSidecarActions, AUTOMATIC_SIDECAR_ACTIONS, isSidecarActions, isSidecarAutomatic, SIDECAR_ACTIONS, sidecarTierFor } from '../shared/sidecar-settings';
import { isSidecarProfile } from './agent-settings';
import { isLanguagePreference, type LanguagePreference } from '../shared/i18n';
import { t } from './i18n';
import { DEFAULT_DRAFT_SETTINGS, isDraftSettingsUpdate, isProjectDraftSettingsUpdate, loadDraftSettings, loadProjectDraftSettings, type DraftSettings, type DraftSettingsState, type ProjectDraftSettingsUpdate } from '../shared/draft-settings';
type Preferences = { recentPaths: string[]; theme: ThemeSettings; language: LanguagePreference; inputSettings: InputSettings; draftSettings: DraftSettings; projectDraftSettings: Record<string, Partial<DraftSettings>>; agentSelection: AgentSelection; claudeSelection: AgentSelection; sidecarSettings: SidecarSettings; githubHosts: string[]; conversations: Record<string, string | null>; conversationDrafts: Record<string, string | null>; keychainConsent: boolean };
const defaultSidecars = (): SidecarSettings => ({ codex: { smart: {}, quick: {}, automatic: defaultSidecarAutomatic() }, claude: { smart: {}, quick: {}, automatic: defaultSidecarAutomatic() } });
const copyProfile = ({ model, effort }: SidecarProfile): SidecarProfile => ({ ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) });
const copyProfiles = (profiles: SidecarProfiles): SidecarProfiles => ({ smart: copyProfile(profiles.smart), quick: copyProfile(profiles.quick), ...(profiles.guardrail !== undefined ? { guardrail: copyProfile(profiles.guardrail) } : {}), ...(profiles.assignments ? { assignments: { ...profiles.assignments } } : {}), automatic: { ...defaultSidecarAutomatic(), ...profiles.automatic } });
/**
 * Every automatic sidecar action is on unless the user turned it off. Explicit `false` entries
 * are kept so a disabled action stays off; a missing entry means "never chosen" and defaults on.
 * Actions without an automatic trigger (Step reviews) are never stored.
 */
export const defaultSidecarAutomatic = (): SidecarAutomatic => Object.fromEntries(AUTOMATIC_SIDECAR_ACTIONS.map(action => [action, true])) as SidecarAutomatic;
function normalizeAutomatic(value: unknown): SidecarAutomatic {
  const stored = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return Object.fromEntries(AUTOMATIC_SIDECAR_ACTIONS.map(action => [action, typeof stored[action] === 'boolean' ? stored[action] : true])) as SidecarAutomatic;
}
function loadSidecars(value: unknown): SidecarSettings {
  const result = defaultSidecars();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  // Migrate the former shared tiers into the provider each profile selected.
  for (const tier of ['smart', 'quick'] as const) {
    const profile = Object.hasOwn(value, tier) ? (value as Record<string, unknown>)[tier] : undefined;
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) continue;
    const { harness, ...selection } = profile as Record<string, unknown>;
    if ((harness === 'codex' || harness === 'claude') && isSidecarProfile(selection)) result[harness][tier] = copyProfile(selection);
  }
  for (const harness of ['codex', 'claude'] as const) {
    if (!Object.hasOwn(value, harness)) continue;
    const profiles = (value as Record<string, unknown>)[harness];
    result[harness] = { smart: {}, quick: {}, automatic: defaultSidecarAutomatic() };
    if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) continue;
    for (const tier of ['smart', 'quick', 'guardrail'] as const) {
      const profile = Object.hasOwn(profiles, tier) ? (profiles as Record<string, unknown>)[tier] : undefined;
      if (isSidecarProfile(profile)) result[harness][tier] = copyProfile(profile);
    }
    const assignments = Object.hasOwn(profiles, 'assignments') ? (profiles as Record<string, unknown>).assignments : undefined;
    if (assignments && typeof assignments === 'object' && !Array.isArray(assignments)) {
      const valid = Object.fromEntries(SIDECAR_ACTIONS.filter(action => Object.hasOwn(assignments, action)).map(action => [action, (assignments as Record<string, unknown>)[action]]));
      const configured = { ...result[harness], assignments: valid as SidecarAssignments };
      result[harness].assignments = Object.fromEntries(SIDECAR_ACTIONS.map(action => [action, sidecarTierFor(configured, action)])) as SidecarAssignments;
    }
    const automatic = Object.hasOwn(profiles, 'automatic') ? (profiles as Record<string, unknown>).automatic : undefined;
    result[harness].automatic = normalizeAutomatic(automatic);
  }
  return result;
}
function isInputSettings(value: unknown): value is InputSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const shortcut = (value as Record<string, unknown>).sendShortcut;
  return shortcut === 'enter' || shortcut === 'mod-enter';
}
function isConversationPath(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 4096 && !value.includes('\0');
}
function isProjectPath(value: unknown): value is string {
  return isConversationPath(value) && isAbsolute(value);
}
function loadProjectDraftMap(value: unknown): Record<string, Partial<DraftSettings>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([path]) => isProjectPath(path)).map(([path, settings]) => [path, loadProjectDraftSettings(settings)]));
}
function isConversationId(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !value.includes('\0'));
}
function loadConversations(value: unknown): Record<string, string | null> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([path, id]) => isConversationPath(path) && isConversationId(id)));
}
function loadAgentSelection(value: unknown): AgentSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key, entry]) => ['model', 'effort'].includes(key) && typeof entry === 'string' && !!entry.trim() && entry.length <= 256 && !/[\0\r\n]/.test(entry)));
}
function loadTheme(value: unknown): ThemeSettings {
  const theme = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    mode: theme.mode === 'light' || theme.mode === 'dark' ? theme.mode : 'system',
    customCss: typeof theme.customCss === 'string' && theme.customCss.length <= 256000 ? theme.customCss : '',
    ...(isConversationPath(theme.customCssPath) ? { customCssPath: theme.customCssPath } : {}),
  };
}
export class PreferencesStore {
  private data: Preferences = { recentPaths: [], theme: { mode: 'system', customCss: '' }, language: 'system', inputSettings: { sendShortcut: 'mod-enter' }, draftSettings: { ...DEFAULT_DRAFT_SETTINGS }, projectDraftSettings: {}, agentSelection: {}, claudeSelection: {}, sidecarSettings: defaultSidecars(), githubHosts: ['github.com'], conversations: {}, conversationDrafts: {}, keychainConsent: false };
  private writes: Promise<void> = Promise.resolve();
  private lastWrite: Promise<void> = Promise.resolve();
  constructor(private directory: string) {}
  async load(): Promise<void> {
    try {
      const value: unknown = JSON.parse(await readFile(join(this.directory, 'preferences.json'), 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid preferences file.');
      const stored = value as Record<string, unknown>;
      this.data = {
        recentPaths: Array.isArray(stored.recentPaths) ? [...new Set(stored.recentPaths.filter(isConversationPath))].slice(0, 12) : [],
        theme: loadTheme(stored.theme),
        language: isLanguagePreference(stored.language) ? stored.language : 'system',
        inputSettings: { sendShortcut: isInputSettings(stored.inputSettings) ? stored.inputSettings.sendShortcut : 'mod-enter' },
        draftSettings: loadDraftSettings(stored.draftSettings),
        projectDraftSettings: loadProjectDraftMap(stored.projectDraftSettings),
        agentSelection: loadAgentSelection(stored.agentSelection),
        claudeSelection: loadAgentSelection(stored.claudeSelection),
        sidecarSettings: loadSidecars(stored.sidecarSettings),
        githubHosts: Array.isArray(stored.githubHosts) ? stored.githubHosts.filter((host): host is string => typeof host === 'string' && /^[a-z0-9.-]{1,253}$/.test(host)).slice(0, 32) : ['github.com'],
        conversations: loadConversations(stored.conversations),
        conversationDrafts: loadConversations(stored.conversationDrafts),
        keychainConsent: stored.keychainConsent === true,
      };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  get recentPaths() { return this.data.recentPaths; }
  get theme() { return this.data.theme; }
  get language() { return this.data.language; }
  get inputSettings(): InputSettings { return { ...this.data.inputSettings }; }
  get draftSettings(): DraftSettings { return { ...this.data.draftSettings }; }
  async setDraftSettings(update: Partial<DraftSettings>): Promise<DraftSettings> {
    if (!isDraftSettingsUpdate(update)) throw new Error('Provide non-empty draft prompts of at most 12,000 characters, without null bytes.');
    await this.save(undefined, { ...update }); return this.draftSettings;
  }
  getDraftSettingsState(repositoryPath?: string): DraftSettingsState {
    if (repositoryPath !== undefined && !isProjectPath(repositoryPath)) throw new Error('Choose a valid project for its writing prompts.');
    const global = this.draftSettings;
    const project = repositoryPath ? { ...this.data.projectDraftSettings[repositoryPath] } : {};
    return { global, project, effective: { ...global, ...project }, ...(repositoryPath ? { repositoryPath } : {}) };
  }
  getDraftSettings(repositoryPath?: string): DraftSettings { return this.getDraftSettingsState(repositoryPath).effective; }
  async setProjectDraftSettings(repositoryPath: string, update: ProjectDraftSettingsUpdate): Promise<DraftSettingsState> {
    if (!isProjectPath(repositoryPath)) throw new Error('Choose a valid project for its writing prompts.');
    if (!isProjectDraftSettingsUpdate(update)) throw new Error('Provide valid project prompts, or null to inherit a global prompt.');
    await this.save(undefined, undefined, { repositoryPath, update: { ...update } });
    return this.getDraftSettingsState(repositoryPath);
  }
  get agentSelection(): AgentSelection { return { ...this.data.agentSelection }; }
  getAgentSelection(harness: HarnessId = 'codex'): AgentSelection { return { ...(harness === 'claude' ? this.data.claudeSelection : this.data.agentSelection) }; }
  get sidecarSettings(): SidecarSettings {
    return {
      codex: copyProfiles(this.data.sidecarSettings.codex),
      claude: copyProfiles(this.data.sidecarSettings.claude),
    };
  }
  getSidecarSettings(): SidecarSettings { return this.sidecarSettings; }
  async setSidecarProfile(harness: HarnessId, tier: SidecarProfileKey, profile: SidecarProfile, actions?: SidecarAction[], automatic?: SidecarAutomatic): Promise<SidecarSettings> {
    if (!['codex', 'claude'].includes(harness) || !['smart', 'quick', 'guardrail'].includes(tier) || !isSidecarProfile(profile)) throw new Error('Invalid sidecar profile.');
    if (actions !== undefined && (tier === 'guardrail' || !isSidecarActions(actions))) throw new Error('Invalid sidecar action assignment.');
    if (automatic !== undefined && (tier === 'guardrail' || !isSidecarAutomatic(automatic))) throw new Error('Invalid sidecar automatic settings.');
    await this.save({ harness, tier, profile: copyProfile(profile), ...(actions === undefined ? {} : { actions: [...actions] }), ...(automatic === undefined ? {} : { automatic: { ...automatic } }) }); return this.sidecarSettings;
  }
  async resetGuardrailProfile(harness: HarnessId): Promise<SidecarSettings> {
    if (!['codex', 'claude'].includes(harness)) throw new Error('Invalid sidecar harness.');
    await this.save({ harness, resetGuardrail: true }); return this.sidecarSettings;
  }
  async setSidecarActions(harness: HarnessId, tier: SidecarTier, actions: SidecarAction[], automatic?: SidecarAutomatic): Promise<SidecarSettings> {
    if (!['codex', 'claude'].includes(harness) || !['smart', 'quick'].includes(tier) || !isSidecarActions(actions)) throw new Error('Invalid sidecar action assignment.');
    if (automatic !== undefined && !isSidecarAutomatic(automatic)) throw new Error('Invalid sidecar automatic settings.');
    await this.save({ harness, tier, actions: [...actions], ...(automatic === undefined ? {} : { automatic: { ...automatic } }) }); return this.sidecarSettings;
  }
  async setSidecarAutomatic(harness: HarnessId, automatic: SidecarAutomatic): Promise<SidecarSettings> {
    if (!['codex', 'claude'].includes(harness) || !isSidecarAutomatic(automatic)) throw new Error('Invalid sidecar automatic settings.');
    // Merge onto the current flags so a partial update never silently re-enables an action.
    await this.save({ harness, automatic: { ...automatic } }); return this.sidecarSettings;
  }
  get githubHosts(): string[] { return [...this.data.githubHosts]; }
  async addGitHubHost(host: string): Promise<string[]> {
    this.data.githubHosts = [...new Set([...this.data.githubHosts, host])].slice(-32);
    await this.save(); return this.githubHosts;
  }
  async setAgentSelection(selection: AgentSelection, harness: HarnessId = 'codex'): Promise<AgentSelection> {
    if (!selection || typeof selection !== 'object' || Object.keys(selection).some(key => !['model', 'effort'].includes(key)) || Object.values(selection).some(value => value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\0\r\n]/.test(value)))) throw new Error('Invalid model selection.');
    if (!['codex', 'claude'].includes(harness)) throw new Error('Invalid agent harness.');
    this.data[harness === 'claude' ? 'claudeSelection' : 'agentSelection'] = { model: selection.model, effort: selection.effort };
    await this.save(); return this.getAgentSelection(harness);
  }
  async forget(path: string): Promise<string[]> {
    this.data.recentPaths = this.data.recentPaths.filter(item => item !== path);
    await this.save(); return [...this.data.recentPaths];
  }
  getConversation(path: string): string | null | undefined {
    return Object.hasOwn(this.data.conversations, path) ? this.data.conversations[path] : undefined;
  }
  async setConversation(path: string, id: string | null): Promise<void> {
    if (!isConversationPath(path)) throw new Error(t('system.invalidPath'));
    if (!isConversationId(id)) throw new Error('Invalid conversation identifier.');
    this.data.conversations = { ...this.data.conversations, [path]: id };
    await this.save();
  }
  getConversationDraft(path: string): string | undefined {
    return Object.hasOwn(this.data.conversationDrafts, path) ? this.data.conversationDrafts[path] ?? undefined : undefined;
  }
  async setConversationDraft(path: string, id: string): Promise<void> {
    if (!isConversationPath(path)) throw new Error(t('system.invalidPath'));
    if (!isConversationId(id) || id === null) throw new Error(t('harness.invalidThreadHistory'));
    this.data.conversationDrafts = { ...this.data.conversationDrafts, [path]: id };
    await this.save();
  }
  flush(): Promise<void> { return this.lastWrite; }
  async setInputSettings(settings: InputSettings): Promise<InputSettings> {
    if (!isInputSettings(settings)) throw new Error(t('system.invalidInputSettings'));
    const next: InputSettings = { sendShortcut: settings.sendShortcut };
    this.data.inputSettings = next; await this.save(); return { ...next };
  }
  async setLanguage(language: LanguagePreference) {
    if (!isLanguagePreference(language)) throw new Error(t('system.invalidLanguage'));
    this.data.language = language; await this.save(); return language;
  }
  get keychainConsent(): boolean { return this.data.keychainConsent; }
  async setKeychainConsent(): Promise<void> { this.data.keychainConsent = true; await this.save(); }
  async recent(path: string) { this.data.recentPaths = [path, ...this.data.recentPaths.filter(p => p !== path)].slice(0, 12); await this.save(); }
  async setTheme(theme: ThemeSettings) { if (!['system', 'light', 'dark'].includes(theme.mode) || typeof theme.customCss !== 'string' || theme.customCss.length > 256000) throw new Error(t('system.invalidTheme')); this.data.theme = { mode: theme.mode, customCss: theme.customCss, customCssPath: theme.customCssPath }; await this.save(); return this.data.theme; }
  private save(sidecarUpdate?: { harness: HarnessId; tier?: SidecarProfileKey; profile?: SidecarProfile; actions?: SidecarAction[]; automatic?: SidecarAutomatic; resetGuardrail?: boolean }, draftUpdate?: Partial<DraftSettings>, projectDraftUpdate?: { repositoryPath: string; update: ProjectDraftSettingsUpdate }): Promise<void> {
    const snapshot = structuredClone(this.data);
    const write = this.writes.then(async () => {
      // Resolve sidecars inside the global write queue so unrelated saves cannot restore an older profile.
      const sidecarSettings = this.sidecarSettings;
      if (sidecarUpdate) {
        const profiles = sidecarSettings[sidecarUpdate.harness];
        if (sidecarUpdate.profile && sidecarUpdate.tier) profiles[sidecarUpdate.tier] = sidecarUpdate.profile;
        if (sidecarUpdate.actions !== undefined && sidecarUpdate.tier && sidecarUpdate.tier !== 'guardrail') profiles.assignments = assignSidecarActions(profiles, sidecarUpdate.tier, sidecarUpdate.actions);
        if (sidecarUpdate.resetGuardrail) delete profiles.guardrail;
        if (sidecarUpdate.automatic !== undefined) profiles.automatic = normalizeAutomatic({ ...profiles.automatic, ...sidecarUpdate.automatic });
      }
      const draftSettings = { ...this.data.draftSettings, ...draftUpdate };
      const projectDraftSettings = structuredClone(this.data.projectDraftSettings);
      if (projectDraftUpdate) {
        const { repositoryPath, update } = projectDraftUpdate;
        const overrides = { ...projectDraftSettings[repositoryPath] };
        for (const [key, prompt] of Object.entries(update) as [keyof DraftSettings, string | null][]) {
          if (prompt === null) delete overrides[key]; else overrides[key] = prompt;
        }
        if (Object.keys(overrides).length) projectDraftSettings[repositoryPath] = overrides;
        else delete projectDraftSettings[repositoryPath];
      }
      const content = JSON.stringify({ ...snapshot, sidecarSettings, draftSettings, projectDraftSettings }, null, 2);
      await mkdir(this.directory, { recursive: true });
      const path = join(this.directory, 'preferences.json'), temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, content, { mode: 0o600 }); await rename(temporary, path);
      }
      catch (error) { await rm(temporary, { force: true }).catch(() => undefined); throw error; }
      if (sidecarUpdate) this.data.sidecarSettings = sidecarSettings;
      if (draftUpdate) this.data.draftSettings = draftSettings;
      if (projectDraftUpdate) this.data.projectDraftSettings = projectDraftSettings;
    });
    this.lastWrite = write;
    this.writes = write.catch(() => undefined); return write;
  }
}

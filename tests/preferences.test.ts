import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PreferencesStore } from '../src/main/preferences';
import { setLocale } from '../src/main/i18n';
import type { InputSettings } from '../src/shared/types';
import { DEFAULT_DRAFT_SETTINGS, type DraftSettings } from '../src/shared/draft-settings';
import type { SidecarProfile } from '../src/shared/ai-types';
import { AUTOMATIC_SIDECAR_ACTIONS, resolveGuardrailProfile, SIDECAR_ACTIONS, sidecarTierFor } from '../src/shared/sidecar-settings';

beforeEach(() => setLocale('en'));

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-preferences-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, path: join(directory, 'preferences.json'), store: new PreferencesStore(directory) };
}

test('combined sidecar updates and queued automatic changes preserve every requested setting', async t => {
  const { directory, store } = await fixture(t);
  await store.load();
  await store.setSidecarProfile('codex', 'smart', { model: 'branch-model' }, ['branch-name'], { 'branch-name': false });
  assert.equal(store.sidecarSettings.codex.smart.model, 'branch-model');
  assert.equal(sidecarTierFor(store.sidecarSettings.codex, 'branch-name'), 'smart');
  assert.equal(store.sidecarSettings.codex.automatic?.['branch-name'], false);
  await Promise.all([
    store.setSidecarActions('codex', 'quick', ['branch-name'], { 'commit-message': false }),
    store.setSidecarAutomatic('codex', { 'pr-description': false }),
  ]);
  const restored = new PreferencesStore(directory); await restored.load();
  assert.equal(sidecarTierFor(restored.sidecarSettings.codex, 'branch-name'), 'quick');
  for (const action of ['branch-name', 'commit-message', 'pr-description'] as const) assert.equal(restored.sidecarSettings.codex.automatic?.[action], false);
  assert.equal(restored.sidecarSettings.claude.automatic?.['branch-name'], true);
});

test('draft prompts migrate old preferences, normalize invalid fields, and preserve independent concurrent updates', async t => {
  const { directory, path, store } = await fixture(t);
  assert.deepEqual(store.draftSettings, DEFAULT_DRAFT_SETTINGS);
  await writeFile(path, JSON.stringify({ language: 'de' }));
  await store.load();
  assert.deepEqual(store.draftSettings, DEFAULT_DRAFT_SETTINGS);
  await writeFile(path, JSON.stringify({ draftSettings: { commitPrompt: 'Use Chinese.\nKeep it concise.', prPrompt: 42 } }));
  await store.load();
  assert.equal(store.draftSettings.commitPrompt, 'Use Chinese.\nKeep it concise.');
  assert.equal(store.draftSettings.prPrompt, DEFAULT_DRAFT_SETTINGS.prPrompt);
  assert.equal(store.draftSettings.explanationPrompt, DEFAULT_DRAFT_SETTINGS.explanationPrompt);
  await Promise.all([
    store.setDraftSettings({ commitPrompt: 'Write the commit message in Chinese.' }),
    store.setDraftSettings({ prPrompt: 'Write the PR in German.' }),
    store.setLanguage('zh-CN'),
    store.setSidecarProfile('claude', 'quick', { model: 'test-model' }),
  ]);
  const expected = { ...DEFAULT_DRAFT_SETTINGS, commitPrompt: 'Write the commit message in Chinese.', prPrompt: 'Write the PR in German.' };
  const loaded = new PreferencesStore(directory); await loaded.load();
  assert.deepEqual(loaded.draftSettings, expected);
  assert.equal(loaded.language, 'zh-CN');
  const copy = store.draftSettings; copy.commitPrompt = 'Caller mutation';
  assert.deepEqual(store.draftSettings, expected);
  for (const invalid of [null, [], { unknown: 'value' }, { commitPrompt: ' ' }, { prPrompt: 'bad\0text' }, { commitPrompt: 'x'.repeat(12_001) }]) {
    await assert.rejects(store.setDraftSettings(invalid as Partial<DraftSettings>));
    assert.deepEqual(store.draftSettings, expected);
  }
  await store.setDraftSettings({ commitPrompt: DEFAULT_DRAFT_SETTINGS.commitPrompt });
  assert.equal(store.draftSettings.prPrompt, expected.prPrompt);
});

test('failed draft prompt writes retain the saved settings and can be retried', async t => {
  const { path, store } = await fixture(t);
  await store.setDraftSettings({ commitPrompt: 'Write concise subjects.' });
  const previous = store.draftSettings, saved = await readFile(path, 'utf8');
  await rm(path); await mkdir(path);
  await assert.rejects(store.setDraftSettings({ commitPrompt: 'Rejected update' }));
  assert.deepEqual(store.draftSettings, previous);
  await rm(path, { recursive: true }); await writeFile(path, saved);
  await store.setDraftSettings({ commitPrompt: 'Retried update' });
  assert.equal(store.draftSettings.commitPrompt, 'Retried update');
});

test('project prompts override individual fields, inherit live global changes, and persist concurrent writes', async t => {
  const { directory, store } = await fixture(t);
  const first = '/workspace/first', second = '/workspace/second';
  await Promise.all([
    store.setProjectDraftSettings(first, { commitPrompt: 'Use the first project convention.' }),
    store.setProjectDraftSettings(first, { branchPrompt: 'Use feature/ followed by the issue number.' }),
    store.setProjectDraftSettings(second, { prPrompt: 'Use the second project PR template.' }),
    store.setDraftSettings({ commitPrompt: 'Use the global commit convention.', prPrompt: 'Use the global PR template.' }),
    store.setLanguage('de'),
  ]);
  const reloaded = new PreferencesStore(directory); await reloaded.load();
  assert.deepEqual(reloaded.getDraftSettings(first), {
    ...DEFAULT_DRAFT_SETTINGS,
    commitPrompt: 'Use the first project convention.', prPrompt: 'Use the global PR template.', branchPrompt: 'Use feature/ followed by the issue number.',
  });
  assert.equal(reloaded.getDraftSettings(second).prPrompt, 'Use the second project PR template.');
  assert.equal(reloaded.getDraftSettings(second).commitPrompt, 'Use the global commit convention.');
  assert.deepEqual(reloaded.getDraftSettings('/workspace/new'), reloaded.draftSettings);
  assert.equal(reloaded.language, 'de');
  await reloaded.setDraftSettings({ prPrompt: 'Updated global PR template.' });
  assert.equal(reloaded.getDraftSettings(first).prPrompt, 'Updated global PR template.');
  assert.equal(reloaded.getDraftSettings(second).prPrompt, 'Use the second project PR template.');
  await reloaded.setProjectDraftSettings(first, { commitPrompt: null });
  assert.equal(reloaded.getDraftSettings(first).commitPrompt, 'Use the global commit convention.');
  assert.deepEqual(reloaded.getDraftSettingsState(first).project, { branchPrompt: 'Use feature/ followed by the issue number.' });
  const copy = reloaded.getDraftSettingsState(first); copy.global.prPrompt = 'Caller mutation'; copy.project.branchPrompt = 'Caller mutation'; copy.effective.branchPrompt = 'Caller mutation';
  assert.equal(reloaded.getDraftSettings(first).branchPrompt, 'Use feature/ followed by the issue number.');
  await reloaded.setProjectDraftSettings(first, { branchPrompt: null });
  const final = new PreferencesStore(directory); await final.load();
  assert.deepEqual(final.getDraftSettingsState(first).project, {});
  assert.deepEqual(final.getDraftSettings(first), final.draftSettings);
});

test('explanation prompts persist project overrides and resume following global settings', async t => {
  const { directory, store } = await fixture(t);
  const project = '/workspace/project';
  await store.setDraftSettings({ explanationPrompt: 'Describe each method and its purpose.' });
  await store.setProjectDraftSettings(project, { explanationPrompt: 'Explain concurrency and cancellation in detail.' });
  const reloaded = new PreferencesStore(directory); await reloaded.load();
  assert.equal(reloaded.getDraftSettings(project).explanationPrompt, 'Explain concurrency and cancellation in detail.');
  assert.equal(reloaded.getDraftSettings('/workspace/other').explanationPrompt, 'Describe each method and its purpose.');
  await reloaded.setDraftSettings({ explanationPrompt: 'Use concise explanations.' });
  assert.equal(reloaded.getDraftSettings(project).explanationPrompt, 'Explain concurrency and cancellation in detail.');
  for (const explanationPrompt of ['', ' ', 'bad\0text', 'x'.repeat(12_001)]) {
    await assert.rejects(reloaded.setDraftSettings({ explanationPrompt }));
    await assert.rejects(reloaded.setProjectDraftSettings(project, { explanationPrompt }));
  }
  await reloaded.setProjectDraftSettings(project, { explanationPrompt: null });
  const final = new PreferencesStore(directory); await final.load();
  assert.equal(final.getDraftSettings(project).explanationPrompt, 'Use concise explanations.');
  assert.deepEqual(final.getDraftSettingsState(project).project, {});
});

test('invalid project settings and failed writes leave saved overrides unchanged', async t => {
  const { path, store } = await fixture(t);
  const project = '/workspace/project';
  await store.setProjectDraftSettings(project, { branchPrompt: 'Use fix/ for bug reports.' });
  const previous = store.getDraftSettingsState(project), saved = await readFile(path, 'utf8');
  for (const invalid of [null, [], { unknown: 'value' }, { branchPrompt: ' ' }, { prPrompt: 'bad\0text' }, { commitPrompt: 'x'.repeat(12_001) }]) {
    await assert.rejects(store.setProjectDraftSettings(project, invalid as never));
  }
  await assert.rejects(store.setProjectDraftSettings('relative/path', {}));
  await rm(path); await mkdir(path);
  await assert.rejects(store.setProjectDraftSettings(project, { branchPrompt: null }));
  assert.deepEqual(store.getDraftSettingsState(project), previous);
  await rm(path, { recursive: true }); await writeFile(path, saved);
  await store.setProjectDraftSettings(project, { branchPrompt: null });
  assert.deepEqual(store.getDraftSettingsState(project).project, {});
});

test('malformed stored project prompts retain only valid paths and override fields', async t => {
  const { path, store } = await fixture(t);
  await writeFile(path, JSON.stringify({
    projectDraftSettings: {
      '/workspace/project': { branchPrompt: 'Use concise branch names.', commitPrompt: 42, prPrompt: null, unknown: 'Ignored' },
      '/workspace/invalid': [], 'relative/path': { commitPrompt: 'Ignored' },
    },
  }));
  await store.load();
  assert.deepEqual(store.getDraftSettingsState('/workspace/project').project, { branchPrompt: 'Use concise branch names.' });
  assert.deepEqual(store.getDraftSettings('/workspace/invalid'), DEFAULT_DRAFT_SETTINGS);
  assert.equal(store.getDraftSettings('/workspace/project').commitPrompt, DEFAULT_DRAFT_SETTINGS.commitPrompt);
});

test('model settings and Enterprise host names persist alongside other settings', async t => {
  const { directory, store } = await fixture(t);
  await Promise.all([store.setAgentSelection({ model: 'model-a', effort: 'high' }), store.addGitHubHost('github.example.com'), store.recent('/workspace')]);
  const loaded = new PreferencesStore(directory); await loaded.load();
  assert.deepEqual(loaded.agentSelection, { model: 'model-a', effort: 'high' });
  assert.deepEqual(loaded.githubHosts, ['github.com', 'github.example.com']);
  await loaded.forget('/workspace');
  assert.deepEqual(loaded.recentPaths, []);
  await assert.rejects(loaded.setAgentSelection({ effort: 'high\0' }));
});

test('malformed stored theme and recent paths fall back without breaking startup or later writes', async t => {
  const { directory, path } = await fixture(t);
  for (const value of [null, [], 42, 'invalid']) {
    await writeFile(path, JSON.stringify({ theme: value, recentPaths: value, language: 'de', unknownSetting: true }));
    const loaded = new PreferencesStore(directory); await loaded.load();
    assert.deepEqual(loaded.theme, { mode: 'system', customCss: '' });
    assert.deepEqual(loaded.recentPaths, []);
    assert.equal(loaded.language, 'de');
    await loaded.recent('/workspace');
    await loaded.setTheme({ mode: 'dark', customCss: '' });
    const saved = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(saved.recentPaths, ['/workspace']);
    assert.deepEqual(saved.theme, { mode: 'dark', customCss: '' });
    assert.equal(Object.hasOwn(saved, 'unknownSetting'), false);
  }
});

test('stored theme, recent paths, and provider selections normalize only invalid fields', async t => {
  const { directory, path } = await fixture(t);
  await writeFile(path, JSON.stringify({
    recentPaths: ['/first', null, '/first', '', 1, 'bad\0path', ...Array.from({ length: 15 }, (_, i) => `/workspace-${i}`)],
    theme: { mode: 'dark', customCss: 42, customCssPath: '/theme.css', unexpected: true },
    agentSelection: { model: 'codex-model', effort: 'high\n', unexpected: 'ignored' },
    claudeSelection: { model: '  ', effort: 'medium' },
  }));
  const loaded = new PreferencesStore(directory); await loaded.load();
  assert.deepEqual(loaded.recentPaths, ['/first', ...Array.from({ length: 11 }, (_, i) => `/workspace-${i}`)]);
  assert.deepEqual(loaded.theme, { mode: 'dark', customCss: '', customCssPath: '/theme.css' });
  assert.deepEqual(loaded.getAgentSelection('codex'), { model: 'codex-model' });
  assert.deepEqual(loaded.getAgentSelection('claude'), { effort: 'medium' });
  await writeFile(path, JSON.stringify({ theme: { mode: 'invalid', customCss: 'valid css', customCssPath: 42 } }));
  await loaded.load();
  assert.deepEqual(loaded.theme, { mode: 'system', customCss: 'valid css' });
  assert.deepEqual(loaded.recentPaths, []);
});

test('input settings default to the modifier shortcut for new and older preferences', async t => {
  const { directory, path, store } = await fixture(t);
  assert.deepEqual(store.inputSettings, { sendShortcut: 'mod-enter' });
  await store.load();
  assert.deepEqual(store.inputSettings, { sendShortcut: 'mod-enter' });
  const previous = { recentPaths: ['/workspace'], theme: { mode: 'dark', customCss: '' }, language: 'de' };
  await writeFile(path, JSON.stringify(previous));
  const migrated = new PreferencesStore(directory);
  await migrated.load();
  assert.deepEqual(migrated.inputSettings, { sendShortcut: 'mod-enter' });
  assert.equal(migrated.language, previous.language);
  assert.deepEqual(migrated.theme, previous.theme);
  assert.deepEqual(migrated.recentPaths, previous.recentPaths);
  await migrated.recent('/second-workspace');
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(saved.inputSettings, { sendShortcut: 'mod-enter' });
});

test('valid send shortcuts persist and remain independent of caller-owned objects', async t => {
  const { directory, path, store } = await fixture(t);
  await store.load();
  const requested: InputSettings = { sendShortcut: 'enter' };
  const result = await store.setInputSettings(requested);
  assert.deepEqual(result, requested);
  requested.sendShortcut = 'mod-enter';
  result.sendShortcut = 'mod-enter';
  const exposed = store.inputSettings;
  exposed.sendShortcut = 'mod-enter';
  assert.deepEqual(store.inputSettings, { sendShortcut: 'enter' });
  const reloaded = new PreferencesStore(directory);
  await reloaded.load();
  assert.deepEqual(reloaded.inputSettings, { sendShortcut: 'enter' });
  assert.deepEqual(await reloaded.setInputSettings({ sendShortcut: 'mod-enter' }), { sendShortcut: 'mod-enter' });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).inputSettings, { sendShortcut: 'mod-enter' });
});

test('invalid persisted input settings fall back while preserving other preferences', async t => {
  const { directory, path } = await fixture(t);
  for (const inputSettings of [null, {}, [], 'enter', 1, { sendShortcut: '' }, { sendShortcut: 'ctrl-enter' }, { sendShortcut: true }]) {
    await writeFile(path, JSON.stringify({ language: 'de', inputSettings }));
    const store = new PreferencesStore(directory);
    await store.load();
    assert.deepEqual(store.inputSettings, { sendShortcut: 'mod-enter' }, JSON.stringify(inputSettings));
    assert.equal(store.language, 'de');
  }
});

test('invalid input settings are rejected without changing memory or the preferences file', async t => {
  const { path, store } = await fixture(t);
  await store.setInputSettings({ sendShortcut: 'enter' });
  const saved = await readFile(path, 'utf8');
  for (const inputSettings of [undefined, null, {}, [], 'enter', 1, { sendShortcut: '' }, { sendShortcut: 'ctrl-enter' }, { sendShortcut: true }]) {
    await assert.rejects(store.setInputSettings(inputSettings as InputSettings));
    assert.deepEqual(store.inputSettings, { sendShortcut: 'enter' });
    assert.equal(await readFile(path, 'utf8'), saved);
  }
});

test('concurrent input, language, theme, and recent-path updates all persist', async t => {
  const { directory, path, store } = await fixture(t);
  const results = await Promise.all([
    store.setInputSettings({ sendShortcut: 'enter' }),
    store.setLanguage('de'),
    store.setTheme({ mode: 'light', customCss: ':root { --color-accent: red; }' }),
    store.recent('/workspace'),
    store.setInputSettings({ sendShortcut: 'mod-enter' }),
  ]);
  assert.deepEqual(results[0], { sendShortcut: 'enter' });
  assert.deepEqual(results[4], { sendShortcut: 'mod-enter' });
  const reloaded = new PreferencesStore(directory);
  await reloaded.load();
  assert.deepEqual(reloaded.inputSettings, { sendShortcut: 'mod-enter' });
  assert.equal(reloaded.language, 'de');
  assert.deepEqual(reloaded.theme, { mode: 'light', customCss: ':root { --color-accent: red; }' });
  assert.deepEqual(reloaded.recentPaths, ['/workspace']);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).inputSettings, { sendShortcut: 'mod-enter' });
});

test('conversation selection distinguishes older preferences, new conversations, and selected threads', async t => {
  const { directory, path, store } = await fixture(t);
  assert.equal(store.getConversation('/workspace'), undefined);
  await store.load();
  await writeFile(path, JSON.stringify({ inputSettings: { sendShortcut: 'enter' }, language: 'de' }));
  const migrated = new PreferencesStore(directory);
  await migrated.load();
  assert.equal(migrated.getConversation('/workspace'), undefined);
  assert.equal(migrated.getConversationDraft('/another-workspace'), undefined);
  await migrated.setConversation('/workspace', 'thread-selected');
  await migrated.setConversation('/another-workspace', null);
  await migrated.setConversationDraft('/another-workspace', 'draft:legacy-workspace');
  assert.equal(migrated.getConversation('/workspace'), 'thread-selected');
  assert.equal(migrated.getConversation('/another-workspace'), null);
  assert.equal(migrated.getConversation('/never-selected'), undefined);
  const reloaded = new PreferencesStore(directory);
  await reloaded.load();
  assert.equal(reloaded.getConversation('/workspace'), 'thread-selected');
  assert.equal(reloaded.getConversation('/another-workspace'), null);
  assert.equal(reloaded.getConversationDraft('/another-workspace'), 'draft:legacy-workspace');
  assert.equal(reloaded.getConversationDraft('/workspace'), undefined);
  assert.equal(reloaded.getConversation('/never-selected'), undefined);
  assert.deepEqual(reloaded.inputSettings, { sendShortcut: 'enter' });
  assert.equal(reloaded.language, 'de');
  await reloaded.setConversation('/workspace', null);
  const selectedNew = new PreferencesStore(directory);
  await selectedNew.load();
  assert.equal(selectedNew.getConversation('/workspace'), null);
  assert.equal(selectedNew.getConversationDraft('/another-workspace'), 'draft:legacy-workspace');
});

test('loading conversation selections filters malformed maps and invalid entries', async t => {
  const { directory, path } = await fixture(t);
  for (const conversations of [null, [], 'thread-selected', 10]) {
    await writeFile(path, JSON.stringify({ conversations, inputSettings: { sendShortcut: 'enter' } }));
    const store = new PreferencesStore(directory);
    await store.load();
    assert.equal(store.getConversation('/workspace'), undefined);
    assert.deepEqual(store.inputSettings, { sendShortcut: 'enter' });
  }
  const invalidPaths = ['', '   ', 'x'.repeat(4097), '/workspace\0'];
  const conversations = Object.fromEntries([
    ['/selected', 'thread-selected'], ['/new', null],
    ...invalidPaths.map(path => [path, 'thread-invalid']),
    ['/empty', ''], ['/spaces', '   '], ['/long', 'x'.repeat(257)], ['/nul', 'thread\0'],
    ['/number', 12], ['/object', { id: 'thread-invalid' }], ['/array', []],
  ]);
  await writeFile(path, JSON.stringify({ conversations }));
  const store = new PreferencesStore(directory);
  await store.load();
  assert.equal(store.getConversation('/selected'), 'thread-selected');
  assert.equal(store.getConversation('/new'), null);
  for (const invalidPath of [...invalidPaths, '/empty', '/spaces', '/long', '/nul', '/number', '/object', '/array']) {
    assert.equal(store.getConversation(invalidPath), undefined);
  }
  await store.recent('/selected');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).conversations, { '/selected': 'thread-selected', '/new': null });
});

test('conversation updates reject invalid values without changing valid selections', async t => {
  const { path, store } = await fixture(t);
  await store.setConversation('/workspace', 'thread-selected');
  const original = await readFile(path, 'utf8');
  for (const invalidPath of [undefined, null, '', '   ', 'x'.repeat(4097), '/workspace\0', 10]) {
    await assert.rejects(store.setConversation(invalidPath as string, 'thread-next'));
  }
  for (const invalidId of [undefined, '', '   ', 'x'.repeat(257), 'thread\0', 10, {}, []]) {
    await assert.rejects(store.setConversation('/workspace', invalidId as string));
  }
  assert.equal(store.getConversation('/workspace'), 'thread-selected');
  assert.equal(await readFile(path, 'utf8'), original);
});

test('conversation keys remain own properties and flush waits for queued preference writes', async t => {
  const { directory, path, store } = await fixture(t);
  await store.flush();
  assert.equal(store.getConversation('__proto__'), undefined);
  assert.equal(store.getConversation('constructor'), undefined);
  const writes = [
    store.setConversation('/workspace', 'thread-first'),
    store.setInputSettings({ sendShortcut: 'enter' }),
    store.setConversation('__proto__', 'thread-special'),
    store.setConversation('/workspace', 'thread-latest'),
    store.setConversation('/another-workspace', null),
    store.setLanguage('de'),
  ];
  await store.flush();
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.conversations['/workspace'], 'thread-latest');
  assert.equal(saved.conversations['/another-workspace'], null);
  assert.equal(saved.conversations['__proto__'], 'thread-special');
  assert.deepEqual(saved.inputSettings, { sendShortcut: 'enter' });
  assert.equal(saved.language, 'de');
  await Promise.all(writes);
  const reloaded = new PreferencesStore(directory);
  await reloaded.load();
  assert.equal(reloaded.getConversation('__proto__'), 'thread-special');
  assert.equal(reloaded.getConversation('constructor'), undefined);
});

test('flush reports a failed final preference write', async t => {
  const { directory } = await fixture(t);
  const blockedDirectory = join(directory, 'not-a-directory');
  await writeFile(blockedDirectory, 'Existing file.');
  const store = new PreferencesStore(blockedDirectory);
  const write = store.setConversation('/workspace', 'thread-selected');
  await Promise.all([
    assert.rejects(write),
    assert.rejects(store.flush()),
  ]);
});

test('Codex and Claude model defaults remain separate after reloading preferences', async t => {
  const { directory, store } = await fixture(t);
  await store.setAgentSelection({ model: 'codex-test', effort: 'xhigh' });
  await store.setAgentSelection({ model: 'claude-test', effort: 'high' }, 'claude');
  const reloaded = new PreferencesStore(directory); await reloaded.load();
  assert.deepEqual(reloaded.agentSelection, { model: 'codex-test', effort: 'xhigh' });
  assert.deepEqual(reloaded.getAgentSelection('claude'), { model: 'claude-test', effort: 'high' });
  await reloaded.setAgentSelection({ model: 'claude-next', effort: 'medium' }, 'claude');
  assert.deepEqual(reloaded.getAgentSelection('codex'), { model: 'codex-test', effort: 'xhigh' });
});

// Every automatic sidecar action defaults on; explicit false entries are preserved.
const allAuto = () => Object.fromEntries(AUTOMATIC_SIDECAR_ACTIONS.map(action => [action, true]));
const withAuto = <T extends Record<string, Record<string, unknown>>>(settings: T) => Object.fromEntries(Object.entries(settings).map(([harness, profiles]) => [harness, { ...profiles, automatic: { ...allAuto(), ...(profiles.automatic as object | undefined) } }])) as unknown as T;
const defaultSidecars = () => withAuto({ codex: { smart: {}, quick: {} }, claude: { smart: {}, quick: {} } });

test('each provider has independent sidecar tiers and keeps chat model selections separate', async t => {
  const { directory, path, store } = await fixture(t);
  assert.deepEqual(store.sidecarSettings, defaultSidecars());
  await writeFile(path, JSON.stringify({ language: 'de', agentSelection: { model: 'codex-main', effort: 'xhigh' }, claudeSelection: { model: 'claude-main', effort: 'high' } }));
  await store.load();
  assert.deepEqual(store.sidecarSettings, defaultSidecars());
  await Promise.all([
    store.setSidecarProfile('codex', 'smart', { model: 'codex-smart', effort: 'high' }),
    store.setSidecarProfile('codex', 'quick', { model: 'codex-quick', effort: 'low' }),
    store.setSidecarProfile('claude', 'smart', { model: 'claude-smart', effort: 'high' }),
    store.setSidecarProfile('claude', 'quick', { model: 'claude-quick', effort: 'low' }),
  ]);
  const loaded = new PreferencesStore(directory); await loaded.load();
  const expected = withAuto({
    codex: { smart: { model: 'codex-smart', effort: 'high' }, quick: { model: 'codex-quick', effort: 'low' } },
    claude: { smart: { model: 'claude-smart', effort: 'high' }, quick: { model: 'claude-quick', effort: 'low' } },
  });
  assert.deepEqual(loaded.sidecarSettings, expected);
  assert.deepEqual(loaded.getAgentSelection('codex'), { model: 'codex-main', effort: 'xhigh' });
  assert.deepEqual(loaded.getAgentSelection('claude'), { model: 'claude-main', effort: 'high' });
  assert.equal(loaded.language, 'de');
  await loaded.setAgentSelection({ model: 'new-main' });
  assert.deepEqual(loaded.sidecarSettings, expected);
});

test('legacy shared tiers migrate to their selected provider without leaking into the other provider', async t => {
  const { directory, path } = await fixture(t);
  await writeFile(path, JSON.stringify({ sidecarSettings: {
    smart: { harness: 'claude', model: 'legacy-smart', effort: 'high' },
    quick: { harness: 'codex', model: 'legacy-quick', effort: 'low' },
  } }));
  const loaded = new PreferencesStore(directory); await loaded.load();
  const expected = withAuto({
    codex: { smart: {}, quick: { model: 'legacy-quick', effort: 'low' } },
    claude: { smart: { model: 'legacy-smart', effort: 'high' }, quick: {} },
  });
  assert.deepEqual(loaded.sidecarSettings, expected);
  await loaded.setLanguage('de');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).sidecarSettings, expected);
});

test('sidecar writes replace one complete profile, deep-copy inputs and results, and serialize with other settings', async t => {
  const { directory, store } = await fixture(t);
  const requested: SidecarProfile = { model: 'quick-model', effort: 'low' };
  const result = await store.setSidecarProfile('claude', 'quick', requested);
  requested.model = 'caller-change'; result.claude.quick.model = 'result-change'; result.codex.smart.model = 'other-provider-change';
  const exposed = store.sidecarSettings; exposed.claude.quick.effort = 'high';
  store.getSidecarSettings().codex.smart.model = 'getter-change';
  assert.deepEqual(store.sidecarSettings, withAuto({ codex: { smart: {}, quick: {} }, claude: { smart: {}, quick: { model: 'quick-model', effort: 'low' } } }));
  await Promise.all([
    store.setSidecarProfile('claude', 'smart', { model: 'smart-model', effort: 'high' }),
    store.setInputSettings({ sendShortcut: 'enter' }),
    store.setSidecarProfile('claude', 'quick', {}),
    store.setSidecarProfile('codex', 'smart', { model: 'codex-smart' }),
    store.setAgentSelection({ model: 'main-model', effort: 'xhigh' }),
  ]);
  await store.flush();
  const loaded = new PreferencesStore(directory); await loaded.load();
  assert.deepEqual(loaded.sidecarSettings, withAuto({ codex: { smart: { model: 'codex-smart' }, quick: {} }, claude: { smart: { model: 'smart-model', effort: 'high' }, quick: {} } }));
  assert.deepEqual(loaded.agentSelection, { model: 'main-model', effort: 'xhigh' });
  assert.deepEqual(loaded.inputSettings, { sendShortcut: 'enter' });
});

test('invalid sidecar updates leave in-memory settings and persisted data unchanged', async t => {
  const { path, store } = await fixture(t);
  await store.setSidecarProfile('claude', 'smart', { model: 'valid-model' });
  const saved = await readFile(path, 'utf8'), settings = store.sidecarSettings;
  for (const harness of [undefined, null, '', 'other', '__proto__', 1, [], {}]) await assert.rejects(store.setSidecarProfile(harness as never, 'smart', {}));
  for (const tier of [undefined, null, '', 'main', '__proto__', 1, [], {}]) await assert.rejects(store.setSidecarProfile('codex', tier as never, {}));
  for (const profile of [null, undefined, [], 1, 'codex', new Date(), { harness: 'codex' }, { harness: 'claude' }, { model: '' }, { model: ' padded ' }, { effort: 'high\0' }, { model: 'x'.repeat(257) }, { extra: true }]) await assert.rejects(store.setSidecarProfile('codex', 'quick', profile as never));
  assert.deepEqual(store.sidecarSettings, settings);
  assert.equal(await readFile(path, 'utf8'), saved);
});

test('loading malformed sidecar profiles preserves valid tiers and unrelated settings', async t => {
  const { directory, path } = await fixture(t);
  const valid = { model: 'saved-smart', effort: 'high' };
  for (const quick of [null, [], 'codex', { harness: 'claude' }, { model: 4 }, { effort: '' }, { model: 'x\n' }, { extra: true }]) {
    await writeFile(path, JSON.stringify({ language: 'de', sidecarSettings: { codex: { smart: valid, quick }, claude: { smart: { model: 'claude-smart' }, quick: { model: 'claude-quick' } } }, agentSelection: { model: 'main-model' } }));
    const loaded = new PreferencesStore(directory); await loaded.load();
    assert.deepEqual(loaded.sidecarSettings, withAuto({ codex: { smart: valid, quick: {} }, claude: { smart: { model: 'claude-smart' }, quick: { model: 'claude-quick' } } }));
    assert.deepEqual(loaded.agentSelection, { model: 'main-model' });
    assert.equal(loaded.language, 'de');
  }
  for (const sidecarSettings of [null, [], 'codex', 1, { codex: [], claude: 'bad' }]) {
    await writeFile(path, JSON.stringify({ sidecarSettings }));
    const loaded = new PreferencesStore(directory); await loaded.load();
    assert.deepEqual(loaded.sidecarSettings, defaultSidecars());
  }
});

test('invalid legacy profiles are ignored and current provider profiles take precedence', async t => {
  const { directory, path } = await fixture(t);
  for (const smart of [null, {}, [], { harness: 'other', model: 'bad' }, { harness: 'codex', model: 4 }, { harness: 'claude', extra: true }]) {
    await writeFile(path, JSON.stringify({ sidecarSettings: { smart, quick: { harness: 'claude', model: 'valid-quick' } } }));
    const loaded = new PreferencesStore(directory); await loaded.load();
    assert.deepEqual(loaded.sidecarSettings, withAuto({ codex: { smart: {}, quick: {} }, claude: { smart: {}, quick: { model: 'valid-quick' } } }));
  }
  await writeFile(path, JSON.stringify({ sidecarSettings: { smart: { harness: 'codex', model: 'legacy' }, codex: { smart: {}, quick: { model: 'current' } } } }));
  const loaded = new PreferencesStore(directory); await loaded.load();
  assert.deepEqual(loaded.sidecarSettings, withAuto({ codex: { smart: {}, quick: { model: 'current' } }, claude: { smart: {}, quick: {} } }));
});

test('a damaged preferences document is rejected without overwriting the existing file or loaded sidecars', async t => {
  const { path, store } = await fixture(t);
  await store.setSidecarProfile('claude', 'smart', { model: 'saved-smart' });
  const settings = store.sidecarSettings;
  for (const damaged of ['{"sidecarSettings":', 'null', '[]', '3']) {
    await writeFile(path, damaged);
    await assert.rejects(store.load());
    assert.equal(await readFile(path, 'utf8'), damaged);
    assert.deepEqual(store.sidecarSettings, settings);
  }
});

test('failed sidecar writes retain committed profiles and the queue accepts later saves', async t => {
  const { directory, path, store } = await fixture(t);
  await store.setSidecarProfile('claude', 'smart', { model: 'committed-smart' });
  await store.setSidecarProfile('codex', 'quick', { model: 'committed-quick' });
  const saved = await readFile(path, 'utf8'), committed = store.sidecarSettings;
  await rm(path); await mkdir(path);
  const first = store.setSidecarProfile('claude', 'smart', { model: 'failed-first' });
  const second = store.setSidecarProfile('claude', 'smart', { model: 'failed-second' });
  const otherTier = store.setSidecarProfile('claude', 'quick', { model: 'failed-other-tier' });
  const otherProvider = store.setSidecarProfile('codex', 'quick', { model: 'failed-other-provider' });
  assert.deepEqual(store.sidecarSettings, committed, 'Pending writes must not affect the profiles used by new AI requests.');
  await Promise.all([assert.rejects(first), assert.rejects(second), assert.rejects(otherTier), assert.rejects(otherProvider), assert.rejects(store.flush())]);
  assert.deepEqual(store.sidecarSettings, committed);
  await rm(path, { recursive: true }); await writeFile(path, saved);
  await Promise.all([
    store.setSidecarProfile('claude', 'smart', { model: 'recovered-first' }),
    store.setInputSettings({ sendShortcut: 'enter' }),
    store.setSidecarProfile('claude', 'quick', { model: 'recovered-quick' }),
    store.setSidecarProfile('codex', 'smart', { model: 'recovered-other-provider' }),
    store.setSidecarProfile('claude', 'smart', { model: 'recovered-last' }),
    store.setLanguage('de'),
  ]);
  await store.flush();
  const expected = withAuto({ codex: { smart: { model: 'recovered-other-provider' }, quick: { model: 'committed-quick' } }, claude: { smart: { model: 'recovered-last' }, quick: { model: 'recovered-quick' } } });
  assert.deepEqual(store.sidecarSettings, expected);
  const loaded = new PreferencesStore(directory); await loaded.load();
  assert.deepEqual(loaded.sidecarSettings, expected);
  assert.deepEqual(loaded.inputSettings, { sendShortcut: 'enter' }); assert.equal(loaded.language, 'de');
});

test('action assignments persist independently per provider and survive queued model and unrelated writes', async t => {
  const { directory, store } = await fixture(t);
  const requested = ['explanation', 'commit-message'] as const;
  const result = await store.setSidecarActions('codex', 'smart', [...requested]);
  result.codex.assignments!['commit-message'] = 'quick';
  assert.equal(sidecarTierFor(store.sidecarSettings.codex, 'commit-message'), 'smart');
  assert.equal(sidecarTierFor(store.sidecarSettings.claude, 'commit-message'), 'quick');
  await Promise.all([
    store.setSidecarProfile('codex', 'smart', { model: 'new-smart-model' }),
    store.setSidecarActions('claude', 'quick', ['conversation-title']),
    store.setInputSettings({ sendShortcut: 'enter' }),
    store.setSidecarProfile('codex', 'quick', { model: 'new-simple-model' }),
  ]);
  const loaded = new PreferencesStore(directory); await loaded.load();
  assert.deepEqual(loaded.sidecarSettings, store.sidecarSettings);
  assert.deepEqual(SIDECAR_ACTIONS.filter(action => sidecarTierFor(loaded.sidecarSettings.codex, action) === 'smart'), requested);
  assert.deepEqual(SIDECAR_ACTIONS.filter(action => sidecarTierFor(loaded.sidecarSettings.claude, action) === 'quick'), ['conversation-title']);
  assert.deepEqual(loaded.sidecarSettings.codex.smart, { model: 'new-smart-model' });
  assert.deepEqual(loaded.sidecarSettings.codex.quick, { model: 'new-simple-model' });
});

test('combined model and assignment updates commit atomically and failed assignments leave routing unchanged', async t => {
  const { path, store } = await fixture(t);
  await store.setSidecarProfile('codex', 'smart', { model: 'saved-model' }, ['explanation']);
  const committed = store.sidecarSettings, saved = await readFile(path, 'utf8');
  await rm(path); await mkdir(path);
  await assert.rejects(store.setSidecarProfile('codex', 'smart', { model: 'rejected-model' }, ['commit-message']));
  await assert.rejects(store.setSidecarActions('codex', 'smart', []));
  assert.deepEqual(store.sidecarSettings, committed);
  await rm(path, { recursive: true }); await writeFile(path, saved);
  await store.setSidecarActions('codex', 'quick', ['explanation', 'step-summary']);
  assert.deepEqual(store.sidecarSettings.codex.smart, { model: 'saved-model' });
  assert.equal(sidecarTierFor(store.sidecarSettings.codex, 'explanation'), 'quick');
  assert.equal(sidecarTierFor(store.sidecarSettings.codex, 'step-summary'), 'quick');
  assert.equal(sidecarTierFor(store.sidecarSettings.codex, 'commit-message'), 'smart');
});

test('stored action assignments sanitize invalid entries and retain defaults for older preferences', async t => {
  const { directory, path } = await fixture(t);
  await writeFile(path, JSON.stringify({ sidecarSettings: { codex: { smart: { model: 'saved' }, quick: {}, assignments: { 'explanation': 'quick', 'commit-message': 'smart', 'diff-explanation': 'smart', unknown: 'smart' } }, claude: { smart: {}, quick: {} } } }));
  const loaded = new PreferencesStore(directory); await loaded.load();
  const profiles = loaded.sidecarSettings.codex;
  assert.deepEqual(Object.keys(profiles.assignments!), SIDECAR_ACTIONS);
  assert.equal(sidecarTierFor(profiles, 'explanation'), 'quick');
  assert.equal(sidecarTierFor(profiles, 'commit-message'), 'smart');
  assert.equal(sidecarTierFor(profiles, 'step-summary'), 'quick');
  assert.equal(sidecarTierFor(loaded.sidecarSettings.claude, 'explanation'), 'smart');
  const settings = loaded.sidecarSettings;
  for (const invalid of [null, {}, ['unknown'], ['explanation', 'explanation']]) await assert.rejects(loaded.setSidecarActions('codex', 'smart', invalid as never));
  assert.deepEqual(loaded.sidecarSettings, settings);
});

test('automatic sidecar flags default on, keep explicit choices per provider, and sanitize invalid input', async t => {
  const { directory, path, store } = await fixture(t);
  assert.deepEqual(store.sidecarSettings.codex.automatic, allAuto(), 'A fresh profile turns every automatic action on.');
  assert.deepEqual(store.sidecarSettings.claude.automatic, allAuto());
  assert.equal('step-review' in store.sidecarSettings.codex.automatic!, false, 'Step reviews have no automatic trigger.');
  await store.setSidecarAutomatic('codex', { explanation: false, 'step-review': true });
  assert.deepEqual(store.sidecarSettings.codex.automatic, { ...allAuto(), explanation: false });
  assert.deepEqual(store.sidecarSettings.claude.automatic, allAuto(), 'Choices stay per provider.');
  await store.setSidecarAutomatic('codex', { 'step-summary': false });
  assert.deepEqual(store.sidecarSettings.codex.automatic, { ...allAuto(), explanation: false, 'step-summary': false }, 'A partial update never re-enables an action the user turned off.');
  const loaded = new PreferencesStore(directory); await loaded.load();
  assert.deepEqual(loaded.sidecarSettings.codex.automatic, store.sidecarSettings.codex.automatic, 'Explicit false entries persist across restarts.');
  await assert.rejects(store.setSidecarAutomatic('codex', { unknown: true } as never));
  // Settings saved before this default (only true entries) keep those and turn the rest on.
  await writeFile(path, JSON.stringify({ sidecarSettings: { codex: { smart: {}, quick: {}, automatic: { explanation: true, 'step-summary': 'yes', bogus: true } }, claude: { smart: {}, quick: {} } } }));
  const sanitized = new PreferencesStore(directory); await sanitized.load();
  assert.deepEqual(sanitized.sidecarSettings.codex.automatic, allAuto());
  assert.deepEqual(sanitized.sidecarSettings.claude.automatic, allAuto());
});

test('Guardrail profiles persist independently and serialize with model, routing, and unrelated writes', async t => {
  const { directory, store } = await fixture(t);
  await store.setSidecarProfile('codex', 'smart', { model: 'smart-model', effort: 'high' });
  assert.deepEqual(resolveGuardrailProfile(store.sidecarSettings.codex), { model: 'smart-model', effort: 'high' });
  const requested = { model: 'guardrail-model', effort: 'low' };
  const saved = await store.setSidecarProfile('codex', 'guardrail', requested);
  requested.model = 'caller-change'; saved.codex.guardrail!.model = 'returned-change';
  store.sidecarSettings.codex.guardrail!.effort = 'caller-effort';
  await Promise.all([
    store.setSidecarProfile('codex', 'smart', { model: 'new-smart' }),
    store.setSidecarProfile('claude', 'guardrail', {}),
    store.setSidecarActions('codex', 'quick', ['step-summary']),
    store.setSidecarAutomatic('codex', { 'step-summary': true }),
    store.setLanguage('de'),
    store.setInputSettings({ sendShortcut: 'enter' }),
  ]);
  const restored = new PreferencesStore(directory); await restored.load();
  assert.deepEqual(restored.sidecarSettings, store.sidecarSettings);
  assert.deepEqual(resolveGuardrailProfile(restored.sidecarSettings.codex), { model: 'guardrail-model', effort: 'low' });
  assert.deepEqual(resolveGuardrailProfile(restored.sidecarSettings.claude), {});
  assert.ok(Object.hasOwn(restored.sidecarSettings.claude, 'guardrail'));
  assert.equal(restored.language, 'de');
  await Promise.all([restored.resetGuardrailProfile('codex'), restored.setSidecarProfile('codex', 'smart', { model: 'latest-smart' }), restored.setLanguage('en')]);
  const inherited = new PreferencesStore(directory); await inherited.load();
  assert.equal(inherited.sidecarSettings.codex.guardrail, undefined);
  assert.deepEqual(resolveGuardrailProfile(inherited.sidecarSettings.codex), { model: 'latest-smart' });
  assert.deepEqual(inherited.sidecarSettings.claude.guardrail, {});
});

test('Guardrail rejects actions and malformed settings without altering persisted profiles', async t => {
  const { path, store } = await fixture(t);
  await store.setSidecarProfile('codex', 'guardrail', { model: 'saved-guardrail' });
  const before = await readFile(path, 'utf8');
  await assert.rejects(store.setSidecarProfile('codex', 'guardrail', {}, []));
  await assert.rejects(store.setSidecarActions('codex', 'guardrail' as never, []));
  await assert.rejects(store.setSidecarProfile('codex', 'guardrail', { automatic: {} } as never));
  await assert.rejects(store.setSidecarProfile('codex', 'guardrail', { model: '' }));
  await assert.rejects(store.resetGuardrailProfile('unknown' as never));
  assert.equal(await readFile(path, 'utf8'), before);
  await rm(path); await mkdir(path);
  await assert.rejects(store.resetGuardrailProfile('codex'));
  assert.deepEqual(store.sidecarSettings.codex.guardrail, { model: 'saved-guardrail' });
  await assert.rejects(store.setSidecarProfile('codex', 'guardrail', { model: 'rejected' }));
  assert.deepEqual(store.sidecarSettings.codex.guardrail, { model: 'saved-guardrail' });
});

test('older and malformed Guardrail profiles inherit Smart without losing explicit provider defaults', async t => {
  const { directory, path } = await fixture(t);
  for (const guardrail of [undefined, null, [], { model: 4 }, { model: '' }, { actions: [] }]) {
    await writeFile(path, JSON.stringify({ sidecarSettings: { codex: { smart: { model: 'saved-smart' }, quick: {}, guardrail }, claude: { smart: { model: 'claude-smart' }, quick: {}, guardrail: {} } } }));
    const loaded = new PreferencesStore(directory); await loaded.load();
    assert.equal(loaded.sidecarSettings.codex.guardrail, undefined);
    assert.deepEqual(resolveGuardrailProfile(loaded.sidecarSettings.codex), { model: 'saved-smart' });
    assert.deepEqual(loaded.sidecarSettings.claude.guardrail, {});
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { catalogs, locales, resolveLocale, translate, formatNumber, formatDate, type TranslationKey } from '../src/shared/i18n';
import { PreferencesStore } from '../src/main/preferences';

test('language packs have matching keys and interpolation parameters', () => {
  const keys = Object.keys(catalogs.en).sort();
  assert.ok(keys.length > 30);
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
  for (const locale of locales) {
    assert.deepEqual(Object.keys(catalogs[locale]).sort(), keys, locale);
    for (const key of keys as TranslationKey[]) {
      const message = catalogs[locale][key];
      assert.ok(message.trim(), `${locale}: ${key}`);
      assert.deepEqual(placeholders(message), placeholders(catalogs.en[key]), `${locale}: ${key}`);
    }
  }
});

test('system locale selection, explicit overrides, and number/date formatting are centralized', () => {
  assert.equal(resolveLocale('system', 'de-AT'), 'de');
  assert.equal(resolveLocale('system', 'zh-Hans-CN'), 'zh-CN');
  assert.equal(resolveLocale('system', 'en_GB'), 'en');
  assert.equal(resolveLocale('system', 'fr-FR'), 'en');
  assert.equal(resolveLocale('zh-CN', 'de-DE'), 'zh-CN');
  assert.equal(formatNumber('de', 1234.5), '1.234,5');
  assert.equal(formatNumber('en', 1234.5), '1,234.5');
  assert.equal(formatDate('de', '2026-12-03T12:34:00Z', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }), '12:34');
  assert.match(translate('de', 'system.largeDiff', { path: '{unsafe}<button>.txt' }), /\{unsafe\}<button>\.txt/);
});

test('language preference migrates older data and persists alongside concurrent appearance changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-i18n-'));
  try {
    const old = { recentPaths: ['/sample'], theme: { mode: 'dark', customCss: ':root { --color-accent: red; }' } };
    await writeFile(join(directory, 'preferences.json'), JSON.stringify(old));
    const store = new PreferencesStore(directory); await store.load();
    assert.equal(store.language, 'system');
    await Promise.all([store.setLanguage('de'), store.setTheme({ mode: 'light', customCss: '' }), store.recent('/second')]);
    const reloaded = new PreferencesStore(directory); await reloaded.load();
    assert.equal(reloaded.language, 'de');
    assert.equal(reloaded.theme.mode, 'light');
    assert.deepEqual(reloaded.recentPaths, ['/second', '/sample']);
    await assert.rejects(store.setLanguage('invalid' as never));
    const saved = JSON.parse(await readFile(join(directory, 'preferences.json'), 'utf8'));
    assert.equal(saved.language, 'de');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

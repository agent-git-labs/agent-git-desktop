import { _electron as electron } from 'playwright-core';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const userData = await mkdtemp(join(tmpdir(), 'agent-git-languages-'));
await writeFile(join(userData, 'preferences.json'), JSON.stringify({ language: 'en' }));
await mkdir('artifacts', { recursive: true });
const executablePath = process.env.AGENT_GIT_EXECUTABLE;
const launch = () => electron.launch({ executablePath, args: [...(executablePath ? [] : ['.']), `--user-data-dir=${userData}`], timeout: 30000 });
let app;
const errors = [];
try {
  app = await launch();
  const page = await app.firstWindow();
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('[data-part="welcome-demo"]').click();
  await page.waitForSelector('[data-part="step-card"]');
  await page.locator('[data-part="guided-tour"]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[data-part="guided-tour"]').waitFor({ state: 'detached' });
  const repo = await page.evaluate(() => window.desktop.refresh());
  await page.locator('[data-part="step-card"] .step-card-meta').first().click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.locator('[data-mode="edit"] .view-lines');
  await editor.waitFor();
  await editor.click();
  await page.keyboard.press('Meta+End');
  await page.keyboard.type('\n// i18n-unsaved-marker');
  await page.waitForSelector('.dirty-dot');
  await page.waitForFunction(() => document.querySelector('[data-mode="edit"] .view-lines')?.textContent?.includes('i18n-unsaved-marker'));
  const beforeSwitch = await page.locator('[data-mode="edit"] .view-lines').textContent();
  assert.match(beforeSwitch, /i18n-unsaved-marker/);

  const samples = [
    { locale: 'de', label: 'Sprache der Oberfläche', nav: 'Änderungen', close: 'Schließen', menu: 'Bearbeiten' },
    { locale: 'zh-CN', label: '界面语言', nav: '更改', close: '关闭', menu: '编辑' },
    { locale: 'en', label: 'Interface language', nav: 'Changes', close: 'Close', menu: 'Edit' },
  ];
  for (const sample of samples) {
    await page.keyboard.press('Meta+,');
    await page.locator('[data-part="language-select"]').selectOption(sample.locale);
    await page.waitForFunction(locale => document.documentElement.lang === locale, sample.locale);
    assert.equal(await page.getByText(sample.label, { exact: true }).count(), 1);
    const labels = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.map(item => item.label));
    assert.ok(labels.includes(sample.menu), JSON.stringify(labels));
    await page.locator('[data-part="sheet"]').screenshot({ path: `artifacts/language-settings-${sample.locale}.png` });
    await page.getByRole('button', { name: sample.close, exact: true }).click();
    assert.ok(await page.getByRole('button', { name: new RegExp(sample.nav) }).count());
    assert.equal(await page.locator('.dirty-dot').count(), 1);
    assert.equal(await page.locator('[data-mode="edit"] .view-lines').textContent(), beforeSwitch);
    assert.equal((await page.evaluate(() => window.desktop.refresh())).path, repo.path);
    await page.screenshot({ path: `artifacts/workspace-${sample.locale}.png` });
  }

  await page.keyboard.press('Meta+,');
  await page.locator('[data-part="language-select"]').selectOption('de');
  await page.waitForFunction(() => document.documentElement.lang === 'de');
  const localizedError = await page.evaluate(() => window.desktop.readFile('../outside.txt').catch(error => error.message));
  assert.match(localizedError, /Dateipfad/);
  const saved = JSON.parse(await readFile(join(userData, 'preferences.json'), 'utf8'));
  assert.equal(saved.language, 'de');
  assert.equal(errors.length, 0, errors.join('\n'));
  // The unsaved edit exists only in this disposable test window.
  await app.close();
  app = await launch();
  const reopened = await app.firstWindow();
  await reopened.waitForFunction(() => document.documentElement.lang === 'de');
  assert.deepEqual(await reopened.evaluate(() => window.desktop.getLanguage()), { preference: 'de', resolved: 'de' });
  const report = { ok: true, languages: samples.map(sample => sample.locale), nativeMenus: true, unsavedEditsPreserved: true, persistedAfterRestart: true, localizedBackendError: true };
  await writeFile('artifacts/i18n-result.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally { if (app) await app.close(); }

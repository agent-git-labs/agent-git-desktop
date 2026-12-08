import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright-core';

const userData = await mkdtemp(join(tmpdir(), 'agent-git-committed-diff-'));
await writeFile(join(userData, 'preferences.json'), JSON.stringify({ language: 'en' }));
const executablePath = process.env.AGENT_GIT_EXECUTABLE;
const app = await electron.launch({ executablePath, args: [...(executablePath ? [] : ['.']), `--user-data-dir=${userData}`], timeout: 30_000 });
try {
  const page = await app.firstWindow(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(15_000);
  await page.locator('[data-part="welcome-demo"]').click();
  await page.locator('[data-part="step-card"]').first().waitFor();
  const path = 'long-file.txt';
  const original = Array.from({ length: 360 }, (_, index) => `Unchanged source line ${index + 1}`).join('\n') + '\n';
  await page.evaluate(async ({ path, original }) => {
    const repo = await window.desktop.saveFile(path, original);
    await window.desktop.commitSteps(repo.steps.filter(step => !step.commitSha).map(step => step.id), 'Create a long source file');
  }, { path, original });
  const updated = original.replace('Unchanged source line 188', 'Committed replacement at line 188');
  const committed = await page.evaluate(async ({ path, original, updated }) => {
    const repo = await window.desktop.saveFile(path, updated, original);
    return window.desktop.commitSteps(repo.steps.filter(step => !step.commitSha).map(step => step.id), 'Change a line below the initial viewport');
  }, { path, original, updated });
  const commit = committed.steps.find(step => step.kind === 'commit' && step.commitSha === committed.head);
  assert.ok(commit);
  const saved = await page.evaluate(async ({ id, path }) => window.desktop.diff([id], path), { id: commit.id, path });
  assert.equal(saved.before, original); assert.equal(saved.after, updated);
  assert.equal(saved.additions, 1); assert.equal(saved.deletions, 1);
  const card = page.locator(`[data-step-id="${commit.id}"]`);
  await card.locator('.step-card-meta').click();
  await page.locator('.file-row').filter({ hasText: path }).click();
  await page.locator('.monaco-diff-editor').waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('.monaco-diff-editor .view-lines')].some(node => node.textContent?.includes('Committed')));
  await page.locator('.line-insert').first().waitFor();
  const deleted = updated.replace('Unchanged source line 300\n', '');
  const deletionCommit = await page.evaluate(async ({ path, updated, deleted }) => {
    const repo = await window.desktop.saveFile(path, deleted, updated);
    const result = await window.desktop.commitSteps(repo.steps.filter(step => !step.commitSha).map(step => step.id), 'Delete a line below the previous change');
    return result.steps.find(step => step.kind === 'commit' && step.commitSha === result.head);
  }, { path, updated, deleted });
  await page.locator(`[data-step-id="${deletionCommit.id}"] .step-card-meta`).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.monaco-diff-editor .view-lines')].some(node => node.textContent?.replace(/\u00a0/g, ' ').includes('Unchanged source line 300')));
  await page.locator('.line-delete').first().waitFor();
  await card.getByRole('button', { name: 'Expand committed Steps', exact: true }).click();
  await page.locator(`[data-step-id="${commit.childStepIds[0]}"] .step-card-meta`).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.monaco-diff-editor .view-lines')].some(node => node.textContent?.includes('Committed')));
  await page.locator('.line-insert').first().waitFor();
  await mkdir('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/committed-diff.png' });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, committedSnapshotDiff: true, firstChangeVisible: true, deletionVisible: true, childStepDiffVisible: true, sameFileStepSwitch: true }));
} finally { await app.close(); }

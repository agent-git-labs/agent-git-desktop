import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { RepositoryService } from '../src/main/repository.ts';

const temporary = await mkdtemp(join(tmpdir(), 'agent-git-file-smoke-'));
const service = new RepositoryService(join(temporary, 'state'));
// Exercise file reads without opening a repository or changing Git history.
Object.assign(service, { path: temporary });
await copyFile('build/icon.png', join(temporary, 'image.PNG'));
await copyFile('build/agent-git.iconset/icon_16x16.png', join(temporary, 'small.png'));
await copyFile('build/icon.png', join(temporary, 'slow.png'));
await writeFile(join(temporary, 'broken.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]));
await writeFile(join(temporary, 'binary.bin'), Buffer.from([0, 255, 1]));
await writeFile(join(temporary, 'source.txt'), 'Original text\n');
await mkdir(join(temporary, 'folder'));
await writeFile(join(temporary, 'large.bin'), Buffer.alloc(5 * 1024 * 1024 + 1));
const repository = {
  path: temporary, name: 'Image preview test', branch: 'main', head: '', ahead: 0, behind: 0,
  files: [], filePaths: ['image.PNG', 'small.png', 'slow.png', 'broken.png', 'binary.bin', 'source.txt', 'folder', 'large.bin'],
  branches: [], commits: [], steps: [],
};

const root = resolve('dist/renderer');
const mimeTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const path = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!path.startsWith(root + sep)) { response.writeHead(403).end(); return; }
  try {
    const bytes = await readFile(path);
    response.writeHead(200, {
      'Content-Type': mimeTypes[extname(path)] ?? 'application/octet-stream',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'",
    }).end(bytes);
  } catch { response.writeHead(404).end(); }
});
let browser;
let releaseSlow;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({
    ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }),
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.stack ?? error.message));
  page.on('dialog', dialog => dialog.accept());
  await page.exposeFunction('readPreview', async path => {
    const value = await service.readFilePreview(path);
    if (path === 'slow.png') await new Promise(resolve => { releaseSlow = resolve; });
    return value;
  });
  await page.exposeFunction('revealPath', async (path, workspacePath) => {
    assert.equal(workspacePath, temporary);
    return service.filePathForReveal(path);
  });
  await page.addInitScript(repository => {
    window.saveCalls = 0;
    window.revealedPaths = [];
    window.savedText = 'Original text\n';
    window.desktop = {
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }),
      getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      sidecar: { read: async () => undefined },
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [], github: { installed: false, authenticated: false }, recentPaths: [] }),
      getTheme: async () => ({ mode: 'light', customCss: '' }),
      onAgentEvent: () => () => {},
      agentState: async () => ({ phase: 'idle', canSteer: false, queue: [] }),
      agentModels: async () => [],
      listConversations: async () => [],
      currentConversation: async () => null,
      conversationScope: async () => 'draft:file-smoke',
      selectConversation: async () => null,
      openRepository: async () => repository,
      refresh: async () => repository,
      readFile: async () => { throw new Error('The preview must not use the text-only file endpoint.'); },
      readFilePreview: path => path === 'source.txt' ? Promise.resolve({ kind: 'text', content: window.savedText }) : window.readPreview(path),
      revealFile: async (path, workspacePath) => window.revealedPaths.push(await window.revealPath(path, workspacePath)),
      saveLiveFile: async (_path, content) => { window.saveCalls++; window.savedText = content; return repository; },
      diff: async (_ids, path) => ({ path, before: '', after: '', binary: true, additions: 0, deletions: 0 }),
    };
  }, repository);
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-part="welcome-open"]').click();
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  const selectFile = path => page.locator('.file-row').filter({ has: page.getByText(path, { exact: true }) }).click();
  const waitForImage = path => page.waitForFunction(path => {
    const image = document.querySelector('[data-part="image-preview"] img');
    return image?.alt === path && image.complete && image.naturalWidth > 0;
  }, path);
  await selectFile('image.PNG');
  await waitForImage('image.PNG');
  assert.equal(await page.getByRole('button', { name: 'Preview', exact: true }).count(), 1);
  assert.equal(await page.locator('.monaco-editor').count(), 0);
  await page.keyboard.press('ControlOrMeta+s');
  assert.equal(await page.evaluate(() => window.saveCalls), 0);
  const imageBounds = await page.locator('.image-preview img').boundingBox();
  const canvasBounds = await page.locator('.image-preview-canvas').boundingBox();
  assert.ok(imageBounds.width <= canvasBounds.width + 1 && imageBounds.height <= canvasBounds.height + 1);

  await page.getByRole('button', { name: 'Diff', exact: true }).click();
  await page.getByText('A text diff is not available for this file.').waitFor();
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await waitForImage('image.PNG');
  await selectFile('broken.png');
  await page.getByText('The image could not be decoded.', { exact: false }).waitFor();
  const metadata = page.locator('[data-part="file-metadata"]');
  await metadata.getByRole('heading', { name: 'File information', exact: true }).waitFor();
  await metadata.getByRole('button', { name: 'Show in Finder', exact: true }).click();
  await page.waitForFunction(path => window.revealedPaths.includes(path), join(temporary, 'broken.png'));
  assert.equal(await page.locator('.error-banner').count(), 0);
  await selectFile('small.png');
  await waitForImage('small.png');
  assert.equal(await page.locator('.image-preview-info').textContent(), '16 × 16 px');
  await selectFile('binary.bin');
  await page.getByText('This file does not support text editing or image preview.').waitFor();
  assert.equal(await metadata.getByText('3 bytes', { exact: true }).count(), 1);
  assert.equal(await metadata.getByText(join(temporary, 'binary.bin'), { exact: true }).count(), 1);
  assert.equal(await page.locator('.error-banner').count(), 0);

  for (const path of ['folder', 'large.bin']) {
    await selectFile(path);
    await metadata.getByText(join(temporary, path), { exact: true }).waitFor();
    assert.equal(await page.locator('.error-banner').count(), 0);
    assert.equal(await page.getByText('Cannot display this file', { exact: true }).count(), 0);
    assert.equal(await page.locator('.monaco-editor').count(), 0);
    await page.keyboard.press('ControlOrMeta+s');
    assert.equal(await page.evaluate(() => window.saveCalls), 0);
    if (path === 'folder') {
      assert.equal(await metadata.getByText('Folder', { exact: true }).count(), 1);
      assert.equal(await metadata.getByText('Size', { exact: true }).count(), 0);
    } else {
      assert.equal(await metadata.getByText('5,242,881 bytes', { exact: true }).count(), 1);
      assert.equal(await metadata.getByText('Preview is available for files up to 5 MiB.', { exact: true }).count(), 1);
    }
    await metadata.getByRole('button', { name: 'Show in Finder', exact: true }).click();
    await page.waitForFunction(path => window.revealedPaths.includes(path), join(temporary, path));
  }

  await selectFile('source.txt');
  const editor = page.getByRole('textbox', { name: 'File contents', exact: true });
  await editor.waitFor();
  await editor.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('Changed text\n');
  await page.waitForFunction(() => !!document.querySelector('.dirty-dot'));
  await selectFile('small.png');
  await waitForImage('small.png');
  assert.equal(await page.evaluate(() => window.saveCalls), 1);
  assert.equal(await page.evaluate(() => window.savedText), 'Changed text\n');
  await page.keyboard.press('ControlOrMeta+s');
  assert.equal(await page.evaluate(() => window.saveCalls), 1);
  assert.equal(await page.locator('.dirty-dot').count(), 0);

  await selectFile('slow.png');
  await page.waitForFunction(() => !!document.querySelector('.editor-loading'));
  const deadline = Date.now() + 5000;
  while (!releaseSlow) { assert.ok(Date.now() < deadline, 'The delayed preview must start.'); await new Promise(resolve => setTimeout(resolve, 10)); }
  await selectFile('source.txt');
  await editor.waitFor();
  releaseSlow();
  await page.waitForTimeout(100);
  assert.equal(await page.locator('[data-part="image-preview"]').count(), 0);
  assert.equal(await page.locator('.breadcrumbs').getByText('source.txt', { exact: true }).count(), 1);
  assert.equal(await page.locator('.error-banner').count(), 0);
  assert.equal(await readFile(join(temporary, 'source.txt'), 'utf8'), 'Original text\n');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, pngPreview: true, readOnly: true, textEditing: true, corruptImageRecovery: true, staleRequestsIgnored: true, binaryDiff: true, directoryMetadata: true, oversizedMetadata: true, finderPaths: true }));
} finally {
  releaseSlow?.();
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  await rm(temporary, { recursive: true, force: true });
}

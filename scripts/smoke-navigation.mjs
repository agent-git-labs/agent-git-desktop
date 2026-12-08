import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const root = resolve('dist/renderer');
const mimeTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const path = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!path.startsWith(root + sep)) { response.writeHead(403).end(); return; }
  try {
    const bytes = await readFile(path);
    response.writeHead(200, { 'Content-Type': mimeTypes[extname(path)] ?? 'application/octet-stream' }).end(bytes);
  } catch { response.writeHead(404).end(); }
});

let browser;
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  browser = await chromium.launch({
    ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }),
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.stack ?? error.message));

  await page.addInitScript(() => {
    const files = { 'src/a.ts': 'const a = 1;\n', 'src/b.ts': 'const b = 2;\n', 'README.md': '# Hello\n' };
    const repository = {
      path: '/navigation', name: 'Navigation', branch: 'main', logicalBranchRef: 'refs/heads/main', head: '', ahead: 0, behind: 0,
      files: [], filePaths: Object.keys(files), commits: [], steps: [],
      branches: [
        { name: 'main', ref: 'refs/heads/main', current: true, remote: false },
        { name: 'feature/tabs', ref: 'refs/heads/feature/tabs', current: false, remote: false },
        { name: 'origin/remote-only', ref: 'refs/remotes/origin/remote-only', current: false, remote: true },
      ],
    };
    const threads = [
      { id: 'thread-1', title: 'Design', preview: 'Tabs', cwd: '/navigation', branch: 'main', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', source: 'local' },
      { id: 'thread-2', title: 'Delivery', preview: 'Pipeline', cwd: '/navigation', branch: 'feature/tabs', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', source: 'local' },
    ];
    const listeners = new Set();
    window.navigationTest = {
      files, saves: [], reveals: [], view: null, complete: null, fail: false, searches: [],
      emit: event => { for (const listener of listeners) listener(event); },
    };
    window.desktop = {
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }),
      getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      // Startup reads sidecar automatic settings; the fixture needs this contract to mount.
      sidecar: { read: async () => undefined },
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [], github: { installed: false, authenticated: false }, recentPaths: [] }),
      getTheme: async () => ({ mode: 'light', customCss: '' }),
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      getCaffeine: async () => false,
      agentState: async () => ({ phase: 'idle', canSteer: false, queue: [] }),
      agentModels: async () => [],
      listConversations: async () => threads,
      currentConversation: async () => null,
      conversationScope: async () => 'draft:test',
      openRepository: async () => repository,
      readFilePreview: async path => ({ kind: 'text', content: files[path] }),
      revealFile: async (path, workspacePath) => { window.navigationTest.reveals.push({ path, workspacePath }); },
      diff: async (_ids, path) => ({ path, before: '', after: files[path], binary: false, additions: 1, deletions: 0 }),
      saveLiveFile: async (path, content, expected) => {
        if (window.navigationTest.fail) throw new Error('Save failed');
        if (files[path] !== expected) throw new Error('Stale file contents');
        files[path] = content;
        window.navigationTest.saves.push(path);
        return repository;
      },
      reportView: async view => { window.navigationTest.view = view; },
      completeViewCommand: async (id, error) => { window.navigationTest.complete = { id, error }; },
      searchConversations: async query => {
        window.navigationTest.searches.push(query);
        return query === 'needle' ? [{ thread: threads[1], snippet: 'Found needle in history' }] : [];
      },
      selectConversation: async () => null,
    };
  });

  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-part="welcome-open"]').click();
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  const selectFile = name => page.locator('.file-row').filter({ hasText: name }).click();
  const editor = page.getByRole('textbox', { name: 'File contents', exact: true });
  const replaceContents = async text => {
    await editor.waitFor();
    await editor.focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(text);
  };

  await selectFile('a.ts');
  await replaceContents('const a = 3;\n');
  await selectFile('b.ts');
  await page.waitForFunction(() => window.navigationTest.view?.path === 'src/b.ts');
  assert.deepEqual(await page.evaluate(() => window.navigationTest.saves), ['src/a.ts']);
  assert.equal(await page.evaluate(() => window.navigationTest.files['src/a.ts']), 'const a = 3;\n');
  assert.equal(await page.getByRole('tab', { name: 'src/a.ts', exact: true }).count(), 1);

  await page.getByRole('tab', { name: 'src/a.ts', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Show in Finder', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.navigationTest.reveals), [{ path: 'src/a.ts', workspacePath: '/navigation' }]);
  assert.equal(await page.getByRole('tab', { name: 'src/b.ts', exact: true }).getAttribute('aria-selected'), 'true');
  assert.deepEqual(await page.evaluate(() => window.navigationTest.saves), ['src/a.ts']);
  assert.equal(await page.getByRole('menu').count(), 0);

  await page.getByRole('tab', { name: 'src/a.ts', exact: true }).click();
  await editor.waitFor();
  await page.waitForFunction(() => window.navigationTest.view?.path === 'src/a.ts');
  await page.keyboard.press('Control+Tab');
  await page.waitForFunction(() => window.navigationTest.view?.path === 'src/b.ts');
  await page.keyboard.press('ControlOrMeta+w');
  await page.waitForFunction(() => window.navigationTest.view?.editorTabs.length === 1);

  await page.keyboard.press('ControlOrMeta+p');
  await page.getByRole('combobox', { name: 'Quick open file' }).fill('readme');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.navigationTest.view?.path === 'README.md');

  await page.evaluate(() => window.navigationTest.emit({
    type: 'view-command', id: 'close-others',
    command: { action: 'tab-close', workspacePath: '/navigation', path: 'README.md', others: true },
  }));
  await page.waitForFunction(() => window.navigationTest.complete?.id === 'close-others');
  assert.equal(await page.evaluate(() => window.navigationTest.complete.error), undefined);
  await page.waitForFunction(() => window.navigationTest.view?.editorTabs.length === 1);
  await page.waitForFunction(() => document.querySelectorAll('[data-part="editor-tabs"] [role="tab"]').length === 1);

  await replaceContents('# Edited\n');
  await page.evaluate(() => { window.navigationTest.fail = true; });
  await page.getByRole('button', { name: 'Close file: README.md', exact: true }).click();
  await page.getByRole('alert').getByText('Save failed').waitFor();
  assert.equal(await page.getByRole('tab', { name: 'README.md', exact: true }).count(), 1);
  assert.equal(await page.evaluate(() => window.navigationTest.view.path), 'README.md');
  await page.evaluate(() => { window.navigationTest.fail = false; });
  await page.getByRole('button', { name: 'Close file: README.md', exact: true }).click();
  await page.waitForFunction(() => window.navigationTest.view?.editorTabs.length === 0);
  assert.equal(await page.evaluate(() => window.navigationTest.files['README.md']), '# Edited\n');

  await page.locator('.branch-button').click();
  await page.getByRole('textbox', { name: 'Search branches' }).fill('feature');
  await page.locator('.branch-popover .branch-row-switch').filter({ hasText: 'feature/tabs' }).waitFor();
  assert.equal(await page.locator('.branch-popover .branch-row-switch').count(), 1);
  await page.getByRole('textbox', { name: 'Search branches' }).fill('remote-only');
  await page.locator('.branch-popover .branch-row-switch').filter({ hasText: 'origin/remote-only' }).waitFor();
  assert.equal(await page.locator('.branch-popover .branch-row-switch').count(), 1);
  await page.getByRole('textbox', { name: 'Search branches' }).fill('feature/missing');
  await page.getByText('No matching branches.').waitFor();
  await page.locator('.branch-search-empty button').click();
  assert.equal(await page.locator('#branch-name').inputValue(), 'feature/missing');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();

  await page.getByRole('button', { name: 'Conversations', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search conversations' }).fill('needle');
  await page.getByText('Found needle in history').waitFor();
  assert.equal(await page.locator('.conversation-option-row').count(), 1);
  await page.getByRole('textbox', { name: 'Search conversations' }).fill('thread-1');
  await page.waitForFunction(() => window.navigationTest.searches.includes('thread-1'));
  await page.locator('.conversation-option').getByText('Design', { exact: true }).waitFor();
  assert.equal(await page.locator('.conversation-option-row').count(), 1);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[data-part="conversation-list"]').count(), 0);

  await page.getByRole('button', { name: 'Dismiss error', exact: true }).click();
  await selectFile('a.ts');
  await selectFile('b.ts');
  await editor.waitFor();
  await page.getByRole('button', { name: 'Conversations', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search conversations' }).fill('needle');
  await page.getByText('Found needle in history').waitFor();
  await mkdir('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/navigation-workflow.png' });

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, tabs: true, revealInactiveTab: true, autosave: true, saveFailureRetainsTab: true, quickOpen: true, branchSearch: true, conversationSearch: true, mcpClose: true }));
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

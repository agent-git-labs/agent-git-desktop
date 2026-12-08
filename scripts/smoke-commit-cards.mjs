import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const root = resolve('dist/renderer');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const file = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
  try { response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file)); }
  catch { response.writeHead(404).end(); }
});

let browser;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15000);
  const errors = [], externalRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    externalRequests.push(url.href); return route.abort();
  });
  await page.addInitScript(() => {
    const createdAt = '2026-12-04T10:30:00Z', conversationId = 'commit-thread';
    const makeStep = (id, title, path, actor = 'codex') => ({ id, title, actor, conversationId, source: actor === 'human' ? 'manual' : 'agent', createdAt, beforeTree: `before-${id}`, afterTree: `after-${id}`, baseHead: 'head', outcome: 'completed', files: [{ path, status: 'M', additions: 4, deletions: 2 }] });
    const title = 'Preserve every committed Step while explaining a very long commit title with complete context and individually selectable file changes';
    const summary = ['## Complete commit explanation', '', 'Keep **all implementation details** available when the compact card cannot display them.', '', '```typescript', `const longExample = "${'preserve_source_context_'.repeat(45)}";`, '```', '', ...Array.from({ length: 36 }, (_, index) => `### Review item ${index + 1}\n\nParagraph ${index + 1}: Preserve the original Step, keep its selected files available, and make the complete explanation readable without moving the timeline.\n`), 'Summary end marker: every committed Step remains accessible.'].join('\n');
    const one = { ...makeStep('child-a', 'Human edits retained in the first committed Step', 'src/first.ts', 'human'), commitSha: '1111111111111111111111111111111111111111' };
    const two = { ...makeStep('child-b-one', 'Keep the second commit’s first Step visible after expansion', 'src/second.ts'), commitSha: '2222222222222222222222222222222222222222' };
    const three = { ...makeStep('child-b-two', 'Show only files from the selected committed Step', 'src/third.ts'), commitSha: two.commitSha };
    const empty = { ...makeStep('commit-empty', 'Imported commit without available child Steps', 'src/imported.ts', 'human'), kind: 'commit', commitSha: '0000000000000000000000000000000000000000', childStepIds: ['missing-child'] };
    const first = { ...makeStep('commit-a', title, 'src/first.ts', 'human'), kind: 'commit', commitSha: one.commitSha, childStepIds: ['child-a', 'missing-child'], summary };
    const second = { ...makeStep('commit-b', 'Expand the rightmost commit and reveal both committed Steps without hiding them outside the horizontal viewport', 'src/second.ts', 'human'), kind: 'commit', commitSha: two.commitSha, childStepIds: ['child-b-one', 'child-b-two', 'missing-child'], files: [two.files[0], three.files[0]], summary: '## Two preserved Steps\n\nChoose either Step to inspect **its own files**.' };
    const repository = { path: '/commit-card/worktree', repositoryPath: '/commit-card/repository', localConversationId: 'commit-local', conversationId, name: 'Commit card fixture', branch: 'feature/commit-cards', harness: 'codex', head: second.commitSha, ahead: 0, behind: 0, files: [], filePaths: ['src/imported.ts', 'src/first.ts', 'src/second.ts', 'src/third.ts'], branches: [], commits: [], steps: [empty, one, first, two, three, second] };
    const thread = { id: conversationId, localId: 'commit-local', threadId: conversationId, title: 'Review committed Steps', preview: '', cwd: repository.path, repositoryPath: repository.repositoryPath, branch: repository.branch, harness: 'codex', source: 'appServer', createdAt, updatedAt: createdAt };
    const listeners = new Set(), calls = [];
    const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
    const history = () => ({ thread: structuredClone(thread), messages: [], notifications: [] });
    window.commitCardTest = { repository, title, summary, calls, emit, view: null };
    window.desktop = {
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }), getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      getTheme: async () => ({ mode: 'light', customCss: '' }), getCaffeine: async () => false,
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [], github: { installed: false, authenticated: false }, recentPaths: [] }),
      openRepository: async () => structuredClone(repository), refresh: async () => structuredClone(repository),
      agentModels: async () => [], agentState: async () => ({ phase: 'idle', canSteer: false, queue: [] }),
      sidecar: { read: async () => ({}) },
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      listConversations: async () => [structuredClone(thread)], currentConversation: async () => history(), conversationScope: async () => conversationId,
      reportView: async view => { window.commitCardTest.view = structuredClone(view); },
      diff: async (ids, path) => { calls.push({ method: 'diff', ids, path }); return { path, before: '', after: '', binary: true, additions: 4, deletions: 2 }; },
      readFilePreview: async () => ({ kind: 'text', content: 'Current fixture content' }),
      renameStep: async (id, title) => { calls.push({ method: 'rename', id, title }); repository.steps.find(step => step.id === id).title = title; return structuredClone(repository); },
      ai: { explanations: async () => [], generate: async () => { throw new Error('The fixture must not start an AI request.'); } },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-part="welcome-open"]').click();
  const card = id => page.locator(`[data-part="step-card"][data-step-id="${id}"]`);
  const first = card('commit-a'), second = card('commit-b'), empty = card('commit-empty');
  const timeline = page.locator('.step-timeline');
  const details = page.locator('[data-part="step-details"]');
  const expand = element => element.getByRole('button', { name: 'Expand committed Steps', exact: true });
  const collapse = element => element.getByRole('button', { name: 'Collapse committed Steps', exact: true });
  const files = () => page.locator('[data-part="file-list"] button').evaluateAll(nodes => nodes.map(node => node.title));
  const title = await page.evaluate(() => window.commitCardTest.title);
  await first.waitFor(); await second.waitFor();
  assert.equal(await page.locator('[data-part="step-card"]').count(), 3);
  assert.equal(await expand(first).innerText(), '1', 'The count excludes child IDs that are not available.');
  assert.equal(await expand(second).innerText(), '2');
  assert.equal(await expand(empty).count(), 0, 'An imported commit with no available children has no expand control.');
  assert.equal(await expand(first).getAttribute('aria-expanded'), 'false');
  const titleLayout = await first.locator('.step-title-button').evaluate(node => {
    const style = getComputedStyle(node); return { whiteSpace: style.whiteSpace, lines: Number(style.webkitLineClamp), height: node.getBoundingClientRect().height, lineHeight: parseFloat(style.lineHeight) };
  });
  assert.notEqual(titleLayout.whiteSpace, 'nowrap', 'Long titles wrap in the compact card.');
  assert.equal(titleLayout.lines, 2);
  assert.ok(titleLayout.height >= titleLayout.lineHeight * 2 - 1, 'The long title occupies both available lines.');

  const aiButton = first.getByRole('button', { name: 'Summarize commit with AI', exact: true });
  const tooltip = page.getByRole('tooltip');
  await aiButton.hover(); await tooltip.waitFor();
  assert.match(await tooltip.innerText(), /generate and save this card’s title and explanation from the commit diff/);
  assert.match(await tooltip.innerText(), /Commit details/);
  assert.equal(await aiButton.getAttribute('aria-describedby'), await tooltip.getAttribute('id'));
  await tooltip.hover(); await tooltip.waitFor();
  assert.ok(await tooltip.evaluate(node => { const r = node.getBoundingClientRect(); return r.top >= 0 && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; }));
  await page.keyboard.press('Escape'); await tooltip.waitFor({ state: 'hidden' });
  await aiButton.focus(); await tooltip.waitFor();
  await page.keyboard.press('Tab'); await tooltip.waitFor({ state: 'hidden' });

  await first.locator('.step-title-button').click(); await details.waitFor();
  assert.equal(await details.getByText(title, { exact: true }).count(), 1, 'The details contain the complete untruncated title.');
  await details.locator('strong').filter({ hasText: 'all implementation details' }).waitFor();
  assert.equal(await page.evaluate(() => window.commitCardTest.calls.filter(call => call.method === 'rename').length), 0, 'Opening the title must not enter rename mode.');
  const detailTitle = details.getByText(title, { exact: true });
  assert.ok(await detailTitle.evaluate(node => {
    const style = getComputedStyle(node); return !['hidden', 'clip'].includes(style.overflow) && style.whiteSpace !== 'nowrap' && !['1', '2'].includes(style.webkitLineClamp);
  }), 'The details title is not clamped or clipped.');
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).first().click(); await details.waitFor({ state: 'hidden' });

  await expand(first).click(); await card('child-a').waitFor();
  const stepAiButton = card('child-a').getByRole('button', { name: 'Summarize Step', exact: true });
  await stepAiButton.hover(); await tooltip.waitFor();
  assert.match(await tooltip.innerText(), /from the Step diff/);
  await page.keyboard.press('Escape'); await tooltip.waitFor({ state: 'hidden' });
  assert.equal(await collapse(first).getAttribute('aria-expanded'), 'true');
  await collapse(first).focus(); await page.keyboard.press('Enter'); await card('child-a').waitFor({ state: 'hidden' });
  assert.equal(await expand(first).getAttribute('aria-expanded'), 'false');
  await second.scrollIntoViewIfNeeded();
  await expand(second).focus(); await page.keyboard.press('Space'); await card('child-b-one').waitFor();
  assert.equal(await collapse(second).getAttribute('aria-expanded'), 'true');
  await page.waitForFunction(() => {
    const child = document.querySelector('[data-step-id="child-b-one"]'), timeline = document.querySelector('.step-timeline');
    if (!child || !timeline) return false;
    const c = child.getBoundingClientRect(), t = timeline.getBoundingClientRect();
    return c.left >= t.left - 1 && c.right <= t.right + 1 && c.top >= t.top - 1 && c.bottom <= t.bottom + 1;
  });
  await card('child-b-one').locator('.step-card-meta').click();
  await page.waitForFunction(() => document.querySelector('[data-part="file-list"] button')?.title === 'src/second.ts');
  assert.deepEqual(await files(), ['src/second.ts']);
  await card('child-b-two').locator('.step-card-meta').click();
  await page.waitForFunction(() => document.querySelector('[data-part="file-list"] button')?.title === 'src/third.ts');
  assert.deepEqual(await files(), ['src/third.ts']);
  await collapse(second).click(); await card('child-b-one').waitFor({ state: 'hidden' }); await card('child-b-two').waitFor({ state: 'hidden' });

  await expand(first).click(); await card('child-a').waitFor();
  await card('child-a').locator('.step-title-button').click(); await details.waitFor();
  await page.getByRole('dialog').getByRole('button', { name: 'Rename Step', exact: true }).click();
  const rename = card('child-a').getByRole('textbox', { name: 'Rename Step', exact: true });
  await rename.fill('Human title edited through the dedicated rename button'); await rename.press('Enter');
  await card('child-a').getByText('Human title edited through the dedicated rename button', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.commitCardTest.calls.find(call => call.method === 'rename')), { method: 'rename', id: 'child-a', title: 'Human title edited through the dedicated rename button' });
  await mkdir('artifacts', { recursive: true }); await page.screenshot({ path: 'artifacts/commit-cards.png' });

  await first.getByRole('button', { name: 'Explanation', exact: true }).click(); await details.waitFor();
  await details.getByText(title, { exact: true }).waitFor();
  const timelineBefore = await timeline.evaluate(node => node.scrollLeft);
  const longCode = details.locator('pre').first();
  assert.ok(await longCode.evaluate(node => node.scrollWidth > node.clientWidth), 'Long code supplies a horizontal scrolling regression case.');
  await longCode.scrollIntoViewIfNeeded();
  const wheelAllowed = await longCode.evaluate(node => {
    const event = new WheelEvent('wheel', { deltaX: 140, deltaY: 0, bubbles: true, cancelable: true });
    return node.dispatchEvent(event);
  });
  assert.equal(wheelAllowed, true, 'The timeline must not intercept wheel events from the details dialog.');
  assert.equal(await timeline.evaluate(node => node.scrollLeft), timelineBefore);
  const codeBounds = await longCode.boundingBox();
  await page.mouse.move(codeBounds.x + Math.min(80, codeBounds.width / 2), codeBounds.y + 12); await page.mouse.wheel(180, 0);
  await page.waitForFunction(() => document.querySelector('[data-part="step-details"] pre')?.scrollLeft > 0);
  assert.equal(await timeline.evaluate(node => node.scrollLeft), timelineBefore, 'Horizontal scrolling belongs to the code block.');
  await longCode.evaluate(node => { node.scrollLeft = 0; });
  const scrollDetailsToEnd = async () => {
    await details.evaluate(node => {
      const candidates = [node, ...node.querySelectorAll('*')];
      for (let parent = node.parentElement; parent && parent !== document.body; parent = parent.parentElement) candidates.push(parent);
      for (const item of candidates) if (/(auto|scroll)/.test(getComputedStyle(item).overflowY) && item.scrollHeight > item.clientHeight + 1) item.scrollTop = item.scrollHeight;
    });
    const end = details.getByText('Summary end marker: every committed Step remains accessible.', { exact: true });
    await end.scrollIntoViewIfNeeded();
    assert.ok(await end.evaluate(node => {
      const bounds = node.getBoundingClientRect();
      if (bounds.top < 0 || bounds.bottom > window.innerHeight) return false;
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (!/(auto|scroll|hidden)/.test(getComputedStyle(parent).overflowY)) continue;
        const viewport = parent.getBoundingClientRect(); if (bounds.top < viewport.top - 2 || bounds.bottom > viewport.bottom + 2) return false;
        if (parent instanceof HTMLDialogElement) break;
      }
      return true;
    }), 'The final paragraph must be reachable without clipping.');
  };
  await page.screenshot({ path: 'artifacts/commit-details.png' }); await scrollDetailsToEnd();
  await page.keyboard.press('Escape'); await details.waitFor({ state: 'hidden' });

  await page.setViewportSize({ width: 980, height: 650 });
  await collapse(first).click(); await card('child-a').waitFor({ state: 'hidden' });
  await expand(second).click(); await card('child-b-one').waitFor();
  await page.waitForFunction(() => {
    const c = document.querySelector('[data-step-id="child-b-one"]').getBoundingClientRect(), t = document.querySelector('.step-timeline').getBoundingClientRect();
    return c.left >= t.left - 1 && c.right <= t.right + 1 && c.bottom <= t.bottom + 1;
  });
  await collapse(second).focus(); await page.keyboard.press('Space'); await card('child-b-one').waitFor({ state: 'hidden' });
  await first.locator('.step-title-button').focus(); await page.keyboard.press('Enter'); await details.waitFor();
  await scrollDetailsToEnd();
  assert.ok(await details.evaluate(node => {
    const dialog = node.closest('dialog') ?? node, bounds = dialog.getBoundingClientRect();
    return bounds.width <= window.innerWidth && bounds.height <= window.innerHeight;
  }), 'The details fit a smaller window.');
  await page.keyboard.press('Escape'); await details.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []); assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({ ok: true, mockedOnly: true, completeTitle: true, markdownDetails: true, validChildCounts: true, pointerAndKeyboardExpansion: true, rightmostChildVisible: true, childFileSelection: true, dedicatedRename: true, noEmptyExpansion: true, summaryScroll: true, isolatedHorizontalWheel: true, smallerWindow: true }));
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

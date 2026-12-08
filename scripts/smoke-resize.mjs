import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

// Exercise the real React control against the production stylesheet and shared browser storage.
const rendererRoot = resolve('dist/renderer');
const rendererHtml = await readFile(resolve(rendererRoot, 'index.html'), 'utf8');
const stylesheet = rendererHtml.match(/href="([^\"]+\.css)"/)?.[1];
assert.ok(stylesheet, 'Build the renderer before checking its resize controls.');
const css = await readFile(resolve(rendererRoot, stylesheet), 'utf8');
const bundle = await build({
  stdin: { contents: `
    import { createRoot } from 'react-dom/client';
    import { I18nProvider } from './src/renderer/i18n';
    import { ResizeHandle } from './src/renderer/ResizeHandle';
    createRoot(document.getElementById('root')).render(<I18nProvider>
      <div className="app-shell"><div className="workspace">
        <aside className="sidebar" data-part="sidebar">Project files</aside>
        <ResizeHandle side="sidebar" />
        <main style={{flex: 1, minWidth: 0}}>Editor</main>
        <ResizeHandle side="chat" />
        <aside className="chat-pane" data-part="chat">Conversation</aside>
      </div></div>
    </I18nProvider>);
  `, loader: 'tsx', resolveDir: process.cwd() },
  bundle: true, write: false, jsx: 'automatic', format: 'iife', platform: 'browser',
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
});
const routes = new Map([
  ['/', { type: 'text/html', body: '<!doctype html><html><head><link rel="stylesheet" href="/app.css"><style id="custom-user-css"></style></head><body><div id="root"></div><script src="/app.js"></script></body></html>' }],
  ['/app.css', { type: 'text/css', body: css }],
  ['/app.js', { type: 'text/javascript', body: bundle.outputFiles[0].contents }],
]);
const server = createServer((request, response) => {
  const route = routes.get(new URL(request.url, 'http://localhost').pathname);
  if (!route) { response.writeHead(404).end(); return; }
  response.writeHead(200, { 'Content-Type': route.type }).end(route.body);
});
let browser;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const first = await context.newPage(), second = await context.newPage(), errors = [];
  const url = `http://127.0.0.1:${server.address().port}`;
  for (const page of [first, second]) {
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.locator('.resize-chat').waitFor();
  }
  const width = (page, side) => page.locator(`[data-part="${side}"]`).evaluate(node => node.getBoundingClientRect().width);
  const expectWidth = (page, side, expected) => page.waitForFunction(({ side, expected }) => Math.abs(document.querySelector(`[data-part="${side}"]`).getBoundingClientRect().width - expected) < 1, { side, expected });
  const drag = async (page, side, delta) => {
    const bounds = await page.locator(`.resize-${side}`).boundingBox();
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x + delta, y, { steps: 8 }); await page.mouse.up();
    await page.waitForFunction(() => !document.body.classList.contains('resizing'));
  };
  assert.equal(await width(first, 'chat'), 340);
  assert.equal(await width(first, 'sidebar'), 238);
  await drag(first, 'chat', -96);
  await expectWidth(first, 'chat', 436); await expectWidth(second, 'chat', 436);
  await first.locator('.resize-chat').focus(); await first.keyboard.press('ArrowRight');
  await expectWidth(first, 'chat', 420); await expectWidth(second, 'chat', 420);
  await drag(second, 'sidebar', 48);
  await expectWidth(second, 'sidebar', 286); await expectWidth(first, 'sidebar', 286);
  await second.locator('.resize-sidebar').focus(); await second.keyboard.press('ArrowLeft');
  await expectWidth(second, 'sidebar', 270); await expectWidth(first, 'sidebar', 270);
  await second.reload();
  await expectWidth(second, 'chat', 420); await expectWidth(second, 'sidebar', 270);
  await second.evaluate(() => { document.getElementById('custom-user-css').textContent = ':root { --chat-width: 388px; }'; });
  await expectWidth(second, 'chat', 388);
  await drag(second, 'chat', -40);
  await expectWidth(second, 'chat', 388);
  assert.equal(await second.evaluate(() => localStorage.getItem('agent-git-chat')), '428');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, productionStylesheet: true, pointerResize: true, keyboardResize: true, sharedWindowLayout: true, persistedWidths: true, customCssPriority: true, rendererErrors: 0 }));
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const rendererRoot = resolve('dist/renderer');
const assets = await readdir(resolve(rendererRoot, 'assets'));
const rendererHtml = await readFile(resolve(rendererRoot, 'index.html'), 'utf8');
const stylesheet = rendererHtml.match(/href="([^\"]+\.css)"/)?.[1];
assert.ok(stylesheet, 'Build the renderer before checking editor diagnostics.');
const fixtureRoot = resolve('artifacts/editor-diagnostics');
const bundle = await build({
  stdin: { contents: `
    import { createRoot } from 'react-dom/client';
    import { I18nProvider } from './src/renderer/i18n';
    import { CodeEditor } from './src/renderer/CodeEditor';
    import * as monaco from './src/renderer/monaco';
    import { getTypeScriptWorker } from 'monaco-editor/esm/vs/language/typescript/monaco.contribution.js';
    const root = createRoot(document.getElementById('root'));
    window.diagnosticsTest = {
      monaco, getTypeScriptWorker, prompts: [],
      render(path, content, mode = 'edit') {
        root.render(<I18nProvider><CodeEditor path={path} content={content} mode={mode}
          diff={{ path, before: content, after: content, binary: false, additions: 0, deletions: 0 }}
          readOnly={false} onChange={() => {}} themeKey="light"
          onQuickFix={prompt => window.diagnosticsTest.prompts.push(prompt)} />
        </I18nProvider>);
      },
      markers() { return monaco.editor.getModelMarkers({}); },
    };
  `, loader: 'tsx', resolveDir: process.cwd() },
  bundle: true, write: false, outdir: fixtureRoot, entryNames: 'fixture',
  jsx: 'automatic', format: 'iife', platform: 'browser', loader: { '.ttf': 'file' },
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
  plugins: [{
    name: 'production-monaco-workers',
    setup(build) {
      build.onResolve({ filter: /\?worker$/ }, args => ({ path: args.path, namespace: 'monaco-worker' }));
      build.onLoad({ filter: /.*/, namespace: 'monaco-worker' }, args => {
        const name = args.path.split('/').pop().replace('?worker', '');
        const asset = assets.find(file => file.startsWith(`${name}-`) && file.endsWith('.js'));
        assert.ok(asset, `Missing production worker: ${name}`);
        return { contents: `export default class extends Worker { constructor() { super(${JSON.stringify(`/assets/${asset}`)}); } }` };
      });
    },
  }],
});
const routes = new Map(bundle.outputFiles.map(file => [file.path.slice(fixtureRoot.length).split(sep).join('/'), file.contents]));
routes.set('/', `<!doctype html><html><head><link rel="stylesheet" href="/app.css"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`);
routes.set('/app.css', await readFile(resolve(rendererRoot, stylesheet)));
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  let body = routes.get(pathname);
  if (body === undefined && pathname.startsWith('/assets/')) {
    const path = resolve(rendererRoot, `.${pathname}`);
    if (path.startsWith(rendererRoot + sep)) body = await readFile(path).catch(() => undefined);
  }
  if (body === undefined) { response.writeHead(404).end(); return; }
  response.writeHead(200, { 'Content-Type': pathname === '/' ? 'text/html' : mime[extname(pathname)] ?? 'application/octet-stream' }).end(body);
});
let browser;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 }, locale: 'en-US' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => !!window.diagnosticsTest);
  const render = (path, content, mode = 'edit') => page.evaluate(({ path, content, mode }) => window.diagnosticsTest.render(path, content, mode), { path, content, mode });
  const waitForSyntaxError = () => page.waitForFunction(() => window.diagnosticsTest.markers().some(marker => String(marker.code) === '1109'));
  const waitForClean = () => page.waitForFunction(() => window.diagnosticsTest.markers().length === 0);
  const path = 'src/shared/i18n/locales/de/ui.ts';
  const content = await readFile(path, 'utf8');

  // A real syntax error synchronizes the worker before checking that import errors are absent.
  await render(path, content + '\nconst broken = ;');
  await waitForSyntaxError();
  const isolatedDiagnostics = await page.evaluate(async () => {
    const { monaco, getTypeScriptWorker } = window.diagnosticsTest;
    const model = monaco.editor.getModels()[0];
    const worker = await (await getTypeScriptWorker())(model.uri);
    return (await worker.getSemanticDiagnostics(model.uri.toString())).map(diagnostic => diagnostic.code);
  });
  assert.ok(isolatedDiagnostics.includes(2792), 'The isolated worker must reproduce the reported missing-module diagnostic.');
  assert.equal(await page.evaluate(() => window.diagnosticsTest.markers().some(marker => ['2792', '2307'].includes(String(marker.code)))), false);
  await render(path, content);
  await waitForClean();

  for (const extension of ['ts', 'tsx', 'js', 'jsx']) {
    await render(`src/example.${extension}`, 'export const broken = ;');
    await waitForSyntaxError();
    if (extension === 'ts') {
      await page.evaluate(() => {
        const { monaco } = window.diagnosticsTest;
        const editor = monaco.editor.getEditors()[0];
        const marker = window.diagnosticsTest.markers().find(marker => String(marker.code) === '1109');
        editor.setPosition({ lineNumber: marker.startLineNumber, column: marker.startColumn });
        editor.focus();
        void editor.getAction('editor.action.quickFix').run();
      });
      await page.getByText('Fix in conversation', { exact: true }).waitFor();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => window.diagnosticsTest.prompts.length === 1);
      assert.match(await page.evaluate(() => window.diagnosticsTest.prompts[0]), /\[1109\] Expression expected/);
    }
    const valid = extension.endsWith('x') ? 'export const view = <div>Hello</div>;' : 'export const value = 1;';
    await render(`src/example.${extension}`, valid);
    await waitForClean();
  }

  await render(path, content + '\nconst broken = ;', 'diff');
  await page.waitForFunction(() => {
    const { monaco, markers } = window.diagnosticsTest;
    return monaco.editor.getModels().length === 2 && markers().filter(marker => String(marker.code) === '1109').length === 2;
  });
  await render(path, content, 'diff');
  await waitForClean();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, isolatedImportReproduced: true, falseImportMarkersRemoved: true, syntaxDiagnostics: true, quickFix: true, tsxAndJsx: true, diffSnapshots: true }));
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

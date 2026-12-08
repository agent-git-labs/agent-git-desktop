import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const root = resolve('dist/renderer');
const mimeTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const file = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
  try { response.writeHead(200, { 'Content-Type': mimeTypes[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file)); }
  catch { response.writeHead(404).end(); }
});

const explanation = [
  '## Step selection',
  '',
  'The **selected Step** now opens its file. `StepCard` keeps the click target visible.',
  '',
  '- Preserve the selected snapshot.',
  '- Open the changed file.',
  '',
  '1. Read the Step.',
  '2. Show its diff.',
  '',
  '- [x] Keep the current Step.',
  '- [ ] Review the next change.',
  '',
  '> The snapshot remains available after switching files.',
  '',
  '[App.tsx](/Users/example/agent-git/src/renderer/App.tsx:42)',
  '',
  '[Worktree source](/Users/example/.agent-git/conversation-1/worktree/src/renderer/StepCard.tsx#L8C5)',
  '',
  '[Relative source](src/renderer/MarkdownMessage.tsx)',
  '',
  '[Generated preview](/Users/example/.agent-git/conversation-1/worktree/artifacts/commit-signing-unavailable.png)',
  '',
  '[Relative preview](artifacts/commit-signing-unavailable.png)',
  '',
  '[Missing preview](artifacts/missing.png)',
  '',
  '[Reference](https://example.com/markdown?view=chat#links)',
  '',
  '```tsx',
  'function StepCard() {',
  '  return <button aria-label="Select Step">Review</button>;',
  '}',
  '```',
  '',
  '| File | Behavior |',
  '| --- | --- |',
  '| App.tsx | Opens the current worktree |',
  '| StepCard | Preserves the selection |',
].join('\n');
const hostile = [
  '## Safety fixture',
  '',
  '<script>window.markdownExecuted = true</script>',
  '<img src="https://untrusted.example/raw.png" onerror="window.markdownExecuted = true">',
  '<iframe src="https://untrusted.example/frame"></iframe>',
  '<a href="javascript:window.markdownExecuted=true">Raw unsafe anchor</a>',
  '',
  '[Unsafe script](javascript:window.markdownExecuted=true)',
  '[Unsafe data](data:text/html,unsafe)',
  '[Outside file](/etc/passwd)',
  '[Escaped path](../../outside.txt)',
  '',
  '![Remote diagram](https://untrusted.example/diagram.png)',
].join('\n');
const wide = [
  '## Width fixture',
  '',
  '```text',
  `long_code_${'0123456789'.repeat(180)}`,
  '```',
  '',
  `| ${Array.from({ length: 12 }, (_, i) => `Column ${i + 1}`).join(' | ')} |`,
  `| ${Array(12).fill('---').join(' | ')} |`,
  `| ${Array.from({ length: 12 }, (_, i) => `value_${i}_${'abcdefghij'.repeat(12)}`).join(' | ')} |`,
].join('\n');
const pendingText = '**Queued review**\n\n- Inspect `StepCard`.\n- Keep the current selection.';
const previewPath = 'artifacts/commit-signing-unavailable.png';
const previewDataUrl = `data:image/png;base64,${(await readFile('build/agent-git.iconset/icon_16x16.png')).toString('base64')}`;

let browser;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = await chromium.launch({ ...(process.env.AGENT_GIT_CHROMIUM ? { executablePath: process.env.AGENT_GIT_CHROMIUM } : { channel: 'chrome' }), headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  page.setDefaultTimeout(15000);
  const errors = [], externalRequests = [], navigations = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations.push(frame.url()); });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    externalRequests.push(url.href); return route.abort();
  });
  await page.addInitScript(({ explanation, hostile, wide, previewPath, previewDataUrl }) => {
    const now = '2026-12-04T12:00:00Z';
    const fixtureSource = name => Array.from({ length: 70 }, (_, i) => `// ${name} source line ${i + 1}`).join('\n') + '\n';
    const files = { 'src/renderer/App.tsx': fixtureSource('App'), 'src/renderer/StepCard.tsx': fixtureSource('StepCard'), 'src/renderer/MarkdownMessage.tsx': fixtureSource('MarkdownMessage') };
    const repository = { path: '/Users/example/.agent-git/conversation-1/worktree', repositoryPath: '/Users/example/agent-git', localConversationId: 'draft:markdown', conversationId: 'markdown-thread', name: 'Markdown test', branch: 'agent-git/conversation-1', logicalBranch: 'main', harness: 'codex', head: 'abc123', ahead: 0, behind: 0, files: [], filePaths: Object.keys(files), branches: [{ name: 'main', current: true, remote: false }], commits: [], steps: [] };
    const thread = { id: 'markdown-thread', localId: 'draft:markdown', threadId: 'markdown-thread', title: 'Markdown rendering review', preview: 'Explain StepCard.', cwd: repository.path, repositoryPath: repository.repositoryPath, branch: 'main', harness: 'codex', createdAt: now, updatedAt: now, source: 'appServer' };
    const messages = [
      { id: 'explanation', role: 'assistant', text: explanation, createdAt: now },
      { id: 'hostile', role: 'assistant', text: hostile, createdAt: now },
      { id: 'wide', role: 'assistant', text: wide, createdAt: now },
    ];
    const listeners = new Set(), calls = [];
    let state = { phase: 'idle', canSteer: false, queue: [] }, ordinal = 0;
    const emit = event => { for (const listener of listeners) listener(structuredClone(event)); };
    const update = changes => { state = { ...state, ...changes }; emit({ type: 'state', state }); };
    const record = (method, input) => calls.push({ method, input: structuredClone(input) });
    window.markdownTest = { calls, emit, update, files, repository, view: null };
    window.desktop = {
      sidecar: { read: async () => ({ codex: { smart: {}, quick: {} }, claude: { smart: {}, quick: {} } }) },
      getLanguage: async () => ({ preference: 'en', resolved: 'en' }),
      getInputSettings: async () => ({ sendShortcut: 'mod-enter' }),
      info: async () => ({ version: 'test', platform: 'darwin', harnesses: [{ id: 'codex', installed: true, authenticated: true }], github: { installed: false, authenticated: false }, recentPaths: [] }),
      getTheme: async () => ({ mode: 'light', customCss: '' }),
      getCaffeine: async () => false,
      onAgentEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      openRepository: async () => structuredClone(repository),
      refresh: async () => structuredClone(repository),
      agentState: async () => structuredClone(state),
      agentModels: async () => [{ id: 'test-model', model: 'test-model', displayName: 'Test model', description: '', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Test' }] }],
      getAgentSelection: async () => ({ model: 'test-model', effort: 'medium' }),
      listConversations: async () => [structuredClone(thread)],
      currentConversation: async () => ({ thread: structuredClone(thread), messages: structuredClone(messages), notifications: [] }),
      conversationScope: async () => thread.id,
      readFilePreview: async path => {
        record('preview', path);
        if (path === previewPath) return { kind: 'image', dataUrl: previewDataUrl };
        if (!Object.hasOwn(files, path)) throw new Error(`File not found: ${path}`);
        return { kind: 'text', content: files[path] };
      },
      saveLiveFile: async (path, content, expectedContent, workspacePath) => {
        record('save', { path, content, expectedContent, workspacePath });
        if (workspacePath !== repository.path || files[path] !== expectedContent) throw new Error('The editor must save the current worktree version.');
        files[path] = content; return structuredClone(repository);
      },
      diff: async (_ids, path) => { record('diff', path); if (!Object.hasOwn(files, path)) throw new Error(`Unexpected path: ${path}`); return { path, before: '', after: files[path], binary: false, additions: 1, deletions: 0 }; },
      reportView: async view => { window.markdownTest.view = structuredClone(view); },
      openExternal: async url => { record('external', url); },
      startAgent: async request => {
        record('start', request); const message = { id: `user-${++ordinal}`, role: 'user', text: request.prompt, createdAt: now };
        messages.push(message); emit({ type: 'message', message }); update({ phase: 'running', canSteer: true });
      },
      queueAgent: async request => { record('queue', request); update({ queue: [...state.queue, { id: `queue-${++ordinal}`, request, createdAt: now }] }); },
      holdQueuedAgent: async (id, editing) => {
        const entry = state.queue.find(item => item.id === id);
        if (!entry) throw new Error('Queued message is no longer available');
        update({ queue: state.queue.map(item => item.id === id ? { ...item, editing } : item) });
        return structuredClone({ ...entry, editing });
      },
      saveQueuedAgentEdit: async (id, content) => {
        record('save-edit', { id, content });
        update({ queue: state.queue.map(item => item.id === id ? { ...item, request: { ...item.request, ...content }, editing: false } : item) });
      },
      steerAgent: async (prompt, queuedId) => { record('steer', { prompt, queuedId }); update({ queue: state.queue.filter(item => item.id !== queuedId) }); },
      removeQueuedAgent: async id => update({ queue: state.queue.filter(item => item.id !== id) }),
      cancelAgent: async () => update({ phase: 'idle', canSteer: false }),
    };
  }, { explanation, hostile, wide, previewPath, previewDataUrl });

  await page.goto(`http://127.0.0.1:${server.address().port}`);
  assert.deepEqual(errors, [], 'The mocked application must initialize without page errors.');
  await page.locator('[data-part="welcome-open"]').click();
  const explanationMessage = page.locator('[data-part="message"]').filter({ has: page.getByRole('heading', { name: 'Step selection', exact: true }) });
  const markdown = explanationMessage.locator('.markdown-message');
  await markdown.waitFor();
  assert.equal(await markdown.locator('strong').getByText('selected Step', { exact: true }).count(), 1);
  assert.equal(await markdown.locator('p > code').getByText('StepCard', { exact: true }).count(), 1);
  assert.equal(await markdown.locator('ul > li').count(), 4);
  assert.equal(await markdown.locator('ol > li').count(), 2);
  assert.equal(await markdown.locator('blockquote').count(), 1);
  assert.equal(await markdown.locator('pre code').textContent(), 'function StepCard() {\n  return <button aria-label="Select Step">Review</button>;\n}\n');
  assert.equal(await markdown.locator('table tbody tr').count(), 2);
  const tasks = markdown.locator('input[type="checkbox"]');
  assert.equal(await tasks.count(), 2);
  assert.equal(await tasks.nth(0).isChecked(), true);
  assert.equal(await tasks.nth(1).isChecked(), false);
  assert.equal(await tasks.nth(0).isDisabled(), true);

  const firstUrl = page.url();
  const assertOpenedFile = async (label, path) => {
    await markdown.getByRole('link', { name: label, exact: true }).click();
    await page.waitForFunction(path => window.markdownTest.view?.path === path && window.markdownTest.view?.workspacePath === '/Users/example/.agent-git/conversation-1/worktree', path);
    await page.waitForFunction(path => window.markdownTest.calls.some(call => ['preview', 'diff'].includes(call.method) && call.input === path), path);
  };
  await assertOpenedFile('App.tsx', 'src/renderer/App.tsx');
  await page.waitForFunction(() => document.activeElement?.closest('.monaco-host')?.dataset.file === 'src/renderer/App.tsx');
  await page.keyboard.insertText('saved-at-line-42 ');
  await page.waitForFunction(() => window.markdownTest.view?.dirty);
  assert.equal(await page.evaluate(() => window.markdownTest.calls.filter(call => call.method === 'save').length), 0);
  await assertOpenedFile('Worktree source', 'src/renderer/StepCard.tsx');
  const firstSave = await page.evaluate(() => window.markdownTest.calls.find(call => call.method === 'save').input);
  assert.equal(firstSave.path, 'src/renderer/App.tsx');
  assert.equal(firstSave.content.split('\n')[41], 'saved-at-line-42 // App source line 42');
  assert.equal(firstSave.expectedContent.split('\n')[41], '// App source line 42');
  await page.waitForFunction(() => document.activeElement?.closest('.monaco-host')?.dataset.file === 'src/renderer/StepCard.tsx');
  await page.keyboard.insertText('saved-at-column-5 ');
  await page.waitForFunction(() => window.markdownTest.view?.dirty);
  await assertOpenedFile('Relative source', 'src/renderer/MarkdownMessage.tsx');
  const secondSave = await page.evaluate(() => window.markdownTest.calls.filter(call => call.method === 'save')[1].input);
  assert.equal(secondSave.path, 'src/renderer/StepCard.tsx');
  assert.equal(secondSave.content.split('\n')[7], '// Ssaved-at-column-5 tepCard source line 8');
  await markdown.getByRole('link', { name: 'Reference', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.markdownTest.calls.filter(call => call.method === 'external').map(call => call.input)), ['https://example.com/markdown?view=chat#links']);
  assert.equal(page.url(), firstUrl);

  assert.equal(await page.evaluate(path => window.markdownTest.repository.filePaths.includes(path), previewPath), false, 'Generated images must open even when absent from the repository snapshot.');
  await page.getByRole('textbox', { name: 'File contents', exact: true }).focus();
  await page.keyboard.insertText('saved-before-preview ');
  await page.waitForFunction(() => window.markdownTest.view?.dirty);
  await assertOpenedFile('Generated preview', previewPath);
  const waitForPreview = () => page.waitForFunction(path => {
    const image = document.querySelector('[data-part="image-preview"] img');
    return image?.alt === path && image.complete && image.naturalWidth === 16;
  }, previewPath);
  await waitForPreview();
  const previewSave = await page.evaluate(() => window.markdownTest.calls.filter(call => call.method === 'save').at(-1).input);
  assert.equal(previewSave.path, 'src/renderer/MarkdownMessage.tsx');
  assert.ok(previewSave.content.includes('saved-before-preview '));
  assert.equal(await page.locator('.monaco-host').count(), 0);
  assert.equal(await page.locator('.error-banner').count(), 0);
  await mkdir('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/markdown-generated-preview.png' });
  await assertOpenedFile('Relative source', 'src/renderer/MarkdownMessage.tsx');
  await markdown.getByRole('link', { name: 'Relative preview', exact: true }).focus();
  await page.keyboard.press('Enter');
  await waitForPreview();
  await assertOpenedFile('Missing preview', 'artifacts/missing.png');
  await page.locator('[data-part="editor"] .editor-empty').getByText('File not found: artifacts/missing.png', { exact: true }).waitFor();
  await assertOpenedFile('Generated preview', previewPath);
  await waitForPreview();

  const hostileMessage = page.locator('[data-part="message"]').filter({ has: page.getByRole('heading', { name: 'Safety fixture', exact: true }) });
  assert.equal(await hostileMessage.locator('script, iframe, img, [onerror], [onclick]').count(), 0);
  assert.equal(await hostileMessage.locator('a[href^="javascript:"], a[href^="data:"]').count(), 0);
  const previewsBeforeUnsafeLinks = await page.evaluate(() => window.markdownTest.calls.filter(call => ['preview', 'diff'].includes(call.method)).length);
  for (const text of ['Unsafe script', 'Unsafe data', 'Outside file', 'Escaped path']) {
    const link = hostileMessage.getByRole('link', { name: text, exact: true });
    if (await link.count()) await link.click();
  }
  assert.equal(await page.evaluate(() => window.markdownExecuted), undefined);
  assert.equal(page.url(), firstUrl);
  assert.deepEqual(await page.evaluate(() => window.markdownTest.calls.filter(call => call.method === 'external').map(call => call.input)), ['https://example.com/markdown?view=chat#links']);
  assert.equal(await page.evaluate(() => window.markdownTest.calls.filter(call => ['preview', 'diff'].includes(call.method)).length), previewsBeforeUnsafeLinks, 'Unsafe links must not reach the file reader.');

  const wideMessage = page.locator('[data-part="message"]').filter({ has: page.getByRole('heading', { name: 'Width fixture', exact: true }) });
  const before = await page.locator('[data-part="chat"]').boundingBox();
  const geometry = await wideMessage.evaluate(element => {
    const chat = element.closest('[data-part="chat"]');
    const code = element.querySelector('pre');
    const table = element.querySelector('table');
    const bounds = chat.getBoundingClientRect();
    let tableViewport = table;
    while (tableViewport !== element && !['auto', 'scroll'].includes(getComputedStyle(tableViewport).overflowX)) tableViewport = tableViewport.parentElement;
    return {
      chatWidth: bounds.width, messageWidth: element.getBoundingClientRect().width,
      codeWidth: code.getBoundingClientRect().width, codeScrollWidth: code.scrollWidth, codeClientWidth: code.clientWidth,
      tableViewportWidth: tableViewport.getBoundingClientRect().width,
      tableScrollable: ['auto', 'scroll'].includes(getComputedStyle(tableViewport).overflowX) && tableViewport.scrollWidth > tableViewport.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  assert.ok(geometry.messageWidth <= before.width + 1, JSON.stringify(geometry));
  assert.ok(geometry.codeWidth <= before.width + 1, JSON.stringify(geometry));
  assert.ok(geometry.tableViewportWidth <= before.width + 1, JSON.stringify(geometry));
  assert.equal(geometry.tableScrollable, true, 'Wide tables must scroll within the message.');
  assert.ok(geometry.codeScrollWidth > geometry.codeClientWidth, 'Long code must remain readable through horizontal scrolling.');
  assert.ok(geometry.pageOverflow <= 1, JSON.stringify(geometry));

  await page.evaluate(() => window.markdownTest.emit({ type: 'delta', messageId: 'streaming', text: '## Streaming fixture\n\n**Partial' }));
  const streamed = page.locator('[data-part="message"]').filter({ has: page.getByRole('heading', { name: 'Streaming fixture', exact: true }) });
  await streamed.getByText('**Partial', { exact: true }).waitFor();
  await page.evaluate(() => window.markdownTest.emit({ type: 'delta', messageId: 'streaming', text: ' reply**\n\n```tsx\nconst value = ' }));
  await streamed.locator('strong').getByText('Partial reply', { exact: true }).waitFor();
  await streamed.locator('pre code').waitFor();
  assert.match(await streamed.locator('pre code').textContent(), /const value = /);
  await page.evaluate(() => window.markdownTest.emit({ type: 'delta', messageId: 'streaming', text: '42;\n```\n\n**Completed** and `StepCard`.' }));
  await streamed.locator('strong').getByText('Completed', { exact: true }).waitFor();
  assert.match(await streamed.locator('pre code').textContent(), /const value = 42;/);
  assert.equal(await streamed.locator('p > code').getByText('StepCard', { exact: true }).count(), 1);

  const prompt = page.getByRole('textbox', { name: 'Task for the agent', exact: true });
  const sentText = '**User request**\n\nExplain `StepCard` in a list.';
  await prompt.fill(sentText);
  await page.getByRole('button', { name: 'Send task', exact: true }).click();
  const sent = page.locator('[data-part="message"].message-user').filter({ hasText: 'User request' });
  await sent.locator('.markdown-message strong').getByText('User request', { exact: true }).waitFor();
  assert.equal(await sent.locator('code').textContent(), 'StepCard');
  await prompt.fill(pendingText);
  await page.getByRole('button', { name: 'Send after this turn', exact: true }).click();
  const pending = page.locator('[data-part="pending-agent-message"]');
  await pending.locator('.queued-message-preview').waitFor();
  assert.equal(await pending.locator('.queued-message-preview').textContent(), pendingText.replace(/\s+/g, ' '));
  assert.equal(await pending.locator('li').count(), 0);
  assert.equal(await page.locator('[data-part="composer"] [data-part="pending-agent-message"]').count(), 1);
  assert.equal(await pending.getByRole('button', { name: 'Edit pending message', exact: true }).count(), 1);
  const queuedId = await pending.getAttribute('data-queue-id');
  await pending.getByRole('button', { name: 'Edit pending message', exact: true }).click();
  assert.equal(await prompt.inputValue(), pendingText, 'Editing restores the complete Markdown source.');
  const editedText = `${pendingText}\n\n> Preserve **all** formatting.\n\n\`\`\`ts\nconst selected = true;\n\`\`\``;
  await prompt.fill(editedText);
  await prompt.press('Enter');
  await page.waitForFunction(() => !document.querySelector('[data-part="pending-agent-message"]')?.hasAttribute('data-editing'));
  assert.equal(await pending.getAttribute('data-queue-id'), queuedId);
  assert.equal(await pending.locator('.queued-message-preview').getAttribute('title'), editedText);
  assert.deepEqual(await page.evaluate(() => window.markdownTest.calls.find(call => call.method === 'save-edit').input), { id: queuedId, content: { prompt: editedText, attachments: [], snippets: [] } });
  await pending.getByRole('button', { name: 'Steer', exact: true }).click();
  await pending.waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => window.markdownTest.calls.find(call => call.method === 'steer').input), { prompt: '', queuedId });

  await explanationMessage.scrollIntoViewIfNeeded();
  await mkdir('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/markdown-messages.png' });
  await page.evaluate(() => window.markdownTest.emit({ type: 'settings-changed', theme: { mode: 'dark', customCss: '' } }));
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.screenshot({ path: 'artifacts/markdown-messages-dark.png' });
  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(navigations, [firstUrl]);
  console.log(JSON.stringify({ ok: true, mockedOnly: true, structuredMarkdown: true, localFileLinks: true, generatedImageLinks: true, keyboardLinkActivation: true, missingFileFeedback: true, lineAndColumnNavigation: true, linkAutosave: true, externalLinks: true, streaming: true, containedCodeAndTables: true, rawHtmlAndUnsafeLinksBlocked: true, remoteImagesNotLoaded: true, userMessages: true, queueMarkdownEditingAndSteering: true, lightAndDarkScreenshots: true }));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}

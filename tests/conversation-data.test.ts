import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConversationData } from '../src/main/conversation-data';
import type { CodeSnippet } from '../src/shared/types';

test('code comments can be sent without a separate prompt and retain their snapshots in history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-code-comments-')); t.after(() => rm(root, { recursive: true, force: true }));
  const data = new ConversationData(root), id = 'draft:comments';
  const snippets: CodeSnippet[] = [
    { id: 'original', path: 'src/queue.ts', side: 'before', startLine: 2, startColumn: 1, endLine: 3, endColumn: 1, text: 'const pending = [];\n', question: 'Why was this removed?', stepIds: ['step-one'] },
    { id: 'modified', path: 'src/queue.ts', side: 'after', startLine: 2, startColumn: 1, endLine: 2, endColumn: 31, text: 'const pending = new Map();', question: 'Keep cancellation per request.', stepIds: ['step-one'] },
  ];
  const prepared = await data.prompt(id, { prompt: '', harness: 'codex', snippets });
  assert.ok(prepared.text.trim());
  assert.deepEqual(JSON.parse(prepared.text.slice(prepared.text.indexOf('\n[') + 1)), snippets);
  assert.deepEqual(prepared.attachments, []);
  const now = new Date().toISOString();
  const history = { thread: { id, cwd: '/fixture', title: 'Review queue', preview: '', source: 'local', createdAt: now, updatedAt: now }, messages: [{ id: 'comments', role: 'user' as const, text: '', snippets, createdAt: now }], notifications: [] };
  await data.write(id, 'history.json', history);
  assert.deepEqual((await new ConversationData(root).history(id))?.messages[0].snippets, snippets);
});

test('long requests and image attachments stay in their stable conversation directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-data-')); t.after(() => rm(root, { recursive: true, force: true }));
  const data = new ConversationData(root), id = 'draft:stable';
  const image = await data.attachment(id, { name: '../photo.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
  assert.ok(image.path.startsWith(join(root, data.storageKey(id), 'tmp')));
  assert.equal(image.name, 'photo.png');
  const request = 'Complete user request. '.repeat(1000);
  const prepared = await data.prompt(id, { prompt: request, harness: 'codex', attachments: [image] });
  assert.ok(prepared.text.length < 2000);
  const text = prepared.attachments.find(file => file.kind === 'text')!;
  assert.equal(await readFile(text.path, 'utf8'), request);
  await assert.rejects(data.prompt('draft:other', { prompt: 'Read image', harness: 'codex', attachments: [image] }), /another conversation/);
  assert.throws(() => data.directory('../outside'));
  assert.equal(data.identity(id).text, `Conversation ID: ${id}`);
});

test('MCP attachment IDs survive restart and cannot cross conversation or symlink boundaries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-attachments-')); t.after(() => rm(root, { recursive: true, force: true }));
  const data = new ConversationData(root), id = 'draft:images';
  const image = await data.attachment(id, { name: 'screen.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
  const [restored] = await new ConversationData(root).attachments(id, [image.id]);
  assert.equal(restored.path, image.path); assert.equal(restored.name, 'screen.png'); assert.equal(restored.dataUrl, undefined);
  assert.match((await data.prompt(id, { prompt: 'Inspect the screen', harness: 'codex', attachments: [restored] })).text, /screen.png/);
  await assert.rejects(data.attachments('draft:other', [image.id]), /unavailable in this conversation/);
  await assert.rejects(data.attachments(id, ['../outside']), /Invalid attachment ID/);
  await assert.rejects(data.attachments(id, [image.id, image.id]), /different attachments/);
  const file = await data.text(id, '# Discussion', 'conversation', 'md');
  assert.ok(file.path.endsWith('.md'));
  await assert.rejects(data.prompt(id, { prompt: 'Read', harness: 'codex', attachments: [{ ...image, path: join(root, data.storageKey(id), 'tmp') + '/../tmp/' + image.path.split('/').at(-1) }] }), /another conversation/);
  await rm(image.path); await symlink(file.path, image.path);
  await assert.rejects(data.attachments(id, [image.id]), /Invalid attachment file/);
  await assert.rejects(data.prompt(id, { prompt: 'Read', harness: 'codex', attachments: [image] }), /local conversation file/);
});

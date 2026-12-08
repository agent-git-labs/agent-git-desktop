import assert from 'node:assert/strict';
import test from 'node:test';
import { discordMessagePayloads, discordToolControlLabels, discordToolMessagePayload } from '../src/main/discord-presentation';
import { getLocale, setLocale } from '../src/main/i18n';
import type { DiscordMessageStyle, DiscordTranscriptEntry } from '../src/shared/bridge-types';

const entry = (patch: Partial<DiscordTranscriptEntry> = {}): DiscordTranscriptEntry => ({ id: 'entry-1', role: 'assistant', text: 'Public **Markdown** with @everyone.', createdAt: '2026-12-06T12:00:00.000Z', ...patch });

test('message categories retain distinct labels and expected color families', () => {
  const expected: Record<DiscordMessageStyle, [string, number]> = {
    progress: ['Progress', 0x3498db], reply: ['Reply', 0x2ecc71], tool: ['Tool call', 0x95a5a6],
    question: ['Question', 0xf39c12], approval: ['Approval', 0xf39c12], error: ['Error', 0xe74c3c],
    user: ['You', 0x9b59b6], notice: ['Notice', 0x95a5a6], status: ['Status', 0x3498db],
  };
  for (const [style, [title, color]] of Object.entries(expected)) {
    const source = entry({ style: style as DiscordMessageStyle });
    const [payload] = discordMessagePayloads(source);
    assert.deepEqual(payload.embeds, [{ title, color, description: source.text }]);
    assert.equal(payload.content, `**${title}**`);
    assert.deepEqual(payload.allowed_mentions, { parse: [], replied_user: false });
    assert.deepEqual(payload.components, [], 'Presentation alone never creates executable approval buttons.');
  }
  assert.equal(discordMessagePayloads(entry({ role: 'user' }))[0].embeds[0].title, 'You');
  assert.equal(discordMessagePayloads(entry({ role: 'tool' }))[0].embeds[0].title, 'Tool call');
  assert.equal(discordMessagePayloads(entry({ role: 'status' }))[0].embeds[0].title, 'Status');
  assert.equal(discordMessagePayloads(entry({ style: '__proto__' as DiscordMessageStyle }))[0].embeds[0].title, 'Reply');
});

test('tool state changes update payloads without changing the original tool output', () => {
  const source = entry({ role: 'tool', title: 'npm test', status: 'running', text: 'Test output\nexit 1' });
  const running = discordMessagePayloads(source)[0];
  const completed = discordMessagePayloads({ ...source, status: 'completed' })[0];
  const failed = discordMessagePayloads({ ...source, status: 'failed' })[0];
  assert.equal(running.embeds[0].title, 'Tool call · npm test · Running');
  assert.equal(completed.embeds[0].title, 'Tool call · npm test · Completed');
  assert.equal(failed.embeds[0].title, 'Tool call · npm test · Failed');
  assert.equal(failed.embeds[0].color, 0xe74c3c);
  assert.notDeepEqual(completed, running);
  assert.notDeepEqual(failed, completed);
  for (const payload of [running, completed, failed]) assert.equal(payload.embeds[0].description, source.text);
  const pending = discordMessagePayloads(entry({ style: 'approval', status: 'pending' }))[0];
  const resolved = discordMessagePayloads(entry({ style: 'approval', status: 'resolved' }))[0];
  assert.notEqual(pending.embeds[0].title, resolved.embeds[0].title);
  assert.equal(pending.embeds[0].color, 0xf39c12);
  assert.equal(resolved.embeds[0].color, 0x95a5a6);
  const longTitle = discordMessagePayloads({ ...source, title: 'Long tool name '.repeat(100), status: 'failed' })[0].embeds[0].title;
  assert.ok(longTitle.length <= 256);
  assert.ok(longTitle.endsWith(' · Failed'), 'A long tool name must not hide its execution state.');
});

test('titles and execution statuses follow the application locale', () => {
  const previous = getLocale();
  try {
    setLocale('zh-CN');
    assert.equal(discordMessagePayloads(entry({ role: 'tool', title: 'npm test', status: 'running' }))[0].embeds[0].title, '工具调用 · npm test · 执行中');
    assert.equal(discordMessagePayloads(entry({ style: 'approval', status: 'pending' }))[0].embeds[0].title, '执行确认 · 等待确认');
    setLocale('de');
    assert.equal(discordMessagePayloads(entry({ style: 'question', status: 'resolved' }))[0].embeds[0].title, 'Rückfrage · Erledigt');
  } finally { setLocale(previous); }
});

test('long Markdown, paragraphs and emoji split without truncating tool content or surrogate pairs', () => {
  const sources = ['', 'x'.repeat(16_000), '😀'.repeat(5000), 'a'.repeat(4095) + '😀tail', ('Paragraph\n\n' + 'x'.repeat(1600) + '\n').repeat(8), '```ts\n' + 'line\n'.repeat(2200) + '```'];
  for (const text of sources) {
    const payloads = discordMessagePayloads(entry({ role: 'tool', text, title: '😀'.repeat(200) }));
    assert.equal(payloads.map(payload => payload.embeds[0].description ?? '').join(''), text);
    for (const payload of payloads) {
      const embed = payload.embeds[0];
      const body = embed.description ?? '';
      assert.ok(embed.title.length <= 256);
      assert.ok(body.length <= 4096);
      assert.ok(embed.title.length + body.length <= 6000);
      assert.ok(payload.content.length <= 2000);
      assert.ok(!/[\uD800-\uDBFF]$/.test(body));
      assert.ok(!/^[\uDC00-\uDFFF]/.test(body));
      assert.ok(!/[\uD800-\uDBFF]…$/.test(embed.title));
    }
  }
  const text = 'a'.repeat(2500) + '\n\n' + 'b'.repeat(2500);
  assert.equal(discordMessagePayloads(entry({ text }))[0].embeds[0].description, 'a'.repeat(2500) + '\n\n');
});

test('plain fallback is readable, clears embeds, and preserves all content within message limits', () => {
  for (const text of ['', '😀'.repeat(3000) + '\nKeep **Markdown** and `commands`.', ('a'.repeat(700) + '\n').repeat(9)]) {
    const source = entry({ role: 'tool', title: '*'.repeat(300), status: 'completed', text });
    const heading = discordMessagePayloads(source)[0].content;
    const payloads = discordMessagePayloads(source, false);
    assert.equal(payloads.map(payload => payload.content === heading ? '' : payload.content.slice(heading.length + 1)).join(''), text);
    for (const payload of payloads) {
      assert.ok(payload.content.length <= 2000);
      assert.deepEqual(payload.embeds, []);
      assert.deepEqual(payload.components, []);
      assert.deepEqual(payload.allowed_mentions, { parse: [], replied_user: false });
      assert.ok(!/[\uD800-\uDBFF]$/.test(payload.content));
    }
  }
});

test('collapsed tool cards summarize useful lines while retaining their name, status and error color', () => {
  const source = entry({ role: 'tool', style: 'error', title: 'npm test', status: 'failed', text: 'npm test\n\nStatus: failed\n  Command: npm test\n\n3 tests failed\nSee test output\nAdditional details' });
  const { payload, page, pages } = discordToolMessagePayload(source);
  assert.equal(payload.embeds[0].title, 'Error · npm test · Failed');
  assert.equal(payload.embeds[0].color, 0xe74c3c);
  assert.equal(payload.embeds[0].description, 'Command: npm test\n3 tests failed\nSee test output\n…');
  assert.equal(page, 0);
  assert.equal(pages, 1);
  assert.deepEqual(payload.components, []);
  assert.deepEqual(payload.allowed_mentions, { parse: [], replied_user: false });
  const metadataOnly = discordToolMessagePayload({ ...source, text: 'npm test\nStatus: failed\n' });
  assert.equal(metadataOnly.payload.embeds[0].description, undefined);
  assert.equal(metadataOnly.payload.embeds[0].title, payload.embeds[0].title);
  assert.equal(discordToolMessagePayload({ ...source, text: 'Status: database unavailable' }).payload.embeds[0].description, 'Status: database unavailable', 'Only execution metadata is omitted; tool output that starts with Status remains visible.');
});

test('collapsed summaries stay within 240 UTF-16 units without splitting emoji in either presentation', () => {
  for (const text of ['😀'.repeat(200), 'a'.repeat(238) + '😀tail', 'a'.repeat(239) + '😀tail', 'First line\n' + '😀'.repeat(200)]) {
    const source = entry({ role: 'tool', title: 'Read output', status: 'completed', text });
    for (const embeds of [true, false]) {
      const collapsed = discordToolMessagePayload(source, embeds);
      const heading = discordMessagePayloads(source)[0].content;
      const summary = embeds ? collapsed.payload.embeds[0].description ?? '' : collapsed.payload.content.slice(heading.length + 1);
      assert.ok(summary.length <= 240);
      assert.ok(!/[\uD800-\uDBFF](?:…)?$/.test(summary));
      assert.ok(!/^[\uDC00-\uDFFF]/.test(summary));
      assert.deepEqual(collapsed.payload.components, []);
    }
  }
});

test('expanded tool pages preserve every character and clamp navigation in embed and plain-text modes', () => {
  const source = entry({ role: 'tool', title: 'Long output', status: 'completed', text: 'Long output\nStatus: completed\n' + 'a'.repeat(4095) + '😀\n' + 'Details\n'.repeat(2200) });
  for (const embeds of [true, false]) {
    const heading = discordMessagePayloads(source)[0].content;
    const collapsed = discordToolMessagePayload(source, embeds);
    const original = discordMessagePayloads(source, embeds);
    assert.equal(collapsed.pages, original.length);
    assert.ok(collapsed.pages > 1);
    const restored = [];
    for (let page = 0; page < collapsed.pages; page++) {
      const current = discordToolMessagePayload(source, embeds, true, page);
      assert.equal(current.page, page);
      assert.equal(current.pages, collapsed.pages);
      assert.deepEqual(current.payload, original[page]);
      const body = embeds ? current.payload.embeds[0].description ?? '' : current.payload.content.slice(heading.length + 1);
      assert.ok(!/[\uD800-\uDBFF]$/.test(body));
      assert.ok(!/^[\uDC00-\uDFFF]/.test(body));
      restored.push(body);
    }
    assert.equal(restored.join(''), source.text, 'Expanding retains duplicate metadata and all details omitted by the summary.');
    for (const page of [-100, -Infinity, NaN]) assert.equal(discordToolMessagePayload(source, embeds, true, page).page, 0);
    for (const page of [999, Infinity]) assert.equal(discordToolMessagePayload(source, embeds, true, page).page, collapsed.pages - 1);
    assert.equal(discordToolMessagePayload(source, embeds, true, 1.9).page, 1);
    assert.equal(discordToolMessagePayload(source, embeds, false, 999).page, 0);
  }
});

test('tool presentation leaves non-tool messages and approval cards unchanged', () => {
  for (const source of [entry(), entry({ role: 'status', style: 'approval', status: 'pending' }), entry({ role: 'user', text: 'User message' })]) {
    assert.deepEqual(discordToolMessagePayload(source).payload, discordMessagePayloads(source)[0]);
  }
});

test('tool control labels follow English, Chinese and German application locales', () => {
  const previous = getLocale();
  try {
    setLocale('en');
    assert.deepEqual(discordToolControlLabels(), { expand: 'Expand details', collapse: 'Collapse', previous: 'Previous', next: 'Next' });
    setLocale('zh-CN');
    assert.deepEqual(discordToolControlLabels(), { expand: '展开详情', collapse: '收起', previous: '上一页', next: '下一页' });
    setLocale('de');
    assert.deepEqual(discordToolControlLabels(), { expand: 'Details anzeigen', collapse: 'Einklappen', previous: 'Zurück', next: 'Weiter' });
    const copy = discordToolControlLabels(); copy.expand = 'Changed';
    assert.equal(discordToolControlLabels().expand, 'Details anzeigen');
  } finally { setLocale(previous); }
});

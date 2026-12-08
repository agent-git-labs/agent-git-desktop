import assert from 'node:assert/strict';
import test from 'node:test';
import { buildQuickFixPrompt } from '../src/renderer/quickFix';

test('quick fix includes the diagnostic location, metadata, and nearby current code', () => {
  const prompt = buildQuickFixPrompt('src/example.ts', 'const value = 1;\r\nvalue();\r\n', {
    startLineNumber: 2, startColumn: 1, endLineNumber: 2,
    message: 'This expression is not callable.', source: 'ts', code: { value: '2349' },
  });
  assert.match(prompt, /src\/example.ts:2:1/);
  assert.match(prompt, /\[ts 2349\] This expression is not callable\./);
  assert.match(prompt, /1: const value = 1;\n2: value\(\);/);
  assert.ok(!prompt.includes('\r'));
});

test('quick fix bounds multiline context and keeps embedded fences inside the code block', () => {
  const content = Array.from({ length: 100 }, (_, index) => index === 48 ? '```embedded```' : `line ${index + 1}`).join('\n');
  const prompt = buildQuickFixPrompt('example.md', content, {
    startLineNumber: 50, startColumn: 2, endLineNumber: 95, message: 'Invalid block.',
  });
  assert.match(prompt, /\n````\n48: line 48\n49: ```embedded```/);
  assert.match(prompt, /67: line 67\n````$/);
  assert.ok(!prompt.includes('68:'));
  assert.ok(!prompt.includes('[undefined]'));
});

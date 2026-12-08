import assert from 'node:assert/strict';
import test from 'node:test';
import { UserQuestions } from '../src/main/user-questions';
import type { ApprovalRequest } from '../src/shared/types';

const context = { repositoryPath: '/repo', workspacePath: '/repo/worktree', conversationId: 'one' };
function fixture() {
  const events: { request: ApprovalRequest | null; resolved?: string }[] = [];
  const questions = new UserQuestions((request, resolved) => events.push({ request, resolved }));
  return { questions, events };
}

test('desktop questions wait for a real answer and preserve option descriptions and free text', async () => {
  const { questions, events } = fixture();
  let finished = false;
  const result = questions.ask({ question: 'Which branch?', options: [{ label: 'main', description: 'Default branch.' }] }, context).then(value => { finished = true; return value; });
  await Promise.resolve();
  assert.equal(finished, false);
  const shown = events[0].request!;
  assert.equal(shown.kind, 'question'); assert.deepEqual(shown.questionOptions, [{ label: 'main', description: 'Default branch.' }]);
  questions.answer(shown.id, 'release/2026', context);
  assert.deepEqual(await result, { answers: ['release/2026'] });
  assert.deepEqual(events.at(-1), { request: null, resolved: shown.id });
});

test('questions queue and accept multiple choices only for multi-select requests', async () => {
  const { questions, events } = fixture();
  const one = questions.ask({ question: 'First?' }, context);
  const first = questions.current!;
  const two = questions.ask({ question: 'Second?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }, context);
  assert.equal(events.length, 1);
  assert.throws(() => questions.answer(first.id, ['A', 'B'], context), /valid answer/);
  questions.answer(first.id, 'First answer', context); await one;
  const second = questions.current!;
  questions.answer(second.id, ['A', 'Additional answer'], context);
  assert.deepEqual(await two, { answers: ['A', 'Additional answer'] });
  assert.equal(questions.current, null);
});

test('cancelled MCP requests and ended turns close questions without inventing answers', async () => {
  const { questions } = fixture();
  const controller = new AbortController();
  const cancelled = questions.ask({ question: 'Still needed?' }, context, controller.signal);
  const rejected = assert.rejects(cancelled, /cancelled/);
  controller.abort(); await rejected;
  assert.equal(questions.current, null);
  const one = questions.ask({ question: 'First?' }, context), two = questions.ask({ question: 'Second?' }, context);
  const results = [assert.rejects(one, /turn ended/i), assert.rejects(two, /turn ended/i)];
  questions.clear(); await Promise.all(results);
  assert.equal(questions.current, null);
});

test('stale conversation answers and malformed input cannot resolve questions', async () => {
  const { questions } = fixture();
  assert.throws(() => questions.ask({ question: '', options: [] }, context));
  assert.throws(() => questions.ask({ question: 'Choice?', options: [{ label: 'same' }, { label: 'same' }] }, context));
  const result = questions.ask({ question: 'Current?' }, context), id = questions.current!.id;
  assert.throws(() => questions.answer(id, 'Yes', { ...context, conversationId: 'two' }), /current conversation/);
  assert.throws(() => questions.answer(id, ['duplicate', 'duplicate'], context));
  assert.ok(questions.has(id)); questions.answer(id, 'Confirmed', context);
  assert.deepEqual(await result, { answers: ['Confirmed'] });
  assert.throws(() => questions.answer(id, 'Again', context), /no longer pending/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RepositoryService } from '../src/main/repository';
import { setLocale } from '../src/main/i18n';
import type { FileChange, Repository, Step } from '../src/shared/types';

async function fixture(t: { after(fn: () => Promise<void>): void }, savedSteps: Step[] = []) {
  setLocale('en');
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-step-scope-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateFile = join(directory, 'state.json');
  const service = new RepositoryService(directory);
  const trees = new Map<string, FileChange[]>();
  let currentTree = savedSteps.at(-1)?.afterTree ?? 'base-tree';
  const internal = service as unknown as { state: { steps: Step[]; lastTree: string }; conversationId?: string };
  const state = { version: 1, repositoryPath: '/workspace', branch: 'main', head: 'base-head', baselineTree: 'base-tree', lastTree: currentTree, steps: savedSteps };
  // Keep persistence and checkpoint logic real while replacing Git snapshot transport.
  Object.assign(service, {
    path: '/workspace', state, stateFile,
    synchronize: async () => {}, assertHead: async () => {}, pin: async () => {},
    snapshot: async () => currentTree,
    changedFiles: async (before: string, after: string) => before === after ? [] : trees.get(after) ?? [],
    refreshInternal: async () => ({ path: '/workspace', steps: structuredClone(internal.state.steps) } as Repository),
  });
  const change = (tree: string, path: string) => { currentTree = tree; trees.set(tree, [{ path, status: 'M', additions: 1, deletions: 1 }]); };
  return { service, internal, stateFile, change };
}

test('external edits merge into the latest uncommitted external Step and repeated notifications create no duplicates', async t => {
  const { service, stateFile, change } = await fixture(t);
  await service.setConversation('conversation-a');
  change('external-a', 'outside.txt');
  let repo = await service.captureExternalChanges();
  assert.equal(repo.steps.length, 1);
  assert.equal(repo.steps[0].source, 'external');
  assert.equal(repo.steps[0].conversationId, 'conversation-a');
  assert.equal(repo.steps[0].title, 'External file changes');
  repo = await service.captureExternalChanges();
  assert.equal(repo.steps.length, 1);
  change('external-a-later', 'later.txt');
  repo = await service.captureExternalChanges();
  assert.equal(repo.steps.length, 1);
  assert.equal(repo.steps[0].afterTree, 'external-a-later');
  assert.equal(repo.steps[0].files[0].path, 'later.txt');
  change('agent-a', 'agent.txt');
  repo = await service.checkpoint('Implement the requested change', 'codex');
  assert.equal(repo.steps.length, 2);
  assert.equal(repo.steps[1].source, 'agent');
  assert.equal(repo.steps[1].beforeTree, repo.steps[0].afterTree);
  await service.setConversation('conversation-b');
  change('external-b', 'another.txt');
  repo = await service.captureExternalChanges();
  assert.deepEqual(repo.steps.map(step => step.conversationId), ['conversation-a', 'conversation-a', 'conversation-b']);
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.deepEqual(saved.steps, repo.steps);
});

test('legacy Steps are adopted once and only the matching draft is rebound to a Codex thread', async t => {
  const { service, change } = await fixture(t);
  change('legacy', 'legacy.txt');
  let repo = await service.checkpoint('Existing changes');
  assert.equal(repo.steps[0].conversationId, undefined);
  repo = await service.setConversation('conversation-a');
  assert.equal(repo.steps[0].conversationId, 'conversation-a');
  await service.setConversation('draft:first');
  change('draft-one', 'draft-one.txt');
  await service.checkpoint('First draft');
  await service.setConversation('draft:second');
  change('draft-two', 'draft-two.txt');
  await service.checkpoint('Second draft');
  repo = await service.setConversation('thread-second', 'draft:second');
  assert.deepEqual(repo.steps.map(step => step.conversationId), ['conversation-a', 'draft:first', 'thread-second']);
  const drafts = await service.draftConversations('/workspace');
  assert.deepEqual(drafts.map(thread => thread.id), ['draft:first']);
  assert.equal((await service.readDraftConversation('/workspace', 'draft:first')).thread.title, 'First draft');
  await assert.rejects(service.readDraftConversation('/workspace', 'draft:second'));
  await assert.rejects(service.updateStepComments([repo.steps[0].id], [{ path: 'legacy.txt', comment: 'Unrelated.' }]));
  repo = await service.updateStepComments([repo.steps[2].id], [{ path: 'draft-two.txt', comment: 'The second draft changes this file.' }]);
  assert.equal(repo.steps[2].files[0].commentSource, 'model');
});

test('failed Step migration leaves the prior conversation active and preserves stored Steps', async t => {
  const { service, internal, change } = await fixture(t);
  await service.setConversation('draft:first');
  change('first', 'first.txt');
  const repo = await service.checkpoint('First');
  Object.assign(service, { persist: async () => { throw new Error('Storage unavailable'); } });
  await assert.rejects(service.setConversation('thread-first', 'draft:first'), /Storage unavailable/);
  assert.equal(internal.conversationId, 'draft:first');
  assert.deepEqual(internal.state.steps, repo.steps);
});

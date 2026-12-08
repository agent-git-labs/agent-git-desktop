import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, open, readFile, writeFile, rm, rename, symlink, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { RepositoryService } from '../src/main/repository';
import { setLocale } from '../src/main/i18n';
import type { Step, StepHistoryBoundary } from '../src/shared/types';

beforeEach(() => setLocale('zh-CN'));

const exec = promisify(execFile);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function git(root: string, ...args: string[]): Promise<string> {
  return (await exec('git', args, { cwd: root, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })).stdout.trim();
}

async function fixture(t: { after(fn: () => Promise<void>): void }, initialized = true) {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-test-')));
  const root = join(temporary, 'repo'); await mkdir(root);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.name', 'Repository Test');
  await git(root, 'config', 'user.email', 'test@example.invalid');
  await git(root, 'config', 'commit.gpgsign', 'false');
  if (initialized) {
    await writeFile(join(root, 'alpha.txt'), 'alpha\n');
    await writeFile(join(root, 'beta.txt'), 'beta\n');
    await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Initial files');
  }
  const data = join(temporary, 'state'); const service = new RepositoryService(data);
  return { root, data, service };
}

async function pullFixture(t: { after(fn: () => Promise<void>): void }) {
  const setup = await fixture(t), { root, data, service } = setup;
  const remote = join(data, 'remote.git'), publisher = join(data, 'publisher');
  await mkdir(data, { recursive: true }); await git(root, 'init', '--bare', '-b', 'main', remote);
  await git(root, 'remote', 'add', 'origin', remote); await git(root, 'push', 'origin', 'main');
  const opened = await service.open(root);
  const edited = await service.saveFile('alpha.txt', 'local work\n');
  await git(root, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Remote Publisher'); await git(publisher, 'config', 'user.email', 'publisher@example.invalid'); await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'beta.txt'), 'remote work\n'); await git(publisher, 'add', '.'); await git(publisher, 'commit', '-m', 'Advance the remote'); await git(publisher, 'push', 'origin', 'main');
  const remoteHead = await git(publisher, 'rev-parse', 'HEAD');
  return { ...setup, opened, edited, remoteHead };
}

test('a feature branch behind the remote default branch syncs it as one Pull Step and keeps conflicts for a separate Step', async t => {
  const setup = await fixture(t), { root, data, service } = setup;
  const remote = join(data, 'remote.git'), publisher = join(data, 'publisher');
  await mkdir(data, { recursive: true }); await git(root, 'init', '--bare', '-b', 'main', remote);
  await git(root, 'remote', 'add', 'origin', remote); await git(root, 'push', 'origin', 'main');
  await git(root, 'checkout', '-b', 'feature');
  await writeFile(join(root, 'alpha.txt'), 'feature alpha\n'); await git(root, 'commit', '-am', 'Change alpha on the feature branch');
  await service.open(root);
  assert.equal(await service.baseStatus('feature'), undefined, 'A branch that contains main is not behind.');
  await git(root, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Remote Publisher'); await git(publisher, 'config', 'user.email', 'publisher@example.invalid'); await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'alpha.txt'), 'main alpha\n'); await writeFile(join(publisher, 'gamma.txt'), 'gamma\n');
  await git(publisher, 'add', '.'); await git(publisher, 'commit', '-m', 'Advance main'); await git(publisher, 'push', 'origin', 'main');
  const mainHead = await git(publisher, 'rev-parse', 'HEAD');
  assert.equal(await service.baseStatus('main'), undefined, 'The default branch itself is never offered a sync.');
  const status = await service.baseStatus('feature');
  assert.deepEqual(status, { remote: 'origin', branch: 'main', behind: 1, head: mainHead });
  const featureHead = await git(root, 'rev-parse', 'HEAD');
  await assert.rejects(service.syncBase({ remote: 'origin', branch: 'main' }, featureHead), /origin\/main/);
  const synced = await service.syncBase({ remote: 'origin', branch: 'main' }, mainHead);
  const pull = synced.steps.at(-1)!;
  assert.equal(pull.pull?.head, mainHead); assert.equal(pull.conflict, true); assert.deepEqual(pull.conflictFiles, ['alpha.txt']);
  assert.equal(await git(root, 'rev-parse', 'HEAD'), featureHead, 'Syncing never rewrites or moves the branch history.');
  assert.equal(await readFile(join(root, 'gamma.txt'), 'utf8'), 'gamma\n');
  assert.match(await readFile(join(root, 'alpha.txt'), 'utf8'), /^<{7} /m);
  assert.equal(await service.baseStatus('feature'), undefined, 'A pending conflict must not offer an inapplicable second sync.');
  assert.deepEqual((await service.syncBase({ remote: 'origin', branch: 'main' }, mainHead)).steps, synced.steps, 'An identical sync returns the existing conflict for the resolution flow.');
  await assert.rejects(service.syncBase({ remote: 'origin', branch: 'main' }, featureHead), /Pull Step/);
});

test('an uncommitted Pull counts incoming commits once and does not block sending with another sync', async t => {
  const { root, data, service, opened, remoteHead } = await pullFixture(t);
  const target = { remote: 'origin', branch: 'main' };
  assert.deepEqual(await service.baseStatus('origin/main'), { ...target, head: remoteHead, behind: 1 });
  const pulled = await service.gitOperation('pull', target);
  assert.equal(pulled.head, opened.head);
  assert.equal(await git(root, 'rev-list', '--count', 'HEAD..origin/main'), '1', 'The branch history has not been committed yet.');
  assert.equal(pulled.behind, 0, 'The recorded Pull parent already supplies this incoming commit.');
  assert.equal(await service.baseStatus('origin/main'), undefined);
  assert.deepEqual((await service.syncBase(target, remoteHead)).steps, pulled.steps, 'A stale pre-send result safely reuses the existing Pull Step.');
  await assert.rejects(service.syncBase({ ...target, branch: 'other' }, remoteHead), /Pull Step/);
  await assert.rejects(service.syncBase({ ...target, remote: 'other' }, remoteHead), /Pull Step/);

  const restored = new RepositoryService(data);
  assert.equal((await restored.open(root)).behind, 0, 'The pending Pull is accounted for after restart.');
  assert.equal(await restored.baseStatus('feature'), undefined);
  const publisher = join(data, 'publisher');
  await writeFile(join(publisher, 'gamma.txt'), 'a newer remote change\n');
  await git(publisher, 'add', '.'); await git(publisher, 'commit', '-m', 'Advance the remote again'); await git(publisher, 'push', 'origin', 'main');
  const newerHead = await git(publisher, 'rev-parse', 'HEAD');
  assert.equal((await restored.gitOperation('fetch')).behind, 1, 'New commits beyond the pending Pull remain visible.');
  assert.equal(await restored.baseStatus('feature'), undefined, 'A second Pull is unavailable until the pending Step is committed.');
  await assert.rejects(restored.syncBase(target, newerHead), /Pull Step/);
  assert.deepEqual((await restored.refresh()).steps, JSON.parse(JSON.stringify(pulled.steps)));

  const committed = await restored.commitSteps(pulled.steps.map(step => step.id), 'Commit the local work and pulled changes');
  assert.equal(committed.behind, 1);
  assert.deepEqual(await restored.baseStatus('feature'), { ...target, head: newerHead, behind: 1 }, 'Checking resumes after committing the pending Pull.');
  assert.equal((await restored.syncBase(target, newerHead)).behind, 0);
});

test('DF-017: observing repository state does not wait for a snapshot or expose partial Steps', async t => {
  const { root, service } = await fixture(t);
  assert.deepEqual(service.readSnapshot(), { repository: null, capturedAt: null, pending: false });
  const opened = await service.open(root);
  const initial = service.readSnapshot();
  assert.deepEqual(initial.repository, opened);
  assert.ok(initial.capturedAt);
  initial.repository!.branches.length = 0;
  opened.files.push({ path: 'not-a-real-file', status: 'M', additions: 1, deletions: 0 });
  assert.ok(service.readSnapshot().repository!.branches.length > 0);
  assert.equal(service.readSnapshot().repository!.files.length, 0);

  await writeFile(join(root, 'alpha.txt'), 'checkpoint in progress\n');
  const internal = service as unknown as { git(args: string[], options?: unknown): Promise<string> };
  const git = internal.git.bind(service);
  const entered = deferred(), release = deferred();
  let held = false, calls = 0;
  internal.git = async (args, options) => {
    ++calls;
    if (!held && args[0] === 'write-tree') { held = true; entered.resolve(); await release.promise; }
    return git(args, options);
  };
  const checkpoint = service.checkpoint('Record the changed file', 'human');
  try {
    await entered.promise;
    const callsBeforeRead = calls;
    for (let index = 0; index < 3; index++) {
      const observed = service.readSnapshot();
      assert.equal(observed.pending, true);
      assert.equal(observed.capturedAt, initial.capturedAt);
      assert.equal(observed.repository!.steps.length, 0);
      assert.equal(observed.repository!.files.length, 0);
    }
    assert.equal(calls, callsBeforeRead, 'State reads must not start Git commands.');
  } finally { release.resolve(); }
  const completed = await checkpoint;
  assert.equal(completed.steps.length, 1);
  assert.deepEqual(service.readSnapshot().repository, completed);
  assert.equal(service.readSnapshot().pending, false);
  await assert.rejects(service.open(join(root, 'missing')));
  assert.deepEqual(service.readSnapshot().repository, completed);
  assert.equal(service.readSnapshot().pending, false);
});

test('DF-017: opening a new repository never labels the previous repository as its snapshot', async t => {
  const { root, service, data } = await fixture(t);
  const previous = await service.open(root);
  const target = join(data, 'second'); await mkdir(target, { recursive: true });
  await git(target, 'init', '-b', 'main');
  const internal = service as unknown as { loadState(): Promise<void> };
  const load = internal.loadState.bind(service);
  const entered = deferred(), release = deferred();
  internal.loadState = async () => { entered.resolve(); await release.promise; await load(); };
  const opening = service.open(target);
  try {
    await entered.promise;
    assert.equal(service.currentPath, target);
    assert.deepEqual(service.readSnapshot(), { repository: null, capturedAt: null, pending: true });
  } finally { release.resolve(); }
  const next = await opening;
  assert.notEqual(next.path, previous.path);
  assert.deepEqual(service.readSnapshot().repository, next);
  assert.equal(service.readSnapshot().pending, false);
});

test('commit messages preserve Unicode text in Git and saved Step history', async t => {
  const { root, service } = await fixture(t);
  await service.open(root);
  const messages = [
    '调整默认分支\n\n默认从 main 创建分支，不携带当前改动。',
    'Preserve the “不携带改动” label\n\nKeep UTF-8 text: Änderungen, Ελληνικά, العربية, 🚀.',
  ];
  for (const [index, message] of messages.entries()) {
    const edited = await service.saveFile('alpha.txt', `updated alpha ${index}\n`);
    const step = edited.steps.at(-1)!;
    const committed = await service.commitSteps([step.id], message);
    assert.equal(await git(root, 'log', '-1', '--format=%B'), message);
    assert.equal(await git(root, 'status', '--porcelain'), '');
    assert.equal(committed.steps.find(item => item.id === step.id)?.commitSha, committed.head);
    const reopened = await service.open(root);
    assert.equal(reopened.steps.find(item => item.kind === 'commit' && item.commitSha === committed.head)?.title, message.split('\n')[0]);
  }
});

test('committing an empty message or JSON result is rejected without changing HEAD, the index, or Steps', async t => {
  const { root, service } = await fixture(t);
  const opened = await service.open(root);
  const edited = await service.saveFile('alpha.txt', 'updated alpha\n');
  const step = edited.steps[0], index = await readFile(join(root, '.git/index'));
  for (const message of ['', ' \n\t ']) {
    await assert.rejects(service.commitSteps([step.id], message), /请输入 Git commit message/);
    assert.equal(await git(root, 'rev-parse', 'HEAD'), opened.head);
    assert.deepEqual(await readFile(join(root, '.git/index')), index);
    assert.deepEqual((await service.refresh()).steps, edited.steps);
  }
  const wrapped = JSON.stringify({ commitMessage: 'Update alpha\n\nUse the revised default.' }, null, 2);
  for (const message of [wrapped, `\`\`\`json\n${wrapped}\n\`\`\``, '{"message":"Update alpha"}', '["Update alpha"]']) {
    await assert.rejects(service.commitSteps([step.id], message), /JSON/);
    assert.equal(await git(root, 'rev-parse', 'HEAD'), opened.head);
    assert.deepEqual(await readFile(join(root, '.git/index')), index);
    assert.deepEqual((await service.refresh()).steps, edited.steps);
  }
  const prose = 'Document JSON handling\n\nPreserve the example:\n```json\n{"message":"Update alpha"}\n```';
  const committed = await service.commitSteps([step.id], prose);
  assert.equal(await git(root, 'log', '-1', '--format=%B'), prose);
  assert.equal(committed.steps.find(item => item.kind === 'commit')?.title, 'Document JSON handling');
});

test('Pull metadata persistence failure recovers its Step and remote parent after reopening', async t => {
  const { root, data, service, opened, edited, remoteHead } = await pullFixture(t);
  const index = await readFile(join(root, '.git/index'));
  const internal = service as unknown as { stateFile: string; state: { steps: Array<{ pull?: unknown }> }; persist(): Promise<void> };
  const persist = internal.persist.bind(service);
  internal.persist = async () => { if (internal.state.steps.some(step => step.pull)) throw new Error('Injected Pull metadata failure'); await persist(); };
  await assert.rejects(service.gitOperation('pull', { remote: 'origin', branch: 'main' }), /Injected Pull metadata failure/);
  assert.equal(await readFile(join(root, 'beta.txt'), 'utf8'), 'remote work\n');
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'local work\n');
  assert.equal(await git(root, 'rev-parse', 'HEAD'), opened.head);
  assert.deepEqual(await readFile(join(root, '.git/index')), index);
  const journal = `${internal.stateFile}.pull-pending`, pending = JSON.parse(await readFile(journal, 'utf8'));
  assert.equal(pending.after.steps.at(-1).pull.head, remoteHead);
  assert.equal(JSON.stringify(JSON.parse(await readFile(internal.stateFile, 'utf8')).steps), JSON.stringify(edited.steps));
  const reloaded = new RepositoryService(data), recovered = await reloaded.open(root);
  assert.deepEqual(recovered.steps, pending.after.steps);
  await assert.rejects(readFile(journal), { code: 'ENOENT' });
  const captured = await reloaded.captureExternalChanges();
  assert.deepEqual(captured.steps, recovered.steps);
  const committed = await reloaded.commitSteps(recovered.steps.map(step => step.id), 'Commit the recovered Pull Step');
  assert.equal(await git(root, 'show', '-s', '--format=%P', committed.head), `${opened.head} ${remoteHead}`);
  assert.equal(await git(root, 'status', '--porcelain'), '');
});

test('Pull recovery blocks later edits without losing its journal or overwriting the workspace', async t => {
  const { root, service, edited } = await pullFixture(t);
  const internal = service as unknown as { stateFile: string; state: { steps: Array<{ pull?: unknown }> }; persist(): Promise<void> };
  const persist = internal.persist.bind(service);
  internal.persist = async () => { if (internal.state.steps.some(step => step.pull)) throw new Error('Injected Pull metadata failure'); await persist(); };
  await assert.rejects(service.gitOperation('pull', { remote: 'origin', branch: 'main' }), /Injected Pull metadata failure/);
  internal.persist = persist;
  const journal = `${internal.stateFile}.pull-pending`, pending = await readFile(journal, 'utf8');
  await writeFile(join(root, 'beta.txt'), 'new user edit after failure\n');
  await assert.rejects(service.captureExternalChanges(), /workspace changed during Pull recovery/);
  assert.equal(await readFile(join(root, 'beta.txt'), 'utf8'), 'new user edit after failure\n');
  assert.equal(await readFile(journal, 'utf8'), pending);
  assert.equal(JSON.stringify(JSON.parse(await readFile(internal.stateFile, 'utf8')).steps), JSON.stringify(edited.steps));
  await writeFile(join(root, 'beta.txt'), 'remote work\n');
  const recovered = await service.captureExternalChanges();
  assert.deepEqual(recovered.steps, JSON.parse(pending).after.steps);
  await assert.rejects(readFile(journal), { code: 'ENOENT' });
});

test('Pull recovery journal failures prevent workspace changes', async t => {
  const { root, service, edited } = await pullFixture(t);
  const internal = service as unknown as { atomicJson(path: string, data: unknown): Promise<void> };
  const atomicJson = internal.atomicJson.bind(service);
  internal.atomicJson = async (path, data) => { if (path.endsWith('.pull-pending')) throw new Error('Injected Pull journal failure'); await atomicJson(path, data); };
  await assert.rejects(service.gitOperation('pull', { remote: 'origin', branch: 'main' }), /Injected Pull journal failure/);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'local work\n');
  assert.equal(await readFile(join(root, 'beta.txt'), 'utf8'), 'beta\n');
  assert.deepEqual((await service.refresh()).steps, edited.steps);
});

test('a failed Pull workspace application clears an unapplied recovery record without creating a Step', async t => {
  const { root, service, edited } = await pullFixture(t);
  const internal = service as unknown as { stateFile: string; git(args: string[], options?: unknown): Promise<string> };
  const runGit = internal.git.bind(service);
  internal.git = async (args, options) => {
    if (args[0] === 'read-tree' && args.includes('-u')) throw new Error('Injected Pull application failure');
    return runGit(args, options);
  };
  await assert.rejects(service.gitOperation('pull', { remote: 'origin', branch: 'main' }), /Injected Pull application failure/);
  internal.git = runGit;
  await readFile(`${internal.stateFile}.pull-pending`);
  assert.equal(await readFile(join(root, 'beta.txt'), 'utf8'), 'beta\n');
  assert.deepEqual((await service.refresh()).steps, edited.steps);
  await assert.rejects(readFile(`${internal.stateFile}.pull-pending`), { code: 'ENOENT' });
  const pulled = await service.gitOperation('pull', { remote: 'origin', branch: 'main' });
  assert.equal(pulled.steps.filter(step => step.pull).length, 1);
});

test('Pull is unavailable without an existing upstream, including after a remote branch is pruned', async t => {
  const { root, service } = await fixture(t);
  const remote = join(dirnameForTest(root), 'remote.git');
  await git(root, 'init', '--bare', remote);
  await git(root, 'remote', 'add', 'origin', remote);
  let repo = await service.open(root);
  assert.ok(repo.remote);
  assert.equal(repo.upstream, undefined);
  await assert.rejects(service.gitOperation('pull'), /上游分支/);

  await git(root, 'push', '--set-upstream', 'origin', 'main');
  repo = await service.refresh();
  assert.equal(repo.upstream, 'refs/remotes/origin/main');
  repo = await service.gitOperation('pull');
  assert.equal(repo.upstream, 'refs/remotes/origin/main');

  await git(root, '--git-dir', remote, 'update-ref', '-d', 'refs/heads/main');
  repo = await service.gitOperation('fetch');
  assert.equal(repo.upstream, undefined);
  assert.ok(!repo.branches.some(branch => branch.name === 'origin/main'));
  const head = repo.head;
  await assert.rejects(service.gitOperation('pull'), /上游分支/);
  assert.equal((await service.refresh()).head, head);
});

test('human and agent checkpoints combine, commit a prefix, and leave later changes unstaged', async t => {
  const { root, service, data } = await fixture(t);
  const initial = await service.open(root); assert.equal(initial.steps.length, 0);
  let repo = await service.saveFile('alpha.txt', 'alpha\nhuman edit\n');
  const first = repo.steps[0]; assert.equal(first.actor, 'human');
  await writeFile(join(root, 'beta.txt'), 'beta\nagent edit\n');
  repo = await service.checkpoint('Agent turn', 'codex');
  const second = repo.steps[1]; assert.equal(second.actor, 'codex');
  const combined = await service.diff([first.id, second.id], 'alpha.txt');
  assert.equal(combined.before, 'alpha\n'); assert.equal(combined.after, 'alpha\nhuman edit\n');
  const combinedOther = await service.diff([first.id, second.id], 'beta.txt');
  assert.equal(combinedOther.before, 'beta\n'); assert.equal(combinedOther.after, 'beta\nagent edit\n');
  repo = await service.commitSteps([first.id], 'Apply human change');
  assert.ok(repo.steps[0].commitSha); assert.equal(repo.steps.find(step => step.id === second.id)?.commitSha, undefined);
  assert.deepEqual(repo.steps.find(step => step.kind === 'commit')?.childStepIds, [first.id]);
  assert.equal(await git(root, 'show', 'HEAD:alpha.txt'), 'alpha\nhuman edit');
  assert.equal(await git(root, 'show', 'HEAD:beta.txt'), 'beta');
  assert.equal(await readFile(join(root, 'beta.txt'), 'utf8'), 'beta\nagent edit\n');
  assert.equal(await git(root, 'diff', '--cached', '--name-only'), '');
  assert.equal(await git(root, 'diff', '--name-only'), 'beta.txt');
  const reopened = new RepositoryService(data); repo = await reopened.open(root);
  assert.equal(repo.steps.length, 3); assert.equal(repo.steps[0].commitSha, await git(root, 'rev-parse', 'HEAD'));
  repo = await reopened.commitSteps([second.id], 'Apply agent change');
  assert.ok(repo.steps.find(step => step.id === second.id)?.commitSha); assert.equal(repo.files.length, 0);
  assert.equal(await git(root, 'rev-list', '--count', 'HEAD'), '3');
});

test('agent checkpoints persist the turn context across reload', async t => {
  const { root, data, service } = await fixture(t);
  await service.open(root);
  await writeFile(join(root, 'gamma.txt'), 'gamma\n');
  const turnContext = { userRequest: 'Add a gamma file', finalAnswer: 'Created gamma.txt.' };
  const repo = await service.checkpoint('Agent turn', 'codex', 'completed', 'agent', turnContext);
  assert.deepEqual(repo.steps[0].turnContext, turnContext);
  const reopened = new RepositoryService(data); const reloaded = await reopened.open(root);
  assert.deepEqual(reloaded.steps[0].turnContext, turnContext);
});

test('Step history boundaries persist independently of later history and distinguish empty from unknown', async t => {
  const { root, data } = await fixture(t);
  let boundary: StepHistoryBoundary | undefined = { messageIds: ['user-1', 'answer-1'], notificationIds: ['tool-1'] };
  let captures = 0;
  const service = new RepositoryService(data, undefined, undefined, undefined, async () => { captures++; return boundary; });
  await service.open(root);
  assert.equal(captures, 0, 'Opening a clean repository does not capture a nonexistent Step.');
  await writeFile(join(root, 'alpha.txt'), 'first answer\n');
  const turnContext = { userRequest: 'Update alpha', finalAnswer: 'Updated alpha.' };
  const first = (await service.checkpoint('First answer', 'codex', 'completed', 'agent', turnContext)).steps[0];
  const expected = structuredClone(boundary);
  boundary.messageIds.push('user-2'); boundary.notificationIds.push('tool-2');
  assert.deepEqual((await service.refresh()).steps[0].historyBoundary, expected, 'The callback value is copied when the Step is saved.');
  const snapshot = await service.snapshotAt(first.id);
  assert.deepEqual(snapshot.historyBoundary, expected); assert.equal(snapshot.createdAt, first.createdAt); assert.deepEqual(snapshot.turnContext, turnContext);
  snapshot.historyBoundary!.messageIds.push('mutated-result');
  assert.deepEqual((await service.snapshotAt(first.id)).historyBoundary, expected);
  await service.checkpoint(); assert.equal(captures, 1, 'An unchanged checkpoint retains the existing boundary.');
  boundary = { messageIds: [], notificationIds: [] };
  const empty = (await service.saveFile('beta.txt', 'empty history\n')).steps.at(-1)!;
  assert.deepEqual(empty.historyBoundary, { messageIds: [], notificationIds: [] });
  boundary = undefined;
  const unknown = (await service.saveFile('gamma.txt', 'unknown history\n')).steps.at(-1)!;
  assert.equal(Object.hasOwn(unknown, 'historyBoundary'), false);
  const reopened = new RepositoryService(data), reloaded = await reopened.open(root);
  assert.deepEqual(reloaded.steps[0].historyBoundary, expected);
  assert.deepEqual(reloaded.steps[1].historyBoundary, { messageIds: [], notificationIds: [] });
  assert.equal(Object.hasOwn(reloaded.steps[2], 'historyBoundary'), false);
  const withoutCallback = (await reopened.saveFile('delta.txt', 'legacy caller\n')).steps.at(-1)!;
  assert.equal(Object.hasOwn(withoutCallback, 'historyBoundary'), false);
});

test('coalesced external Steps update their history boundary with their newest snapshot', async t => {
  const { root, data } = await fixture(t);
  let boundary: StepHistoryBoundary | undefined = { messageIds: ['first'], notificationIds: [] };
  const service = new RepositoryService(data, undefined, undefined, undefined, async () => boundary);
  await service.open(root); await service.setConversation('external-history');
  await writeFile(join(root, 'alpha.txt'), 'external one\n');
  const first = (await service.captureExternalChanges()).steps[0];
  boundary = { messageIds: ['first', 'second'], notificationIds: ['command'] };
  await writeFile(join(root, 'alpha.txt'), 'external two\n');
  const updated = (await service.captureExternalChanges()).steps;
  assert.equal(updated.length, 1); assert.equal(updated[0].id, first.id); assert.notEqual(updated[0].afterTree, first.afterTree);
  assert.deepEqual(updated[0].historyBoundary, boundary);
  boundary = undefined;
  await writeFile(join(root, 'alpha.txt'), 'external three\n');
  assert.equal(Object.hasOwn((await service.captureExternalChanges()).steps[0], 'historyBoundary'), false, 'An unavailable current boundary does not retain a stale earlier boundary.');
});

test('reverting coalesced external edits removes their empty Step and preserves earlier saved work', async t => {
  const { root, data, service } = await fixture(t);
  await service.open(root); await service.setConversation('external-revert');
  const saved = (await service.saveFile('beta.txt', 'saved work\n')).steps[0];
  await writeFile(join(root, 'alpha.txt'), 'temporary external edit\n');
  const edited = await service.captureExternalChanges();
  assert.equal(edited.steps.length, 2);
  assert.equal(edited.steps[1].source, 'external');
  await writeFile(join(root, 'alpha.txt'), 'alpha\n');
  const reverted = await service.captureExternalChanges();
  assert.deepEqual(reverted.steps, [saved]);
  assert.deepEqual(reverted.files.map(file => file.path), ['beta.txt']);
  assert.deepEqual((await service.captureExternalChanges()).steps, [saved]);
  const reopened = new RepositoryService(data);
  assert.deepEqual((await reopened.open(root)).steps, [saved]);
  await reopened.commitSteps([saved.id], 'Commit the retained saved work');
  assert.equal(await git(root, 'status', '--porcelain'), '');
  assert.equal(await git(root, 'show', 'HEAD:alpha.txt'), 'alpha');
  assert.equal(await git(root, 'show', 'HEAD:beta.txt'), 'saved work');
});

test('committing a Step prefix retains its last child history boundary instead of the current conversation', async t => {
  const { root, data } = await fixture(t);
  let boundary: StepHistoryBoundary = { messageIds: ['user-1', 'answer-1'], notificationIds: ['command-1'] };
  const service = new RepositoryService(data, undefined, undefined, undefined, async () => boundary);
  await service.open(root); await service.setConversation('prefix-history');
  await writeFile(join(root, 'alpha.txt'), 'first turn\n');
  const turnContext = { userRequest: 'First request', finalAnswer: 'First answer' };
  const first = (await service.checkpoint('First turn', 'codex', 'completed', 'agent', turnContext)).steps[0];
  boundary = { messageIds: [...boundary.messageIds, 'user-2', 'answer-2'], notificationIds: [...boundary.notificationIds, 'command-2'] };
  const second = (await service.saveFile('beta.txt', 'second turn\n')).steps.at(-1)!;
  const committed = await service.commitSteps([first.id], 'Commit the first turn');
  const commit = committed.steps.find(step => step.kind === 'commit')!;
  assert.deepEqual(commit.historyBoundary, first.historyBoundary);
  assert.deepEqual(committed.steps.find(step => step.id === second.id)?.historyBoundary, second.historyBoundary);
  const snapshot = await service.snapshotAt(commit.id);
  assert.equal(snapshot.tree, first.afterTree); assert.equal(snapshot.createdAt, first.createdAt);
  assert.deepEqual(snapshot.historyBoundary, first.historyBoundary); assert.deepEqual(snapshot.turnContext, turnContext);
  const reloaded = await new RepositoryService(data).open(root);
  assert.deepEqual(reloaded.steps.find(step => step.id === commit.id)?.historyBoundary, first.historyBoundary);
});

test('older Commit cards use their last child boundary, timestamp, and turn context', async t => {
  const { root, data } = await fixture(t);
  const service = new RepositoryService(data, undefined, undefined, undefined, async () => ({ messageIds: ['answer'], notificationIds: [] }));
  await service.open(root);
  await writeFile(join(root, 'alpha.txt'), 'chosen turn\n');
  const turnContext = { userRequest: 'Chosen request', finalAnswer: 'Chosen answer' };
  const child = (await service.checkpoint('Chosen turn', 'codex', 'completed', 'agent', turnContext)).steps[0];
  const repo = await service.commitSteps([child.id], 'Commit the chosen turn'), commit = repo.steps.find(step => step.kind === 'commit')!;
  const internal = service as unknown as { stateFile: string; state: { steps: Step[] } };
  const stored = JSON.parse(await readFile(internal.stateFile, 'utf8'));
  delete stored.steps.find((step: Step) => step.id === commit.id).historyBoundary;
  stored.steps.find((step: Step) => step.id === child.id).createdAt = '2026-01-01T00:00:00.000Z';
  await writeFile(internal.stateFile, JSON.stringify(stored));
  const reopened = new RepositoryService(data); await reopened.open(root);
  const snapshot = await reopened.snapshotAt(commit.id);
  assert.deepEqual(snapshot.historyBoundary, child.historyBoundary);
  assert.equal(snapshot.createdAt, '2026-01-01T00:00:00.000Z'); assert.deepEqual(snapshot.turnContext, turnContext);
  delete stored.steps.find((step: Step) => step.id === child.id).historyBoundary;
  await writeFile(internal.stateFile, JSON.stringify(stored));
  const legacy = new RepositoryService(data); await legacy.open(root);
  assert.equal(Object.hasOwn(await legacy.snapshotAt(commit.id), 'historyBoundary'), false);
  stored.steps = stored.steps.filter((step: Step) => step.id !== commit.id);
  stored.steps[0].historyBoundary = { messageIds: [], notificationIds: [] };
  await writeFile(internal.stateFile, JSON.stringify(stored));
  const regenerated = await new RepositoryService(data).open(root);
  assert.deepEqual(regenerated.steps.find(step => step.kind === 'commit')?.historyBoundary, { messageIds: [], notificationIds: [] });
});

test('branch snapshots replace source history boundaries with the target discussion', async t => {
  const { root, data } = await fixture(t);
  const source = new RepositoryService(data, undefined, undefined, undefined, async () => ({ messageIds: ['source-answer'], notificationIds: [] }));
  await source.open(root); await source.setConversation('source-history');
  await source.saveFile('alpha.txt', 'branch snapshot\n');
  const snapshot = await source.exportBranch();
  const targetPath = join(root, '..', 'branch-target');
  await git(root, 'worktree', 'add', '-b', 'branch-target', targetPath, 'HEAD');
  const targetBoundary = { messageIds: [], notificationIds: [] };
  const target = new RepositoryService(data, undefined, undefined, undefined, async () => targetBoundary);
  await target.open(targetPath); await target.setConversation('target-history');
  const imported = await target.importBranch(snapshot);
  assert.deepEqual(imported.steps[0].historyBoundary, targetBoundary);
  assert.deepEqual(snapshot.steps[0].historyBoundary, { messageIds: ['source-answer'], notificationIds: [] });
  assert.equal(imported.steps[0].afterTree, snapshot.steps[0].afterTree);
  assert.notEqual(imported.steps[0].id, snapshot.steps[0].id);
  const reloaded = await new RepositoryService(data).open(targetPath);
  assert.deepEqual(reloaded.steps[0].historyBoundary, targetBoundary);
});

test('carried and Pull Steps capture the target conversation history boundary', async t => {
  const { root, data, service, remoteHead } = await pullFixture(t);
  const targetPath = join(root, '..', 'target-boundary');
  await git(root, 'worktree', 'add', '-b', 'boundary-target', targetPath, 'HEAD');
  const targetBoundary = { messageIds: ['target-message'], notificationIds: ['target-tool'] };
  const target = new RepositoryService(data, undefined, undefined, undefined, async () => targetBoundary);
  await target.open(targetPath); await target.setConversation('target-history');
  const carried = await target.importCarry(await service.exportCarry());
  assert.deepEqual(carried.steps.at(-1)?.historyBoundary, targetBoundary);
  const pullBoundary = { messageIds: ['before-pull'], notificationIds: ['before-pull-tool'] };
  const pulling = new RepositoryService(data, undefined, undefined, undefined, async () => pullBoundary);
  await pulling.open(root);
  const pulled = await pulling.gitOperation('pull', { remote: 'origin', branch: 'main' });
  const pull = pulled.steps.find(step => step.pull?.head === remoteHead)!;
  assert.deepEqual(pull.historyBoundary, pullBoundary);
  const reloaded = await new RepositoryService(data).open(root);
  assert.deepEqual(reloaded.steps.find(step => step.id === pull.id)?.historyBoundary, pullBoundary);
});

test('staged changes are preserved byte for byte and block Step commits', async t => {
  const { root, service } = await fixture(t);
  await writeFile(join(root, 'alpha.txt'), 'staged version\n'); await git(root, 'add', 'alpha.txt');
  await writeFile(join(root, 'alpha.txt'), 'working version\n');
  const index = await readFile(join(root, '.git/index'));
  const initialHead = await git(root, 'rev-parse', 'HEAD');
  const repo = await service.open(root); assert.equal(repo.steps.length, 1);
  assert.equal((await service.diff([repo.steps[0].id], 'alpha.txt')).after, 'working version\n');
  assert.deepEqual(await readFile(join(root, '.git/index')), index);
  await assert.rejects(service.commitSteps([repo.steps[0].id], 'Do not overwrite index'), /暂存/);
  assert.equal(await git(root, 'show', ':alpha.txt'), 'staged version');
  assert.equal(await git(root, 'rev-parse', 'HEAD'), initialHead);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'working version\n');
});

test('uncheckpointed edits block commits and external commits reconcile pending Steps', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  const repo = await service.saveFile('alpha.txt', 'first\n');
  await writeFile(join(root, 'beta.txt'), 'external\n');
  await assert.rejects(service.commitSteps([repo.steps[0].id], 'Must not include external'), /尚未保存/);
  assert.equal(await git(root, 'show', 'HEAD:alpha.txt'), 'alpha');
  await git(root, 'commit', '--allow-empty', '-m', 'External history change');
  const reconciled = await service.checkpoint();
  assert.ok(reconciled.steps.find(step => step.kind === 'commit' && step.source === 'external'));
  assert.ok(reconciled.steps[0].commitSha);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'first\n');
  assert.equal(await readFile(join(root, 'beta.txt'), 'utf8'), 'external\n');
});

test('noncontiguous previews omit intermediate Steps while commits include the pending prefix', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  let repo = await service.saveFile('alpha.txt', 'alpha\nfirst\n');
  repo = await service.saveFile('beta.txt', 'beta\nomitted\n');
  repo = await service.saveFile('gamma.txt', 'third\n');
  const selected = [repo.steps[0].id, repo.steps[2].id];
  const omitted = await service.diff(selected, 'beta.txt');
  assert.equal(omitted.before, 'beta\n'); assert.equal(omitted.after, 'beta\n');
  assert.equal((await service.diff(selected, 'gamma.txt')).after, 'third\n');
  const later = await service.saveFile('later.txt', 'later change\n');
  repo = await service.commitSteps(selected.reverse(), 'Include preceding Steps');
  assert.ok(repo.steps.slice(0, 3).every(step => step.commitSha === repo.head));
  assert.equal(repo.steps[3].kind, 'commit');
  assert.equal(repo.steps[4].commitSha, undefined);
  assert.equal(repo.steps[4].baseHead, repo.head);
  assert.equal(await git(root, 'show', 'HEAD:beta.txt'), 'beta\nomitted');
  assert.equal(await git(root, 'diff', '--cached', '--name-only'), '');
  assert.equal((await service.diff([later.steps[3].id], 'later.txt')).after, 'later change\n');
});

test('deleteBranch removes a local branch and reports merge and tracking state', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  const tree = await git(root, 'rev-parse', 'HEAD^{tree}');
  const ahead = await git(root, 'commit-tree', tree, '-p', 'HEAD', '-m', 'ahead of main');
  await git(root, 'branch', 'feature/merged');
  await git(root, 'update-ref', 'refs/heads/feature/unmerged', ahead);
  let repo = await service.refresh();
  const merged = repo.branches.find(branch => branch.name === 'feature/merged');
  const unmerged = repo.branches.find(branch => branch.name === 'feature/unmerged');
  assert.equal(merged?.remote, false); assert.equal(merged?.merged, true); assert.equal(merged?.upstream, undefined);
  assert.equal(unmerged?.merged, false);
  repo = await service.deleteBranch('feature/merged');
  assert.ok(!repo.branches.some(branch => branch.name === 'feature/merged'));
  assert.ok(repo.branches.some(branch => branch.name === 'feature/unmerged'));
  await assert.rejects(service.deleteBranch('feature/merged'), /不存在/);
});

test('deleteBranch can also delete the tracked remote branch', async t => {
  const { root, service } = await fixture(t);
  const remote = join(dirnameForTest(root), 'remote.git');
  await git(root, 'init', '--bare', remote);
  await git(root, 'remote', 'add', 'origin', remote);
  await service.open(root);
  await git(root, 'branch', 'feature/remote');
  await git(root, 'push', '--set-upstream', 'origin', 'feature/remote');
  let repo = await service.refresh();
  assert.equal(repo.branches.find(branch => branch.name === 'feature/remote')?.upstream, 'origin/feature/remote');
  repo = await service.deleteBranch('feature/remote', { deleteRemote: true });
  assert.ok(!repo.branches.some(branch => branch.name === 'feature/remote'));
  assert.ok(!repo.branches.some(branch => branch.name === 'origin/feature/remote'));
  assert.equal(await git(root, '--git-dir', remote, 'branch', '--list', 'feature/remote'), '');
});

test('deleteBranch does not fail when the tracked remote branch was already removed', async t => {
  const { root, service } = await fixture(t);
  const remote = join(dirnameForTest(root), 'remote.git');
  await git(root, 'init', '--bare', remote);
  await git(root, 'remote', 'add', 'origin', remote);
  await service.open(root);
  await git(root, 'branch', 'feature/already-removed');
  await git(root, 'push', '--set-upstream', 'origin', 'feature/already-removed');
  await git(root, '--git-dir', remote, 'branch', '-D', 'feature/already-removed');
  const repo = await service.deleteBranch('feature/already-removed', { deleteRemote: true });
  assert.ok(!repo.branches.some(branch => branch.name === 'feature/already-removed'));
});

test('committing only the latest Step automatically includes all earlier uncommitted Steps', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  await service.saveFile('alpha.txt', 'first change\n');
  const before = await service.saveFile('beta.txt', 'second change\n');
  const repo = await service.commitSteps([before.steps[1].id], 'Commit preceding Steps together');
  assert.ok(repo.steps.every(step => step.commitSha === repo.head));
  assert.equal(repo.files.length, 0);
  assert.equal(await git(root, 'show', 'HEAD:alpha.txt'), 'first change');
  assert.equal(await git(root, 'show', 'HEAD:beta.txt'), 'second change');
  assert.equal(await git(root, 'rev-list', '--count', 'HEAD'), '2');
  await assert.rejects(service.commitSteps([repo.steps[0].id], 'Already committed'), /已经提交/);
});

test('rename, deletion, binary, untracked and ignored files have truthful snapshots', async t => {
  const { root, service } = await fixture(t);
  await writeFile(join(root, '.gitignore'), 'ignored.txt\n'); await git(root, 'add', '.gitignore'); await git(root, 'commit', '-m', 'Ignore fixture');
  await service.open(root);
  await rename(join(root, 'alpha.txt'), join(root, 'renamed.txt')); await rm(join(root, 'beta.txt'));
  await writeFile(join(root, 'image.bin'), Buffer.from([0, 1, 2, 255]));
  await writeFile(join(root, 'ignored.txt'), 'ignored');
  const repo = await service.checkpoint('Rename and binary', 'codex'); const step = repo.steps[0];
  assert.ok(step.files.some(file => file.path === 'renamed.txt' && file.status === 'R'));
  assert.ok(step.files.some(file => file.path === 'beta.txt' && file.status === 'D'));
  assert.ok(!repo.filePaths.includes('ignored.txt'));
  const renamed = await service.diff([step.id], 'renamed.txt'); assert.equal(renamed.before, 'alpha\n'); assert.equal(renamed.after, 'alpha\n');
  assert.equal((await service.diff([step.id], 'image.bin')).binary, true);
  await assert.rejects(service.readFile('image.bin'), /二进制/);
  await service.commitSteps([step.id], 'Commit snapshot');
  assert.equal(await git(root, 'status', '--porcelain'), '');
});

test('the repository ignores a node_modules symlink without hiding ordinary source symlinks from Steps', async t => {
  const { root, service } = await fixture(t);
  await writeFile(join(root, '.gitignore'), 'node_modules\n');
  await git(root, 'add', '.gitignore'); await git(root, 'commit', '-m', 'Ignore dependency directory links');
  await symlink(join(root, 'alpha.txt'), join(root, 'node_modules'));
  await symlink(join(root, 'alpha.txt'), join(root, 'alpha-link.txt'));
  await service.open(root);
  const repo = await service.checkpoint('Capture source link', 'human');
  assert.ok(!repo.filePaths.includes('node_modules'));
  assert.ok(!repo.steps.flatMap(step => step.files).some(file => file.path === 'node_modules'));
  assert.ok(repo.steps.flatMap(step => step.files).some(file => file.path === 'alpha-link.txt'));
  assert.equal(await git(root, 'check-ignore', '-q', 'node_modules').then(() => 'ignored', () => 'visible'), 'ignored');
  assert.equal(await git(root, 'check-ignore', '-q', 'alpha-link.txt').then(() => 'ignored', () => 'visible'), 'visible');
});

test('empty repositories support the first Step and initial commit', async t => {
  const { root, service } = await fixture(t, false);
  let repo = await service.open(root); assert.equal(repo.head, ''); assert.equal(repo.commits.length, 0);
  repo = await service.saveFile('README.md', '# First\n');
  const step = repo.steps[0]; assert.equal((await service.diff([step.id], 'README.md')).before, '');
  repo = await service.commitSteps([step.id], 'Initial commit');
  assert.ok(repo.head); assert.equal(repo.files.length, 0); assert.equal(await git(root, 'show', 'HEAD:README.md'), '# First');
});

test('path boundaries, symlink escapes and oversized edits are rejected', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  await writeFile(join(dirnameForTest(root), 'outside.txt'), 'private');
  await symlink(join(dirnameForTest(root), 'outside.txt'), join(root, 'escape.txt'));
  await assert.rejects(service.readFile('../outside.txt'), /路径/);
  await assert.rejects(service.readFile('.git/config'), /路径/);
  await assert.rejects(service.readFile('escape.txt'), /符号链接/);
  await assert.rejects(service.saveFile('escape.txt', 'changed'), /符号链接/);
  assert.equal(await readFile(join(dirnameForTest(root), 'outside.txt'), 'utf8'), 'private');
  await assert.rejects(service.saveFile('large.txt', 'x'.repeat(5 * 1024 * 1024 + 1)), /5 MiB/);
});
function dirnameForTest(path: string) { return join(path, '..'); }

test('serialized saves produce distinct Steps and comments persist without creating new Steps', async t => {
  const { root, data, service } = await fixture(t); await service.open(root);
  await Promise.all([service.saveFile('alpha.txt', 'one\n'), service.saveFile('alpha.txt', 'two\n')]);
  let repo = await service.refresh(); assert.equal(repo.steps.length, 2);
  repo = await service.checkpoint(); assert.equal(repo.steps.length, 2);
  repo = await service.updateStepComments([repo.steps[1].id], [{ path: 'alpha.txt', comment: 'Updates the message to the final wording.' }]);
  assert.equal(repo.steps[1].files[0].commentSource, 'model');
  const reopened = await new RepositoryService(data).open(root);
  assert.equal(reopened.steps[1].files[0].comment, 'Updates the message to the final wording.');
  const refs = await git(root, 'for-each-ref', '--format=%(objecttype)', 'refs/agent-git');
  assert.ok(refs.split('\n').every(type => type === 'tree'));
});

test('Step renaming preserves snapshots and requires an explicit override for agent titles', async t => {
  const { root, data, service } = await fixture(t); await service.open(root);
  let repo = await service.saveFile('alpha.txt', 'renamed\n');
  const human = repo.steps[0];
  repo = await service.renameStep(human.id, 'Describe the local change');
  assert.equal(repo.steps[0].title, 'Describe the local change');
  assert.equal(repo.steps[0].beforeTree, human.beforeTree);
  assert.equal(repo.steps[0].afterTree, human.afterTree);
  await assert.rejects(service.renameStep(human.id, 'two\nlines'), /单行/);
  await writeFile(join(root, 'beta.txt'), 'agent\n');
  repo = await service.checkpoint('Agent change', 'codex');
  await assert.rejects(service.renameStep(repo.steps[1].id, 'Rename agent'), /人工 Step/);
  const agent = repo.steps[1];
  repo = await service.renameStep(agent.id, 'Summarize the agent change through MCP', true);
  assert.equal(repo.steps[1].actor, 'codex');
  assert.equal(repo.steps[1].beforeTree, agent.beforeTree);
  assert.equal(repo.steps[1].afterTree, agent.afterTree);
  const reopened = await new RepositoryService(data).open(root);
  assert.equal(reopened.steps[0].title, 'Describe the local change');
  assert.equal(reopened.steps[1].title, 'Summarize the agent change through MCP');
});

test('branch operations reject dirty and pending state and preserve history per branch', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  let repo = await service.saveFile('alpha.txt', 'branch change\n');
  await assert.rejects(service.createBranch('feature'), /未提交 Step/);
  repo = await service.commitSteps([repo.steps[0].id], 'Main step');
  repo = await service.createBranch('feature'); assert.equal(repo.branch, 'feature'); assert.equal(repo.steps.length, 0);
  repo = await service.saveFile('beta.txt', 'feature change\n');
  await assert.rejects(service.checkoutBranch('main'), /未提交 Step/);
  await service.commitSteps([repo.steps[0].id], 'Feature step');
  repo = await service.checkoutBranch('main'); assert.equal(repo.branch, 'main'); assert.equal(repo.steps.length, 2);
  assert.equal(await readFile(join(root, 'beta.txt'), 'utf8'), 'beta\n');
});

test('carrying to an isolated worktree creates one Step and preserves source files, index, and Steps', async t => {
  const { root, data, service } = await fixture(t);
  const targetPath = join(root, '..', 'target');
  await git(root, 'worktree', 'add', '-b', 'agent-git/conversation-test', targetPath, 'HEAD');
  await service.open(root); await service.setConversation('source-thread');
  await service.saveFile('alpha.txt', 'first human change\n');
  await service.saveFile('alpha.txt', 'second human change\n');
  await writeFile(join(root, 'beta.txt'), 'staged source version\n'); await git(root, 'add', 'beta.txt');
  await writeFile(join(root, 'beta.txt'), 'working source version\n');
  await writeFile(join(root, 'new.bin'), Buffer.from([0, 1, 2, 255]));
  const sourceSteps = (await service.refresh()).steps;
  const sourceHead = await git(root, 'rev-parse', 'HEAD');
  const sourceIndex = await readFile(join(root, '.git/index'));
  const carry = await service.exportCarry();
  const target = new RepositoryService(data);
  await target.open(targetPath); await target.setConversation('target-thread');
  const targetHead = await git(targetPath, 'rev-parse', 'HEAD');
  let repo = await target.importCarry(carry);
  assert.equal(repo.steps.length, 1);
  const step = repo.steps[0];
  assert.equal(step.actor, 'human'); assert.equal(step.conversationId, 'target-thread');
  assert.equal(step.conflict, undefined); assert.equal(step.title, '从 main 携带的改动');
  assert.equal((await target.diff([step.id], 'alpha.txt')).after, 'second human change\n');
  assert.equal(await readFile(join(targetPath, 'beta.txt'), 'utf8'), 'working source version\n');
  assert.deepEqual(await readFile(join(targetPath, 'new.bin')), Buffer.from([0, 1, 2, 255]));
  assert.equal(await git(targetPath, 'diff', '--cached', '--name-only'), '');
  assert.equal(await git(targetPath, 'rev-parse', 'HEAD'), targetHead);
  assert.equal(await git(root, 'rev-parse', 'HEAD'), sourceHead);
  assert.deepEqual(await readFile(join(root, '.git/index')), sourceIndex);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'second human change\n');
  assert.equal(await readFile(join(root, 'beta.txt'), 'utf8'), 'working source version\n');
  assert.deepEqual((await service.refresh()).steps, sourceSteps);
  const reopened = new RepositoryService(data); repo = await reopened.open(targetPath);
  assert.equal(repo.steps.length, 1); assert.equal(repo.steps[0].id, step.id);
  repo = await reopened.commitSteps([step.id], 'Commit carried workspace changes');
  assert.ok(repo.steps[0].commitSha);
  assert.equal(await git(root, 'rev-parse', 'HEAD'), sourceHead);
});

test('a conflicting carry records the actual conflict snapshot and leaves both Git indexes usable', async t => {
  const { root, data, service } = await fixture(t);
  const targetPath = join(root, '..', 'target');
  await git(root, 'worktree', 'add', '--detach', targetPath, 'HEAD');
  await writeFile(join(targetPath, 'alpha.txt'), 'target branch change\n');
  await git(targetPath, 'add', '.'); await git(targetPath, 'commit', '-m', 'Change target branch');
  await service.open(root); await service.saveFile('alpha.txt', 'source uncommitted change\n');
  const carry = await service.exportCarry();
  const target = new RepositoryService(data); await target.open(targetPath); await target.setConversation('target-thread');
  const repo = await target.importCarry(carry);
  assert.equal(repo.steps.length, 1);
  const step = repo.steps[0]; assert.equal(step.conflict, true);
  assert.deepEqual((step as unknown as { conflictFiles: string[] }).conflictFiles, ['alpha.txt']);
  assert.ok(step.files.some(file => file.path === 'alpha.txt'));
  const text = await readFile(join(targetPath, 'alpha.txt'), 'utf8');
  assert.match(text, /<<<<<<< /); assert.match(text, /target branch change/); assert.match(text, /source uncommitted change/);
  assert.notEqual(step.beforeTree, step.afterTree);
  assert.equal((await target.diff([step.id], 'alpha.txt')).after, text);
  assert.equal(await git(targetPath, 'ls-files', '--unmerged'), '');
  assert.equal(await git(targetPath, 'diff', '--cached', '--name-only'), '');
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'source uncommitted change\n');
  assert.equal((await new RepositoryService(data).open(targetPath)).steps[0].conflict, true);
});

test('a carried text conflict can only be committed together with recorded resolutions for every path', async t => {
  const { root, data, service } = await fixture(t);
  const targetPath = join(root, '..', 'target');
  await git(root, 'worktree', 'add', '-b', 'conversation-target', targetPath, 'HEAD');
  await writeFile(join(targetPath, 'alpha.txt'), 'target alpha\n');
  await writeFile(join(targetPath, 'beta.txt'), 'target beta\n');
  await git(targetPath, 'add', '.'); await git(targetPath, 'commit', '-m', 'Change target files');
  await service.open(root);
  await service.saveFile('alpha.txt', 'source alpha\n'); await service.saveFile('beta.txt', 'source beta\n');
  const target = new RepositoryService(data); await target.open(targetPath);
  let repo = await target.importCarry(await service.exportCarry());
  const conflict = repo.steps[0], head = repo.head;
  const indexPath = resolve(targetPath, await git(targetPath, 'rev-parse', '--git-path', 'index'));
  const index = await readFile(indexPath);
  assert.deepEqual(conflict.conflictFiles, ['alpha.txt', 'beta.txt']);
  await assert.rejects(target.commitSteps([conflict.id], 'Reject unresolved carry'), /冲突/);
  repo = await target.saveFile('unrelated.txt', 'A separate edit is not a resolution.\n');
  await assert.rejects(target.commitSteps(repo.steps.map(step => step.id), 'Reject unrelated resolution'), /冲突/);
  const alphaConflict = await readFile(join(targetPath, 'alpha.txt'), 'utf8');
  const betaConflict = await readFile(join(targetPath, 'beta.txt'), 'utf8');
  repo = await target.saveFile('alpha.txt', 'resolved alpha\n');
  await assert.rejects(target.commitSteps(repo.steps.map(step => step.id), 'Reject partial resolution'), /冲突/);
  const incomplete = betaConflict.split('\n').filter(line => !line.startsWith('<<<<<<<')).join('\n');
  repo = await target.saveFile('beta.txt', incomplete);
  await assert.rejects(target.commitSteps(repo.steps.map(step => step.id), 'Reject remaining conflict markers'), /冲突/);
  assert.equal(await git(targetPath, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(await readFile(indexPath), index);
  assert.ok((await target.refresh()).steps.every(step => !step.commitSha));
  await writeFile(join(targetPath, 'beta.txt'), 'resolved beta\n');
  repo = await target.checkpoint('Resolve the remaining conflict', 'codex');
  await assert.rejects(target.commitSteps([conflict.id], 'Reject old unresolved snapshot'), /冲突/);
  const reopened = new RepositoryService(data); repo = await reopened.open(targetPath);
  repo = await reopened.commitSteps(repo.steps.map(step => step.id), 'Resolve carried text conflicts');
  assert.ok(repo.steps.every(step => !!step.commitSha));
  assert.equal(await git(targetPath, 'show', 'HEAD:alpha.txt'), 'resolved alpha');
  assert.equal(await git(targetPath, 'show', 'HEAD:beta.txt'), 'resolved beta');
  assert.equal((await reopened.diff([conflict.id], 'alpha.txt')).after, alphaConflict);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'source alpha\n');
});

test('custom carry conflict marker widths remain guarded while a recorded file deletion can resolve a text conflict', async t => {
  const { root, data, service } = await fixture(t);
  await writeFile(join(root, '.gitattributes'), 'alpha.txt conflict-marker-size=12\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Configure conflict markers');
  const targetPath = join(root, '..', 'target');
  await git(root, 'worktree', 'add', '-b', 'conversation-target', targetPath, 'HEAD');
  await writeFile(join(targetPath, 'alpha.txt'), 'target alpha\n');
  await git(targetPath, 'add', '.'); await git(targetPath, 'commit', '-m', 'Change target text');
  await service.open(root); await service.saveFile('alpha.txt', 'source alpha\n');
  const target = new RepositoryService(data); await target.open(targetPath);
  let repo = await target.importCarry(await service.exportCarry());
  assert.match(await readFile(join(targetPath, 'alpha.txt'), 'utf8'), /^<{12} /m);
  await assert.rejects(target.commitSteps(repo.steps.map(step => step.id), 'Reject custom conflict markers'), /冲突/);
  await rm(join(targetPath, 'alpha.txt'));
  repo = await target.checkpoint('Resolve text conflict by deleting the file', 'codex');
  repo = await target.commitSteps(repo.steps.map(step => step.id), 'Remove conflicted file');
  assert.ok(repo.steps.every(step => !!step.commitSha));
  await assert.rejects(git(targetPath, 'show', 'HEAD:alpha.txt'));
});

test('marker-free binary and modify-delete carry conflicts stay blocked after subsequent edits', async t => {
  const { root, data, service } = await fixture(t);
  await writeFile(join(root, 'asset.bin'), Buffer.from([0, 1, 2]));
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Add binary fixture');
  const targetPath = join(root, '..', 'target');
  await git(root, 'worktree', 'add', '-b', 'conversation-target', targetPath, 'HEAD');
  await writeFile(join(targetPath, 'asset.bin'), Buffer.from([0, 3, 4]));
  await rm(join(targetPath, 'alpha.txt'));
  await git(targetPath, 'add', '.'); await git(targetPath, 'commit', '-m', 'Change target binary and remove text');
  await service.open(root);
  await writeFile(join(root, 'asset.bin'), Buffer.from([0, 5, 6]));
  await service.saveFile('alpha.txt', 'source text modification\n');
  const target = new RepositoryService(data); await target.open(targetPath);
  let repo = await target.importCarry(await service.exportCarry());
  const head = repo.head;
  assert.deepEqual(repo.steps[0].conflictFiles, ['alpha.txt', 'asset.bin']);
  assert.doesNotMatch(await readFile(join(targetPath, 'alpha.txt'), 'utf8'), /<<<<<<<|=======|>>>>>>>/);
  await assert.rejects(target.commitSteps(repo.steps.map(step => step.id), 'Reject marker-free conflicts'), /冲突/);
  await writeFile(join(targetPath, 'asset.bin'), Buffer.from([0, 7, 8]));
  await writeFile(join(targetPath, 'alpha.txt'), 'A later text edit is not explicit structural resolution.\n');
  repo = await target.checkpoint('Attempt binary and structural resolution', 'codex');
  await assert.rejects(target.commitSteps(repo.steps.map(step => step.id), 'Reject unconfirmed structural resolutions'), /冲突/);
  assert.equal(await git(targetPath, 'rev-parse', 'HEAD'), head);
  assert.equal(await git(targetPath, 'diff', '--cached', '--name-only'), '');
});

test('carrying rejects a dirty destination or invalid snapshot without manufacturing a conflict Step', async t => {
  const { root, data, service } = await fixture(t);
  const targetPath = join(root, '..', 'target'); await git(root, 'worktree', 'add', '--detach', targetPath, 'HEAD');
  await service.open(root); await service.saveFile('alpha.txt', 'source\n'); const carry = await service.exportCarry();
  const target = new RepositoryService(data); await target.open(targetPath);
  await assert.rejects(target.importCarry({ ...carry, tree: 'a'.repeat(40) }));
  assert.equal((await target.refresh()).steps.length, 0);
  await writeFile(join(targetPath, 'beta.txt'), 'independent edit\n');
  await assert.rejects(target.importCarry(carry), /未提交 Step/);
  assert.equal(await readFile(join(targetPath, 'beta.txt'), 'utf8'), 'independent edit\n');
  assert.equal((await target.refresh()).steps.length, 0);
});

test('carrying merges only uncommitted edits and preserves target branch history', async t => {
  const { root, data, service } = await fixture(t);
  const targetPath = join(root, '..', 'target'); await git(root, 'worktree', 'add', '--detach', targetPath, 'HEAD');
  await writeFile(join(targetPath, 'target-only.txt'), 'target history\n');
  await git(targetPath, 'add', '.'); await git(targetPath, 'commit', '-m', 'Preserve target work');
  await writeFile(join(root, 'source-only.txt'), 'source history\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Keep source commit separate');
  await service.open(root); await service.saveFile('alpha.txt', 'pending work\n');
  const target = new RepositoryService(data); await target.open(targetPath);
  const repo = await target.importCarry(await service.exportCarry());
  assert.equal(repo.steps.length, 1);
  assert.deepEqual(repo.steps[0].files.map(file => file.path), ['alpha.txt']);
  assert.equal(await readFile(join(targetPath, 'target-only.txt'), 'utf8'), 'target history\n');
  await assert.rejects(readFile(join(targetPath, 'source-only.txt')), { code: 'ENOENT' });
  assert.equal(await git(targetPath, 'diff', '--cached', '--name-only'), '');
});

test('binary carry conflicts retain the conflicted path even when target bytes are unchanged', async t => {
  const { root, data, service } = await fixture(t);
  await writeFile(join(root, 'asset.bin'), Buffer.from([0, 1, 2]));
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Add binary fixture');
  const targetPath = join(root, '..', 'target'); await git(root, 'worktree', 'add', '--detach', targetPath, 'HEAD');
  const targetBytes = Buffer.from([0, 3, 4]);
  await writeFile(join(targetPath, 'asset.bin'), targetBytes); await git(targetPath, 'add', '.'); await git(targetPath, 'commit', '-m', 'Update target binary');
  await service.open(root); await writeFile(join(root, 'asset.bin'), Buffer.from([0, 5, 6]));
  const target = new RepositoryService(data); await target.open(targetPath);
  const repo = await target.importCarry(await service.exportCarry());
  assert.equal(repo.steps.length, 1); assert.equal(repo.steps[0].conflict, true);
  assert.ok(repo.steps[0].files.some(file => file.path === 'asset.bin' && file.status === 'U'));
  assert.deepEqual(await readFile(join(targetPath, 'asset.bin')), targetBytes);
  assert.equal(await git(targetPath, 'diff', '--cached', '--name-only'), '');
  await assert.rejects(target.commitSteps(repo.steps.map(step => step.id), 'Reject unresolved binary carry'), /冲突/);
  await writeFile(join(targetPath, 'asset.bin'), Buffer.from([0, 7, 8]));
  const resolution = await target.checkpoint('Attempt binary resolution', 'codex');
  await assert.rejects(target.commitSteps(resolution.steps.map(step => step.id), 'Reject unconfirmed binary resolution'), /冲突/);
});

test('a failed commit leaves the Step history, worktree, HEAD and staged contents untouched', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  const repo = await service.saveFile('alpha.txt', 'pending\n');
  const head = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'config', 'commit.gpgsign', 'true');
  await git(root, 'config', 'gpg.format', 'ssh');
  await git(root, 'config', 'user.signingkey', join(root, 'missing-signing-key'));
  await assert.rejects(service.commitSteps([repo.steps[0].id], 'Signing must succeed'));
  assert.equal(await git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(await git(root, 'diff', '--cached', '--name-only'), '');
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'pending\n');
  assert.equal((await service.refresh()).steps[0].commitSha, undefined);
});

test('a per-commit signing choice overrides Git configuration without changing it', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  const repo = await service.saveFile('alpha.txt', 'pending\n');
  await git(root, 'config', 'commit.gpgsign', 'true');
  await git(root, 'config', 'gpg.format', 'ssh');
  await git(root, 'config', 'user.signingkey', '');
  await git(root, 'config', 'gpg.ssh.defaultKeyCommand', '');
  await assert.rejects(service.commitSteps([repo.steps[0].id], 'Require valid signing settings', true));
  const committed = await service.commitSteps([repo.steps[0].id], 'Commit without an unavailable signing key', false);
  assert.equal(committed.steps.find(step => step.id === repo.steps[0].id)?.commitSha, committed.head);
  assert.doesNotMatch(await git(root, 'cat-file', 'commit', 'HEAD'), /^gpgsig /m);
  assert.equal(await git(root, 'config', '--get', 'commit.gpgsign'), 'true');
  assert.equal(await git(root, 'diff', '--cached', '--name-only'), '');
  const next = await service.saveFile('alpha.txt', 'pending again\n');
  const step = next.steps.find(step => !step.commitSha)!;
  await git(root, 'config', 'commit.gpgsign', 'false');
  await assert.rejects(service.commitSteps([step.id], 'Explicit signing must not fall back to unsigned', true));
  assert.equal(await git(root, 'rev-parse', 'HEAD'), committed.head);
  assert.equal((await service.refresh()).steps.find(item => item.id === step.id)?.commitSha, undefined);
  await assert.rejects(service.commitSteps([step.id], 'Reject malformed signing choices', 'false' as never), /Invalid commit signing option/);
});

test('RepositoryService.commitSteps produces a verifiable SSH signature when signing is enabled', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  const repo = await service.saveFile('alpha.txt', 'signed content\n');
  // Keep key material outside the work tree so it is not treated as an unsaved change.
  const keys = await mkdtemp(join(tmpdir(), 'agent-git-signing-'));
  t.after(() => rm(keys, { recursive: true, force: true }));
  // Generate a disposable SSH key pair used only for this local fixture; it is never registered anywhere.
  const keyPath = join(keys, 'signing-key');
  await exec('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'test@example.invalid', '-f', keyPath]);
  const publicKey = (await readFile(`${keyPath}.pub`, 'utf8')).trim();
  // Build the local trust store that git verify-commit consults for SSH signatures.
  const allowedSigners = join(keys, 'allowed-signers');
  await writeFile(allowedSigners, `test@example.invalid ${publicKey}\n`);
  await git(root, 'config', 'commit.gpgsign', 'true');
  await git(root, 'config', 'gpg.format', 'ssh');
  // Pin the SSH signing program so the disposable key does not inherit a global custom signer.
  await git(root, 'config', 'gpg.ssh.program', 'ssh-keygen');
  await git(root, 'config', 'user.signingkey', `${keyPath}.pub`);
  await git(root, 'config', 'gpg.ssh.allowedSignersFile', allowedSigners);
  const committed = await service.commitSteps([repo.steps[0].id], 'Produce a signed commit');
  // RepositoryService.commitSteps uses commit-tree with -S; confirm the resulting object carries a valid signature.
  // git verify-commit exits zero only when the signature validates against the allowed signers file.
  await git(root, 'verify-commit', committed.head);
  assert.equal(await git(root, 'show', '-s', '--format=%G?', committed.head), 'G');
  assert.equal(await git(root, 'show', '-s', '--format=%GS', committed.head), 'test@example.invalid');
});

test('saving a stale editor rejects overwriting external edits or deletion', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  const expected = await service.readFile('alpha.txt');
  await writeFile(join(root, 'alpha.txt'), 'external version\n');
  await assert.rejects(service.saveFile('alpha.txt', 'editor version\n', expected), /编辑器外/);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'external version\n');
  await rm(join(root, 'alpha.txt'));
  await assert.rejects(service.saveFile('alpha.txt', 'resurrected\n', expected), /编辑器外/);
  await assert.rejects(readFile(join(root, 'alpha.txt')), /ENOENT/);
  await writeFile(join(root, 'new.txt'), 'another editor created this\n');
  await assert.rejects(service.saveFile('new.txt', 'mine\n', null), /编辑器外/);
  assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), 'another editor created this\n');
});

test('an edit arriving after the pre-save checkpoint is preserved on disk', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  const internal = service as unknown as { checkpointInternal(...args: unknown[]): Promise<void> };
  const original = internal.checkpointInternal.bind(service); let injected = false;
  internal.checkpointInternal = async (...args) => {
    await original(...args);
    if (!injected) { injected = true; await writeFile(join(root, 'alpha.txt'), 'concurrent external edit\n'); }
  };
  await assert.rejects(service.saveFile('alpha.txt', 'editor version\n', 'alpha\n'), /保存期间/);
  assert.equal(await readFile(join(root, 'alpha.txt'), 'utf8'), 'concurrent external edit\n');
  const repo = await service.checkpoint('Capture preserved edit');
  assert.equal((await service.diff([repo.steps[0].id], 'alpha.txt')).after, 'concurrent external edit\n');
});

test('staging between the first index validation and lock acquisition cannot be overwritten', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  const repo = await service.saveFile('alpha.txt', 'selected step\n');
  const head = await git(root, 'rev-parse', 'HEAD');
  const internal = service as unknown as { assertUnstaged(tree: string): Promise<void> };
  const original = internal.assertUnstaged.bind(service); let injected = false;
  internal.assertUnstaged = async tree => {
    await original(tree);
    if (!injected) {
      injected = true;
      await writeFile(join(root, 'staged-only.txt'), 'external staged content\n');
      await git(root, 'add', 'staged-only.txt');
      await rm(join(root, 'staged-only.txt'));
    }
  };
  await assert.rejects(service.commitSteps([repo.steps[0].id], 'Do not drop staged content'), /暂存/);
  assert.equal(await git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(await git(root, 'show', ':staged-only.txt'), 'external staged content');
  assert.equal((await service.refresh()).steps[0].commitSha, undefined);
});

test('successful commit cleanup preserves a new index lock owned by another Git writer', async t => {
  const { root, service } = await fixture(t); await service.open(root);
  const repo = await service.saveFile('alpha.txt', 'selected step\n');
  const internal = service as unknown as { persist(): Promise<void> };
  const original = internal.persist.bind(service);
  const lockPath = join(root, '.git/index.lock');
  let externalHandle: Awaited<ReturnType<typeof open>> | undefined;
  internal.persist = async () => {
    externalHandle = await open(lockPath, 'wx');
    await externalHandle.writeFile('Owned by another Git writer.\n');
    await original();
  };
  try {
    const result = await service.commitSteps([repo.steps[0].id], 'Preserve external writer lock');
    assert.ok(result.steps[0].commitSha);
    assert.equal(await readFile(lockPath, 'utf8'), 'Owned by another Git writer.\n');
    assert.equal(await git(root, 'show', 'HEAD:alpha.txt'), 'selected step');
  } finally { await externalHandle?.close(); }
});

test('repository localization affects new labels and diagnostics without rewriting saved history', async t => {
  const { root, service } = await fixture(t);
  await service.open(root);
  setLocale('en');
  let repo = await service.saveFile('alpha.txt', 'English edit\n');
  assert.equal(repo.steps[0].title, 'Edit alpha.txt');
  setLocale('de');
  repo = await service.saveFile('beta.txt', 'German edit\n');
  assert.equal(repo.steps[0].title, 'Edit alpha.txt');
  assert.equal(repo.steps[1].title, 'beta.txt bearbeiten');
  await assert.rejects(service.readFile('../outside.txt'), /Dateipfad/);
  await writeFile(join(root, 'binary.bin'), Buffer.from([0, 1, 2]));
  repo = await service.checkpoint();
  assert.equal(repo.steps[2].title, 'Änderungen im Arbeitsbereich speichern');
  assert.equal((await service.diff([repo.steps[2].id], 'binary.bin')).after, '[Binärdatei]');
  assert.equal(await service.readFile('alpha.txt'), 'English edit\n');
  setLocale('zh-CN');
  await assert.rejects(service.readFile('binary.bin'), /二进制/);
});

test('a pending Pull Step counts as pulled: the behind badge clears and the default-branch sync is not offered again', async t => {
  const { root, data, service } = await fixture(t);
  const remote = join(data, 'remote.git'), publisher = join(data, 'publisher');
  await mkdir(data, { recursive: true }); await git(root, 'init', '--bare', '-b', 'main', remote);
  await git(root, 'remote', 'add', 'origin', remote); await git(root, 'push', '-u', 'origin', 'main');
  await service.open(root);
  // A local Step makes the next pull a snapshot Pull Step instead of a fast-forward, so HEAD does not move.
  await service.saveFile('alpha.txt', 'local work\n');
  await git(root, 'clone', '--', remote, publisher);
  await git(publisher, 'config', 'user.name', 'Publisher'); await git(publisher, 'config', 'user.email', 'publisher@example.invalid'); await git(publisher, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(publisher, 'beta.txt'), 'remote one\n'); await git(publisher, 'commit', '-am', 'Remote one');
  await writeFile(join(publisher, 'gamma.txt'), 'remote two\n'); await git(publisher, 'add', '.'); await git(publisher, 'commit', '-m', 'Remote two'); await git(publisher, 'push', 'origin', 'main');
  const fetched = await service.gitOperation('fetch');
  assert.equal(fetched.behind, 2);
  const head = await git(root, 'rev-parse', 'HEAD');
  const pulled = await service.gitOperation('pull');
  assert.ok(pulled.steps.some(step => step.pull && !step.commitSha), 'Pulling with local work records a Pull Step.');
  assert.equal(await git(root, 'rev-parse', 'HEAD'), head, 'HEAD is unchanged until the Pull Step is committed.');
  assert.equal(pulled.behind, 0, 'The remote commits are already in the pending Pull Step, so nothing is left to pull.');
  assert.equal((await service.refresh()).behind, 0);
  assert.equal(await service.baseStatus('feature'), undefined, 'The default-branch sync prompt does not reappear for commits already pulled.');
});

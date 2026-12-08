import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { parseGitHubRemote, parsePullRequests, validatePullRequestInput } from '../src/main/github';
import { setLocale } from '../src/main/i18n';

beforeEach(() => setLocale('en'));

test('GitHub origin selection preserves public and enterprise repositories', () => {
  assert.deepEqual(parseGitHubRemote('https://github.com/acme/workspace.git'), { host: 'github.com', owner: 'acme', name: 'workspace' });
  assert.deepEqual(parseGitHubRemote('git@github.example.com:acme/workspace.git'), { host: 'github.example.com', owner: 'acme', name: 'workspace' });
  assert.deepEqual(parseGitHubRemote('ssh://git@github.example.com/acme/workspace.git'), { host: 'github.example.com', owner: 'acme', name: 'workspace' });
  assert.throws(() => parseGitHubRemote('/tmp/local-repository'));
  assert.throws(() => parseGitHubRemote('file:///tmp/local-repository'));
});

test('PR data retains draft and author identity, including deleted accounts', () => {
  const base = { number: 42, title: 'Improve workspace snapshots', state: 'OPEN', url: 'https://github.com/acme/workspace/pull/42', headRefName: 'feature/steps', isDraft: true };
  const rows = parsePullRequests([{ ...base, author: { login: 'octocat', name: 'Ignored display name' } }, { ...base, number: 43, author: null }]);
  assert.equal(rows[0].author, 'octocat');
  assert.equal(rows[0].isDraft, true);
  assert.equal(rows[1].author, 'Unknown author');
  assert.throws(() => parsePullRequests({ nodes: [] }));
  assert.throws(() => parsePullRequests([{ number: 42 }]));
});

test('publishing accepts Unicode text and requires a non-empty single-line title', () => {
  validatePullRequestInput({ title: 'feat: add workspace steps', body: 'Preserve user changes.\n\nValidation: integration tests passed.', draft: true });
  assert.throws(() => validatePullRequestInput({ title: '', body: '', draft: false }));
  validatePullRequestInput({ title: '更新工作区', body: '保留已有改动。', draft: true });
  validatePullRequestInput({ title: 'Improve workspace', body: '添加步骤。', draft: false });
  assert.throws(() => validatePullRequestInput({ title: 'Improve workspace\nSecond line', body: '', draft: false }));
});

test('PR merge conflicts remain distinct from unknown mergeability', () => {
  const base = { number: 42, title: 'Improve workspace', state: 'OPEN', url: 'https://github.com/acme/workspace/pull/42', headRefName: 'feature/steps', baseRefName: 'main', isDraft: false };
  const rows = parsePullRequests(['CONFLICTING', 'MERGEABLE', 'UNKNOWN', undefined, 'INVALID'].map(mergeable => ({ ...base, mergeable })));
  assert.deepEqual(rows.map(row => row.mergeable), ['CONFLICTING', 'MERGEABLE', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
  assert.equal(rows[0].baseRefName, 'main');
});

test('PR data keeps only a full head commit ID for conversation matching', () => {
  const base = { number: 42, title: 'Improve workspace', state: 'OPEN', url: 'https://github.com/acme/workspace/pull/42', headRefName: 'feature/steps', isDraft: false };
  const head = 'b'.repeat(40);
  const rows = parsePullRequests([{ ...base, headRefOid: head, isCrossRepository: true }, { ...base, headRefOid: 'HEAD~1', isCrossRepository: false }, { ...base, headRefOid: 7, isCrossRepository: 'yes' }, base]);
  assert.deepEqual(rows.map(row => row.headRefOid), [head, undefined, undefined, undefined]);
  assert.deepEqual(rows.map(row => row.isCrossRepository), [true, false, undefined, undefined]);
});

test('localized GitHub messages preserve repository and pull request content', () => {
  const expected = { en: 'Unknown author', 'zh-CN': '未知作者', de: 'Unbekannter Autor' } as const;
  for (const locale of ['en', 'zh-CN', 'de'] as const) {
    setLocale(locale);
    const row = parsePullRequests([{ number: 1, title: 'User-provided title', state: 'OPEN', url: 'https://github.com/acme/app/pull/1', headRefName: 'feature/example', isDraft: false }])[0];
    assert.equal(row.author, expected[locale]);
    assert.equal(row.title, 'User-provided title');
    assert.equal(row.headRefName, 'feature/example');
    assert.deepEqual(parseGitHubRemote('git@github.com:acme/app.git'), { host: 'github.com', owner: 'acme', name: 'app' });
  }
  assert.throws(() => parseGitHubRemote('file:///tmp/app'), /keine GitHub-Netzwerkadresse/);
  assert.throws(() => validatePullRequestInput({ title: '', body: '', draft: false }), /Pull-Request-Titel/);
});

test('PR targets must be literal branch names', () => {
  const input = { title: 'Improve workspace', body: 'Preserve the selected target branch.', draft: false };
  for (const base of ['main', 'release/2026', 'feature/ui.v2']) validatePullRequestInput({ ...input, base });
  for (const base of ['', '--head=other', 'main\nother', 'main..other', 'main@{1}', 'HEAD~1', 'release//2026', '.hidden', 'release/.hidden', 'release.lock', 'main.', '/main', 'main/', '@', 'main\x7f']) {
    assert.throws(() => validatePullRequestInput({ ...input, base }), /Invalid pull request base branch/, base);
  }
});

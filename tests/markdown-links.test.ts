import assert from 'node:assert/strict';
import test from 'node:test';
import { isAllowedMessageHref, resolveMessageLink } from '../src/renderer/markdownLinks';

const repository = {
  path: '/Users/example/.agent-git/conversation-1/worktree',
  repositoryPath: '/Users/example/agent-git',
  filePaths: ['README.md', 'app.ts', 'src/App.tsx', 'docs/Design Notes.md', 'docs/设计.md', 'docs/100% complete.md'],
};

test('file links from the original checkout and current worktree resolve to the current repository-relative file', () => {
  for (const href of ['src/App.tsx', './src/App.tsx', './src//./App.tsx', `${repository.path}/src/App.tsx`, `${repository.repositoryPath}/src/App.tsx`]) {
    assert.equal(isAllowedMessageHref(href), true, href);
    assert.deepEqual(resolveMessageLink(href, repository), { kind: 'file', path: 'src/App.tsx' }, href);
  }
  assert.deepEqual(resolveMessageLink('README.md', repository), { kind: 'file', path: 'README.md' });
  assert.deepEqual(resolveMessageLink(`${repository.path}/src/App.tsx`, { ...repository, repositoryPath: undefined }), { kind: 'file', path: 'src/App.tsx' });
  assert.deepEqual(resolveMessageLink(`${repository.repositoryPath}/src/App.tsx`, { ...repository, repositoryPath: `${repository.repositoryPath}///` }), { kind: 'file', path: 'src/App.tsx' });
});

test('line and column suffixes apply equally to relative, original-checkout, and worktree links', () => {
  for (const prefix of ['', './', `${repository.repositoryPath}/`, `${repository.path}/`]) {
    for (const [suffix, position] of [
      [':12', { line: 12 }],
      [':12:3', { line: 12, column: 3 }],
      ['#L12', { line: 12 }],
      ['#L12C3', { line: 12, column: 3 }],
      ['#L12-L18', { line: 12 }],
    ] as const) {
      const href = `${prefix}src/App.tsx${suffix}`;
      assert.deepEqual(resolveMessageLink(href, repository), { kind: 'file', path: 'src/App.tsx', ...position }, href);
    }
  }
});

test('top-level relative filenames accept colon line and column suffixes without being treated as URL schemes', () => {
  for (const name of ['README.md', 'app.ts']) {
    for (const suffix of [':12', ':12:3']) {
      const href = `${name}${suffix}`;
      assert.equal(isAllowedMessageHref(href), true, href);
      assert.deepEqual(resolveMessageLink(href, repository), { kind: 'file', path: name, line: 12, ...(suffix === ':12:3' ? { column: 3 } : {}) }, href);
    }
  }
});

test('percent-encoded spaces and Unicode filenames are decoded once before resolving workspace paths', () => {
  for (const prefix of ['', `${repository.repositoryPath}/`, `${repository.path}/`]) {
    assert.deepEqual(resolveMessageLink(`${prefix}docs/Design%20Notes.md:12:3`, repository), { kind: 'file', path: 'docs/Design Notes.md', line: 12, column: 3 });
    assert.deepEqual(resolveMessageLink(`${prefix}docs/%E8%AE%BE%E8%AE%A1.md#L12C3`, repository), { kind: 'file', path: 'docs/设计.md', line: 12, column: 3 });
    assert.deepEqual(resolveMessageLink(`${prefix}docs/100%25%20complete.md`, repository), { kind: 'file', path: 'docs/100% complete.md' });
  }
  assert.deepEqual(resolveMessageLink('/Users/example/My%20Repo/docs/Design%20Notes.md', { ...repository, repositoryPath: '/Users/example/My Repo' }), { kind: 'file', path: 'docs/Design Notes.md' });
  assert.deepEqual(resolveMessageLink('docs/Design%2520Notes.md', repository), { kind: 'file', path: 'docs/Design%20Notes.md' });
  for (const href of ['docs/%', 'docs/%E8%AE', 'docs/%GG.md']) assert.equal(resolveMessageLink(href, repository), null, href);
});

test('generated and newly created files resolve independently of the repository snapshot', () => {
  const staleRepository = { ...repository, filePaths: [] };
  for (const path of ['artifacts/commit-signing-unavailable.png', 'docs/new-notes.md']) {
    for (const prefix of ['', './', `${repository.path}/`, `${repository.repositoryPath}/`]) {
      assert.deepEqual(resolveMessageLink(`${prefix}${path}`, staleRepository), { kind: 'file', path });
    }
  }
});

test('absolute paths require an exact root boundary and match the longest overlapping root', () => {
  for (const href of [
    '/etc/passwd', '/Users/example/agent-git-other/src/App.tsx', '/Users/example/agent-git2/src/App.tsx',
    `${repository.path}-other/src/App.tsx`, '/Users/example/.agent-git/conversation-2/worktree/src/App.tsx',
    repository.repositoryPath, `${repository.repositoryPath}/`, repository.path, `${repository.path}/./`, '.', './',
  ]) assert.equal(resolveMessageLink(href, repository), null, href);
  assert.deepEqual(resolveMessageLink('/workspace/repository/linked/src/App.tsx', { ...repository, path: '/workspace/repository/linked', repositoryPath: '/workspace/repository' }), { kind: 'file', path: 'src/App.tsx' });
  assert.deepEqual(resolveMessageLink('/workspace/repository/linked/src/App.tsx', { ...repository, path: '/workspace/repository', repositoryPath: '/workspace/repository/linked' }), { kind: 'file', path: 'src/App.tsx' });
});

test('parent traversal and Git metadata are rejected even if supplied in the file list', () => {
  const paths = [
    '../README.md', 'src/../README.md', 'src/%2e%2e/README.md', 'src/%2E%2E%2FREADME.md',
    '.git/config', '.GIT/config', 'src/.git/config', 'src/%2egit/config', 'src/%2EGIT/config',
    `${repository.path}/../worktree/src/App.tsx`, `${repository.repositoryPath}/src/../App.tsx`,
  ];
  const polluted = { ...repository, filePaths: [...repository.filePaths, '../README.md', 'src/../README.md', '.git/config', '.GIT/config', 'src/.git/config', 'src/.GIT/config'] };
  for (const href of paths) assert.equal(resolveMessageLink(href, polluted), null, href);
});

test('only absolute HTTPS URLs without embedded credentials are external links', () => {
  for (const href of [
    'https://example.com', 'HTTPS://example.com/docs', 'https://example.com/docs?q=some%20text#L12C3',
    'https://github.enterprise.example/org/repo/blob/main/src/App.tsx#L12-L18',
  ]) {
    assert.equal(isAllowedMessageHref(href), true, href);
    assert.deepEqual(resolveMessageLink(href, repository), { kind: 'external', url: href }, href);
  }
  for (const href of [
    'http://example.com', 'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,unsafe',
    'file:///etc/passwd', 'vscode://file/etc/passwd', 'mailto:user@example.com', 'ftp://example.com/file',
    'https:example.com', 'https:/example.com', 'https://', 'https://user@example.com', 'https://user:secret@example.com',
    'https://%75ser@example.com', '//example.com/src/App.tsx', '#L12', 'C:/Users/example/app.ts',
  ]) {
    assert.equal(isAllowedMessageHref(href), false, href);
    assert.equal(resolveMessageLink(href, repository), null, href);
  }
});

test('encoded schemes, separators, control characters, and whitespace cannot bypass link validation', () => {
  for (const href of [
    '', ' README.md', 'README.md ', '\tREADME.md', 'src\\App.tsx', 'src/App.tsx\n', 'src/\0App.tsx', 'src/\u007fApp.tsx',
    'https://example.com\n/path', 'https://example.com\\@other.example',
  ]) assert.equal(isAllowedMessageHref(href), false, JSON.stringify(href));
  for (const href of [
    '%6aavascript%3aalert(1)', 'https%3a%2f%2fexample.com', '%2f%2fexample.com/src/App.tsx',
    'src%5cApp.tsx', 'src/%00App.tsx', 'src/%0aApp.tsx', 'src/%7fApp.tsx', '%20README.md', 'README.md%20',
  ]) assert.equal(resolveMessageLink(href, repository), null, href);
});

test('invalid or unsafe numeric positions do not turn into file navigation', () => {
  for (const suffix of [':0', ':12:0', ':-1', ':1:-3', ':01', '#L0', '#L12C0', '#L-2', '#L12-L0', ':9007199254740992', ':12:9007199254740992', '#L9007199254740992', '#L12C9007199254740992', '#L12-L9007199254740992']) {
    assert.equal(resolveMessageLink(`src/App.tsx${suffix}`, repository), null, suffix);
  }
});

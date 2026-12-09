import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RepositoryService } from '../src/main/repository';
import { setLocale } from '../src/main/i18n';
import { resolveMessageLink } from '../src/renderer/markdownLinks';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
const maxFileBytes = 5 * 1024 * 1024;

beforeEach(() => setLocale('en'));

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-preview-')));
  const root = join(temporary, 'workspace');
  await mkdir(root);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const service = new RepositoryService(join(temporary, 'state'));
  // File reads require only the selected root; bypass opening a repository to avoid Git mutations.
  Object.assign(service, { path: root });
  return { temporary, root, service };
}

async function fileMetadata(root: string, path: string) {
  const full = join(root, path), info = await stat(full);
  return { path: full, type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other', ...(info.isFile() ? { size: info.size } : {}), modifiedAt: info.mtime.toISOString() };
}

test('image previews preserve PNG bytes and use a fixed image MIME type', async t => {
  const { root, service } = await fixture(t);
  const path = 'screenshot.PNG';
  await writeFile(join(root, path), png);
  const preview = await service.readFilePreview(path);
  assert.equal(preview.kind, 'image');
  if (preview.kind !== 'image') assert.fail('The PNG must produce an image preview.');
  assert.equal(preview.dataUrl, `data:image/png;base64,${png.toString('base64')}`);
  assert.deepEqual(Buffer.from(preview.dataUrl.split(',')[1], 'base64'), png);
  assert.deepEqual(await readFile(join(root, path)), png);
  await assert.rejects(service.readFile(path), /binary file/);
});

test('message links open generated images excluded from the repository file list', async t => {
  const { root, service } = await fixture(t);
  const path = 'artifacts/commit-signing-unavailable.png';
  await writeFile(join(root, '.gitignore'), 'artifacts/\n');
  await mkdir(join(root, 'artifacts'));
  await writeFile(join(root, path), png);
  const repository = { path: root, filePaths: ['.gitignore'] };
  for (const href of [path, join(root, path)]) {
    const link = resolveMessageLink(href, repository);
    assert.ok(link?.kind === 'file', 'An image link must not depend on the Git file list.');
    assert.deepEqual(await service.readFilePreview(link.path), { kind: 'image', dataUrl: `data:image/png;base64,${png.toString('base64')}`, metadata: await fileMetadata(root, path) });
  }
});

test('text previews and the text reader retain their original content contracts', async t => {
  const { root, service } = await fixture(t);
  const source = 'const greeting = "Hello, world!";\n';
  await writeFile(join(root, 'source.ts'), source);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  await writeFile(join(root, 'diagram.svg'), svg);
  await writeFile(join(root, 'misnamed.png'), source);
  await writeFile(join(root, 'empty.txt'), '');
  assert.equal(await service.readFile('source.ts'), source);
  assert.deepEqual(await service.readFilePreview('source.ts'), { kind: 'text', content: source });
  assert.deepEqual(await service.readFilePreview('misnamed.png'), { kind: 'text', content: source });
  assert.equal(await service.readFile('diagram.svg'), svg);
  assert.deepEqual(await service.readFilePreview('diagram.svg'), { kind: 'text', content: svg });
  assert.deepEqual(await service.readFilePreview('empty.txt'), { kind: 'text', content: '' });
  for (const [path, content] of [
    ['ranking.md', 'BM25 is a ranking function.\n'],
    ['gif-format.md', 'GIF89a header documentation\n'],
    ['webp-format.md', 'RIFFxxxxWEBP documentation\n'],
  ]) {
    await writeFile(join(root, path), content);
    assert.deepEqual(await service.readFilePreview(path), { kind: 'text', content }, path);
  }
});

test('image reads retain repository path and symbolic-link boundaries', async t => {
  const { temporary, root, service } = await fixture(t);
  await writeFile(join(temporary, 'outside.png'), png);
  await mkdir(join(root, '.git'));
  await writeFile(join(root, '.git', 'private.png'), png);
  await writeFile(join(root, 'inside.png'), png);
  await symlink(join(temporary, 'outside.png'), join(root, 'escape.png'));
  await symlink(join(root, 'inside.png'), join(root, 'alias.png'));
  for (const path of ['../outside.png', join(temporary, 'outside.png'), '.git/private.png', 'nested/../inside.png', 'nested\\inside.png', 'inside.png\0']) {
    await assert.rejects(service.readFilePreview(path));
  }
  await assert.rejects(service.readFilePreview('escape.png'), /Symbolic links pointing outside/);
  assert.deepEqual(await service.readFilePreview('alias.png'), { kind: 'image', dataUrl: `data:image/png;base64,${png.toString('base64')}`, metadata: await fileMetadata(root, 'alias.png') });
  const unopened = new RepositoryService(join(temporary, 'unopened-state'));
  await assert.rejects(unopened.readFilePreview('inside.png'), /Open a Git repository first/);
});

test('previews return metadata for oversized files and directories while text reads remain strict', async t => {
  const { root, service } = await fixture(t);
  const large = Buffer.alloc(maxFileBytes + 1);
  png.copy(large);
  await writeFile(join(root, 'large.png'), large);
  await writeFile(join(root, 'limit.png'), large.subarray(0, maxFileBytes));
  await mkdir(join(root, 'directory.png'));
  assert.deepEqual(await service.readFilePreview('large.png'), { kind: 'metadata', metadata: await fileMetadata(root, 'large.png'), reason: 'too-large' });
  await assert.rejects(service.readFile('large.png'), /5 MiB/);
  const allowed = await service.readFilePreview('limit.png');
  assert.equal(allowed.kind, 'image');
  if (allowed.kind !== 'image') assert.fail('An image at the size limit must remain available.');
  assert.equal(Buffer.from(allowed.dataUrl.split(',')[1], 'base64').length, maxFileBytes);
  assert.deepEqual(await service.readFilePreview('directory.png'), { kind: 'metadata', metadata: await fileMetadata(root, 'directory.png'), reason: 'not-file' });
  await assert.rejects(service.readFile('directory.png'), /regular file/);
  await assert.rejects(service.readFilePreview('missing.png'), /ENOENT/);
});

test('special files return metadata without opening their contents', { skip: process.platform === 'win32', timeout: 5000 }, async t => {
  const { root, service } = await fixture(t);
  await promisify(execFile)('mkfifo', [join(root, 'pipe')]);
  const preview = await service.readFilePreview('pipe');
  assert.deepEqual(preview, { kind: 'metadata', metadata: await fileMetadata(root, 'pipe'), reason: 'not-file' });
  assert.equal(await service.filePathForReveal('pipe'), join(root, 'pipe'));
});

test('file manager paths stay inside the workspace and do not read file contents', async t => {
  const { temporary, root, service } = await fixture(t);
  await writeFile(join(root, 'large.bin'), Buffer.alloc(maxFileBytes + 1));
  await writeFile(join(temporary, 'outside.txt'), 'Outside the workspace.');
  await symlink(join(temporary, 'outside.txt'), join(root, 'escape.txt'));
  await mkdir(join(root, 'directory'));
  await symlink(join(root, 'directory'), join(root, 'directory-link'));
  await symlink(temporary, join(root, 'outside-directory'));
  assert.equal(await service.filePathForReveal('large.bin'), join(root, 'large.bin'));
  for (const path of ['../outside.txt', join(temporary, 'outside.txt'), '.git/config', 'directory/../large.bin', 'directory\\large.bin', 'large.bin\0']) {
    await assert.rejects(service.filePathForReveal(path));
  }
  await assert.rejects(service.filePathForReveal('escape.txt'), /Symbolic links pointing outside/);
  await assert.rejects(service.filePathForReveal('missing.txt'), /ENOENT/);
  assert.equal(await service.filePathForReveal('directory'), join(root, 'directory'));
  assert.equal(await service.filePathForReveal('directory-link'), join(root, 'directory-link'));
  assert.equal((await service.readFilePreview('directory-link')).kind, 'metadata');
  await assert.rejects(service.filePathForReveal('outside-directory'), /Symbolic links pointing outside/);
  await assert.rejects(service.readFilePreview('outside-directory'), /Symbolic links pointing outside/);
});

test('image previews recognize file signatures independently of filename extensions', async t => {
  const { root, service } = await fixture(t);
  const signatures: [string, Buffer, string][] = [
    ['png.txt', png, 'image/png'],
    ['jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]), 'image/jpeg'],
    ['gif.bin', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'binary'), 'image/gif'],
    ['webp.PNG', Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'binary'), 'image/webp'],
    ['bmp.data', Buffer.from([0x42, 0x4d, 0x36, 0, 0, 0, 0, 0, 0, 0, 0x36, 0, 0, 0]), 'image/bmp'],
    ['icon.txt', Buffer.from([0, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1, 0]), 'image/x-icon'],
  ];
  for (const [path, bytes, mime] of signatures) {
    await writeFile(join(root, path), bytes);
    const preview = await service.readFilePreview(path);
    assert.equal(preview.kind, 'image', path);
    if (preview.kind !== 'image') assert.fail(`${path} must produce an image preview.`);
    assert.equal(preview.dataUrl, `data:${mime};base64,${bytes.toString('base64')}`, path);
  }
});

test('unknown binary data and invalid UTF-8 remain unavailable to text editing', async t => {
  const { root, service } = await fixture(t);
  await writeFile(join(root, 'unknown.png'), Buffer.from([0, 1, 2, 255]));
  await writeFile(join(root, 'invalid.txt'), Buffer.from([0xff, 0xfe, 0xff]));
  assert.deepEqual(await service.readFilePreview('unknown.png'), { kind: 'binary', metadata: await fileMetadata(root, 'unknown.png') });
  await assert.rejects(service.readFile('unknown.png'), /binary file/);
  assert.deepEqual(await service.readFilePreview('invalid.txt'), { kind: 'binary', metadata: await fileMetadata(root, 'invalid.txt') });
  await assert.rejects(service.readFile('invalid.txt'), /valid UTF-8/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageMigrationJournal } from '../src/main/storage-migration';
import type { ConversationWorktree } from '../src/main/conversation-worktrees';

const exec = promisify(execFile);
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'agent-git-journal-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'repository'), source = join(directory, 'draft:legacy'), target = join(directory, 'compatible'), journals = join(directory, 'journals');
  await mkdir(root); await mkdir(source); await mkdir(target);
  const git = (...args: string[]) => exec('git', args, { cwd: root });
  await git('init', '-b', 'main'); await git('config', 'user.name', 'Storage Test'); await git('config', 'user.email', 'storage@example.invalid'); await git('config', 'commit.gpgsign', 'false');
  await writeFile(join(root, 'file.txt'), 'saved bytes\n'); await git('add', '.'); await git('commit', '-m', 'Create storage fixture');
  const branch = 'agent-git/conversation-journal'; await git('worktree', 'add', '-b', branch, join(source, 'worktree'));
  const record: ConversationWorktree = { id: 'draft:journal', directory: source, repositoryPath: root, worktreePath: join(source, 'worktree'), worktreeBranch: branch, branch: 'main', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  return { directory, root, source, target, journals, record, git, journal: new StorageMigrationJournal(journals) };
}

test('a killed migration restores the registered source and archives partial copied data on restart', async t => {
  const c = await fixture(t);
  const worker = join(c.directory, 'worker.mjs');
  await writeFile(worker, `import { StorageMigrationJournal } from ${JSON.stringify(new URL('../src/main/storage-migration.ts', import.meta.url).href)};
import { writeFile } from 'node:fs/promises'; import { execFileSync } from 'node:child_process';
const record=${JSON.stringify(c.record)}, target=${JSON.stringify(c.target)};
await new StorageMigrationJournal(${JSON.stringify(c.journals)}).begin(record,record.directory,target);
await writeFile(target+'/history.json','retained interrupted copy');
execFileSync('git',['worktree','move','--',record.worktreePath,target+'/worktree'],{cwd:record.repositoryPath});
process.stdout.write('moved\\n');setInterval(()=>{},1000);
`);
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), worker], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { child.kill('SIGKILL'); });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Migration worker did not start: ${stderr}`)), 15_000);
    child.stdout.once('data', () => { clearTimeout(timeout); resolve(); });
    child.once('error', error => { clearTimeout(timeout); reject(error); });
  });
  child.kill('SIGKILL'); await closed;
  await new StorageMigrationJournal(c.journals).recover(c.record, c.target);
  assert.equal(await readFile(join(c.source, 'worktree', 'file.txt'), 'utf8'), 'saved bytes\n');
  const archive = (await readdir(c.directory)).find(name => name.startsWith('compatible.interrupted-')); assert.ok(archive);
  assert.equal(await readFile(join(c.directory, archive, 'history.json'), 'utf8'), 'retained interrupted copy');
  assert.deepEqual(await readdir(c.journals), []);
  await c.journal.recover(c.record, c.target);
});

test('a committed destination survives restart without moving a newly bound provider cwd', async t => {
  const c = await fixture(t); await c.journal.begin(c.record, c.source, c.target);
  await c.git('worktree', 'move', '--', c.record.worktreePath, join(c.target, 'worktree'));
  const committed = { ...c.record, directory: c.target, worktreePath: join(c.target, 'worktree'), nativeThreads: { codex: 'native-thread' } };
  await c.journal.recover(committed, c.target);
  assert.equal(await readFile(join(c.target, 'worktree', 'file.txt'), 'utf8'), 'saved bytes\n'); assert.deepEqual(await readdir(c.journals), []);
});

test('conflicting source paths prevent automatic recovery and preserve journal and copied data', async t => {
  const c = await fixture(t); await c.journal.begin(c.record, c.source, c.target);
  await c.git('worktree', 'move', '--', c.record.worktreePath, join(c.target, 'worktree'));
  await mkdir(c.record.worktreePath); await writeFile(join(c.record.worktreePath, 'external.txt'), 'external data');
  await assert.rejects(c.journal.recover(c.record, c.target), /manual recovery/);
  assert.equal(await readFile(join(c.record.worktreePath, 'external.txt'), 'utf8'), 'external data');
  assert.equal(await readFile(join(c.target, 'worktree', 'file.txt'), 'utf8'), 'saved bytes\n'); assert.equal((await readdir(c.journals)).length, 1);
});

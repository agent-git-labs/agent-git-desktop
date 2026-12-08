import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { ConversationWorktree } from './conversation-worktrees';
import { runCommand } from './process';

interface MigrationJournal {
  version: 1;
  id: string;
  repositoryPath: string;
  sourceDirectory: string;
  sourcePath: string;
  targetDirectory: string;
  targetPath: string;
  branch: string;
}

/** Records a move before changing files and retains interrupted copies for recovery. */
export class StorageMigrationJournal {
  constructor(private readonly root: string) {}
  private file(id: string): string { return join(this.root, `${createHash('sha256').update(id).digest('hex')}.json`); }

  async begin(record: ConversationWorktree, sourceDirectory: string, targetDirectory: string): Promise<void> {
    const file = this.file(record.id);
    if (await this.read(record.id)) throw new Error('An interrupted storage migration must be recovered before starting another move.');
    const journal: MigrationJournal = { version: 1, id: record.id, repositoryPath: record.repositoryPath, sourceDirectory, sourcePath: record.worktreePath, targetDirectory, targetPath: join(targetDirectory, 'worktree'), branch: record.worktreeBranch };
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(journal, null, 2)); await handle.sync(); }
      finally { await handle.close(); }
      await rename(temporary, file);
    }
    finally { await rm(temporary, { force: true }); }
  }

  async complete(id: string): Promise<void> { await rm(this.file(id), { force: true }); }

  private async read(id: string): Promise<MigrationJournal | undefined> {
    try {
      const info = await lstat(this.file(id));
      if (!info.isFile() || info.size > 16_384) throw new Error('Invalid storage migration journal.');
      const journal = JSON.parse(await readFile(this.file(id), 'utf8')) as MigrationJournal;
      if (journal.version !== 1 || journal.id !== id || ![journal.repositoryPath, journal.sourceDirectory, journal.sourcePath, journal.targetDirectory, journal.targetPath].every(value => typeof value === 'string' && isAbsolute(value) && !value.includes('\0')) || journal.sourcePath !== join(journal.sourceDirectory, 'worktree') || journal.targetPath !== join(journal.targetDirectory, 'worktree') || journal.sourcePath === journal.targetPath || !journal.branch?.startsWith('agent-git/conversation-')) throw new Error('Invalid storage migration journal.');
      return journal;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  }

  async recover(record: ConversationWorktree, expectedTarget: string): Promise<void> {
    const journal = await this.read(record.id);
    if (!journal) return;
    if (journal.repositoryPath !== record.repositoryPath || journal.branch !== record.worktreeBranch || journal.targetDirectory !== expectedTarget || ![journal.sourcePath, journal.targetPath].includes(record.worktreePath)) throw new Error('The storage migration journal does not match the registered conversation. Its files were retained.');
    const exists = async (path: string) => lstat(path).then(info => {
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Storage recovery found an unexpected path: ${path}. Its contents were retained.`);
      return true;
    }, error => { if (error.code === 'ENOENT') return false; throw error; });
    const source = await exists(journal.sourcePath), target = await exists(journal.targetPath);
    if (source === target) throw new Error(`Storage migration requires manual recovery: expected exactly one worktree at ${journal.sourcePath} or ${journal.targetPath}. Both locations were retained.`);
    const actual = source ? journal.sourcePath : journal.targetPath;
    const registered = (await runCommand('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: journal.repositoryPath })).split('\0');
    if (!registered.includes(`worktree ${actual}`)) throw new Error('The migrating worktree is no longer registered in its repository. Its files were retained.');
    const branch = (await runCommand('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: actual })).trim();
    if (branch !== journal.branch) throw new Error('The migrating worktree branch changed. Its files were retained for manual recovery.');
    if (record.worktreePath === journal.targetPath) {
      if (!target) throw new Error('The migrated worktree is missing at its committed location. Its files were retained.');
      await this.complete(record.id);
      return;
    }
    if (Object.values(record.nativeThreads ?? {}).some(Boolean)) throw new Error('Cannot recover a storage move after a provider session was bound. Its working directory was retained.');
    if (target) await runCommand('git', ['worktree', 'move', '--', journal.targetPath, journal.sourcePath], { cwd: journal.repositoryPath });
    // The source remains authoritative until the central registry commits. Keep every
    // interrupted destination byte in a sibling archive instead of deleting it.
    if (await exists(journal.targetDirectory)) await rename(journal.targetDirectory, `${journal.targetDirectory}.interrupted-${randomUUID()}`);
    await this.complete(record.id);
  }
}

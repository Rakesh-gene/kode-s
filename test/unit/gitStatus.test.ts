import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkIgnored, findRepo, gitDecoration, IGNORED_DECORATION, parsePorcelain, readBlob, readStatus, resolveRef, statusOf } from '../../src/core/gitStatus';
import { tempDir, write } from './helpers';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'ignore' });
}

describe('Git status, as the Explorer shows it', () => {
  it('maps XY codes like the Git extension: the working tree change wins, conflicts first', () => {
    expect(statusOf(' ', 'M')).toBe('modified');
    expect(statusOf('M', ' ')).toBe('index-modified');
    expect(statusOf('M', 'M')).toBe('modified');
    expect(statusOf('A', ' ')).toBe('index-added');
    expect(statusOf('A', 'M')).toBe('modified');
    expect(statusOf(' ', 'A')).toBe('intent-to-add');
    expect(statusOf('R', ' ')).toBe('index-renamed');
    expect(statusOf('D', ' ')).toBe('index-deleted');
    expect(statusOf(' ', 'D')).toBe('deleted');
    expect(statusOf('?', '?')).toBe('untracked');
    expect(statusOf('!', '!')).toBeUndefined();
    expect(statusOf('U', 'U')).toBe('both-modified');
    expect(statusOf('A', 'A')).toBe('both-added');
    expect(statusOf('D', 'U')).toBe('deleted-by-us');
  });

  it('parses -z porcelain output, keeping the old path of a rename', () => {
    const out = ' M src/a.ts\0R  new name.ts\0old name.ts\0?? deep/er/n.ts\0UU both.ts\0';
    expect(parsePorcelain(out)).toEqual([
      { rel: 'src/a.ts', status: 'modified' },
      { rel: 'new name.ts', status: 'index-renamed', orig: 'old name.ts' },
      { rel: 'deep/er/n.ts', status: 'untracked' },
      { rel: 'both.ts', status: 'both-modified' },
    ]);
  });

  it('uses the Git extension letters, theme colors and tooltips; deleted files do not color folders', () => {
    expect(gitDecoration('modified')).toEqual({ letter: 'M', color: 'gitDecoration.modifiedResourceForeground', tooltip: 'Modified', propagate: true });
    expect(gitDecoration('index-modified')).toEqual({ letter: 'M', color: 'gitDecoration.stageModifiedResourceForeground', tooltip: 'Index Modified', propagate: true });
    expect(gitDecoration('untracked')).toEqual({ letter: 'U', color: 'gitDecoration.untrackedResourceForeground', tooltip: 'Untracked', propagate: true });
    expect(gitDecoration('index-added')).toMatchObject({ letter: 'A', color: 'gitDecoration.addedResourceForeground' });
    expect(gitDecoration('index-renamed')).toMatchObject({ letter: 'R', color: 'gitDecoration.renamedResourceForeground' });
    expect(gitDecoration('both-modified')).toMatchObject({ letter: '!', color: 'gitDecoration.conflictingResourceForeground', tooltip: 'Conflict: Both Modified' });
    expect(gitDecoration('deleted')).toMatchObject({ letter: 'D', propagate: false });
    expect(IGNORED_DECORATION).toEqual({ color: 'gitDecoration.ignoredResourceForeground', tooltip: 'Ignored', propagate: false });
  });

  it.skipIf(!hasGit)('reads status and ignored paths from a real repository, without writing to .git', async () => {
    const dir = await tempDir();
    git(dir, 'init', '-q', '.');
    await write(path.join(dir, '.gitignore'), 'dist/\n*.log\n');
    await write(path.join(dir, 'src', 'app.ts'), 'export const a = 1;\n');
    await write(path.join(dir, 'src', 'keep.ts'), 'export const k = 1;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'init');
    await write(path.join(dir, 'src', 'app.ts'), 'export const a = 2;\n');
    await write(path.join(dir, 'src', 'new.ts'), '');
    await write(path.join(dir, 'staged.ts'), '');
    git(dir, 'add', 'staged.ts');
    await write(path.join(dir, 'dist', 'out.js'), '');
    await write(path.join(dir, 'debug.log'), '');
    const indexBefore = await fs.stat(path.join(dir, '.git', 'index'));

    // From a subfolder, the repository is the one above it.
    const repo = (await findRepo('git', path.join(dir, 'src')))!;
    expect(path.relative(repo.root, dir)).toBe('');
    const status = await readStatus('git', repo);
    const rel = (p: string) => path.relative(repo.root, p).split(path.sep).join('/');
    expect(Object.fromEntries([...status].map(([p, c]) => [rel(p), c.status]))).toEqual({ 'src/app.ts': 'modified', 'src/new.ts': 'untracked', 'staged.ts': 'index-added' });

    const ignored = await checkIgnored('git', repo, ['dist', 'dist/out.js', 'debug.log', 'src', 'src/app.ts', '.gitignore']);
    expect([...ignored].sort()).toEqual(['debug.log', 'dist', 'dist/out.js']);

    // Read only: the index was not refreshed or rewritten.
    expect((await fs.stat(path.join(dir, '.git', 'index'))).mtimeMs).toBe(indexBefore.mtimeMs);
  });

  it.skipIf(!hasGit)('a folder reached through a symlink keeps its own spelling, so its files get their markers', async () => {
    const real = await tempDir();
    git(real, 'init', '-q', '.');
    await write(path.join(real, 'src', 'app.ts'), 'export const a = 1;\n');
    git(real, 'add', '.');
    git(real, 'commit', '-qm', 'init');
    await write(path.join(real, 'src', 'app.ts'), 'export const a = 2;\n');
    const link = path.join(await tempDir(), 'linked');
    await fs.symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir');

    const repo = (await findRepo('git', path.join(link, 'src')))!;
    expect(repo.root).toBe(link);
    expect([...(await readStatus('git', repo)).keys()]).toEqual([path.join(link, 'src', 'app.ts')]);
  });

  it.skipIf(!hasGit)('reads the committed side of a diff: HEAD content, renames from their old path, nothing for new files', async () => {
    const dir = await tempDir();
    git(dir, 'init', '-q', '.');
    // A repository with no commits has no HEAD to compare with.
    expect(await resolveRef('git', dir, 'HEAD')).toBeUndefined();
    await write(path.join(dir, 'src', 'app.ts'), 'export const a = 1;\n');
    await write(path.join(dir, 'src', 'old.ts'), 'export const o = 1;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'init');
    await write(path.join(dir, 'src', 'app.ts'), 'export const a = 2;\n');
    await write(path.join(dir, 'src', 'new.ts'), 'export const n = 1;\n');
    git(dir, 'mv', 'src/old.ts', 'src/renamed.ts');

    const head = (await resolveRef('git', dir, 'HEAD'))!;
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(await readBlob('git', dir, head, 'src/app.ts')).toBe('export const a = 1;\n');
    expect(await readBlob('git', dir, head, 'src/new.ts')).toBeUndefined();
    const status = await readStatus('git', (await findRepo('git', dir))!);
    const renamed = [...status].find(([p]) => p.endsWith('renamed.ts'))![1];
    expect(renamed).toEqual({ status: 'index-renamed', orig: 'src/old.ts' });
    expect(await readBlob('git', dir, head, renamed.orig!)).toBe('export const o = 1;\n');
  });

  it.skipIf(!hasGit)('finds no repository for a plain folder', async () => {
    const dir = await tempDir();
    // A temp folder is not inside a repository unless the machine's temp folder is.
    const outer = await findRepo('git', path.dirname(dir));
    if (!outer) expect(await findRepo('git', dir)).toBeUndefined();
    expect(await findRepo('no-such-git-executable', dir)).toBeUndefined();
  });
});

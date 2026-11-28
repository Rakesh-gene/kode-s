import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { excludeMatcher, globToRegExp, listDirectory } from '../../src/core/fileList';
import { tempDir, write } from './helpers';

// VS Code's default files.exclude.
const DEFAULT_EXCLUDE = { '**/.git': true, '**/.svn': true, '**/.hg': true, '**/.DS_Store': true, '**/Thumbs.db': true };

describe('Folder file listing', () => {
  it('lists one level, subfolders first, then files, by name with numbers in order', async () => {
    const dir = await tempDir();
    for (const f of ['b.txt', 'A.md', 'file10.ts', 'file2.ts', 'src/index.ts', 'docs/readme.md', '.github/ci.yml']) await write(path.join(dir, f), 'x');
    const top = await listDirectory(dir);
    expect(top.map((e) => `${e.isDir ? 'd' : 'f'} ${e.name}`)).toEqual(['d .github', 'd docs', 'd src', 'f A.md', 'f b.txt', 'f file2.ts', 'f file10.ts']);
    const src = await listDirectory(dir, 'src');
    expect(src).toEqual([{ name: 'index.ts', rel: 'src/index.ts', isDir: false }]);
  });

  it('hides what files.exclude hides, at any depth, and nothing else', async () => {
    const dir = await tempDir();
    for (const f of ['.git/HEAD', 'sub/.git/HEAD', 'sub/a.ts', '.DS_Store', 'node_modules/x/index.js', 'keep.txt']) await write(path.join(dir, f), 'x');
    const exclude = excludeMatcher(DEFAULT_EXCLUDE);
    expect((await listDirectory(dir, '', exclude)).map((e) => e.name)).toEqual(['node_modules', 'sub', 'keep.txt']);
    expect((await listDirectory(dir, 'sub', exclude)).map((e) => e.name)).toEqual(['a.ts']);
  });

  it('matches VS Code globs: **, *, ?, {a,b}, [..] and dir/**', () => {
    const m = excludeMatcher({ '**/*.{js,map}': true, 'out/**': true, 'tmp?.txt': true, '[ab].md': true, 'docs/*.log': true, '**/build': { when: '$(basename).ts' }, 'off.txt': false });
    expect(m('a/b/c.js')).toBe(true);
    expect(m('c.map')).toBe(true);
    expect(m('c.ts')).toBe(false);
    expect(m('out')).toBe(true);
    expect(m('out/x/y.txt')).toBe(true);
    expect(m('outer')).toBe(false);
    expect(m('tmp1.txt')).toBe(true);
    expect(m('tmp12.txt')).toBe(false);
    expect(m('a.md')).toBe(true);
    expect(m('c.md')).toBe(false);
    expect(m('docs/x.log')).toBe(true);
    expect(m('docs/sub/x.log')).toBe(false);
    // `when` clauses and switched-off entries hide nothing.
    expect(m('build')).toBe(false);
    expect(m('off.txt')).toBe(false);
    expect(globToRegExp('**/.git').test('.git')).toBe(true);
  });

  it('treats a link to a folder as a folder', async () => {
    const dir = await tempDir();
    await write(path.join(dir, 'real', 'a.txt'), 'x');
    try {
      await fs.symlink(path.join(dir, 'real'), path.join(dir, 'link'), 'junction');
    } catch {
      return; // Links need extra rights on some systems.
    }
    const top = await listDirectory(dir);
    expect(top.find((e) => e.name === 'link')?.isDir).toBe(true);
  });

  it('reports a folder it cannot read', async () => {
    const dir = await tempDir();
    await expect(listDirectory(dir, 'missing')).rejects.toThrow();
  });
});

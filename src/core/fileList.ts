import { promises as fs } from 'node:fs';
import * as path from 'node:path';

/** One entry of a folder listing. `rel` is relative to the kodespace folder, with forward slashes. */
export interface DirEntry {
  name: string;
  rel: string;
  isDir: boolean;
}

/** Matches a path relative to the folder (forward slashes). */
export type ExcludeMatcher = (rel: string) => boolean;

/** Converts a VS Code glob (`**`, `*`, `?`, `{a,b}`, `[…]`) to an anchored regular expression. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '/' && glob.slice(i) === '/**') {
      // `dir/**` excludes the folder itself as well as its contents.
      re += '(?:/.*)?';
      break;
    }
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i++;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') {
      re += '(?:';
      braces++;
    } else if (c === '}' && braces) {
      re += ')';
      braces--;
    } else if (c === ',' && braces) re += '|';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end > i) {
        re += `[${glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
        i = end;
      } else re += '\\[';
    } else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '');
}

/** A matcher for VS Code's `files.exclude` setting. Entries set to anything but `true` (such as `when` clauses) are ignored. */
export function excludeMatcher(patterns: Record<string, unknown> | undefined): ExcludeMatcher {
  const res = Object.entries(patterns ?? {})
    .filter(([, on]) => on === true)
    .map(([glob]) => globToRegExp(glob.replace(/^\.\//, '')));
  return res.length ? (rel) => res.some((r) => r.test(rel)) : () => false;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** One level of a folder as the Explorer shows it: subfolders first, then files, each by name. */
export async function listDirectory(root: string, rel = '', exclude: ExcludeMatcher = () => false): Promise<DirEntry[]> {
  const dir = rel ? path.join(root, ...rel.split('/')) : root;
  const out: DirEntry[] = [];
  for (const d of await fs.readdir(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (exclude(r)) continue;
    let isDir = d.isDirectory();
    if (d.isSymbolicLink()) isDir = await fs.stat(path.join(dir, d.name)).then((s) => s.isDirectory(), () => false);
    out.push({ name: d.name, rel: r, isDir });
  }
  return out.sort((a, b) => (a.isDir === b.isDir ? collator.compare(a.name, b.name) : a.isDir ? -1 : 1));
}

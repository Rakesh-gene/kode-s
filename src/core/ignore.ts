import { promises as fs } from 'node:fs';
import * as path from 'node:path';

/**
 * Hidden folders that hold source or project configuration. Every other folder whose name
 * starts with a dot (.vscode-test, .data, .venv, .codex-worker, …) holds tools, caches or data,
 * and is skipped when Kode-S walks a folder.
 */
export const SOURCE_DOT_DIRS = new Set(['.github', '.gitlab', '.circleci', '.husky', '.storybook', '.devcontainer', '.config', '.mvn', '.cargo']);

export function isHiddenToolDir(name: string): boolean {
  return name.startsWith('.') && !SOURCE_DOT_DIRS.has(name);
}

/** Matches a path relative to the folder (forward slashes) against the folder's .gitignore. */
export type IgnoreMatcher = (rel: string, isDir: boolean) => boolean;

interface Rule {
  re: RegExp;
  dirOnly: boolean;
  /** A pattern with no slash matches a name at any depth. */
  anyDepth: boolean;
  negate: boolean;
}

function patternToRegExp(p: string): string {
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*' && p[i + 1] === '*') {
      if (p[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i++;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = p.indexOf(']', i + 1);
      if (end > i) {
        re += `[${p.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
        i = end;
      } else re += '\\[';
    } else if (c === '\\' && i + 1 < p.length) re += p[++i].replace(/[.+^${}()|[\]\\*?]/g, '\\$&');
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return re;
}

/** Parses .gitignore text (the subset Kode-S needs: globs, `**`, anchoring, directory-only and `!`). */
export function parseGitignore(text: string): IgnoreMatcher {
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/(?<!\\)\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1);
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.slice(0, -1);
    if (!line) continue;
    const anchored = line.includes('/');
    line = line.replace(/^\//, '');
    rules.push({ re: new RegExp(`^${patternToRegExp(line)}$`, process.platform === 'win32' ? 'i' : ''), dirOnly, anyDepth: !anchored, negate });
  }
  if (rules.length === 0) return () => false;
  return (rel, isDir) => {
    let ignored = false;
    const name = rel.slice(rel.lastIndexOf('/') + 1);
    for (const r of rules) {
      if (r.dirOnly && !isDir) continue;
      if (r.re.test(r.anyDepth ? name : rel)) ignored = !r.negate;
    }
    return ignored;
  };
}

/** The folder's top-level .gitignore, or a matcher that ignores nothing. */
export async function loadGitignore(folder: string): Promise<IgnoreMatcher> {
  try {
    return parseGitignore(await fs.readFile(path.join(folder, '.gitignore'), 'utf8'));
  } catch {
    return () => false;
  }
}

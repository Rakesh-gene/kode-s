import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { isHiddenToolDir, loadGitignore, type IgnoreMatcher } from './ignore';

/** Generated and dependency folders that never count as source. */
export const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'bin',
  'obj',
  'dist',
  'out',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.vite',
  '.parcel-cache',
  '.vs',
  'target',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.venv',
  'venv',
  '.tox',
  'test-results',
  'playwright-report',
  'blob-report',
  '.gradle',
  'TestResults',
  'vendor',
  'Pods',
  'DerivedData',
  'bower_components',
  'site-packages',
  '_build',
  'cmake-build-debug',
  'cmake-build-release',
]);

/** Whether a folder is never source: generated, dependencies, or a hidden tool or data folder. */
export function isSkippedDir(name: string): boolean {
  return SKIP_DIRS.has(name) || isHiddenToolDir(name);
}

/**
 * SHA-256 over relative paths and contents of the folder's source files, skipping generated
 * and hidden tool folders, files the folder's .gitignore ignores, and the declared report
 * paths (files or folders). Any edit, add or delete of a source file changes it.
 */
export async function fingerprint(folder: string, excludeFiles: string[] = []): Promise<string> {
  const root = path.resolve(folder);
  const excluded = new Set(excludeFiles.map((f) => normalizeRel(path.relative(root, path.resolve(root, f)))));
  const files: string[] = [];
  await walk(root, '', files, excluded, await loadGitignore(root));
  files.sort();
  const hash = createHash('sha256');
  for (const rel of files) {
    hash.update(rel);
    hash.update('\0');
    try {
      hash.update(await fs.readFile(path.join(root, rel)));
    } catch {
      hash.update('<unreadable>');
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function walk(root: string, rel: string, out: string[], excluded: Set<string>, ignored: IgnoreMatcher): Promise<void> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (isSkippedDir(e.name) || excluded.has(normalizeRel(childRel)) || ignored(childRel, true)) continue;
      await walk(root, childRel, out, excluded, ignored);
    } else if (e.isFile()) {
      if (excluded.has(normalizeRel(childRel)) || ignored(childRel, false)) continue;
      out.push(childRel);
    }
  }
}

function normalizeRel(p: string): string {
  const s = p.split(path.sep).join('/');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

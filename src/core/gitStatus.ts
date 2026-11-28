import { spawn } from 'node:child_process';
import * as path from 'node:path';

/** Git status kinds, named after the VS Code Git extension's `Status`, whose file decorations Kode-S copies. */
export type GitStatus =
  | 'index-modified'
  | 'index-added'
  | 'index-deleted'
  | 'index-renamed'
  | 'index-copied'
  | 'modified'
  | 'deleted'
  | 'untracked'
  | 'intent-to-add'
  | 'intent-to-rename'
  | 'type-changed'
  | 'added-by-us'
  | 'added-by-them'
  | 'deleted-by-us'
  | 'deleted-by-them'
  | 'both-added'
  | 'both-deleted'
  | 'both-modified';

/** A changed file. `orig` is where a renamed or copied file came from, relative to the root. */
export interface GitChange {
  status: GitStatus;
  orig?: string;
}

export interface GitRepo {
  /** The working tree root. */
  root: string;
  gitDir: string;
}

/** What the Explorer shows for a status: badge letter, theme color ID, tooltip, and whether parent folders take the color. */
export interface GitDecoration {
  letter?: string;
  color: string;
  tooltip: string;
  propagate: boolean;
}

const CONFLICTS: Record<string, GitStatus> = {
  DD: 'both-deleted',
  AU: 'added-by-us',
  UD: 'deleted-by-them',
  UA: 'added-by-them',
  DU: 'deleted-by-us',
  AA: 'both-added',
  UU: 'both-modified',
};
const WORKTREE: Record<string, GitStatus> = { M: 'modified', D: 'deleted', A: 'intent-to-add', R: 'intent-to-rename', T: 'type-changed' };
const INDEX: Record<string, GitStatus> = { M: 'index-modified', A: 'index-added', D: 'index-deleted', R: 'index-renamed', C: 'index-copied', T: 'type-changed' };

/**
 * The status the Explorer shows for one `XY` code. A file changed both in the index and in the
 * working tree shows its working tree change, as in VS Code (the working tree group is applied last).
 */
export function statusOf(x: string, y: string): GitStatus | undefined {
  const xy = x + y;
  if (CONFLICTS[xy]) return CONFLICTS[xy];
  if (xy === '??') return 'untracked';
  if (xy === '!!') return undefined;
  return WORKTREE[y] ?? INDEX[x];
}

/** Parses `git status -z --porcelain=v1`. Paths are relative to the repository root, with forward slashes. */
export function parsePorcelain(text: string): ({ rel: string } & GitChange)[] {
  const parts = text.split('\0');
  const out: ({ rel: string } & GitChange)[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const x = e[0];
    const y = e[1];
    // With -z a rename or copy is `XY new\0old`.
    const orig = 'RC'.includes(x) || 'RC'.includes(y) ? parts[++i] : undefined;
    const status = statusOf(x, y);
    if (status) out.push(orig ? { rel: e.slice(3), status, orig } : { rel: e.slice(3), status });
  }
  return out;
}

const LETTER: Record<GitStatus, string> = {
  'index-modified': 'M',
  modified: 'M',
  'index-added': 'A',
  'intent-to-add': 'A',
  'index-deleted': 'D',
  deleted: 'D',
  'index-renamed': 'R',
  'intent-to-rename': 'R',
  'type-changed': 'T',
  untracked: 'U',
  'index-copied': 'C',
  'both-deleted': '!',
  'added-by-us': '!',
  'deleted-by-them': '!',
  'added-by-them': '!',
  'deleted-by-us': '!',
  'both-added': '!',
  'both-modified': '!',
};

const TOOLTIP: Record<GitStatus, string> = {
  'index-modified': 'Index Modified',
  modified: 'Modified',
  'index-added': 'Index Added',
  'intent-to-add': 'Intent to Add',
  'index-deleted': 'Index Deleted',
  deleted: 'Deleted',
  'index-renamed': 'Index Renamed',
  'intent-to-rename': 'Intent to Rename',
  'type-changed': 'Type Changed',
  untracked: 'Untracked',
  'index-copied': 'Index Copied',
  'both-deleted': 'Conflict: Both Deleted',
  'added-by-us': 'Conflict: Added By Us',
  'deleted-by-them': 'Conflict: Deleted By Them',
  'added-by-them': 'Conflict: Added By Them',
  'deleted-by-us': 'Conflict: Deleted By Us',
  'both-added': 'Conflict: Both Added',
  'both-modified': 'Conflict: Both Modified',
};

function colorOf(s: GitStatus): string {
  switch (s) {
    case 'index-modified':
      return 'gitDecoration.stageModifiedResourceForeground';
    case 'modified':
    case 'type-changed':
      return 'gitDecoration.modifiedResourceForeground';
    case 'index-deleted':
      return 'gitDecoration.stageDeletedResourceForeground';
    case 'deleted':
      return 'gitDecoration.deletedResourceForeground';
    case 'index-added':
    case 'intent-to-add':
      return 'gitDecoration.addedResourceForeground';
    case 'index-copied':
    case 'index-renamed':
    case 'intent-to-rename':
      return 'gitDecoration.renamedResourceForeground';
    case 'untracked':
      return 'gitDecoration.untrackedResourceForeground';
    default:
      return 'gitDecoration.conflictingResourceForeground';
  }
}

export function gitDecoration(s: GitStatus): GitDecoration {
  return { letter: LETTER[s], color: colorOf(s), tooltip: TOOLTIP[s], propagate: s !== 'deleted' && s !== 'index-deleted' };
}

/** Ignored files are dimmed, with no letter, and their folders are not colored. */
export const IGNORED_DECORATION: GitDecoration = { color: 'gitDecoration.ignoredResourceForeground', tooltip: 'Ignored', propagate: false };

// Read only: no index refresh (so no lock and no .git change), no fsmonitor hook from the repository's config.
const READ_ONLY = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false'];

function runGit(git: string, cwd: string, args: string[], input?: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(git, [...READ_ONLY, ...args], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill(), 15000);
    child.stdout.on('data', (b: Buffer) => {
      size += b.length;
      if (size > 64 * 1024 * 1024) child.kill();
      else chunks.push(b);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: Buffer.concat(chunks).toString('utf8') });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
  });
}

/** The repository a folder belongs to, or undefined when it is not in one (or Git is not installed). */
export async function findRepo(git: string, folder: string): Promise<GitRepo | undefined> {
  try {
    const r = await runGit(git, folder, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--show-prefix']);
    const [top, gitDir, prefix = ''] = r.stdout.split(/\r?\n/);
    if (r.code !== 0 || !top || !gitDir) return undefined;
    // Git prints the real path (symlinks resolved, Windows short names expanded). Walk up from the
    // folder as it was given instead, so status paths are spelled like the paths the tree shows.
    const depth = prefix.split('/').filter(Boolean).length;
    const root = path.resolve(folder, ...Array<string>(depth).fill('..'));
    return { root, gitDir: path.normalize(gitDir) };
  } catch {
    return undefined;
  }
}

/** Changed files by absolute path, as `git status` reports them (untracked files listed one by one, like VS Code). */
export async function readStatus(git: string, repo: GitRepo): Promise<Map<string, GitChange>> {
  const r = await runGit(git, repo.root, ['status', '-z', '-uall', '--porcelain=v1']);
  if (r.code !== 0) throw new Error(`git status exited with ${r.code}`);
  const out = new Map<string, GitChange>();
  for (const { rel, ...change } of parsePorcelain(r.stdout)) out.set(path.join(repo.root, ...rel.split('/')), change);
  return out;
}

/** The commit a ref points to, or undefined (for example HEAD in a repository with no commits yet). */
export async function resolveRef(git: string, root: string, ref: string): Promise<string | undefined> {
  const r = await runGit(git, root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() || undefined : undefined;
}

/** A file as committed in `ref` (`rel` relative to the root, forward slashes), or undefined when that commit has no such file. */
export async function readBlob(git: string, root: string, ref: string, rel: string): Promise<string | undefined> {
  const r = await runGit(git, root, ['cat-file', '-p', `${ref}:${rel}`]);
  return r.code === 0 ? r.stdout : undefined;
}

/** Which of the given paths (relative to the repository root, forward slashes) Git ignores. */
export async function checkIgnored(git: string, repo: GitRepo, rels: string[]): Promise<Set<string>> {
  if (!rels.length) return new Set();
  const r = await runGit(git, repo.root, ['check-ignore', '-z', '--stdin'], rels.join('\0'));
  // 0: some are ignored, 1: none are.
  if (r.code !== 0 && r.code !== 1) throw new Error(`git check-ignore exited with ${r.code}`);
  return new Set(r.stdout.split('\0').filter(Boolean));
}

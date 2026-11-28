import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { checkIgnored, findRepo, gitDecoration, IGNORED_DECORATION, readBlob, readStatus, resolveRef, type GitChange, type GitDecoration, type GitRepo } from '../core/gitStatus';
import { loadGitignore, type IgnoreMatcher } from '../core/ignore';

/**
 * Files in the Folders tree use this scheme, so only Kode-S decorates them. With `file:` URIs the
 * Git extension would decorate workspace files in the tree too, and the Explorer would get two
 * badges for the same file.
 */
export const DECORATION_SCHEME = 'kodes-file';

export function decorationUri(fsPath: string): vscode.Uri {
  return vscode.Uri.file(fsPath).with({ scheme: DECORATION_SCHEME });
}

export function toFileUri(uri: vscode.Uri): vscode.Uri {
  return uri.scheme === DECORATION_SCHEME ? uri.with({ scheme: 'file' }) : uri;
}

/** The left side of Open Changes: a file as committed, read with `git cat-file` (works outside the workspace too). */
export const ORIGINAL_SCHEME = 'kodes-git';

interface OriginalQuery {
  root: string;
  /** A commit ID, so a later commit opens a fresh document instead of a cached one; '' when there are no commits. */
  ref: string;
  rel: string;
}

/** Paths compare case-insensitively on Windows. */
export const pathKey = (p: string): string => (process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p));

/** `p` relative to `parent` with forward slashes ('' for the parent itself), or undefined when outside it. */
function inside(parent: string, p: string): string | undefined {
  const rel = path.relative(parent, p);
  return rel.startsWith('..') || path.isAbsolute(rel) ? undefined : rel.split(path.sep).join('/');
}

interface RepoState {
  repo: GitRepo;
  /** Changed files by path key, with the path as Git spelled it. */
  status: Map<string, { abs: string } & GitChange>;
  loaded: Promise<void>;
  seq: number;
  /** A .gitignore changed since the last read, so cached ignore results are dropped on the next one. */
  rulesChanged?: boolean;
  timer?: NodeJS.Timeout;
  /** Ignore results by path key; an ignored folder makes everything under it ignored. */
  ignored: Map<string, boolean>;
  queue: Map<string, ((ignored: boolean) => void)[]>;
  flushing?: NodeJS.Timeout;
  watcher: vscode.FileSystemWatcher;
}

interface FolderState {
  path: string;
  repo: Promise<RepoState | undefined>;
  /** For a folder outside Git: its .gitignore, which is also what Kode-S skips when it indexes. */
  gitignore?: Promise<IgnoreMatcher>;
}

/**
 * The Folders tree's file decorations, matching the Explorer's Git decorations: the status letter
 * and color of changed files (colors propagate to their folders), and dimmed ignored files. A
 * folder that is not in a Git repository gets no change letters; entries its .gitignore lists are
 * dimmed.
 */
export class GitDecorations implements vscode.FileDecorationProvider, vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;
  private readonly statusEmitter = new vscode.EventEmitter<string[]>();
  /** Files under kodespace folders (spelled as the tree spells them) whose Git status changed. */
  readonly onDidChangeStatus = this.statusEmitter.event;
  private readonly folders = new Map<string, FolderState>();
  private readonly repos = new Map<string, Promise<RepoState | undefined>>();
  private readonly config: vscode.Disposable;

  constructor(private readonly gitPath: () => string) {
    this.config = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('git.decorations.enabled')) this.emitter.fire(undefined);
    });
  }

  dispose(): void {
    this.config.dispose();
    for (const p of this.repos.values()) void p.then((r) => r && this.closeRepo(r));
    this.repos.clear();
    this.emitter.dispose();
    this.statusEmitter.dispose();
  }

  /** The Git change of a file under a kodespace folder, with its repository and path in it. */
  async changeOf(fsPath: string): Promise<({ repo: GitRepo; rel: string } & GitChange) | undefined> {
    const folder = [...this.folders.values()].find((f) => inside(f.path, fsPath) !== undefined);
    const r = await folder?.repo;
    if (!r) return undefined;
    await r.loaded;
    const e = r.status.get(pathKey(fsPath));
    const rel = inside(r.repo.root, fsPath);
    return e && rel ? { repo: r.repo, rel, status: e.status, orig: e.orig } : undefined;
  }

  /**
   * Opens VS Code's diff editor: the file as last committed (HEAD, or its old path for a rename;
   * empty for a new file) against the file on disk, which stays editable. False when it has no change.
   */
  async openChanges(fsPath: string): Promise<boolean> {
    const c = await this.changeOf(fsPath);
    if (!c) return false;
    const ref = (await resolveRef(this.gitPath(), c.repo.root, 'HEAD')) ?? '';
    const query: OriginalQuery = { root: c.repo.root, ref, rel: c.orig ?? c.rel };
    const left = vscode.Uri.file(fsPath).with({ scheme: ORIGINAL_SCHEME, query: JSON.stringify(query) });
    const name = path.basename(fsPath);
    await vscode.commands.executeCommand('vscode.diff', left, vscode.Uri.file(fsPath), `${name} (HEAD ↔ Working Tree)`, { preview: true });
    return true;
  }

  /** The committed text for Open Changes; empty when the commit has no such file. */
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    if (uri.scheme !== ORIGINAL_SCHEME) return '';
    const q = JSON.parse(uri.query) as OriginalQuery;
    return q.ref ? ((await readBlob(this.gitPath(), q.root, q.ref, q.rel)) ?? '') : '';
  }

  /** The kodespace folders to decorate. With `add` false, only folders no longer listed are dropped. */
  setFolders(paths: string[], add = true): void {
    const want = new Map(paths.map((p) => [pathKey(p), p]));
    let removed = false;
    for (const k of [...this.folders.keys()])
      if (!want.has(k)) {
        this.folders.delete(k);
        removed = true;
      }
    if (add) for (const [k, p] of want) if (!this.folders.has(k)) this.folders.set(k, { path: p, repo: this.repoFor(p) });
    if (removed) void this.pruneRepos();
  }

  /** The Git repository of a kodespace folder, if it is in one. */
  async repoOf(folderPath: string): Promise<GitRepo | undefined> {
    return (await this.folders.get(pathKey(folderPath))?.repo)?.repo;
  }

  /** A file changed, was created or was deleted under a kodespace folder (from the tree's watcher). */
  changed(fsPath: string): void {
    const name = path.basename(fsPath).toLowerCase();
    for (const f of this.folders.values()) {
      if (inside(f.path, fsPath) === undefined) continue;
      void f.repo.then((r) => {
        if (r) return this.schedule(r, name === '.gitignore');
        if (name === '.gitignore' && pathKey(path.dirname(fsPath)) === pathKey(f.path)) {
          f.gitignore = loadGitignore(f.path);
          this.emitter.fire(undefined);
        }
      });
    }
  }

  /**
   * Something may have changed files anywhere (a save, the window regaining focus, a Kode-S run):
   * read the status of every repository again, as the Git extension does on focus.
   */
  refreshAll(): void {
    for (const p of this.repos.values()) void p.then((r) => r && this.schedule(r, false));
  }

  async provideFileDecoration(uri: vscode.Uri): Promise<vscode.FileDecoration | undefined> {
    if (uri.scheme !== DECORATION_SCHEME) return undefined;
    const d = await this.decorationOf(toFileUri(uri).fsPath);
    if (!d) return undefined;
    const out = new vscode.FileDecoration(d.letter, d.tooltip, new vscode.ThemeColor(d.color));
    out.propagate = d.propagate;
    return out;
  }

  /** What the Explorer would show for a path (badge, color, tooltip), or undefined. */
  async decorationOf(fsPath: string): Promise<GitDecoration | undefined> {
    if (!vscode.workspace.getConfiguration('git').get<boolean>('decorations.enabled', true)) return undefined;
    const folder = [...this.folders.values()].find((f) => inside(f.path, fsPath) !== undefined);
    if (!folder) return undefined;
    const repo = await folder.repo;
    if (repo) {
      await repo.loaded;
      const s = repo.status.get(pathKey(fsPath));
      if (s) return gitDecoration(s.status);
      return (await this.isIgnored(repo, fsPath)) ? IGNORED_DECORATION : undefined;
    }
    const rel = inside(folder.path, fsPath);
    if (!rel) return undefined;
    folder.gitignore ??= loadGitignore(folder.path);
    const matches = await folder.gitignore;
    const segs = rel.split('/');
    for (let i = 1; i <= segs.length; i++) {
      const isDir = i < segs.length || (await fs.stat(fsPath).then((s) => s.isDirectory(), () => false));
      if (matches(segs.slice(0, i).join('/'), isDir)) return IGNORED_DECORATION;
    }
    return undefined;
  }

  private repoFor(folder: string): Promise<RepoState | undefined> {
    return findRepo(this.gitPath(), folder).then((repo) => {
      if (!repo) return undefined;
      const k = pathKey(repo.root);
      let state = this.repos.get(k);
      if (!state) {
        state = Promise.resolve(this.openRepo(repo));
        this.repos.set(k, state);
      }
      return state;
    });
  }

  private openRepo(repo: GitRepo): RepoState {
    // Staging, commits and checkouts change the top of the .git folder (index, HEAD), which is not
    // under the kodespace folder when that is a subfolder of the repository.
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(repo.gitDir), '*'));
    const r: RepoState = { repo, status: new Map(), ignored: new Map(), queue: new Map(), seq: 0, loaded: Promise.resolve(), watcher };
    const refresh = () => this.schedule(r, false);
    watcher.onDidChange(refresh);
    watcher.onDidCreate(refresh);
    watcher.onDidDelete(refresh);
    r.loaded = this.load(r);
    return r;
  }

  private closeRepo(r: RepoState): void {
    if (r.timer) clearTimeout(r.timer);
    r.watcher.dispose();
  }

  private async pruneRepos(): Promise<void> {
    const used = new Set<string>();
    for (const f of this.folders.values()) {
      const r = await f.repo;
      if (r) used.add(pathKey(r.repo.root));
    }
    for (const [k, p] of [...this.repos]) {
      if (used.has(k)) continue;
      this.repos.delete(k);
      const r = await p;
      if (r) this.closeRepo(r);
    }
  }

  /** Reads the status once shortly after the first change; changes meanwhile join that read, so a stream of them can't postpone it. */
  private schedule(r: RepoState, ignoreRulesChanged: boolean): void {
    if (ignoreRulesChanged) r.rulesChanged = true;
    if (r.timer) return;
    r.timer = setTimeout(() => {
      r.timer = undefined;
      r.loaded = this.load(r);
    }, 400);
  }

  /** Reads the status and fires a change for every shown path whose decoration changed, so its folders recolor too. */
  private async load(r: RepoState): Promise<void> {
    const seq = ++r.seq;
    const next = new Map<string, { abs: string } & GitChange>();
    try {
      for (const [abs, change] of await readStatus(this.gitPath(), r.repo)) next.set(pathKey(abs), { abs, ...change });
    } catch {
      // Git failed: show no changes.
    }
    if (seq !== r.seq) return; // A newer read has started.
    const changed: string[] = [];
    for (const [k, e] of next) {
      const before = r.status.get(k);
      if (before?.status !== e.status || before?.orig !== e.orig) changed.push(e.abs);
    }
    for (const [k, e] of r.status) if (!next.has(k)) changed.push(e.abs);
    r.status = next;
    // Decoration URIs compare case-sensitively: spell each path the way the tree does, from its folder.
    const paths: string[] = [];
    for (const abs of changed)
      for (const f of this.folders.values()) {
        const rel = inside(f.path, abs);
        if (rel) paths.push(path.join(f.path, ...rel.split('/')));
      }
    if (paths.length) this.statusEmitter.fire(paths);
    if (r.rulesChanged) {
      r.rulesChanged = false;
      r.ignored.clear();
      this.emitter.fire(undefined);
    } else if (paths.length) this.emitter.fire(paths.map(decorationUri));
  }

  private isIgnored(r: RepoState, fsPath: string): Promise<boolean> {
    const rel = inside(r.repo.root, fsPath);
    if (!rel) return Promise.resolve(false);
    // An entry is only shown after its folder was, so a known ignored folder answers for what is inside.
    const segs = rel.split('/');
    for (let i = 1; i <= segs.length; i++) {
      const known = r.ignored.get(pathKey(path.join(r.repo.root, ...segs.slice(0, i))));
      if (known === true || (i === segs.length && known === false)) return Promise.resolve(known);
    }
    // Entries shown together are checked with one `git check-ignore`.
    return new Promise((resolve) => {
      const waiting = r.queue.get(rel);
      if (waiting) waiting.push(resolve);
      else r.queue.set(rel, [resolve]);
      if (!r.flushing) r.flushing = setTimeout(() => void this.flushIgnored(r), 10);
    });
  }

  private async flushIgnored(r: RepoState): Promise<void> {
    r.flushing = undefined;
    const batch = new Map(r.queue);
    r.queue.clear();
    let ignored = new Set<string>();
    try {
      ignored = await checkIgnored(this.gitPath(), r.repo, [...batch.keys()]);
    } catch {
      // Git failed: show nothing as ignored.
    }
    for (const [rel, resolvers] of batch) {
      const yes = ignored.has(rel);
      r.ignored.set(pathKey(path.join(r.repo.root, ...rel.split('/'))), yes);
      for (const done of resolvers) done(yes);
    }
  }
}

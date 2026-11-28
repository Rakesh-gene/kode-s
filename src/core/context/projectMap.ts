import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { isSkippedDir } from '../fingerprint';
import { loadGitignore, type IgnoreMatcher } from '../ignore';
import { extractEndpoints, extractManifest, extractRouteTables, extractSymbols, fileBasedRoutes, languageOf, manifestKind } from './languages';
import { extractStaticTests, hasInlineTests, isTestFile, type StaticTest } from './staticTests';

/**
 * A compact index of a folder, built locally without any model calls: files, manifests,
 * HTTP endpoints, UI routes and public signatures. It is given to agents so they don't spend
 * tokens discovering what Kode-S can read for free. Contents are never copied, only paths and
 * signatures. Bump MAP_VERSION when the extractors change, so cached maps are rebuilt.
 */
export const MAP_VERSION = 2;

export interface Manifest {
  file: string;
  kind: 'npm' | 'dotnet-project' | 'dotnet-solution' | 'python' | 'go' | 'cargo' | 'maven' | 'gradle' | 'ruby' | 'php' | 'cmake' | 'swift' | 'dart' | 'elixir' | 'deno';
  name?: string;
  framework?: string;
  scripts?: Record<string, string>;
  dependencies?: string[];
  projects?: string[];
}

export interface Endpoint {
  method: string;
  path: string;
  handler: string;
  file: string;
  line: number;
  auth?: 'required' | 'anonymous';
}

export interface PageRoute {
  path: string;
  component: string;
  file: string;
  line: number;
}

export interface SymbolGroup {
  file: string;
  items: string[];
}

export interface ProjectMap {
  version: number;
  builtAt: string;
  fileCount: number;
  files: string[];
  manifests: Manifest[];
  endpoints: Endpoint[];
  pages: PageRoute[];
  symbols: SymbolGroup[];
  tests: StaticTest[];
  /** Files left out on purpose (secrets, denied by the folder's settings, generated folders). */
  hiddenCount: number;
}

/**
 * Folders that are never source for the map, on top of the fingerprint's skip list (which
 * already skips hidden tool folders such as .vscode-test or .venv).
 */
const EXTRA_SKIP = new Set(['reports', 'dist-ssr', '.github', '.gitlab', '.circleci', '.husky', '.devcontainer']);
const skipDir = (name: string) => isSkippedDir(name) || EXTRA_SKIP.has(name);
/** Files that may hold secrets: never listed, never read. */
const SECRET_FILE = /(^|\/)(\.env(\..*)?|.*\.(pem|key|pfx|p12|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*secrets?\.(json|ya?ml|txt)|appsettings\..*local.*\.json|\.npmrc|\.netrc|credentials(\.json)?)$/i;
const MAX_FILES = 20000;
const MAX_READ_FILES = 3000;
const MAX_FILE_BYTES = 256 * 1024;

/** `Read(./x/**)` and `Read(x)` rules from the folder's .claude settings, as regular expressions on relative paths. */
export async function deniedReadPatterns(folder: string): Promise<RegExp[]> {
  const out: RegExp[] = [];
  for (const name of ['settings.json', 'settings.local.json']) {
    try {
      const json = JSON.parse(await fs.readFile(path.join(folder, '.claude', name), 'utf8')) as { permissions?: { deny?: unknown[] } };
      for (const rule of json.permissions?.deny ?? []) {
        const m = typeof rule === 'string' ? /^Read\((.+)\)$/.exec(rule.trim()) : null;
        if (!m) continue;
        let p = m[1].trim();
        if (p.startsWith('//') || p.startsWith('~') || /^[A-Za-z]:/.test(p)) continue; // absolute: not inside the folder's listing
        p = p.replace(/^\.\//, '').replace(/^\//, '');
        out.push(globToRegExp(p));
      }
    } catch {
      /* no settings */
    }
  }
  return out;
}

export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '');
}

function gitFiles(folder: string): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['-C', folder, 'ls-files', '-co', '--exclude-standard', '-z'], { timeout: 15000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(undefined);
      resolve(stdout.split('\0').filter(Boolean));
    });
  });
}

async function walkFiles(root: string, rel: string, out: string[], ignored: IgnoreMatcher): Promise<void> {
  if (out.length >= MAX_FILES) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (skipDir(e.name) || ignored(childRel, true)) continue;
      await walkFiles(root, childRel, out, ignored);
    } else if (e.isFile() && !ignored(childRel, false)) out.push(childRel);
    if (out.length >= MAX_FILES) return;
  }
}

/**
 * The folder's source files (relative, forward slashes), without secrets, denied or generated
 * files. In a Git repository Git's own ignore rules apply; otherwise the folder's .gitignore.
 * Dependency, build and hidden tool folders are skipped either way.
 */
export async function listFiles(folder: string): Promise<{ files: string[]; hidden: number }> {
  const isGit = await fs
    .stat(path.join(folder, '.git'))
    .then(() => true)
    .catch(() => false);
  let all = isGit ? await gitFiles(folder) : undefined;
  if (!all) {
    all = [];
    await walkFiles(path.resolve(folder), '', all, await loadGitignore(folder));
  }
  const denied = await deniedReadPatterns(folder);
  const files: string[] = [];
  let hidden = 0;
  for (const raw of all) {
    const f = raw.replace(/\\/g, '/');
    const parts = f.split('/');
    if (parts.slice(0, -1).some(skipDir) || SECRET_FILE.test(f) || denied.some((d) => d.test(f))) {
      hidden++;
      continue;
    }
    files.push(f);
  }
  files.sort();
  return { files: files.slice(0, MAX_FILES), hidden };
}

// ---------------------------------------------------------------- extractors

function lineAt(text: string, index: number): number {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

const clip = (s: string, n = 140) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export function extractNpmManifest(file: string, text: string): Manifest | undefined {
  try {
    const pkg = JSON.parse(text) as { name?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    return { file, kind: 'npm', name: pkg.name, scripts: pkg.scripts ?? {}, dependencies: Object.entries(deps).map(([n, v]) => `${n} ${v}`) };
  } catch {
    return undefined;
  }
}

export function extractCsproj(file: string, text: string): Manifest {
  const framework = /<TargetFrameworks?>([^<]+)</.exec(text)?.[1];
  const dependencies = [...text.matchAll(/<PackageReference\s+Include="([^"]+)"(?:\s+Version="([^"]+)")?/g)].map((m) => `${m[1]}${m[2] ? ` ${m[2]}` : ''}`);
  const projects = [...text.matchAll(/<ProjectReference\s+Include="([^"]+)"/g)].map((m) => m[1].replace(/\\/g, '/'));
  return { file, kind: 'dotnet-project', framework, dependencies, ...(projects.length ? { projects } : {}) };
}

export function extractSln(file: string, text: string): Manifest {
  const projects = [...text.matchAll(/^Project\("[^"]*"\)\s*=\s*"[^"]*",\s*"([^"]+\.\w+proj)"/gm)].map((m) => m[1].replace(/\\/g, '/'));
  return { file, kind: 'dotnet-solution', projects };
}

const HTTP_ATTR = /\[(?:Http(Get|Post|Put|Delete|Patch|Head|Options))(?:\(\s*"([^"]*)"[^)]*\))?\]/g;

/** ASP.NET Core controllers ([Route] + [Http…] attributes) and minimal APIs (app.MapGet(…)). */
export function extractAspNetEndpoints(file: string, text: string): Endpoint[] {
  const out: Endpoint[] = [];
  const lines = text.split(/\r?\n/);
  let pending: string[] = [];
  let classRoute: string | undefined;
  let className = '';
  let classAuth: Endpoint['auth'];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('[')) {
      pending.push(line);
      continue;
    }
    const cls = /\bclass\s+(\w+)/.exec(line);
    if (cls && !/^\s*\/\//.test(line)) {
      className = cls[1];
      const attrs = pending.join(' ');
      classRoute = /\[Route\(\s*"([^"]*)"\s*\)\]/.exec(attrs)?.[1];
      classAuth = /\[AllowAnonymous\]/.test(attrs) ? 'anonymous' : /\[Authorize\b/.test(attrs) ? 'required' : undefined;
      pending = [];
      continue;
    }
    const method = /^(?:public|internal)\s+[^=;(]*?\b(\w+)\s*\(/.exec(line);
    if (method && pending.length) {
      const attrs = pending.join(' ');
      HTTP_ATTR.lastIndex = 0;
      for (let m = HTTP_ATTR.exec(attrs); m; m = HTTP_ATTR.exec(attrs)) {
        const controller = className.replace(/Controller$/, '');
        const base = (classRoute ?? '').replace(/\[controller\]/gi, controller.toLowerCase());
        const tmpl = (m[2] ?? '').replace(/\[action\]/gi, method[1]);
        const full = tmpl.startsWith('/') || tmpl.startsWith('~/') ? tmpl.replace(/^~?\//, '') : [base, tmpl].filter(Boolean).join('/');
        const auth = /\[AllowAnonymous\]/.test(attrs) ? 'anonymous' : /\[Authorize\b/.test(attrs) ? 'required' : classAuth;
        out.push({ method: m[1].toUpperCase(), path: `/${full}`.replace(/\/+/g, '/'), handler: `${className}.${method[1]}`, file, line: i + 1, ...(auth ? { auth } : {}) });
      }
    }
    if (line && !line.startsWith('//')) pending = [];
  }
  for (const m of text.matchAll(/\.Map(Get|Post|Put|Delete|Patch)\(\s*"([^"]*)"/g)) {
    out.push({ method: m[1].toUpperCase(), path: m[2].startsWith('/') ? m[2] : `/${m[2]}`, handler: '(minimal API)', file, line: lineAt(text, m.index ?? 0) });
  }
  return out;
}

/** React Router routes: <Route path="…" element={<X />} /> and { path: '…', element: <X /> }. */
export function extractPageRoutes(file: string, text: string): PageRoute[] {
  const out: PageRoute[] = [];
  for (const m of text.matchAll(/<Route\b([^>]*?)\/?>/g)) {
    const attrs = m[1];
    const p = /\bpath\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*["'`]([^"'`]*)["'`]\s*\})/.exec(attrs);
    const comp = /\b(?:element\s*=\s*\{\s*<\s*([\w.]+)|Component\s*=\s*\{\s*([\w.]+)|component\s*=\s*\{\s*([\w.]+))/.exec(attrs);
    if (!p && !/\bindex\b/.test(attrs)) continue;
    out.push({ path: p ? p[1] ?? p[2] ?? p[3] : '(index)', component: comp ? comp[1] ?? comp[2] ?? comp[3] : '?', file, line: lineAt(text, m.index ?? 0) });
  }
  for (const m of text.matchAll(/\{\s*path\s*:\s*['"`]([^'"`]+)['"`]\s*,\s*(?:element\s*:\s*<\s*([\w.]+)|Component\s*:\s*([\w.]+)|component\s*:\s*([\w.]+))/g)) {
    out.push({ path: m[1], component: m[2] ?? m[3] ?? m[4] ?? '?', file, line: lineAt(text, m.index ?? 0) });
  }
  return out;
}

/** Exported functions, classes and constants of a JS/TS module, with parameters for functions. */
export function extractJsExports(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?function\s*\*?\s*(\w*)\s*(\([^)]*\))/gm)) out.push(`${m[1] || 'default'}${clip(m[2], 100)}`);
  for (const m of text.matchAll(/^export\s+(?:default\s+)?(?:abstract\s+)?class\s+(\w+)/gm)) out.push(`class ${m[1]}`);
  for (const m of text.matchAll(/^export\s+(?:const|let|var)\s+(\w+)\s*(?::[^=]+)?=\s*(?:async\s*)?(\([^)]*\)|\w+)\s*=>/gm)) out.push(`${m[1]}${m[2].startsWith('(') ? clip(m[2], 100) : `(${m[2]})`}`);
  for (const m of text.matchAll(/^export\s+(?:const|let|var)\s+(\w+)\s*(?::[^=]+)?=(?!\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>)/gm)) out.push(m[1]);
  for (const m of text.matchAll(/^export\s+(?:interface|type|enum)\s+(\w+)/gm)) out.push(`type ${m[1]}`);
  for (const m of text.matchAll(/^export\s*\{([^}]+)\}(?:\s*from\s*['"]([^'"]+)['"])?/gm)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name) out.push(m[2] ? `${name} (from ${m[2]})` : name);
    }
  }
  const def = /^export\s+default\s+(\w+)\s*;?\s*$/m.exec(text);
  if (def && !out.some((o) => o.startsWith(def[1]))) out.push(`default ${def[1]}`);
  return [...new Set(out)];
}

/** Public C# types (with record parameters and base types) and interface members. */
export function extractCsSymbols(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  let inInterface = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    // A signature whose parameter list continues on the next lines is joined first.
    if (/\(/.test(line) && !/\)/.test(line.slice(line.lastIndexOf('(')))) {
      let j = i + 1;
      while (j < lines.length && j - i < 20 && !/\)/.test(line.slice(line.lastIndexOf('(')))) line += ' ' + lines[j++].trim();
      if (/\)/.test(line.slice(line.lastIndexOf('(')))) i = j - 1;
    }
    const t = /^(?:public|internal)\s+(?:(?:sealed|abstract|static|partial|readonly)\s+)*(class|record|interface|enum|struct)\s+(\w+)(.*)$/.exec(line);
    if (t) {
      inInterface = t[1] === 'interface';
      let rest = t[3].replace(/\{.*$/, '').replace(/;\s*$/, '').trim();
      if (t[1] !== 'record' && rest.startsWith('(')) rest = rest.replace(/^\([^)]*\)\s*/, ''); // primary constructor: only show the base
      out.push(clip(`${t[1]} ${t[2]}${rest ? ` ${rest}` : ''}`));
      continue;
    }
    if (inInterface) {
      const member = /^([\w<>[\],.? ]+?)\s+(\w+)\s*\(([^)]*)\)\s*;$/.exec(line);
      if (member) out.push(`  ${clip(`${member[1]} ${member[2]}(${member[3]})`)}`);
      if (line === '}') inInterface = false;
    }
  }
  return out;
}

// ---------------------------------------------------------------- build

export async function buildProjectMap(folder: string, now = new Date()): Promise<ProjectMap> {
  const { files, hidden } = await listFiles(folder);
  const map: ProjectMap = { version: MAP_VERSION, builtAt: now.toISOString(), fileCount: files.length, files, manifests: [], endpoints: [], pages: [], symbols: [], tests: [], hiddenCount: hidden };
  // Manifests first, so later steps know the frameworks; then tests, then sources.
  const ordered = [...files].sort((a, b) => rank(a) - rank(b));
  let read = 0;
  for (const f of ordered) {
    const base = path.posix.basename(f);
    const kind = manifestKind(base);
    const lang = kind ? undefined : languageOf(f);
    if (!kind && !lang) continue;
    if (/\.d\.ts$|\.min\.js$|(^|\/)(vendor|third_party|generated|migrations)\/|\.(pb|g|generated|designer)\.\w+$/i.test(f)) continue;
    if (read >= MAX_READ_FILES) break;
    let text: string;
    try {
      const abs = path.join(folder, f);
      if ((await fs.stat(abs)).size > MAX_FILE_BYTES) continue;
      text = await fs.readFile(abs, 'utf8');
      read++;
    } catch {
      continue;
    }
    if (kind) {
      const m =
        kind === 'npm' ? extractNpmManifest(f, text) : kind === 'dotnet-solution' ? extractSln(f, text) : kind === 'dotnet-project' ? extractCsproj(f, text) : extractManifest(f, kind, text);
      if (m) map.manifests.push(m);
      continue;
    }
    if (isTestFile(f)) {
      map.tests.push(...extractStaticTests(f, text));
      continue;
    }
    // Rust (and some C++) tests live next to the code they test.
    if (hasInlineTests(f)) map.tests.push(...extractStaticTests(f, text));
    if (lang === 'cs') {
      map.endpoints.push(...extractAspNetEndpoints(f, text));
      const items = extractCsSymbols(text);
      if (items.length) map.symbols.push({ file: f, items });
    } else if (lang === 'js') {
      map.endpoints.push(...extractEndpoints('js', f, text));
      map.pages.push(...extractPageRoutes(f, text), ...extractRouteTables(f, text));
      const items = extractJsExports(text);
      if (items.length) map.symbols.push({ file: f, items });
    } else if (lang) {
      map.endpoints.push(...extractEndpoints(lang, f, text));
      const items = extractSymbols(lang, text);
      if (items.length) map.symbols.push({ file: f, items });
    }
  }
  const frameworks = new Set(map.manifests.filter((m) => m.kind === 'npm').flatMap((m) => (m.dependencies ?? []).map((d) => d.split(' ')[0])));
  map.pages.push(...fileBasedRoutes(files, frameworks));
  map.pages = dedupe(map.pages, (p) => `${p.file}:${p.line}:${p.path}`);
  map.endpoints = dedupe(map.endpoints, (e) => `${e.file}:${e.line}:${e.method}:${e.path}`);
  map.symbols.sort((a, b) => a.file.localeCompare(b.file));
  return map;
}

function rank(f: string): number {
  if (manifestKind(path.posix.basename(f))) return 0;
  if (isTestFile(f)) return 1;
  return 2;
}

function dedupe<T>(xs: T[], key: (x: T) => string): T[] {
  const seen = new Set<string>();
  return xs.filter((x) => {
    const k = key(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

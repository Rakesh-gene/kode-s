/**
 * Per-language extractors for the project map: public signatures, HTTP endpoints, UI routes
 * and manifests. They are regular-expression readers, not parsers: fast, dependency-free and
 * approximate. The map tells agents where to look; they read the files to confirm details.
 */
import type { Endpoint, Manifest, PageRoute } from './projectMap';

export type Lang = 'cs' | 'js' | 'py' | 'java' | 'kotlin' | 'scala' | 'go' | 'rust' | 'ruby' | 'php' | 'cpp' | 'swift' | 'dart' | 'elixir';

const EXT: Record<string, Lang> = {
  cs: 'cs',
  js: 'js', jsx: 'js', ts: 'js', tsx: 'js', mjs: 'js', cjs: 'js', mts: 'js', cts: 'js',
  py: 'py',
  java: 'java', groovy: 'java',
  kt: 'kotlin', kts: 'kotlin',
  scala: 'scala', sc: 'scala',
  go: 'go',
  rs: 'rust',
  rb: 'ruby',
  php: 'php',
  c: 'cpp', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', h: 'cpp', hh: 'cpp', hpp: 'cpp', hxx: 'cpp',
  swift: 'swift',
  dart: 'dart',
  ex: 'elixir', exs: 'elixir',
};

export function languageOf(file: string): Lang | undefined {
  const dot = file.lastIndexOf('.');
  if (dot < 0 || dot < file.lastIndexOf('/')) return undefined;
  return EXT[file.slice(dot + 1).toLowerCase()];
}

/** Project files Kode-S reads for packages and project structure, by file name. */
export function manifestKind(base: string): Manifest['kind'] | undefined {
  const b = base.toLowerCase();
  if (b === 'package.json') return 'npm';
  if (/\.(cs|fs|vb)proj$/.test(b)) return 'dotnet-project';
  if (/\.slnx?$/.test(b)) return 'dotnet-solution';
  if (b === 'pyproject.toml' || /^requirements[\w.-]*\.txt$/.test(b) || b === 'pipfile') return 'python';
  if (b === 'go.mod') return 'go';
  if (b === 'cargo.toml') return 'cargo';
  if (b === 'pom.xml') return 'maven';
  if (b === 'build.gradle' || b === 'build.gradle.kts' || b === 'settings.gradle' || b === 'settings.gradle.kts') return 'gradle';
  if (b === 'gemfile') return 'ruby';
  if (b === 'composer.json') return 'php';
  if (b === 'cmakelists.txt') return 'cmake';
  if (b === 'package.swift') return 'swift';
  if (b === 'pubspec.yaml') return 'dart';
  if (b === 'mix.exs') return 'elixir';
  if (b === 'deno.json' || b === 'deno.jsonc') return 'deno';
  return undefined;
}

const clip = (s: string, n = 140) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

function lineAt(text: string, index: number): number {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

/** Joins a signature whose parameter list continues on the next lines. Returns the text and the last line used. */
function joinSignature(lines: string[], i: number, max = 15): [string, number] {
  let s = lines[i];
  let depth = 0;
  let j = i;
  for (;;) {
    for (const c of lines[j]) {
      if (c === '(') depth++;
      else if (c === ')') depth--;
    }
    if (depth <= 0 || j - i >= max || j + 1 >= lines.length) break;
    j++;
    s += ' ' + lines[j].trim();
  }
  return [s, j];
}

/** The parameter list "(…)" that starts at the first "(" of a signature. */
function params(sig: string): string {
  const start = sig.indexOf('(');
  if (start < 0) return '()';
  let depth = 0;
  for (let i = start; i < sig.length; i++) {
    if (sig[i] === '(') depth++;
    else if (sig[i] === ')' && --depth === 0) return tidy(sig.slice(start, i + 1));
  }
  return tidy(sig.slice(start));
}

/** "( a, b, )" from a signature split over lines → "(a, b)". */
function tidy(p: string): string {
  return p.replace(/\s+/g, ' ').replace(/^\(\s+/, '(').replace(/,?\s*\)$/, ')');
}

// ---------------------------------------------------------------- signatures

/** "class Cart(items)" or "class Cart : Base": no space before a parameter or type list. */
function decl(kind: string, name: string, rest: string): string {
  const r = rest.trim();
  return clip(`${kind} ${name}${r ? (/^[(<[]/.test(r) ? r : ` ${r}`) : ''}`);
}

export function extractSymbols(lang: Lang, text: string): string[] {
  switch (lang) {
    case 'py':
      return pySymbols(text);
    case 'java':
      return javaSymbols(text);
    case 'kotlin':
      return kotlinSymbols(text);
    case 'scala':
      return scalaSymbols(text);
    case 'go':
      return goSymbols(text);
    case 'rust':
      return rustSymbols(text);
    case 'ruby':
      return rubySymbols(text);
    case 'php':
      return phpSymbols(text);
    case 'cpp':
      return cppSymbols(text);
    case 'swift':
      return swiftSymbols(text);
    case 'dart':
      return dartSymbols(text);
    case 'elixir':
      return elixirSymbols(text);
    default:
      return [];
  }
}

function pySymbols(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  let inClass = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const cls = /^class\s+(\w+)\s*(\([^)]*\))?\s*:/.exec(line);
    if (cls) {
      inClass = !cls[1].startsWith('_');
      if (inClass) out.push(clip(`class ${cls[1]}${cls[2] && cls[2] !== '()' ? cls[2] : ''}`));
      continue;
    }
    const fn = /^(\s*)(async\s+)?def\s+(\w+)\s*\(/.exec(line);
    if (fn) {
      const top = fn[1] === '';
      if (top) inClass = false;
      const name = fn[3];
      const isPrivate = name.startsWith('_') && name !== '__init__';
      const [sig, j] = joinSignature(lines, i);
      i = j;
      if (isPrivate || (!top && !inClass) || (!top && fn[1].length > 8)) continue;
      const p = params(sig).replace(/^\(\s*(self|cls)\s*,?\s*/, '(');
      const ret = /\)\s*->\s*([^:]+):/.exec(sig.slice(sig.indexOf(params(sig))))?.[1];
      out.push(`${top ? '' : '  '}${clip(`${fn[2] ? 'async ' : ''}${name}${p}${ret ? ` -> ${ret.trim()}` : ''}`)}`);
      continue;
    }
    if (/^\S/.test(line) && !/^(@|#|"""|''')/.test(line)) inClass = false;
  }
  return out;
}

const JAVA_TYPE = /^\s*(public\s+|protected\s+)?(?:(?:abstract|final|static|sealed|non-sealed|strictfp)\s+)*(class|interface|enum|record|@interface)\s+(\w+)([^{]*)/;

function javaSymbols(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  let inInterface = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    const t = JAVA_TYPE.exec(line);
    if (t && (t[1] || /^\S/.test(line))) {
      inInterface = t[2] === 'interface';
      out.push(decl(t[2], t[3], t[4]));
      continue;
    }
    const m = /^\s+(?:public\s+|(?=(?:default\s+|static\s+)?[\w<>[\],.? ]+\s+\w+\s*\([^)]*\)\s*(?:throws [\w., ]+)?;))(?:(?:static|final|abstract|synchronized|default|native)\s+)*(?:<[^>]+>\s+)?([\w<>[\],.? ]+?)\s+(\w+)\s*\(/.exec(line);
    if (m && (line.includes('public') || inInterface) && !/^\s*(return|new|throw|else)\b/.test(line)) {
      const [sig, j] = joinSignature(lines, i);
      i = j;
      out.push(`  ${clip(`${m[1]} ${m[2]}${params(sig)}`)}`);
    }
  }
  return out;
}

function kotlinSymbols(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/\b(private|protected)\b/.test(line.split(/\b(class|fun|object|interface)\b/)[0] ?? '')) continue;
    const t = /^\s*(?:(?:public|internal|open|abstract|sealed|data|enum|inner|value|annotation|expect|actual)\s+)*(class|interface|object)\s+(\w+)([^{=]*)/.exec(line);
    if (t && !/^\s*(\/\/|\*)/.test(line)) {
      out.push(clip(decl(t[1], t[2], t[3])));
      continue;
    }
    const f = /^(\s*)(?:(?:public|internal|open|override|suspend|inline|operator|abstract|infix|tailrec)\s+)*fun\s+(?:<[^>]+>\s*)?((?:[\w.]+\.)?(?:`[^`]+`|\w+))\s*\(/.exec(line);
    if (f) {
      const [sig, j] = joinSignature(lines, i);
      i = j;
      const ret = /\)\s*:\s*([\w<>?,. ]+)/.exec(sig.slice(sig.indexOf(params(sig))))?.[1];
      out.push(`${f[1] ? '  ' : ''}${clip(`fun ${f[2]}${params(sig)}${ret ? `: ${ret.trim()}` : ''}`)}`);
    }
  }
  return out;
}

function scalaSymbols(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/^\s*(?:(?:final|sealed|abstract|case|implicit|open)\s+)*(class|object|trait|enum)\s+(\w+)([^{\n=]*)/gm)) out.push(clip(decl(m[1], m[2], m[3])));
  for (const m of text.matchAll(/^(\s+)(?:override\s+)?def\s+(\w+)\s*(\([^)]*\))?\s*(?::\s*([^=\n{]+))?/gm)) out.push(`  ${clip(`def ${m[2]}${m[3] ?? ''}${m[4] ? `: ${m[4].trim()}` : ''}`)}`);
  return out;
}

function goSymbols(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = /^type\s+([A-Z]\w*)(\[[^\]]*\])?\s+(struct|interface|func|[\w.[\]*]+)/.exec(lines[i]);
    if (t) {
      out.push(`type ${t[1]}${t[2] ?? ''} ${t[3]}`);
      continue;
    }
    const f = /^func\s+(\([^)]*\)\s*)?([A-Z]\w*)/.exec(lines[i]);
    if (f) {
      const [sig, j] = joinSignature(lines, i);
      i = j;
      out.push(clip(sig.replace(/^func\s+/, '').replace(/\s*\{\s*$/, '')));
    }
  }
  return out;
}

function rustSymbols(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = /^\s*pub(?:\([^)]*\))?\s+(struct|enum|trait|type|mod|union)\s+(\w+)/.exec(line);
    if (t) {
      out.push(`${t[1]} ${t[2]}`);
      continue;
    }
    const im = /^impl(?:<[^>]*>)?\s+(.+?)\s*(?:where\b.*)?\{?\s*$/.exec(line);
    if (im) {
      out.push(clip(`impl ${im[1]}`));
      continue;
    }
    const f = /^(\s*)pub(?:\([^)]*\))?\s+(?:(?:async|const|unsafe)\s+|extern\s+"[^"]*"\s+)*fn\s+(\w+)/.exec(line);
    if (f) {
      const [sig, j] = joinSignature(lines, i);
      i = j;
      const body = sig.replace(/^\s*pub(?:\([^)]*\))?\s+/, '').replace(/\s*(where\b.*)?\{.*$/, '').replace(/;\s*$/, '');
      out.push(`${f[1] ? '  ' : ''}${clip(body)}`);
    }
  }
  return out;
}

function rubySymbols(text: string): string[] {
  const out: string[] = [];
  let privateFrom = -1;
  for (const raw of text.split(/\r?\n/)) {
    const c = /^(\s*)(class|module)\s+([\w:]+)(\s*<\s*[\w:]+)?/.exec(raw);
    if (c) {
      privateFrom = -1;
      out.push(clip(`${c[2]} ${c[3]}${c[4] ?? ''}`));
      continue;
    }
    const vis = /^(\s*)(private|protected)\s*$/.exec(raw);
    if (vis) {
      privateFrom = vis[1].length;
      continue;
    }
    const d = /^(\s*)def\s+(self\.)?([\w]+[?!=]?)\s*(\([^)]*\))?/.exec(raw);
    if (d && !(privateFrom >= 0 && d[1].length >= privateFrom) && !d[3].startsWith('_')) out.push(`  ${clip(`${d[2] ?? ''}${d[3]}${d[4] ?? ''}`)}`);
  }
  return out;
}

function phpSymbols(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = /^\s*(?:(?:abstract|final|readonly)\s+)*(class|interface|trait|enum)\s+(\w+)([^{]*)/.exec(line);
    if (t && !/^\s*(\/\/|\*|#)/.test(line)) {
      out.push(clip(decl(t[1], t[2], t[3])));
      continue;
    }
    const f = /^(\s*)(?:(?:public|static|final|abstract)\s+)*function\s+(\w+)\s*\(/.exec(line);
    if (f && (/\bpublic\b/.test(line) || f[1] === '' || /^\s*(?:static\s+|abstract\s+)?function/.test(line)) && !/\b(private|protected)\b/.test(line)) {
      const [sig, j] = joinSignature(lines, i);
      i = j;
      const ret = /\)\s*:\s*([?\w\\|]+)/.exec(sig.slice(sig.indexOf(params(sig))))?.[1];
      out.push(`${f[1] ? '  ' : ''}${clip(`${f[2]}${params(sig)}${ret ? `: ${ret}` : ''}`)}`);
    }
  }
  return out;
}

const CPP_NOT_FN = /^(if|for|while|switch|return|else|do|sizeof|catch|case|new|delete|throw|static_assert|using|typedef|template|namespace|class|struct|enum|union)$/;

function cppSymbols(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/^\s*(?:template\s*<[^>]*>\s*)?(class|struct)\s+(?:\w+\s+)?(\w+)\s*(?:final\s*)?(:[^{;]*)?\{/gm)) out.push(clip(`${m[1]} ${m[2]}${m[3] ? ` ${m[3].trim()}` : ''}`));
  // Free functions and declarations at the start of a line (declarations in headers, definitions in sources).
  for (const m of text.matchAll(/^((?:[\w:<>,]+[\s*&]+)+?)(~?[A-Za-z_][\w:]*)\s*\(([^;{)]*)\)\s*(const)?\s*(?:noexcept\s*)?(;|\{|$)/gm)) {
    const name = m[2].split('::').pop() ?? '';
    const ret = m[1].trim();
    if (!name || CPP_NOT_FN.test(name) || /^(static|return|else|case)\b/.test(ret) || /^(if|for|while)$/.test(ret)) continue;
    out.push(clip(`${ret} ${m[2]}(${m[3].trim()})${m[4] ? ' const' : ''}`));
  }
  return [...new Set(out)];
}

function swiftSymbols(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (/\b(private|fileprivate)\b/.test(raw)) continue;
    const t = /^\s*(?:@\w+\s+)*(?:(?:public|open|final|internal|indirect)\s+)*(class|struct|enum|protocol|actor|extension)\s+(\w+)([^{]*)/.exec(raw);
    if (t) {
      out.push(clip(decl(t[1], t[2], t[3])));
      continue;
    }
    const f = /^(\s*)(?:@\w+\s+)*(?:(?:public|open|internal|static|class|override|mutating|final|nonisolated)\s+)*func\s+(\w+)\s*(<[^>]*>)?\s*(\([^)]*\))?\s*(async\s+)?(throws\s+)?(?:->\s*([^{]+))?/.exec(raw);
    if (f) out.push(`${f[1] ? '  ' : ''}${clip(`func ${f[2]}${f[4] ?? '(…)'}${f[7] ? ` -> ${f[7].trim()}` : ''}`)}`);
  }
  return out;
}

function dartSymbols(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/^(?:abstract\s+|sealed\s+|base\s+|final\s+|interface\s+)*(class|mixin|enum|extension)\s+([A-Za-z]\w*)([^{]*)/gm)) out.push(clip(decl(m[1], m[2], m[3])));
  for (const m of text.matchAll(/^([A-Za-z][\w<>?, ]*)\s+([a-z]\w*)\s*(\([^)]*\))\s*(?:async\s*)?(?:\{|=>)/gm)) if (!/^(return|if|else|for|while)$/.test(m[1].trim())) out.push(clip(`${m[1].trim()} ${m[2]}${m[3]}`));
  return out;
}

function elixirSymbols(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const mod = /^\s*defmodule\s+([\w.]+)/.exec(raw);
    if (mod) {
      out.push(`defmodule ${mod[1]}`);
      continue;
    }
    const d = /^\s*def\s+(\w+[?!]?)\s*(\([^)]*\))?/.exec(raw);
    if (d) out.push(`  ${clip(`def ${d[1]}${d[2] ?? ''}`)}`);
  }
  return [...new Set(out)];
}

// ---------------------------------------------------------------- HTTP endpoints

export function extractEndpoints(lang: Lang, file: string, text: string): Endpoint[] {
  switch (lang) {
    case 'js':
      return jsEndpoints(file, text);
    case 'py':
      return pyEndpoints(file, text);
    case 'java':
    case 'kotlin':
      return springEndpoints(file, text);
    case 'go':
      return goEndpoints(file, text);
    case 'rust':
      return rustEndpoints(file, text);
    case 'ruby':
      return rubyEndpoints(file, text);
    case 'php':
      return phpEndpoints(file, text);
    case 'elixir':
      return phoenixEndpoints(file, text);
    default:
      return [];
  }
}

const slash = (p: string) => (`/${p}`).replace(/\/+/g, '/');
const join = (base: string | undefined, p: string) => (base ? slash(`${base}/${p}`).replace(/(.)\/$/, '$1') : slash(p));

/** Express, Koa, Fastify and Hono routes, NestJS controllers and Next.js/SvelteKit route handlers. */
function jsEndpoints(file: string, text: string): Endpoint[] {
  const out: Endpoint[] = [];
  for (const m of text.matchAll(/\b(\w+)\.(get|post|put|delete|patch|all)\(\s*(['"`])(\/[^'"`]*)\3/g)) {
    if (!/^(app|router|server|api|fastify|hono|routes?|\w*[Rr]outer|\w*[Aa]pp)$/.test(m[1])) continue;
    out.push({ method: m[2].toUpperCase(), path: m[4], handler: `${m[1]}.${m[2]}`, file, line: lineAt(text, m.index ?? 0) });
  }
  const ctrl = /@Controller\(\s*(?:['"`]([^'"`]*)['"`])?/.exec(text);
  if (ctrl) {
    for (const m of text.matchAll(/@(Get|Post|Put|Delete|Patch|All)\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)\s*(?:@\w+\([^)]*\)\s*)*(?:public\s+|async\s+)*(\w+)\s*\(/g)) {
      out.push({ method: m[1].toUpperCase(), path: join(ctrl[1], m[2] ?? ''), handler: m[3], file, line: lineAt(text, m.index ?? 0) });
    }
  }
  // Next.js app router (app/**/route.ts) and SvelteKit (+server.ts): exported method handlers.
  const route = /(?:^|\/)app\/(.*?)\/?route\.[cm]?[jt]sx?$/.exec(file) ?? /(?:^|\/)src\/routes\/(.*?)\/?\+server\.[jt]s$/.exec(file);
  if (route) {
    const p = fileRoutePath(route[1]);
    for (const m of text.matchAll(/^export\s+(?:async\s+)?(?:function\s+|const\s+)(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\b/gm)) {
      out.push({ method: m[1], path: p, handler: m[1], file, line: lineAt(text, m.index ?? 0) });
    }
  }
  return out;
}

/** FastAPI, Flask (including blueprints and APIRouter prefixes) and Django urls.py. */
function pyEndpoints(file: string, text: string): Endpoint[] {
  const out: Endpoint[] = [];
  const prefixes = new Map<string, string>();
  for (const m of text.matchAll(/(\w+)\s*=\s*(?:APIRouter|Blueprint)\(([^)]*)\)/g)) {
    const p = /(?:url_)?prefix\s*=\s*['"]([^'"]*)['"]/.exec(m[2])?.[1];
    if (p) prefixes.set(m[1], p);
  }
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const d = /^\s*@(\w+)\.(get|post|put|delete|patch|head|options|route|api_route|websocket)\(\s*(?:path\s*=\s*|rule\s*=\s*)?[rfu]?(['"])([^'"]*)\3(.*)$/.exec(lines[i]);
    if (!d) continue;
    let methods = [d[2].toUpperCase()];
    if (d[2] === 'route' || d[2] === 'api_route') {
      const list = /methods\s*=\s*[[(]([^\])]*)[\])]/.exec(d[5])?.[1];
      methods = list ? [...list.matchAll(/['"](\w+)['"]/g)].map((x) => x[1].toUpperCase()) : ['GET'];
    }
    let handler = '?';
    for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
      const fn = /^\s*(?:async\s+)?def\s+(\w+)/.exec(lines[j]);
      if (fn) {
        handler = fn[1];
        break;
      }
    }
    for (const method of methods) out.push({ method, path: join(prefixes.get(d[1]), d[4]), handler, file, line: i + 1 });
  }
  if (/(^|\/)urls\.py$/.test(file)) {
    for (const m of text.matchAll(/\b(re_)?path\(\s*r?(['"])([^'"]*)\2\s*,\s*(include\([^)]*\)|[\w.]+(?:\.as_view\(\))?)/g)) {
      out.push({ method: 'ANY', path: slash(m[3]), handler: m[4], file, line: lineAt(text, m.index ?? 0) });
    }
  }
  return out;
}

/** Spring MVC/WebFlux and JAX-RS annotations (Java and Kotlin). */
function springEndpoints(file: string, text: string): Endpoint[] {
  if (!/@(RestController|Controller|RequestMapping|GetMapping|PostMapping|Path|GET|POST)\b/.test(text)) return [];
  const out: Endpoint[] = [];
  const lines = text.split(/\r?\n/);
  let pending: string[] = [];
  let base: string | undefined;
  let cls = '';
  const firstString = (s: string) => /\(\s*(?:value\s*=\s*|path\s*=\s*)?[[{]?\s*"([^"]*)"/.exec(s)?.[1];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('@')) {
      pending.push(line);
      continue;
    }
    const c = /\b(?:class|interface|object)\s+(\w+)/.exec(line);
    if (c && !line.startsWith('//')) {
      cls = c[1];
      const attrs = pending.join(' ');
      const rm = /@(?:RequestMapping|Path)\s*(\([^)]*\))/.exec(attrs);
      base = rm ? firstString(rm[1]) : undefined;
      pending = [];
      continue;
    }
    const method = /(?:fun\s+(\w+)|(\w+)\s*\()/.exec(line);
    if (method && pending.length) {
      const attrs = pending.join(' ');
      const name = method[1] ?? method[2];
      for (const m of attrs.matchAll(/@(Get|Post|Put|Delete|Patch)Mapping\b(\([^)]*\))?/g)) {
        out.push({ method: m[1].toUpperCase(), path: join(base, firstString(m[2] ?? '') ?? ''), handler: `${cls}.${name}`, file, line: i + 1 });
      }
      const rm = /@RequestMapping\s*(\([^)]*\))/.exec(attrs);
      if (rm) {
        const verbs = [...rm[1].matchAll(/RequestMethod\.(\w+)/g)].map((x) => x[1]);
        for (const v of verbs.length ? verbs : ['ANY']) out.push({ method: v, path: join(base, firstString(rm[1]) ?? ''), handler: `${cls}.${name}`, file, line: i + 1 });
      }
      const jaxVerb = /@(GET|POST|PUT|DELETE|PATCH|HEAD)\b/.exec(attrs);
      if (jaxVerb) {
        const p = /@Path\s*(\([^)]*\))/.exec(attrs);
        out.push({ method: jaxVerb[1], path: join(base, p ? firstString(p[1]) ?? '' : ''), handler: `${cls}.${name}`, file, line: i + 1 });
      }
    }
    if (line && !line.startsWith('//')) pending = [];
  }
  return out;
}

/** net/http (including Go 1.22 "GET /path" patterns), gin, echo, chi and fiber. */
function goEndpoints(file: string, text: string): Endpoint[] {
  const out: Endpoint[] = [];
  for (const m of text.matchAll(/\.(GET|POST|PUT|DELETE|PATCH|HEAD|Get|Post|Put|Delete|Patch)\(\s*"(\/[^"]*)"\s*,\s*([\w.]+)?/g)) {
    out.push({ method: m[1].toUpperCase(), path: m[2], handler: m[3] ?? '(inline)', file, line: lineAt(text, m.index ?? 0) });
  }
  for (const m of text.matchAll(/\.Handle(?:Func)?\(\s*"(?:(GET|POST|PUT|DELETE|PATCH)\s+)?(\/[^"]*)"\s*,\s*([\w.]+)?/g)) {
    out.push({ method: m[1] ?? 'ANY', path: m[2], handler: m[3] ?? '(inline)', file, line: lineAt(text, m.index ?? 0) });
  }
  return out;
}

/** actix-web and Rocket attributes, and axum's .route(…). */
function rustEndpoints(file: string, text: string): Endpoint[] {
  const out: Endpoint[] = [];
  for (const m of text.matchAll(/#\[(get|post|put|delete|patch)\(\s*"([^"]*)"[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/g)) {
    out.push({ method: m[1].toUpperCase(), path: m[2], handler: m[3], file, line: lineAt(text, m.index ?? 0) });
  }
  for (const m of text.matchAll(/\.route\(\s*"([^"]*)"\s*,\s*([^)]*\)(?:\s*\.\s*\w+\([^)]*\))*)/g)) {
    for (const h of m[2].matchAll(/\b(get|post|put|delete|patch)\(\s*([\w:]+)\s*\)/g)) {
      out.push({ method: h[1].toUpperCase(), path: m[1], handler: h[2], file, line: lineAt(text, m.index ?? 0) });
    }
  }
  return out;
}

/** Rails config/routes.rb and Sinatra. */
function rubyEndpoints(file: string, text: string): Endpoint[] {
  const out: Endpoint[] = [];
  const routes = /(^|\/)config\/routes\.rb$/.test(file);
  for (const m of text.matchAll(/^\s*(get|post|put|patch|delete)\s+['"]([^'"]+)['"]([^\n]*)/gm)) {
    const to = /to:\s*['"]([^'"]+)['"]/.exec(m[3])?.[1] ?? /=>\s*['"]([^'"]+)['"]/.exec(m[3])?.[1];
    if (!routes && !/\bdo\b/.test(m[3])) continue;
    out.push({ method: m[1].toUpperCase(), path: slash(m[2]), handler: to ?? (routes ? '?' : '(block)'), file, line: lineAt(text, m.index ?? 0) });
  }
  if (routes) {
    for (const m of text.matchAll(/^\s*(resources?)\s+:(\w+)([^\n]*)/gm)) {
      const only = /only:\s*(?:%i\[([^\]]*)\]|\[([^\]]*)\])/.exec(m[3]);
      out.push({ method: 'REST', path: `/${m[2]}`, handler: `${m[2]}#${only ? (only[1] ?? only[2]).split(/[\s,:]+/).filter(Boolean).join(',') : '*'}`, file, line: lineAt(text, m.index ?? 0) });
    }
  }
  return out;
}

/** Laravel Route:: calls and Symfony #[Route] attributes. */
function phpEndpoints(file: string, text: string): Endpoint[] {
  const out: Endpoint[] = [];
  for (const m of text.matchAll(/Route::(get|post|put|patch|delete|any|resource|apiResource)\(\s*['"]([^'"]*)['"]\s*,\s*([^;]+?)\)\s*(?:->|;)/g)) {
    out.push({ method: /resource/i.test(m[1]) ? 'REST' : m[1].toUpperCase(), path: slash(m[2]), handler: clip(m[3], 80), file, line: lineAt(text, m.index ?? 0) });
  }
  for (const m of text.matchAll(/#\[Route\(\s*['"]([^'"]*)['"]([^\]]*)\]\s*(?:#\[[^\]]*\]\s*)*public\s+function\s+(\w+)/g)) {
    const verbs = /methods:\s*\[([^\]]*)\]/.exec(m[2])?.[1];
    for (const v of verbs ? [...verbs.matchAll(/['"](\w+)['"]/g)].map((x) => x[1]) : ['ANY']) out.push({ method: v.toUpperCase(), path: slash(m[1]), handler: m[3], file, line: lineAt(text, m.index ?? 0) });
  }
  return out;
}

/** Phoenix router: get "/path", Controller, :action. */
function phoenixEndpoints(file: string, text: string): Endpoint[] {
  if (!/router\.ex$/.test(file)) return [];
  const out: Endpoint[] = [];
  for (const m of text.matchAll(/^\s*(get|post|put|patch|delete|resources|live)\s+"([^"]*)"\s*,\s*([\w.]+)(?:\s*,\s*:(\w+))?/gm)) {
    out.push({ method: m[1] === 'resources' ? 'REST' : m[1] === 'live' ? 'LIVE' : m[1].toUpperCase(), path: m[2], handler: `${m[3]}${m[4] ? `.${m[4]}` : ''}`, file, line: lineAt(text, m.index ?? 0) });
  }
  return out;
}

// ---------------------------------------------------------------- UI routes

/** "(group)/users/[id]" → "/users/[id]": route groups and parallel-route slots are not part of the URL. */
function fileRoutePath(dir: string): string {
  const parts = dir.split('/').filter((p) => p && !/^\(.*\)$/.test(p) && !p.startsWith('@'));
  return `/${parts.join('/')}`;
}

/**
 * Routes defined by file layout: Next.js (app/ and pages/), Nuxt (pages/*.vue) and SvelteKit
 * (src/routes/+page.svelte). `frameworks` are the npm packages the folder uses.
 */
export function fileBasedRoutes(files: string[], frameworks: Set<string>): PageRoute[] {
  const out: PageRoute[] = [];
  const next = frameworks.has('next');
  for (const f of files) {
    let m: RegExpExecArray | null;
    if (next && (m = /^(?:src\/)?app\/(.*?)\/?page\.(?:[jt]sx?|mdx)$/.exec(f))) out.push({ path: fileRoutePath(m[1]), component: 'page', file: f, line: 1 });
    else if (next && (m = /^(?:src\/)?pages\/(.*)\.(?:[jt]sx?|mdx)$/.exec(f)) && !/^(_app|_document|_error|api\/)/.test(m[1])) {
      out.push({ path: fileRoutePath(m[1].replace(/(^|\/)index$/, '')), component: 'page', file: f, line: 1 });
    } else if (frameworks.has('nuxt') && (m = /^(?:app\/)?pages\/(.*)\.vue$/.exec(f))) out.push({ path: fileRoutePath(m[1].replace(/(^|\/)index$/, '')), component: 'page', file: f, line: 1 });
    else if (frameworks.has('@sveltejs/kit') && (m = /^src\/routes\/(.*?)\/?\+page\.svelte$/.exec(f))) out.push({ path: fileRoutePath(m[1]), component: '+page', file: f, line: 1 });
  }
  return out;
}

/** Vue Router and Angular route tables: { path: '…', component: X }. */
export function extractRouteTables(file: string, text: string): PageRoute[] {
  const out: PageRoute[] = [];
  for (const m of text.matchAll(/\{\s*path\s*:\s*['"`]([^'"`]*)['"`]\s*,\s*(?:name\s*:\s*['"`][^'"`]*['"`]\s*,\s*)?(?:component\s*:\s*(?:\(\)\s*=>\s*import\(\s*['"`]([^'"`]+)['"`]\s*\)|([\w.]+))|loadComponent\s*:\s*\(\)\s*=>\s*import\(\s*['"`]([^'"`]+)['"`]\s*\))/g)) {
    out.push({ path: m[1] || '(index)', component: m[3] ?? m[2] ?? m[4] ?? '?', file, line: lineAt(text, m.index ?? 0) });
  }
  return out;
}

// ---------------------------------------------------------------- manifests

const tomlSection = (text: string, name: string): string => {
  const re = new RegExp(`^\\[${name.replace(/\./g, '\\.')}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm');
  return re.exec(text)?.[1] ?? '';
};
const tomlKeys = (section: string): string[] =>
  [...section.matchAll(/^([\w.-]+)\s*=\s*(.+)$/gm)].map((m) => {
    const v = /^"([^"]*)"/.exec(m[2].trim())?.[1] ?? /version\s*=\s*"([^"]*)"/.exec(m[2])?.[1];
    return v ? `${m[1]} ${v}` : m[1];
  });

/** Packages and project structure of a non-npm, non-.NET project file. */
export function extractManifest(file: string, kind: Manifest['kind'], text: string): Manifest | undefined {
  const base = file.slice(file.lastIndexOf('/') + 1).toLowerCase();
  switch (kind) {
    case 'python': {
      if (base === 'pyproject.toml') {
        const name = /^name\s*=\s*"([^"]+)"/m.exec(tomlSection(text, 'project') || tomlSection(text, 'tool.poetry'))?.[1];
        const arr = /^dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(tomlSection(text, 'project'))?.[1] ?? '';
        const deps = [...arr.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
        deps.push(...tomlKeys(tomlSection(text, 'tool.poetry.dependencies')).filter((d) => !d.startsWith('python')));
        const scripts = Object.fromEntries([...tomlSection(text, 'project.scripts').matchAll(/^([\w.-]+)\s*=\s*"([^"]+)"/gm)].map((m) => [m[1], m[2]]));
        return { file, kind, name, dependencies: deps, ...(Object.keys(scripts).length ? { scripts } : {}) };
      }
      if (base === 'pipfile') return { file, kind, dependencies: tomlKeys(tomlSection(text, 'packages')) };
      return { file, kind, dependencies: text.split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter((l) => l && !l.startsWith('-')) };
    }
    case 'go': {
      const name = /^module\s+(\S+)/m.exec(text)?.[1];
      const framework = /^go\s+([\d.]+)/m.exec(text)?.[1];
      const deps = [...text.matchAll(/^\s*(?:require\s+)?([\w.-]+\.[\w./-]+)\s+(v[\w.+-]+)(?!.*\/\/ indirect)/gm)].map((m) => `${m[1]} ${m[2]}`);
      return { file, kind, name, framework: framework ? `go ${framework}` : undefined, dependencies: deps };
    }
    case 'cargo': {
      const name = /^name\s*=\s*"([^"]+)"/m.exec(tomlSection(text, 'package'))?.[1];
      const members = /members\s*=\s*\[([\s\S]*?)\]/.exec(tomlSection(text, 'workspace'))?.[1];
      return {
        file,
        kind,
        name,
        dependencies: [...tomlKeys(tomlSection(text, 'dependencies')), ...tomlKeys(tomlSection(text, 'dev-dependencies')).map((d) => `${d} (dev)`)],
        ...(members ? { projects: [...members.matchAll(/"([^"]+)"/g)].map((m) => m[1]) } : {}),
      };
    }
    case 'maven': {
      const stripped = text.replace(/<parent>[\s\S]*?<\/parent>/, '').replace(/<build>[\s\S]*?<\/build>/, '');
      const name = /<artifactId>([^<]+)<\/artifactId>/.exec(stripped.replace(/<dependencies>[\s\S]*<\/dependencies>/, ''))?.[1];
      const framework = /<(?:java\.version|maven\.compiler\.(?:release|source))>([^<]+)</.exec(text)?.[1];
      const deps = [...text.matchAll(/<dependency>\s*<groupId>([^<]+)<\/groupId>\s*<artifactId>([^<]+)<\/artifactId>(?:\s*<version>([^<]+)<\/version>)?/g)].map((m) => `${m[1]}:${m[2]}${m[3] ? ` ${m[3]}` : ''}`);
      const modules = [...text.matchAll(/<module>([^<]+)<\/module>/g)].map((m) => m[1]);
      return { file, kind, name, framework: framework ? `java ${framework}` : undefined, dependencies: deps, ...(modules.length ? { projects: modules } : {}) };
    }
    case 'gradle': {
      if (base.startsWith('settings.gradle')) {
        const projects = [...text.matchAll(/include\s*\(?([^)\n]+)\)?/g)].flatMap((m) => [...m[1].matchAll(/["']:?([^"']+)["']/g)].map((x) => x[1]));
        const name = /rootProject\.name\s*=\s*["']([^"']+)["']/.exec(text)?.[1];
        return { file, kind, name, dependencies: [], projects };
      }
      const deps = [...text.matchAll(/\b(implementation|api|compileOnly|runtimeOnly|testImplementation|kapt|ksp)\s*\(?\s*["']([^"']+)["']/g)].map((m) => `${m[2]}${m[1].startsWith('test') ? ' (test)' : ''}`);
      const plugins = [...text.matchAll(/\bid\s*\(?\s*["']([^"']+)["']\s*\)?(?:\s*version\s*["']([^"']+)["'])?/g)].map((m) => m[1]);
      return { file, kind, framework: plugins.join(', ') || undefined, dependencies: deps };
    }
    case 'ruby':
      return { file, kind, dependencies: [...text.matchAll(/^\s*gem\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/gm)].map((m) => `${m[1]}${m[2] ? ` ${m[2]}` : ''}`) };
    case 'php':
    case 'deno': {
      try {
        const j = JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')) as { name?: string; require?: Record<string, string>; 'require-dev'?: Record<string, string>; scripts?: Record<string, unknown>; tasks?: Record<string, string>; imports?: Record<string, string> };
        const deps = { ...(j.require ?? {}), ...(j['require-dev'] ?? {}), ...(j.imports ?? {}) };
        const scripts = Object.fromEntries(Object.entries(j.scripts ?? j.tasks ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v.join(' && ') : String(v)]));
        return { file, kind, name: j.name, scripts, dependencies: Object.entries(deps).map(([n, v]) => `${n} ${v}`) };
      } catch {
        return undefined;
      }
    }
    case 'cmake': {
      const name = /project\s*\(\s*([\w-]+)/i.exec(text)?.[1];
      const targets = [...text.matchAll(/add_(executable|library)\s*\(\s*([\w-]+)/gi)].map((m) => `${m[2]} (${m[1].toLowerCase()})`);
      const deps = [...text.matchAll(/find_package\s*\(\s*([\w-]+)/gi)].map((m) => m[1]);
      deps.push(...[...text.matchAll(/FetchContent_Declare\s*\(\s*([\w-]+)/gi)].map((m) => m[1]));
      return { file, kind, name, dependencies: deps, ...(targets.length ? { projects: targets } : {}) };
    }
    case 'swift': {
      const name = /name:\s*"([^"]+)"/.exec(text)?.[1];
      const deps = [...text.matchAll(/\.package\(\s*(?:name:\s*"[^"]*"\s*,\s*)?(?:url|path):\s*"([^"]+)"/g)].map((m) => m[1].replace(/^https?:\/\/(www\.)?github\.com\//, '').replace(/\.git$/, ''));
      const targets = [...text.matchAll(/\.(?:executableTarget|target|testTarget)\(\s*name:\s*"([^"]+)"/g)].map((m) => m[1]);
      return { file, kind, name, dependencies: deps, ...(targets.length ? { projects: targets } : {}) };
    }
    case 'dart': {
      const name = /^name:\s*(\S+)/m.exec(text)?.[1];
      const section = (key: string) => /^(\w+):\s*$/m.test(text) ? (new RegExp(`^${key}:\\s*$([\\s\\S]*?)(?=^\\S)`, 'm').exec(`${text}\nend:`)?.[1] ?? '') : '';
      const deps = [...section('dependencies').matchAll(/^ {2}([\w-]+):\s*(.*)$/gm), ...section('dev_dependencies').matchAll(/^ {2}([\w-]+):\s*(.*)$/gm)].map((m) => `${m[1]}${m[2].trim() ? ` ${m[2].trim()}` : ''}`);
      return { file, kind, name, framework: /^\s+flutter:\s*$/m.test(section('dependencies')) || /sdk:\s*flutter/.test(text) ? 'flutter' : undefined, dependencies: deps };
    }
    case 'elixir': {
      const name = /app:\s*:(\w+)/.exec(text)?.[1];
      const deps = [...text.matchAll(/\{\s*:(\w+)\s*,\s*"([^"]+)"/g)].map((m) => `${m[1]} ${m[2]}`);
      return { file, kind, name, dependencies: deps };
    }
    default:
      return undefined;
  }
}

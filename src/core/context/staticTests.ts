/**
 * Test IDs read from test source, without running anything. They are approximate (a report is
 * the authority), so prompts label them "from source". IDs follow the report conventions Kode-S
 * checks proofs against: xUnit DisplayName or Namespace.Class.Method, describe/it titles joined
 * with single spaces, JUnit "classname.name" (pytest, JUnit, PHPUnit, GoogleTest, XCTest), bare
 * function names (Go), module paths (Rust), and a custom runner's own `ids` list.
 */
export interface StaticTest {
  id: string;
  file: string;
  line: number;
  framework:
    | 'xunit'
    | 'nunit'
    | 'mstest'
    | 'js'
    | 'playwright'
    | 'runner'
    | 'pytest'
    | 'junit'
    | 'go'
    | 'rust'
    | 'rspec'
    | 'minitest'
    | 'phpunit'
    | 'gtest'
    | 'catch2'
    | 'xctest'
    | 'dart'
    | 'exunit';
}

export function isTestFile(file: string): boolean {
  return (
    /(^|\/)(tests?|__tests__|e2e|specs?|integration-tests|androidTest)\//i.test(file) ||
    /\.(test|spec|e2e|cy)\.[cm]?[jt]sx?$/i.test(file) ||
    /Tests?\.cs$/.test(file) ||
    /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(file) ||
    /_test\.go$/.test(file) ||
    /(Test|Tests|IT|Spec)\.(java|kt|groovy|scala)$/.test(file) ||
    /_(spec|test)\.rb$/.test(file) ||
    /Test\.php$/.test(file) ||
    /(_test|_unittest|_tests)\.(cc|cpp|cxx|c)$/.test(file) ||
    /Tests?\.swift$/.test(file) ||
    /_test\.dart$/.test(file) ||
    /_test\.exs$/.test(file)
  );
}

/** Languages whose tests usually sit inside the source files they test. */
export function hasInlineTests(file: string): boolean {
  return /\.rs$/.test(file);
}

export function extractStaticTests(file: string, text: string): StaticTest[] {
  if (/\.cs$/i.test(file)) return extractDotnetTests(file, text);
  if (/\.[cm]?[jt]sx?$/i.test(file)) return [...extractJsTests(file, text), ...extractRunnerIds(file, text)];
  if (/\.py$/.test(file)) return extractPythonTests(file, text);
  if (/\.(java|kt|groovy|scala)$/.test(file)) return extractJvmTests(file, text);
  if (/\.go$/.test(file)) return extractGoTests(file, text);
  if (/\.rs$/.test(file)) return extractRustTests(file, text);
  if (/\.rb$/.test(file)) return extractRubyTests(file, text);
  if (/\.php$/.test(file)) return extractPhpTests(file, text);
  if (/\.(cc|cpp|cxx|c|h|hpp)$/.test(file)) return extractCppTests(file, text);
  if (/\.swift$/.test(file)) return extractSwiftTests(file, text);
  if (/\.dart$/.test(file)) return extractJsTests(file, text).map((t) => ({ ...t, framework: 'dart' as const }));
  if (/\.exs?$/.test(file)) return extractExUnitTests(file, text);
  return [];
}

function lineOf(text: string, index: number): number {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

// ---------------------------------------------------------------- .NET

export function extractDotnetTests(file: string, text: string): StaticTest[] {
  const out: StaticTest[] = [];
  const ns = /^\s*namespace\s+([\w.]+)/m.exec(text)?.[1];
  const lines = text.split(/\r?\n/);
  let cls = '';
  let pending: { framework: StaticTest['framework']; displayName?: string; line: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const c = /\bclass\s+(\w+)/.exec(line);
    if (c && !line.startsWith('//')) cls = c[1];
    const attr = /^\[(Fact|Theory|Test|TestCase|TestMethod|DataTestMethod)\b(.*)\]$/.exec(line);
    if (attr) {
      const framework = attr[1] === 'Fact' || attr[1] === 'Theory' ? 'xunit' : attr[1].startsWith('Test') && attr[1] !== 'TestMethod' ? 'nunit' : 'mstest';
      const dn = /DisplayName\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(attr[2])?.[1];
      pending = { framework, displayName: dn ?? pending?.displayName, line: i + 1 };
      continue;
    }
    if (!pending) continue;
    if (line.startsWith('[') || line === '') continue;
    const m = /^(?:public|internal|private|protected)?\s*(?:static\s+)?(?:async\s+)?[\w<>[\],.? ]+\s+(\w+)\s*\(/.exec(line);
    if (m) {
      const fqn = [ns, cls, m[1]].filter(Boolean).join('.');
      out.push({ id: pending.displayName ?? fqn, file, line: pending.line, framework: pending.framework });
    }
    pending = undefined;
  }
  return out;
}

// ---------------------------------------------------------------- JavaScript / TypeScript

/**
 * Brace depth before each character, and whether the character is code (1) or inside a
 * string, template literal or comment (0).
 */
function scanCode(text: string): { depth: Int32Array; code: Uint8Array } {
  const n = text.length;
  const depth = new Int32Array(n + 1);
  const code = new Uint8Array(n + 1);
  let d = 0;
  let i = 0;
  const skipTo = (end: number) => {
    for (; i < end && i < n; i++) depth[i] = d;
  };
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '/' && next === '/') {
      const eol = text.indexOf('\n', i);
      skipTo(eol < 0 ? n : eol);
      continue;
    }
    if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      skipTo(end < 0 ? n : end + 2);
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      skipTo(Math.min(n, j + 1));
      continue;
    }
    depth[i] = d;
    code[i] = 1;
    if (c === '{') d++;
    else if (c === '}') d = Math.max(0, d - 1);
    i++;
  }
  depth[n] = d;
  return { depth, code };
}

const CALL = /\b(describe|context|suite|group|test\.describe|it|test|specify)(?:\.(?:only|skip|concurrent|serial|parallel|fixme|todo))*\s*\(\s*(["'`])((?:\\.|(?!\2)[^\\])*)\2/g;

export function extractJsTests(file: string, text: string): StaticTest[] {
  const { depth, code } = scanCode(text);
  const playwright = /@playwright\/test/.test(text);
  const blocks: { title: string; start: number; end: number }[] = [];
  const tests: { title: string; index: number }[] = [];
  for (const m of text.matchAll(CALL)) {
    const index = m.index ?? 0;
    // A call inside a comment or a string is not a test.
    if (!code[index]) continue;
    const kind = m[1];
    const title = m[3].replace(/\\(["'`\\])/g, '$1');
    if (kind === 'describe' || kind === 'context' || kind === 'suite' || kind === 'group' || kind === 'test.describe') {
      let open = text.indexOf('{', index + m[0].length);
      while (open >= 0 && !code[open]) open = text.indexOf('{', open + 1);
      if (open < 0) continue;
      const inside = depth[open] + 1;
      let end = text.length;
      for (let j = open + 1; j < text.length; j++) {
        if (text[j] === '}' && code[j] && depth[j] === inside) {
          end = j;
          break;
        }
      }
      blocks.push({ title, start: open, end });
    } else tests.push({ title, index });
  }
  return tests.map((t) => {
    const ancestors = blocks.filter((b) => b.start < t.index && t.index < b.end).sort((a, b) => a.start - b.start);
    return { id: [...ancestors.map((a) => a.title), t.title].join(' '), file, line: lineOf(text, t.index), framework: playwright ? 'playwright' : 'js' };
  });
}

/** A custom runner's declared IDs: `const ids = ['…', '…']` (as in a {"tests":[{id,status}]} runner). */
export function extractRunnerIds(file: string, text: string): StaticTest[] {
  const out: StaticTest[] = [];
  for (const m of text.matchAll(/\b(?:const|let|var)\s+(?:ids|testIds|TEST_IDS|IDS)\s*=\s*\[([\s\S]*?)\]/g)) {
    const base = m.index ?? 0;
    for (const s of m[1].matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)) {
      out.push({ id: s[2], file, line: lineOf(text, base + m[0].indexOf(s[0])), framework: 'runner' });
    }
  }
  return out;
}

// ---------------------------------------------------------------- Python (pytest JUnit: classname = dotted path)

export function extractPythonTests(file: string, text: string): StaticTest[] {
  const out: StaticTest[] = [];
  const mod = file.replace(/\.py$/, '').split('/').join('.');
  const lines = text.split(/\r?\n/);
  let cls: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const c = /^class\s+(\w+)\s*(?:\(([^)]*)\))?\s*:/.exec(line);
    if (c) {
      cls = c[1].startsWith('Test') || /TestCase/.test(c[2] ?? '') ? c[1] : undefined;
      continue;
    }
    const top = /^(?:async\s+)?def\s+(test\w*)\s*\(/.exec(line);
    if (top) {
      cls = undefined;
      out.push({ id: `${mod}.${top[1]}`, file, line: i + 1, framework: 'pytest' });
      continue;
    }
    const m = /^\s+(?:async\s+)?def\s+(test\w*)\s*\(/.exec(line);
    if (m && cls) out.push({ id: `${mod}.${cls}.${m[1]}`, file, line: i + 1, framework: 'pytest' });
    else if (/^\S/.test(line) && !/^(@|#)/.test(line)) cls = undefined;
  }
  return out;
}

// ---------------------------------------------------------------- JUnit / TestNG (Java, Kotlin, Groovy, Scala)

export function extractJvmTests(file: string, text: string): StaticTest[] {
  const out: StaticTest[] = [];
  const pkg = /^\s*package\s+([\w.]+)/m.exec(text)?.[1];
  const lines = text.split(/\r?\n/);
  let cls = '';
  let pending: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) continue;
    const c = /^(?:[\w@]+\s+)*(?:class|object)\s+(\w+)/.exec(line);
    if (c && !line.startsWith('@')) cls = c[1];
    if (/^@(Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate|org\.junit\.(jupiter\.api\.)?Test)\b/.test(line)) pending = i + 1;
    if (pending === undefined) continue;
    // Annotations may share the line with the method ("@Test void adds() {").
    line = line.replace(/^(@[\w.]+(\([^)]*\))?\s*)+/, '');
    if (!line) continue;
    const m = /\bfun\s+(?:`([^`]+)`|(\w+))\s*\(/.exec(line) ?? /\bdef\s+(?:"([^"]+)"|(\w+))\s*\(/.exec(line) ?? /(?:void|Unit|[\w<>[\]]+)\s+(\w+)\s*\(/.exec(line);
    if (m) {
      const name = m[1] ?? m[2] ?? m[3];
      out.push({ id: [pkg, cls, name].filter(Boolean).join('.'), file, line: pending, framework: 'junit' });
    }
    pending = undefined;
  }
  return out;
}

// ---------------------------------------------------------------- Go (gotestsum JUnit: name = the test function)

export function extractGoTests(file: string, text: string): StaticTest[] {
  const out: StaticTest[] = [];
  for (const m of text.matchAll(/^func\s+(Test\w*)\s*\(\s*\w+\s+\*testing\.T\s*\)/gm)) out.push({ id: m[1], file, line: lineOf(text, m.index ?? 0), framework: 'go' });
  return out;
}

// ---------------------------------------------------------------- Rust (cargo-nextest JUnit: name = module path)

export function extractRustTests(file: string, text: string): StaticTest[] {
  const out: StaticTest[] = [];
  const lines = text.split(/\r?\n/);
  const mods: { indent: number; name: string }[] = [];
  let pending: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    while (mods.length && line === '}' && indent <= mods[mods.length - 1].indent) {
      mods.pop();
      break;
    }
    const mod = /^(?:pub\s+)?mod\s+(\w+)\s*\{/.exec(line);
    if (mod) {
      mods.push({ indent, name: mod[1] });
      continue;
    }
    if (/^#\[(?:[\w:]+::)?test\b/.test(line)) {
      pending = i + 1;
      continue;
    }
    if (pending !== undefined) {
      const fn = /^(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/.exec(line);
      if (fn) {
        out.push({ id: [...mods.map((m) => m.name), fn[1]].join('::'), file, line: pending, framework: 'rust' });
        pending = undefined;
      } else if (!line.startsWith('#[')) pending = undefined;
    }
  }
  return out;
}

// ---------------------------------------------------------------- Ruby (RSpec full descriptions, Minitest Class.test_name)

/** Blocks are nested by indentation, which is how Ruby code is written in practice. */
export function extractRubyTests(file: string, text: string): StaticTest[] {
  const out: StaticTest[] = [];
  const stack: { indent: number; title: string }[] = [];
  let cls: string | undefined;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    while (stack.length && indent <= stack[stack.length - 1].indent) stack.pop();
    const group = /^\s*(?:RSpec\.)?(describe|context|feature|shared_examples)\s*\(?\s*(?:(['"])(.*?)\2|([A-Z][\w:]*))/.exec(raw);
    if (group) {
      stack.push({ indent, title: group[3] ?? group[4] });
      continue;
    }
    const ex = /^\s*(it|specify|example|scenario)\s*\(?\s*(['"])(.*?)\2/.exec(raw);
    if (ex) {
      out.push({ id: [...stack.map((s) => s.title), ex[3]].join(' '), file, line: i + 1, framework: 'rspec' });
      continue;
    }
    const c = /^\s*class\s+([\w:]+)\s*<\s*[\w:]*Test/.exec(raw);
    if (c) cls = c[1];
    const d = /^\s*def\s+(test_\w+)/.exec(raw);
    if (d && cls) out.push({ id: `${cls}.${d[1]}`, file, line: i + 1, framework: 'minitest' });
    const t = /^\s*test\s+(['"])(.*?)\1\s+do/.exec(raw);
    if (t && cls) out.push({ id: `${cls}.test_${t[2].replace(/\s+/g, '_')}`, file, line: i + 1, framework: 'minitest' });
  }
  return out;
}

// ---------------------------------------------------------------- PHPUnit (JUnit classname = Namespace.Class)

export function extractPhpTests(file: string, text: string): StaticTest[] {
  const out: StaticTest[] = [];
  const ns = /^\s*namespace\s+([\w\\]+)\s*;/m.exec(text)?.[1];
  const cls = /\bclass\s+(\w+)/.exec(text)?.[1];
  if (!cls) return out;
  const prefix = [ns?.replace(/\\/g, '.'), cls].filter(Boolean).join('.');
  const lines = text.split(/\r?\n/);
  let marked = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/@test\b|#\[Test\]/.test(line)) marked = true;
    const m = /public\s+function\s+(\w+)\s*\(/.exec(line);
    if (m) {
      if (m[1].startsWith('test') || marked) out.push({ id: `${prefix}.${m[1]}`, file, line: i + 1, framework: 'phpunit' });
      marked = false;
    }
  }
  return out;
}

// ---------------------------------------------------------------- C and C++ (GoogleTest Suite.Name, Catch2/doctest titles)

export function extractCppTests(file: string, text: string): StaticTest[] {
  const out: StaticTest[] = [];
  for (const m of text.matchAll(/^\s*(?:TEST|TEST_F|TEST_P|TYPED_TEST)\(\s*(\w+)\s*,\s*(\w+)\s*\)/gm)) out.push({ id: `${m[1]}.${m[2]}`, file, line: lineOf(text, m.index ?? 0), framework: 'gtest' });
  for (const m of text.matchAll(/^\s*(?:TEST_CASE|SCENARIO|TEST_CASE_METHOD\(\s*\w+\s*,)\s*\(?\s*"([^"]+)"/gm)) out.push({ id: m[1], file, line: lineOf(text, m.index ?? 0), framework: 'catch2' });
  for (const m of text.matchAll(/^\s*BOOST_(?:AUTO|FIXTURE)_TEST_CASE\(\s*(\w+)/gm)) out.push({ id: m[1], file, line: lineOf(text, m.index ?? 0), framework: 'gtest' });
  return out;
}

// ---------------------------------------------------------------- Swift (XCTest Class.testName)

export function extractSwiftTests(file: string, text: string): StaticTest[] {
  const out: StaticTest[] = [];
  let cls: string | undefined;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const c = /\bclass\s+(\w+)\s*:\s*XCTestCase/.exec(lines[i]);
    if (c) cls = c[1];
    const f = /\bfunc\s+(test\w*)\s*\(\s*\)/.exec(lines[i]);
    if (f && cls) out.push({ id: `${cls}.${f[1]}`, file, line: i + 1, framework: 'xctest' });
    const st = /@Test(?:\(\s*"([^"]+)"[^)]*\))?\s*(?:\n\s*)?func\s+(\w+)/.exec(lines[i] + (lines[i + 1] ? `\n${lines[i + 1]}` : ''));
    if (st && /^\s*@Test/.test(lines[i])) out.push({ id: st[2], file, line: i + 1, framework: 'xctest' });
  }
  return out;
}

// ---------------------------------------------------------------- Elixir (ExUnit: "test <describe> <name>")

export function extractExUnitTests(file: string, text: string): StaticTest[] {
  const out: StaticTest[] = [];
  let describe: { indent: number; title: string } | undefined;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const indent = raw.length - raw.trimStart().length;
    if (describe && raw.trim() === 'end' && indent <= describe.indent) describe = undefined;
    const d = /^\s*describe\s+"([^"]+)"/.exec(raw);
    if (d) {
      describe = { indent, title: d[1] };
      continue;
    }
    const t = /^\s*test\s+"([^"]+)"/.exec(raw);
    if (t) out.push({ id: `test ${describe ? `${describe.title} ` : ''}${t[1]}`, file, line: i + 1, framework: 'exunit' });
  }
  return out;
}

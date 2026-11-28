import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ReportFormat } from './types';

export type ReportedStatus = 'passed' | 'failed' | 'skipped';

export interface ReportedTest {
  /** Every name the test can be referred to by, most specific first. */
  ids: string[];
  status: ReportedStatus;
  message?: string;
}

export interface ParsedReport {
  format: Exclude<ReportFormat, 'auto'>;
  tests: ReportedTest[];
}

/** Parses a test report. Integration tests and UI automation use the same model. */
export function parseReport(text: string, format: ReportFormat = 'auto'): ParsedReport {
  const trimmed = text.trimStart();
  if (format === 'trx' || (format === 'auto' && trimmed.startsWith('<') && /<TestRun\b/.test(text))) {
    return { format: 'trx', tests: parseTrx(text) };
  }
  if (format === 'junit' || (format === 'auto' && trimmed.startsWith('<'))) {
    return { format: 'junit', tests: parseJunit(text) };
  }
  if (format === 'dart' || (format === 'auto' && /^\{"(?:protocolVersion|type)"/.test(trimmed) && trimmed.includes('\n'))) {
    return { format: 'dart', tests: parseDart(text) };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('The report is not valid JSON or XML.');
  }
  const obj = data as Record<string, unknown>;
  if (format === 'playwright' || (format === 'auto' && Array.isArray(obj.suites) && obj.config !== undefined)) {
    return { format: 'playwright', tests: parsePlaywright(obj) };
  }
  if (format === 'mocha' || (format === 'auto' && obj.stats !== undefined && Array.isArray(obj.tests) && Array.isArray(obj.passes))) {
    return { format: 'mocha', tests: parseMocha(obj) };
  }
  if (format === 'rspec' || (format === 'auto' && Array.isArray(obj.examples))) {
    return { format: 'rspec', tests: parseRspec(obj) };
  }
  if (format === 'jest' || (format === 'auto' && Array.isArray(obj.testResults))) {
    return { format: 'jest', tests: parseJest(obj) };
  }
  if (format === 'minimal' || (format === 'auto' && Array.isArray(obj.tests))) {
    return { format: 'minimal', tests: parseMinimal(obj) };
  }
  throw new Error(`Unknown report format. Supported: ${SUPPORTED_REPORTS}.`);
}

export const SUPPORTED_REPORTS =
  'Vitest/Jest JSON, Mocha JSON, Playwright JSON, RSpec JSON, Dart/Flutter JSON (--file-reporter json:…), JUnit XML (pytest, Maven/Gradle, Go via gotestsum, cargo-nextest, PHPUnit, CTest, Swift, Deno, Bun, node:test, Cypress), TRX, and {"tests":[{"id","status"}]}';

/**
 * The text of a report. A report path that is a folder (Maven, Gradle and Cypress write one
 * file per test class or spec) is read as all XML files in it, joined: the JUnit and TRX
 * parsers read test cases wherever they appear.
 */
export async function readReportText(reportPath: string): Promise<string> {
  const st = await fs.stat(reportPath);
  if (!st.isDirectory()) return fs.readFile(reportPath, 'utf8');
  const files: string[] = [];
  const walk = async (dir: string, depth: number) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) await walk(p, depth + 1);
      else if (e.isFile() && /\.(xml|trx)$/i.test(e.name)) files.push(p);
    }
  };
  await walk(reportPath, 0);
  if (files.length === 0) throw new Error(`The report folder ${reportPath} has no XML files.`);
  files.sort();
  const parts = await Promise.all(files.map((f) => fs.readFile(f, 'utf8')));
  return parts.map((t) => t.replace(/^\s*<\?xml[^>]*\?>/, '')).join('\n');
}

function normStatus(s: unknown): ReportedStatus {
  const v = String(s ?? '').toLowerCase();
  if (v === 'passed' || v === 'pass' || v === 'success' || v === 'expected') return 'passed';
  if (v === 'skipped' || v === 'pending' || v === 'todo' || v === 'disabled' || v === 'notexecuted' || v === 'focused' || v === 'skip')
    return 'skipped';
  return 'failed';
}

function parseMinimal(obj: Record<string, unknown>): ReportedTest[] {
  return (obj.tests as { id?: unknown; status?: unknown; message?: unknown }[]).map((t) => ({
    ids: [String(t.id ?? '')],
    status: normStatus(t.status),
    message: t.message === undefined ? undefined : String(t.message),
  }));
}

function parseMocha(obj: Record<string, unknown>): ReportedTest[] {
  const pending = new Set((obj.pending as { fullTitle?: string }[] | undefined)?.map((t) => t.fullTitle) ?? []);
  return (obj.tests as { title?: string; fullTitle?: string; err?: { message?: string } }[]).map((t) => {
    const failed = !!t.err && Object.keys(t.err).length > 0;
    return {
      ids: unique([t.fullTitle ?? t.title ?? '', t.title ?? '']),
      status: failed ? 'failed' : pending.has(t.fullTitle) ? 'skipped' : 'passed',
      message: failed ? t.err?.message : undefined,
    };
  });
}

function parseRspec(obj: Record<string, unknown>): ReportedTest[] {
  return (obj.examples as { full_description?: string; description?: string; id?: string; status?: string; exception?: { message?: string } }[]).map((e) => ({
    ids: unique([e.full_description ?? '', e.id ?? '', e.description ?? '']),
    status: normStatus(e.status),
    message: e.exception?.message,
  }));
}

/** Dart and Flutter's JSON reporter: one event per line (testStart, testDone, …). */
function parseDart(text: string): ReportedTest[] {
  const names = new Map<number, string>();
  const errors = new Map<number, string>();
  const out: ReportedTest[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let ev: { type?: string; test?: { id: number; name: string }; testID?: number; result?: string; skipped?: boolean; hidden?: boolean; error?: string };
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'testStart' && ev.test) names.set(ev.test.id, ev.test.name);
    else if (ev.type === 'error' && ev.testID !== undefined && ev.error) errors.set(ev.testID, ev.error);
    else if (ev.type === 'testDone' && ev.testID !== undefined && !ev.hidden) {
      const name = names.get(ev.testID) ?? '';
      if (!name || /^loading /.test(name)) continue;
      out.push({ ids: [name], status: ev.skipped ? 'skipped' : ev.result === 'success' ? 'passed' : 'failed', message: errors.get(ev.testID) });
    }
  }
  return out;
}

function parseJest(obj: Record<string, unknown>): ReportedTest[] {
  const out: ReportedTest[] = [];
  for (const file of obj.testResults as { assertionResults?: unknown[]; message?: string; name?: string }[]) {
    for (const raw of file.assertionResults ?? []) {
      const a = raw as { fullName?: string; title?: string; ancestorTitles?: string[]; status?: string; failureMessages?: string[] };
      const title = a.title ?? '';
      const ancestors = a.ancestorTitles ?? [];
      const full = a.fullName ?? [...ancestors, title].join(' ');
      out.push({
        ids: unique([full, [...ancestors, title].join(' > '), title]),
        status: normStatus(a.status),
        message: a.failureMessages?.join('\n'),
      });
    }
  }
  return out;
}

interface PwSuite {
  title?: string;
  file?: string;
  specs?: PwSpec[];
  suites?: PwSuite[];
}
interface PwSpec {
  title: string;
  ok?: boolean;
  tests?: { status?: string; projectName?: string; results?: { status?: string; error?: { message?: string } }[] }[];
}

function parsePlaywright(obj: Record<string, unknown>): ReportedTest[] {
  const out: ReportedTest[] = [];
  const walk = (suite: PwSuite, titles: string[], isFileSuite: boolean) => {
    const own = isFileSuite || !suite.title ? titles : [...titles, suite.title];
    for (const spec of suite.specs ?? []) {
      const tests = spec.tests ?? [];
      // A spec runs once per project (browser). It passes only if every run passed.
      let status: ReportedStatus = tests.length === 0 ? 'skipped' : 'passed';
      let message: string | undefined;
      const statuses = tests.map((t) => t.status);
      if (statuses.length > 0 && statuses.every((s) => s === 'skipped')) status = 'skipped';
      else if (statuses.some((s) => s === 'unexpected' || s === 'flaky' || s === 'failed')) status = 'failed';
      else if (statuses.some((s) => s === 'skipped')) status = 'skipped';
      if (status === 'failed') {
        message = tests
          .flatMap((t) => t.results ?? [])
          .map((r) => r.error?.message)
          .filter(Boolean)
          .join('\n');
      }
      out.push({ ids: unique([[...own, spec.title].join(' '), [...own, spec.title].join(' › '), [...own, spec.title].join(' > '), spec.title]), status, message });
    }
    for (const child of suite.suites ?? []) walk(child, own, false);
  };
  for (const top of (obj.suites as PwSuite[]) ?? []) walk(top, [], true);
  return out;
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(tag);
  return m ? decodeXml(m[2] ?? m[3] ?? '') : undefined;
}

function parseJunit(text: string): ReportedTest[] {
  const out: ReportedTest[] = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const tag = m[1];
    const body = m[3] ?? '';
    const name = attr(tag, 'name') ?? '';
    const cls = attr(tag, 'classname');
    let status: ReportedStatus = 'passed';
    let message: string | undefined;
    if (/<(failure|error)\b/.test(body)) {
      status = 'failed';
      const fm = /<(?:failure|error)\b([^>]*)/.exec(body);
      message = fm ? attr(fm[1], 'message') : undefined;
    } else if (/<skipped\b/.test(body)) status = 'skipped';
    // Gradle names JUnit 5 tests "method()"; the name without the parentheses also matches.
    const bare = name.replace(/\(\)$/, '');
    const extra = bare !== name ? [cls ? `${cls}.${bare}` : bare, bare] : [];
    out.push({ ids: unique([cls ? `${cls}.${name}` : name, cls ? `${cls} ${name}` : name, name, ...extra]), status, message });
  }
  return out;
}

function parseTrx(text: string): ReportedTest[] {
  const out: ReportedTest[] = [];
  const re = /<UnitTestResult\b([^>]*?)(\/>|>([\s\S]*?)<\/UnitTestResult>)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const name = attr(m[1], 'testName') ?? '';
    const outcome = attr(m[1], 'outcome') ?? '';
    const msg = /<Message>([\s\S]*?)<\/Message>/.exec(m[3] ?? '');
    const short = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name;
    out.push({ ids: unique([name, short]), status: normStatus(outcome), message: msg ? decodeXml(msg[1]) : undefined });
  }
  return out;
}

function unique(xs: string[]): string[] {
  return [...new Set(xs.filter((x) => x !== ''))];
}

export interface IdCheck {
  id: string;
  status: 'passed' | 'failed' | 'skipped' | 'missing' | 'duplicate';
  message?: string;
}

/**
 * Checks each required ID against the report. An ID matches the most specific name first;
 * an ID that matches two different tests at the same specificity is a duplicate and fails.
 */
export function checkRequiredIds(report: ParsedReport, required: string[]): IdCheck[] {
  return required.map((id) => {
    const maxLevels = Math.max(0, ...report.tests.map((t) => t.ids.length));
    for (let level = 0; level < maxLevels; level++) {
      const hits = report.tests.filter((t) => t.ids[level] === id);
      if (hits.length > 1) return { id, status: 'duplicate', message: `${hits.length} tests are named "${id}".` };
      if (hits.length === 1) {
        // Also ambiguous when another test matches the same ID at any level.
        const others = report.tests.filter((t) => t !== hits[0] && t.ids.includes(id));
        if (others.length > 0) return { id, status: 'duplicate', message: `${others.length + 1} tests match "${id}".` };
        return { id, status: hits[0].status, message: hits[0].message };
      }
    }
    return { id, status: 'missing', message: 'Not found in the report.' };
  });
}

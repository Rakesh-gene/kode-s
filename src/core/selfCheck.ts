import { kodesToolName, type KodesTool } from './agent';
import type { CommandRunner } from './commandRunner';
import type { ProofChecker } from './proofChecker';
import type { FolderSetup, SpecProof, TestStatus } from './types';

/**
 * Self-checks: a task or fix checks its own work the way Kode-S's proof will, inside its session.
 *
 * - The `check` tool (served to Claude as `mcp__kodes__check`) runs one of the folder's declared
 *   commands without asking the user and returns a short result: pass or fail, the required tests'
 *   statuses with their messages, and only the error lines and the last lines of the output.
 * - The finish check (a Stop hook) runs the folder's verify commands and required tests when
 *   Claude is about to finish, and sends the failures back while the session still has the code
 *   in context. A failure found there costs one more turn, not a diagnosis, a fix and a re-proof.
 * - The shell guard steers Bash away from what would otherwise wait for the user: file edits
 *   through the shell, and declared commands wrapped in pipes or chains.
 */

/** Default number of times the finish check may send a run back to work (setting `kodeS.finishChecks`). */
export const FINISH_CHECKS = 2;
/** The most the setting allows. */
export const FINISH_CHECKS_LIMIT = 5;

/** The finish-check limit from settings: a whole number from 0 to FINISH_CHECKS_LIMIT, else the default. */
export function finishCheckLimit(value: number | undefined): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? Math.min(value, FINISH_CHECKS_LIMIT) : FINISH_CHECKS;
}

// ---------------------------------------------------------------- compact results

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
// "error" and "exception" also as the end of a name: TypeError, AssertionError, NullReferenceException.
const ERROR_LINE = /\b(\w*(error|exception)s?|fail(s|ed|ure|ures|ing)?|panic(ked)?|traceback|assert(ion)?|expected|cannot|could not|not found|is not defined|undefined|unexpected|timed out)\b|ERR!|✗|✘|×|❌/i;
const NOT_AN_ERROR = /\b0 (errors?|failed|failures?|failing)\b|\b(errors?|failed|failures?|failing):?\s+0\b|^\s*warn(ing)?\b|:\s*warn(ing)?\b/i;
const TAIL_LINES = 20;
const MAX_LINE = 300;

const clipLine = (l: string) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l);

/**
 * The part of a command's output Claude needs: lines that look like errors or failures (in order,
 * once each), then the last lines. Everything else is dropped, so a long build log costs a few
 * hundred tokens instead of thousands.
 */
export function compactOutput(output: string, maxChars = 2500): string {
  const lines = output
    .replace(ANSI, '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim());
  if (lines.length === 0) return '(no output)';
  const tailLines = lines.slice(-TAIL_LINES).map(clipLine);
  const seen = new Set(tailLines);
  const errors: string[] = [];
  const head = lines.slice(0, -TAIL_LINES);
  for (const l of head) {
    const c = clipLine(l);
    if (!ERROR_LINE.test(l) || NOT_AN_ERROR.test(l) || seen.has(c)) continue;
    seen.add(c);
    errors.push(c);
  }
  const errorBudget = Math.floor(maxChars * 0.6);
  let errorText = '';
  for (const e of errors) {
    if (errorText.length + e.length + 1 > errorBudget) {
      errorText += '\n…';
      break;
    }
    errorText += (errorText ? '\n' : '') + e;
  }
  const omitted = head.length - errors.length;
  let tailText = tailLines.join('\n');
  const room = Math.max(200, maxChars - errorText.length);
  if (tailText.length > room) tailText = `…${tailText.slice(tailText.length - room)}`;
  return [errorText, omitted > 0 ? `… (${omitted} other line${omitted === 1 ? '' : 's'} left out)` : '', tailText].filter(Boolean).join('\n');
}

const STATUS_HINT: Partial<Record<TestStatus, string>> = {
  missing: ' (not in the report: the test does not exist yet, or its name differs from this ID)',
  duplicate: ' (more than one test reports this ID: give each test a unique name)',
  skipped: ' (skipped: a required test must run and pass)',
};

/** Test results as Claude needs them: the ones that are not passing, with their messages, then the passing ones. */
export function describeTests(tests: readonly { id: string; status: TestStatus; message?: string }[], maxChars = 3500): string {
  const bad = tests.filter((t) => t.status !== 'passed');
  const good = tests.filter((t) => t.status === 'passed');
  const lines: string[] = [];
  let used = 0;
  for (const t of bad) {
    const msg = t.message?.replace(ANSI, '').trim();
    const line = `- ${t.status}: ${t.id}${STATUS_HINT[t.status] ?? ''}${msg ? `\n  ${msg.slice(0, 600).replace(/\n/g, '\n  ')}${msg.length > 600 ? '…' : ''}` : ''}`;
    if (used + line.length > maxChars) {
      lines.push(`- … and ${bad.length - lines.length} more not passing`);
      break;
    }
    lines.push(line);
    used += line.length;
  }
  if (good.length) lines.push(good.length <= 10 ? good.map((t) => `- passed: ${t.id}`).join('\n') : `- ${good.length} tests passed`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- shell guard

export interface DeclaredCommand {
  name: string;
  run: string[];
}

/** Shell forms that write files. Checked with quoted text removed, and before any here-document body. */
const SHELL_EDITS: RegExp[] = [
  /\bsed\s+(-[a-zA-Z]*i\b|--in-place)/,
  /\bperl\s+-[a-zA-Z]*i/,
  /\btee\b/,
  /\b(Set-Content|Add-Content|Out-File)\b/i,
  // > or >> into a file; not 2>&1, >/dev/null, => or ->.
  /(^|[^0-9&>=\-])>>?\s*(?!&|\/dev\/null\b|nul\b)[^\s|&;<>]/i,
];

const quoteArg = (a: string) => (/[\s"']/.test(a) ? JSON.stringify(a) : a);
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Whether one shell segment is exactly a declared command (spelled with or without quotes). */
function isDeclared(segment: string, d: DeclaredCommand): boolean {
  const s = squash(segment);
  return s === squash(d.run.join(' ')) || s === squash(d.run.map(quoteArg).join(' '));
}

/**
 * Why a Bash command of a task or fix should not run as written, with what to do instead; undefined
 * lets it go on (an exactly declared command runs at once; anything else asks the user as before).
 * - File edits through the shell (sed -i, redirections, tee): the Edit and Write tools apply edits
 *   in the task folder without asking, and Kode-S checks their paths.
 * - A declared command inside a chain or a pipe (`npm run build 2>&1 | tail -20 && npm run lint`):
 *   the check tool runs it without asking and already keeps only what failed.
 */
export function guardShellCommand(command: string, declared: readonly DeclaredCommand[], hasCheckTool: boolean): string | undefined {
  const firstLine = command.includes('<<') ? command.split('\n')[0] : command;
  const unquoted = firstLine.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '""');
  if (SHELL_EDITS.some((re) => re.test(unquoted))) {
    return 'Kode-S refused this command: it edits files through the shell, which needs the user to approve it. Make the change with the Edit or Write tool instead: those apply in your task folder without asking.';
  }
  if (!hasCheckTool || declared.some((d) => isDeclared(command, d))) return undefined;
  const segments = command
    .split(/&&|\|\||;|\||\n/)
    .map((s) => s.replace(/\b\d?>&\d\b|\b\d?>\s*\/dev\/null\b/g, '').trim())
    .filter((s) => s && !/^cd\s+\S+$/.test(s));
  const used = declared.filter((d) => segments.some((s) => isDeclared(s, d)));
  if (used.length === 0) return undefined;
  return `Kode-S refused this command: it wraps declared commands in a chain or a pipe, which needs the user to approve it. Run them with the ${kodesToolName('check')} tool instead (${used.map((u) => `command "${u.name}"`).join(', ')}): it runs them without asking and returns only what failed, so there is no need for tail or grep.`;
}

// ---------------------------------------------------------------- the checker

export interface CheckOutcome {
  passed: boolean;
  text: string;
  cancelled?: boolean;
  /** The finish check ran nothing: the folder is as it was when the last proof passed. */
  unchanged?: boolean;
}

export interface FolderCheckerOptions {
  runner: CommandRunner;
  proof: ProofChecker;
  folderAlias: string;
  folderPath: string;
  setup: FolderSetup;
  /** The spec's proofs in this folder: their tests are the ones a command must pass. */
  proofs: readonly SpecProof[];
  /**
   * Whether the finish check includes the required tests (default true). A task followed by another
   * task in the same folder only builds: some of the folder's required tests are the later task's.
   */
  finishWithTests?: boolean;
  /**
   * The folder's fingerprint when the feature's last proof passed. At that state every check
   * passes, so the finish check runs nothing (a rework that changed nothing in this folder).
   */
  provenAt?: string;
  /** Called with a line for the activity when a command starts and when it ends. */
  onCommand?: (text: string) => void;
  /** Called with the command's output as it streams. */
  onOutput?: (chunk: string) => void;
  /** Applied to every text Claude gets back. */
  redact?: (text: string) => string;
}

const MAX_CAPTURE = 2_000_000;
const unique = (xs: readonly string[]) => [...new Set(xs)];

/** Runs a folder's declared commands for one run of Claude, one at a time. */
export class FolderChecker {
  private chain: Promise<unknown> = Promise.resolve();
  /** For each check (command and tests), the folder fingerprint at which it last passed. */
  private passedAt = new Map<string, string>();

  constructor(private readonly o: FolderCheckerOptions) {}

  get commands(): DeclaredCommand[] {
    return Object.entries(this.o.setup.commands).map(([name, c]) => ({ name, run: c.run }));
  }

  /** The test IDs the spec requires from one command of this folder. */
  required(command: string): string[] {
    return unique(this.o.proofs.filter((p) => p.command === command).flatMap((p) => p.tests));
  }

  /**
   * What the finish check runs: the verify commands no proof uses, then each proof command with its
   * tests. Without tests, every verify command runs as it is and must exit 0.
   */
  finishPlan(): { command: string; tests: string[] }[] {
    const declared = (c: string) => !!this.o.setup.commands[c];
    if (this.o.finishWithTests === false) return this.o.setup.verify.filter(declared).map((command) => ({ command, tests: [] }));
    const proofCommands = unique(this.o.proofs.map((p) => p.command)).filter(declared);
    return [
      ...this.o.setup.verify.filter((v) => !proofCommands.includes(v) && declared(v)).map((command) => ({ command, tests: [] as string[] })),
      ...proofCommands.map((command) => ({ command, tests: this.required(command) })),
    ];
  }

  /** How long the finish check may take: every command's timeout (15 minutes when it has none), plus a minute. */
  finishTimeoutSeconds(): number {
    return this.finishPlan().reduce((s, p) => s + (this.o.setup.commands[p.command]?.timeout_seconds ?? 900), 60);
  }

  /**
   * Runs one declared command (after any that is still running) and returns a short result. Its
   * tests are the ones named, else the folder's required tests for it; `plain` runs it for its exit
   * code alone.
   */
  run(command: string, tests: readonly string[] | undefined, signal: AbortSignal, plain = false): Promise<CheckOutcome> {
    return this.serial(() => this.runNow(command, plain ? [] : tests?.length ? unique(tests) : this.required(command), signal));
  }

  /** One command at a time: a check waits for the one still running. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /**
   * Tests first: the folder's required tests must exist and FAIL, because the change is not made
   * yet (for a bug, that shows they reproduce it). Passes when every one fails; otherwise says which
   * pass already, are missing or are skipped.
   */
  async failingFirstCheck(signal: AbortSignal, bug = false): Promise<CheckOutcome> {
    const { setup, folderAlias: alias, folderPath } = this.o;
    const redact = this.o.redact ?? ((t: string) => t);
    const commands = unique(this.o.proofs.map((p) => p.command)).filter((c) => setup.commands[c]?.report && this.required(c).length);
    const parts: string[] = [];
    let ok = true;
    for (const command of commands) {
      if (signal.aborted) return { passed: false, text: 'Cancelled.', cancelled: true };
      const tests = this.required(command);
      const cmd = setup.commands[command];
      this.o.onCommand?.(`${alias}$ ${cmd.run.join(' ')}  (the new tests must fail first: ${tests.length})`);
      let output = '';
      const r = await this.serial(() =>
        this.o.proof.runProof({
          criterion: '',
          folderAlias: alias,
          folderPath,
          setup,
          command,
          kind: 'integration',
          tests,
          signal,
          onOutput: (t) => {
            if (output.length < MAX_CAPTURE) output += t;
            this.o.onOutput?.(t);
          },
        }),
      );
      if (signal.aborted) return { passed: false, text: 'Cancelled.', cancelled: true };
      const problems = failingFirstProblems(r.tests, bug);
      if (problems.length) ok = false;
      const failing = r.tests.filter((t) => t.status === 'failed');
      const lines = [`${command} (\`${cmd.run.join(' ')}\`):`, ...problems.map((p) => `- ${p}`)];
      if (failing.length) lines.push(`Failing first, as they should (check each fails for the right reason):\n${describeTests(failing, 2500)}`);
      if (r.tests.every((t) => t.status === 'missing')) lines.push(`Output (error lines and the end):\n${compactOutput(output)}`);
      parts.push(lines.join('\n'));
      this.o.onCommand?.(`${alias}: ${command} → ${problems.length ? 'not every new test fails yet' : 'every new test fails, as it should'} (check)`);
    }
    return { passed: ok, text: redact(parts.join('\n\n')) };
  }

  /**
   * The finish check: the verify commands, then the required tests. A failing command that runs no
   * tests (a build, a lint) stops the check there, because the tests would fail with it. A check
   * that passed at the folder's current state (through the check tool) is not run again.
   */
  async finishCheck(signal: AbortSignal): Promise<CheckOutcome> {
    const fp = await this.o.proof.folderFingerprint(this.o.folderPath, this.o.setup);
    if (this.o.provenAt && fp === this.o.provenAt) return { passed: true, text: '', unchanged: true };
    const failed: string[] = [];
    for (const step of this.finishPlan()) {
      if (signal.aborted) return { passed: false, text: 'Cancelled.', cancelled: true };
      if (this.passedAt.get(checkKey(step.command, step.tests)) === fp) continue;
      const r = await this.run(step.command, step.tests, signal, step.tests.length === 0);
      if (r.cancelled) return r;
      if (!r.passed) {
        failed.push(r.text);
        if (step.tests.length === 0) break;
      }
    }
    return { passed: failed.length === 0, text: failed.join('\n\n') };
  }

  private async runNow(command: string, tests: string[], signal: AbortSignal): Promise<CheckOutcome> {
    const { setup, folderAlias: alias, folderPath } = this.o;
    const redact = this.o.redact ?? ((t: string) => t);
    const cmd = setup.commands[command];
    if (!cmd) {
      return { passed: false, text: `"${command}" is not a declared command of ${alias}. Its commands: ${Object.keys(setup.commands).map((n) => `"${n}"`).join(', ') || 'none'}.` };
    }
    const shown = `${command} (\`${cmd.run.join(' ')}\`)`;
    this.o.onCommand?.(`${alias}$ ${cmd.run.join(' ')}  (check${cmd.report && tests.length ? `: ${tests.length} test${tests.length === 1 ? '' : 's'}` : ''})`);
    let output = '';
    const onOutput = (t: string) => {
      if (output.length < MAX_CAPTURE) output += t;
      this.o.onOutput?.(t);
    };

    let passed: boolean;
    let text: string;
    let fingerprint: string | undefined;
    if (cmd.report && tests.length) {
      const r = await this.o.proof.runProof({ criterion: '', folderAlias: alias, folderPath, setup, command, kind: 'integration', tests, signal, onOutput });
      if (signal.aborted) return { passed: false, text: 'Cancelled.', cancelled: true };
      // A verify command must also exit 0, as in Kode-S's proof.
      const mustExitZero = setup.verify.includes(command);
      passed = r.passed && (!mustExitZero || r.exitCode === 0);
      const exit = r.exitCode === null ? '' : ` (exit ${r.exitCode})`;
      const lines = [`${shown}: ${passed ? 'PASSED' : 'FAILED'}${exit}`, describeTests(r.tests)];
      if (!passed && r.reason && !r.tests.some((t) => t.status === 'failed')) lines.push(`Why: ${r.reason}`);
      if (r.passed && !passed) lines.push('Every test named here passed, but this command is one Kode-S verifies, so it must exit 0: other tests or steps in it fail.');
      // Test messages say what failed. The output is only needed when there are none: nothing
      // reported (a compile error, no report), or the command failed outside the named tests.
      const nothingReported = r.tests.every((t) => t.status === 'missing');
      if (!passed && (nothingReported || r.passed)) lines.push(`Output (error lines and the end):\n${compactOutput(output)}`);
      text = lines.join('\n');
      fingerprint = r.fingerprint;
    } else {
      const r = await this.o.runner.run({ cwd: folderPath, args: cmd.run, env: cmd.env, timeoutSeconds: cmd.timeout_seconds, signal, onOutput });
      if (r.cancelled || signal.aborted) return { passed: false, text: 'Cancelled.', cancelled: true };
      passed = r.exitCode === 0;
      text = passed ? `${shown}: PASSED (exit 0)` : `${shown}: FAILED (${r.error ?? `exit ${r.exitCode}`})\n${compactOutput(output)}`;
      if (passed) fingerprint = await this.o.proof.folderFingerprint(folderPath, setup).catch(() => undefined);
    }
    const key = checkKey(command, tests);
    if (passed && fingerprint) this.passedAt.set(key, fingerprint);
    else this.passedAt.delete(key);
    this.o.onCommand?.(`${alias}: ${command} → ${passed ? 'passed' : 'failed'} (check)`);
    return { passed, text: redact(text) };
  }
}

const checkKey = (command: string, tests: readonly string[]) => `${command}\n${[...tests].sort().join('\n')}`;

/** The `check` tool for one run. `signal` stops a command when the run stops. */
export function checkTool(checker: FolderChecker, signal: AbortSignal): KodesTool {
  const commands = checker.commands;
  return {
    name: 'check',
    description: [
      "Run one of this folder's declared commands exactly as Kode-S runs it for the proof, without asking the user, and get a short result:",
      'PASSED or FAILED, the statuses of the tests with their failure messages, and only the error lines and the last lines of the output.',
      `Commands: ${commands.map((c) => `"${c.name}" (${c.run.join(' ')})`).join(', ')}.`,
      'For a command that writes a test report, the result covers the tests this feature requires in this folder, unless you name others in "tests".',
      'Use it instead of Bash for these commands.',
    ].join(' '),
    params: {
      command: { type: 'string', description: 'The declared command to run.', values: commands.map((c) => c.name) },
      tests: {
        type: 'string[]',
        optional: true,
        description: 'Exact test IDs to report on, as the report shows them. Leave out for the tests this feature requires in this folder.',
      },
    },
    run: async (args, callSignal) => {
      const tests = Array.isArray(args.tests) ? args.tests.map(String) : undefined;
      const r = await checker.run(String(args.command ?? ''), tests, AbortSignal.any([signal, callSignal]));
      return { text: r.text, isError: !commands.some((c) => c.name === args.command) };
    },
  };
}

/**
 * What is wrong with tests that must fail before the change: one line per test that passes already,
 * is missing, skipped or reported twice. Empty when every one fails.
 */
export function failingFirstProblems(tests: readonly { id: string; status: TestStatus }[], bug = false): string[] {
  return tests.flatMap((t) => {
    switch (t.status) {
      case 'failed':
        return [];
      case 'passed':
        return [
          bug
            ? `"${t.id}" passes already, so it does not reproduce the bug. It must assert the correct behaviour on the code path where the bug is, and fail because of the bug.`
            : `"${t.id}" passes already, so it does not test the change: it must assert the new behaviour, which does not exist yet.`,
        ];
      case 'missing':
        return [`"${t.id}" is not in the report: write it with exactly this name, and make sure it compiles and runs.`];
      case 'skipped':
        return [`"${t.id}" is skipped: it must run, and fail.`];
      default:
        return [`"${t.id}" is reported more than once: give each test a unique name.`];
    }
  });
}

/** What Claude is told when the finish check of a test-first task sends it back. */
export function failingFirstMessage(results: string, round: number, limit: number, bug = false): string {
  const parts = [
    `Kode-S ran the tests you wrote before letting you finish (check ${round} of ${limit}). Each one must exist and FAIL now, because the ${bug ? 'bug is not fixed' : 'change is not made'} yet, and not every one does:`,
    '',
    results,
    '',
    `Fix the tests, not the code under test: the next task ${bug ? 'fixes the bug' : 'makes the change'}. A test must fail on an assertion about the behaviour, not on a compile error or a typo. Check again with the check tool, then finish.`,
    'End again with a HANDOFF: line that covers all of your work in this run.',
  ];
  if (round >= limit) parts.push('This is the last time Kode-S sends you back; after this, Kode-S checks the tests itself before the next task starts.');
  return parts.join('\n');
}

/** What Claude is told when the finish check sends it back to work. */
export function finishCheckMessage(failures: string, round: number, limit: number): string {
  const parts = [
    `Kode-S ran this folder's checks before letting you finish (check ${round} of ${limit}), and they fail:`,
    '',
    failures,
    '',
    'Fix the code (keep the required test names), check again with the check tool, then finish.',
    "If a failure can only pass once a later task in another folder is done, don't work around it: say which in your HANDOFF and finish.",
    'End again with a HANDOFF: line that covers all of your work in this run, not only this fix: later runs read only your last HANDOFF.',
  ];
  if (round >= limit) parts.push("This is the last time Kode-S sends you back; after this, Kode-S's proof decides.");
  return parts.join('\n');
}

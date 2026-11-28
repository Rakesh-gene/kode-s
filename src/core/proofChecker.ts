import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { CommandRunner } from './commandRunner';
import { fingerprint } from './fingerprint';
import { checkRequiredIds, parseReport, readReportText } from './reports';
import type { FolderSetup, ProofKind, ProofResult, SetupCommand } from './types';
import { tail } from './util';

export interface ProofRun {
  criterion: string;
  folderAlias: string;
  folderPath: string;
  setup: FolderSetup;
  command: string;
  kind: ProofKind;
  tests: string[];
  signal?: AbortSignal;
  onOutput?: (chunk: string) => void;
  /** Called with the report path so the caller can keep a copy. */
  keepReport?: (reportPath: string) => Promise<string | undefined>;
}

export function reportPaths(setup: FolderSetup): string[] {
  return Object.values(setup.commands)
    .map((c) => c.report)
    .filter((r): r is string => !!r);
}

export class ProofChecker {
  constructor(private readonly runner: CommandRunner) {}

  folderFingerprint(folderPath: string, setup: FolderSetup): Promise<string> {
    return fingerprint(folderPath, reportPaths(setup));
  }

  /**
   * Runs one proof command and checks its report:
   * 1. deletes the old report first, so a stale report can't count;
   * 2. checks every required test ID is present exactly once and passed;
   * 3. fails if the source changed while the proof ran.
   */
  async runProof(p: ProofRun): Promise<ProofResult & { fingerprint: string }> {
    const base = { criterion: p.criterion, folder: p.folderAlias, command: p.command, kind: p.kind };
    const cmd: SetupCommand | undefined = p.setup.commands[p.command];
    const fail = (reason: string, extra: Partial<ProofResult> = {}, fp = '') => ({
      ...base,
      passed: false,
      tests: p.tests.map((id) => ({ id, status: 'missing' as const })),
      reason,
      exitCode: null,
      ...extra,
      fingerprint: fp,
    });
    if (!cmd) return fail(`The folder setup has no command "${p.command}".`);
    if (!cmd.report) return fail(`The command "${p.command}" declares no report.`);
    if (p.tests.length === 0) return fail('The proof names no test IDs.');

    const reportFile = path.resolve(p.folderPath, cmd.report);
    await fs.rm(reportFile, { force: true, recursive: true });
    await fs.mkdir(path.dirname(reportFile), { recursive: true });

    const before = await this.folderFingerprint(p.folderPath, p.setup);
    const result = await this.runner.run({
      cwd: p.folderPath,
      args: cmd.run,
      env: cmd.env,
      timeoutSeconds: cmd.timeout_seconds,
      signal: p.signal,
      onOutput: p.onOutput,
    });
    const after = await this.folderFingerprint(p.folderPath, p.setup);
    const outputTail = tail(result.output);

    if (result.cancelled) return fail('Cancelled.', { exitCode: result.exitCode, outputTail }, after);
    if (before !== after) {
      return fail('The source changed while the proof ran, so the result does not describe one version of the code.', { exitCode: result.exitCode, outputTail }, after);
    }

    let text: string;
    try {
      text = await readReportText(reportFile);
    } catch {
      const why = result.error ?? `exit code ${result.exitCode}`;
      return fail(`The command did not write its report (${cmd.report}); ${why}.`, { exitCode: result.exitCode, outputTail }, after);
    }
    const reportCopy = p.keepReport ? await p.keepReport(reportFile) : undefined;

    let parsed;
    try {
      parsed = parseReport(text, cmd.report_format ?? 'auto');
    } catch (err) {
      return fail(`The report could not be read: ${(err as Error).message}`, { exitCode: result.exitCode, outputTail, reportCopy }, after);
    }
    const checks = checkRequiredIds(parsed, p.tests);
    const bad = checks.filter((c) => c.status !== 'passed');
    const passed = bad.length === 0;
    const reason = passed
      ? undefined
      : bad.map((c) => `${c.status}: ${c.id}`).join('; ') + (result.exitCode !== 0 ? ` (exit code ${result.exitCode})` : '');
    return { ...base, passed, tests: checks, reason, exitCode: result.exitCode, reportCopy, outputTail, fingerprint: after };
  }
}

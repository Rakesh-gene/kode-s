import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CommandRunner } from '../../src/core/commandRunner';
import { fingerprint } from '../../src/core/fingerprint';
import { ProofChecker } from '../../src/core/proofChecker';
import type { FolderSetup } from '../../src/core/types';
import { reportScript, tempDir, write } from './helpers';

const node = process.execPath;

async function folderWith(script: string): Promise<{ dir: string; setup: FolderSetup }> {
  const dir = await tempDir('kodes-proof-');
  await write(path.join(dir, 'src', 'index.js'), 'module.exports = 1;\n');
  await write(path.join(dir, 'run-tests.js'), script);
  const setup: FolderSetup = {
    commands: { test: { run: [node, 'run-tests.js'], report: 'reports/tests.json', timeout_seconds: 60 } },
    verify: ['test'],
  };
  return { dir, setup };
}

const checker = new ProofChecker(new CommandRunner());

function proof(dir: string, setup: FolderSetup, tests: string[]) {
  return checker.runProof({ criterion: 'C1', folderAlias: 'app', folderPath: dir, setup, command: 'test', kind: 'integration', tests });
}

describe('ProofChecker (real commands in temporary folders)', () => {
  it('passes when every required ID is present once and passed', async () => {
    const { dir, setup } = await folderWith(reportScript('reports/tests.json', [{ id: 'adds', status: 'passed' }, { id: 'other', status: 'failed' }]));
    const r = await proof(dir, setup, ['adds']);
    expect(r.passed).toBe(true);
    expect(r.tests).toEqual([{ id: 'adds', status: 'passed', message: undefined }]);
    expect(r.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('fails on missing, skipped, failed or duplicate IDs', async () => {
    const { dir, setup } = await folderWith(
      reportScript('reports/tests.json', [
        { id: 'ok', status: 'passed' },
        { id: 'skip', status: 'skipped' },
        { id: 'bad', status: 'failed' },
        { id: 'dup', status: 'passed' },
        { id: 'dup', status: 'passed' },
      ]),
    );
    for (const [id, status] of [
      ['gone', 'missing'],
      ['skip', 'skipped'],
      ['bad', 'failed'],
      ['dup', 'duplicate'],
    ] as const) {
      const r = await proof(dir, setup, ['ok', id]);
      expect(r.passed, id).toBe(false);
      expect(r.tests.find((t) => t.id === id)?.status).toBe(status);
    }
  });

  it('deletes an old report before the run, so a stale report cannot count', async () => {
    const { dir, setup } = await folderWith('process.exit(1)');
    await write(path.join(dir, 'reports', 'tests.json'), JSON.stringify({ tests: [{ id: 'adds', status: 'passed' }] }));
    const r = await proof(dir, setup, ['adds']);
    expect(r.passed).toBe(false);
    expect(r.reason).toMatch(/did not write its report/);
    await expect(fs.access(path.join(dir, 'reports', 'tests.json'))).rejects.toThrow();
  });

  it('fails when the source changes during the proof', async () => {
    const { dir, setup } = await folderWith(
      `require('fs').appendFileSync('src/index.js','// changed\\n');` + reportScript('reports/tests.json', [{ id: 'adds', status: 'passed' }]),
    );
    const r = await proof(dir, setup, ['adds']);
    expect(r.passed).toBe(false);
    expect(r.reason).toMatch(/source changed/);
  });

  it('fingerprints ignore generated folders and report files but see source edits', async () => {
    const dir = await tempDir();
    await write(path.join(dir, 'a.ts'), 'x');
    const base = await fingerprint(dir, ['reports/tests.json']);
    await write(path.join(dir, 'node_modules', 'm', 'i.js'), 'y');
    await write(path.join(dir, 'dist', 'o.js'), 'y');
    await write(path.join(dir, 'reports', 'tests.json'), '{}');
    await write(path.join(dir, 'test-results', 'trace.zip'), 'z');
    expect(await fingerprint(dir, ['reports/tests.json'])).toBe(base);
    await write(path.join(dir, 'a.ts'), 'x2');
    expect(await fingerprint(dir, ['reports/tests.json'])).not.toBe(base);
  });

  it('proves UI automation through a Playwright JSON report', async () => {
    const pw = {
      config: {},
      suites: [{ title: 'todo.spec.ts', file: 'todo.spec.ts', suites: [{ title: 'todo page', specs: [{ title: 'adds an item', tests: [{ status: 'expected' }] }] }] }],
    };
    const dir = await tempDir();
    await write(path.join(dir, 'e2e.js'), `const fs=require('fs');fs.mkdirSync('reports',{recursive:true});fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, ${JSON.stringify(JSON.stringify(pw))});`);
    const setup: FolderSetup = {
      commands: { e2e: { run: [node, 'e2e.js'], report: 'reports/e2e.json', report_format: 'playwright', env: { PLAYWRIGHT_JSON_OUTPUT_NAME: 'reports/e2e.json' } } },
      verify: [],
    };
    const r = await checker.runProof({ criterion: 'C1', folderAlias: 'web', folderPath: dir, setup, command: 'e2e', kind: 'ui', tests: ['todo page adds an item'] });
    expect(r.passed).toBe(true);
    expect(r.kind).toBe('ui');
  });

  it('rejects commands without a report', async () => {
    const dir = await tempDir();
    const r = await checker.runProof({ criterion: 'C1', folderAlias: 'x', folderPath: dir, setup: { commands: { b: { run: [node, '-v'] } }, verify: [] }, command: 'b', kind: 'integration', tests: ['t'] });
    expect(r.passed).toBe(false);
    expect(r.reason).toMatch(/declares no report/);
  });
});

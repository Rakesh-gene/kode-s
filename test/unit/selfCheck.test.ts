import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CommandRunner } from '../../src/core/commandRunner';
import { ProofChecker } from '../../src/core/proofChecker';
import {
  checkTool,
  compactOutput,
  describeTests,
  finishCheckLimit,
  finishCheckMessage,
  FolderChecker,
  guardShellCommand,
  type DeclaredCommand,
} from '../../src/core/selfCheck';
import type { FolderSetup, SpecProof } from '../../src/core/types';
import { tempDir, write } from './helpers';

const node = process.execPath;

describe('compact command output', () => {
  it('keeps error lines and the last lines, and drops the rest', () => {
    const noise = Array.from({ length: 200 }, (_, i) => `  Compiling module ${i}`);
    const output = [
      ...noise.slice(0, 100),
      'src/Auth.cs(12,5): error CS1002: ; expected',
      'warning NU1903: Package has a known vulnerability',
      ...noise.slice(100),
      'Build FAILED.',
      '    0 Warning(s)',
      '    1 Error(s)',
    ].join('\r\n');
    const text = compactOutput(output);
    expect(text).toContain('error CS1002');
    expect(text).toContain('Build FAILED.');
    expect(text).toContain('1 Error(s)');
    expect(text).not.toContain('NU1903');
    expect(text).not.toContain('Compiling module 5\n');
    expect(text).toMatch(/other lines left out/);
    expect(text.length).toBeLessThan(2600);
  });

  it('"0 errors" and warnings are not errors; colour codes are removed; long output is capped', () => {
    const lines = ['\x1b[31mTypeError: x is not a function\x1b[0m', 'Found 0 errors.', 'warning: unused variable', ...Array.from({ length: 30 }, (_, i) => `line ${i}`)];
    const text = compactOutput(lines.join('\n'));
    expect(text).toContain('TypeError: x is not a function');
    expect(text).not.toContain('\x1b[');
    expect(text).not.toContain('Found 0 errors.');
    expect(text).not.toContain('unused variable');
    const huge = compactOutput(Array.from({ length: 5000 }, (_, i) => `error ${i}: ${'x'.repeat(100)}`).join('\n'), 2000);
    expect(huge.length).toBeLessThan(2300);
    expect(compactOutput('')).toBe('(no output)');
  });

  it('test results put what is not passing first, with messages and hints', () => {
    const text = describeTests([
      { id: 'adds', status: 'passed' },
      { id: 'divides', status: 'failed', message: 'Expected 2, received 3' },
      { id: 'rounds', status: 'missing' },
      { id: 'twice', status: 'duplicate' },
    ]);
    expect(text.split('\n')[0]).toBe('- failed: divides');
    expect(text).toContain('  Expected 2, received 3');
    expect(text).toMatch(/missing: rounds \(not in the report/);
    expect(text).toMatch(/duplicate: twice \(more than one test/);
    expect(text.trim().endsWith('- passed: adds')).toBe(true);
    const many = describeTests(Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, status: 'passed' as const })));
    expect(many).toBe('- 30 tests passed');
  });
});

describe('the shell guard', () => {
  const declared: DeclaredCommand[] = [
    { name: 'build', run: ['npm', 'run', 'build'] },
    { name: 'lint', run: ['npm', 'run', 'lint'] },
    { name: 'test', run: ['dotnet', 'test', '--logger', 'trx;LogFileName=t.trx'] },
  ];

  it('refuses file edits through the shell and points to Edit and Write', () => {
    for (const cmd of [
      "sed -i 's/a/b/' src/app.js",
      'perl -pi -e s/a/b/ x.txt',
      "cat > src/api/authApi.js <<'EOF'\nexport const a = 1 > 0\nEOF",
      'echo hello > notes.txt',
      'printf x >> log.txt',
      'echo x | tee out.txt',
      'Set-Content -Path a.txt -Value x',
    ]) {
      expect(guardShellCommand(cmd, declared, true), cmd).toMatch(/Edit or Write tool/);
    }
  });

  it('lets reading commands, stream redirections and quoted > through', () => {
    for (const cmd of ['git status --short', 'ls src 2>/dev/null', 'node --check a.mjs 2>&1', 'node -e "console.log(1 > 0, [1].map(x => x))"', 'grep -n "a -> b" README.md', 'npm ls --depth=0 >/dev/null']) {
      expect(guardShellCommand(cmd, declared, true), cmd).toBeUndefined();
    }
  });

  it('sends declared commands in chains and pipes to the check tool; exact ones run as declared', () => {
    const why = guardShellCommand('cd c:/repos/web && npm run lint 2>&1 | tail -15 && npm run build 2>&1 | tail -8', declared, true);
    expect(why).toMatch(/mcp__kodes__check/);
    expect(why).toContain('command "build"');
    expect(why).toContain('command "lint"');
    expect(guardShellCommand('npm run build', declared, true)).toBeUndefined();
    expect(guardShellCommand('dotnet test --logger "trx;LogFileName=t.trx"', declared, true)).toBeUndefined();
    // Not declared as written (extra arguments): it asks the user, as before.
    expect(guardShellCommand('npm run build -- --watch', declared, true)).toBeUndefined();
    // Without the check tool there is nothing to send it to.
    expect(guardShellCommand('npm run build | tail -5', declared, false)).toBeUndefined();
    expect(guardShellCommand("sed -i 's/a/b/' x", declared, false)).toMatch(/Edit or Write tool/);
  });
});

// A folder whose build reads build.txt and whose test runner reports each test's status from impl.json.
const RUN_TESTS = `
const fs = require('fs');
let impl = {};
try { impl = JSON.parse(fs.readFileSync('impl.json', 'utf8')); } catch {}
const tests = Object.entries(impl).map(([id, ok]) => ({ id, status: ok ? 'passed' : 'failed', message: ok ? undefined : 'Expected ' + id + ' to work' }));
fs.mkdirSync('reports', { recursive: true });
fs.writeFileSync('reports/tests.json', JSON.stringify({ tests }));
console.log('ran ' + tests.length + ' tests');
process.exit(tests.every(t => t.status === 'passed') ? 0 : 1);
`;
const BUILD = `
const fs = require('fs');
const ok = !fs.existsSync('broken.txt');
console.log('compiling');
if (!ok) console.error('src/app.js(3,1): error E1: broken build');
process.exit(ok ? 0 : 2);
`;

async function folder() {
  const dir = await tempDir('kodes-check-');
  await write(path.join(dir, 'run-tests.js'), RUN_TESTS);
  await write(path.join(dir, 'build.js'), BUILD);
  const setup: FolderSetup = {
    commands: {
      build: { run: [node, 'build.js'] },
      test: { run: [node, 'run-tests.js'], report: 'reports/tests.json', timeout_seconds: 60 },
    },
    verify: ['build', 'test'],
  };
  const proofs: SpecProof[] = [{ criterion: 'C1', folder: 'app', command: 'test', kind: 'integration', tests: ['adds', 'divides'] }];
  const commands: string[] = [];
  const runner = new CommandRunner();
  const checker = new FolderChecker({ runner, proof: new ProofChecker(runner), folderAlias: 'app', folderPath: dir, setup, proofs, onCommand: (t) => commands.push(t) });
  const impl = (o: Record<string, boolean>) => write(path.join(dir, 'impl.json'), JSON.stringify(o));
  return { dir, setup, checker, commands, impl };
}

describe('the check tool and the finish check', () => {
  const signal = new AbortController().signal;

  it('reports the required tests with their messages, then a pass once they work', async () => {
    const { checker, impl } = await folder();
    await impl({ adds: true, divides: false });
    const failed = await checker.run('test', undefined, signal);
    expect(failed.passed).toBe(false);
    expect(failed.text).toMatch(/^test \(`.*run-tests\.js`\): FAILED \(exit 1\)/);
    expect(failed.text).toContain('- failed: divides\n  Expected divides to work');
    expect(failed.text).toContain('- passed: adds');

    await impl({ adds: true, divides: true, other: true });
    const passed = await checker.run('test', undefined, signal);
    expect(passed).toEqual({ passed: true, text: expect.stringMatching(/: PASSED \(exit 0\)/) });
    // Only the named tests count.
    const named = await checker.run('test', ['other'], signal);
    expect(named.text).toContain('- passed: other');
    expect(named.text).not.toContain('divides');
  });

  it('a missing test and a broken build come with the output that explains them; an unknown command lists the real ones', async () => {
    const { dir, checker, impl } = await folder();
    await impl({ adds: true });
    const missing = await checker.run('test', undefined, signal);
    expect(missing.text).toMatch(/missing: divides \(not in the report/);
    await write(path.join(dir, 'broken.txt'), 'x');
    const build = await checker.run('build', undefined, signal);
    expect(build.passed).toBe(false);
    expect(build.text).toMatch(/^build \(`.*build\.js`\): FAILED \(exit 2\)/);
    expect(build.text).toContain('error E1: broken build');
    const unknown = await checker.run('deploy', undefined, signal);
    expect(unknown.text).toBe('"deploy" is not a declared command of app. Its commands: "build", "test".');
  });

  it('the finish check runs the build, then the required tests; a broken build stops it there', async () => {
    const { dir, checker, commands, impl } = await folder();
    expect(checker.finishPlan()).toEqual([
      { command: 'build', tests: [] },
      { command: 'test', tests: ['adds', 'divides'] },
    ]);
    await impl({ adds: true, divides: false });
    await write(path.join(dir, 'broken.txt'), 'x');
    const broken = await checker.finishCheck(signal);
    expect(broken.passed).toBe(false);
    expect(broken.text).toContain('error E1');
    expect(broken.text).not.toContain('divides');
    expect(commands.filter((c) => c.includes('$'))).toHaveLength(1);
  });

  it('the finish check reports failing tests, and skips checks that passed with nothing changed since', async () => {
    const { checker, commands, impl } = await folder();
    await impl({ adds: true, divides: false });
    const r = await checker.finishCheck(signal);
    expect(r.passed).toBe(false);
    expect(r.text).toContain('- failed: divides');

    await impl({ adds: true, divides: true });
    const viaTool = await checker.run('test', undefined, signal);
    expect(viaTool.passed).toBe(true);
    const ran = commands.filter((c) => c.includes('$')).length;
    const again = await checker.finishCheck(signal);
    expect(again.passed).toBe(true);
    // Only the build ran: the tests passed through the tool at this exact state of the folder.
    expect(commands.filter((c) => c.includes('$')).length - ran).toBe(1);
    expect(commands.at(-1)).toBe('app: build → passed (check)');
  });

  it('without tests, the finish check runs every verify command for its exit code', async () => {
    const { dir, setup, impl } = await folder();
    const runner = new CommandRunner();
    const proofs: SpecProof[] = [{ criterion: 'C1', folder: 'app', command: 'test', kind: 'integration', tests: ['adds', 'divides'] }];
    const buildOnly = new FolderChecker({ runner, proof: new ProofChecker(runner), folderAlias: 'app', folderPath: dir, setup, proofs, finishWithTests: false });
    expect(buildOnly.finishPlan()).toEqual([
      { command: 'build', tests: [] },
      { command: 'test', tests: [] },
    ]);
    // "divides" is a later task's test: missing is fine, as long as the suite passes.
    await impl({ adds: true });
    expect(await buildOnly.finishCheck(signal)).toEqual({ passed: true, text: '' });
    await impl({ adds: false });
    const r = await buildOnly.finishCheck(signal);
    expect(r.passed).toBe(false);
    expect(r.text).toMatch(/^test \(`.*`\): FAILED \(exit 1\)\nran 1 tests$/);
  });

  it('runs one command at a time', async () => {
    const { dir, setup, checker } = await folder();
    await write(path.join(dir, 'slow.js'), "const fs=require('fs');fs.appendFileSync('log.txt','start\\n');setTimeout(()=>{fs.appendFileSync('log.txt','end\\n')},150);");
    setup.commands.slow = { run: [node, 'slow.js'] };
    await Promise.all([checker.run('slow', undefined, signal), checker.run('slow', undefined, signal)]);
    const { readFile } = await import('node:fs/promises');
    expect((await readFile(path.join(dir, 'log.txt'), 'utf8')).trim().split(/\r?\n/)).toEqual(['start', 'end', 'start', 'end']);
  });

  it('the tool lists the commands, and the messages and limits read right', async () => {
    const { checker, impl } = await folder();
    await impl({ adds: true, divides: true });
    const tool = checkTool(checker, signal);
    expect(tool.name).toBe('check');
    expect(tool.params.command.values).toEqual(['build', 'test']);
    expect(tool.description).toContain(`"build" (${node} build.js)`);
    const r = await tool.run({ command: 'test' }, signal);
    expect(r).toEqual({ text: expect.stringContaining('PASSED'), isError: false });
    expect((await tool.run({ command: 'nope' }, signal)).isError).toBe(true);

    expect(finishCheckMessage('- failed: divides', 1, 2)).not.toMatch(/last time/);
    expect(finishCheckMessage('- failed: divides', 2, 2)).toMatch(/check 2 of 2[\s\S]*- failed: divides[\s\S]*last time/);
    expect([finishCheckLimit(undefined), finishCheckLimit(-1), finishCheckLimit(1.5), finishCheckLimit(0), finishCheckLimit(3), finishCheckLimit(9)]).toEqual([2, 2, 2, 0, 3, 5]);
    expect(checker.finishTimeoutSeconds()).toBe(60 + 900 + 60);
  });
});

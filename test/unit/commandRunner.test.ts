import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CommandRunner, quoteForCmd } from '../../src/core/commandRunner';
import { tempDir, write } from './helpers';

const node = process.execPath;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('CommandRunner', () => {
  it('runs an argument array without a shell and streams output', async () => {
    const dir = await tempDir();
    const runner = new CommandRunner();
    const chunks: string[] = [];
    const r = await runner.run({ cwd: dir, args: [node, '-e', 'console.log(process.argv.slice(1).join("|"))', 'a b', '$HOME', '&&', 'x'], onOutput: (c) => chunks.push(c) });
    expect(r.exitCode).toBe(0);
    // Shell operators and variables arrive as plain text.
    expect(r.output.trim()).toBe('a b|$HOME|&&|x');
    expect(chunks.join('')).toContain('a b|$HOME');
  });

  it('reports a missing program', async () => {
    const r = await new CommandRunner().run({ cwd: await tempDir(), args: ['definitely-not-a-program-kodes'] });
    expect(r.exitCode).toBeNull();
    expect(r.error).toMatch(/not found/i);
  });

  it('enforces timeouts', async () => {
    const start = Date.now();
    const r = await new CommandRunner().run({ cwd: await tempDir(), args: [node, '-e', 'setTimeout(()=>{}, 60000)'], timeoutSeconds: 1 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(15000);
  });

  it('kills the whole process tree on cancel', async () => {
    const dir = await tempDir();
    const pidFile = path.join(dir, 'child.pid');
    await write(
      path.join(dir, 'parent.js'),
      `const {spawn}=require('child_process');const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setTimeout(()=>{},60000);`,
    );
    const runner = new CommandRunner();
    const ac = new AbortController();
    const p = runner.run({ cwd: dir, args: [node, 'parent.js'], signal: ac.signal });
    const fs = await import('node:fs');
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(alive(childPid)).toBe(true);
    ac.abort();
    const r = await p;
    expect(r.cancelled).toBe(true);
    for (let i = 0; i < 60 && alive(childPid); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive(childPid)).toBe(false);
    expect(runner.running).toBe(0);
  });

  it('runs npm through its Windows shim', async () => {
    const r = await new CommandRunner().run({ cwd: await tempDir(), args: ['npm', '--version'], timeoutSeconds: 60 });
    expect(r.exitCode).toBe(0);
    expect(r.output.trim()).toMatch(/^\d+\.\d+/);
  });

  it.runIf(process.platform === 'win32')('passes metacharacters to .cmd programs as plain text', async () => {
    const dir = await tempDir();
    await write(path.join(dir, 'show.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
    await write(path.join(dir, 'show.cmd'), `@"${node}" "%~dp0show.js" %*\r\n`);
    const args = ['a&b', 'x y', '100%', 'q"uote', '(p)', 'c|d', '<e>', '^f', 'g\\'];
    const r = await new CommandRunner().run({ cwd: dir, args: [path.join(dir, 'show.cmd'), ...args] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.output.trim())).toEqual(args);
    expect(quoteForCmd('a&b')).toBe('^"a^&b^"');
  });

  it('killAll stops everything it started', async () => {
    const runner = new CommandRunner();
    const p = runner.run({ cwd: await tempDir(), args: [node, '-e', 'setTimeout(()=>{}, 60000)'] });
    await new Promise((r) => setTimeout(r, 300));
    expect(runner.running).toBe(1);
    runner.killAll();
    const r = await p;
    expect(r.exitCode).not.toBe(0);
  });
});

// Keep a reference so the import is used on non-Windows too.
void execFileSync;

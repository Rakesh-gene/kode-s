import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import * as path from 'node:path';

export interface RunOptions {
  cwd: string;
  args: string[];
  timeoutSeconds?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

export interface RunResult {
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  output: string;
  error?: string;
}

const MAX_CAPTURE = 2_000_000;

/**
 * Runs a declared command as an argument array, without a shell. Output is streamed,
 * timeouts are enforced and the whole process tree is killed on timeout or cancel.
 * It only ever stops processes it started.
 */
export class CommandRunner {
  private readonly live = new Set<ChildProcess>();

  run(opts: RunOptions): Promise<RunResult> {
    return new Promise((resolve) => {
      if (opts.args.length === 0) {
        resolve({ exitCode: null, timedOut: false, cancelled: false, output: '', error: 'Empty command.' });
        return;
      }
      if (opts.signal?.aborted) {
        resolve({ exitCode: null, timedOut: false, cancelled: true, output: '' });
        return;
      }
      const env = { ...process.env, ...(opts.env ?? {}) };
      let child: ChildProcess;
      try {
        const { file, args, verbatim } = resolveCommand(opts.args[0], opts.args.slice(1), opts.cwd, env);
        child = spawn(file, args, {
          cwd: opts.cwd,
          env,
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: verbatim,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        resolve({ exitCode: null, timedOut: false, cancelled: false, output: '', error: String((err as Error).message ?? err) });
        return;
      }
      this.live.add(child);

      let output = '';
      let timedOut = false;
      let cancelled = false;
      let spawnError: string | undefined;
      const onData = (stream: 'stdout' | 'stderr') => (buf: Buffer) => {
        const text = buf.toString('utf8');
        if (output.length < MAX_CAPTURE) output += text;
        opts.onOutput?.(text, stream);
      };
      child.stdout?.on('data', onData('stdout'));
      child.stderr?.on('data', onData('stderr'));

      const timer =
        opts.timeoutSeconds && opts.timeoutSeconds > 0
          ? setTimeout(() => {
              timedOut = true;
              killTree(child);
            }, opts.timeoutSeconds * 1000)
          : undefined;
      const onAbort = () => {
        cancelled = true;
        killTree(child);
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      child.on('error', (err) => {
        spawnError = (err as NodeJS.ErrnoException).code === 'ENOENT' ? `Program not found: ${opts.args[0]}` : err.message;
      });
      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        this.live.delete(child);
        resolve({
          exitCode: spawnError ? null : code,
          timedOut,
          cancelled,
          output,
          error: spawnError ?? (timedOut ? `Timed out after ${opts.timeoutSeconds}s` : undefined),
        });
      });
    });
  }

  /** Kills everything this runner started (window closing, extension deactivating). */
  killAll(): void {
    for (const c of this.live) killTree(c);
  }

  get running(): number {
    return this.live.size;
  }
}

export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      child.kill('SIGKILL');
    }
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    setTimeout(() => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }, 3000).unref();
  }
}

/**
 * Finds the program on PATH. On Windows, `.cmd`/`.bat` shims (npm, npx, pnpm, yarn) can't be
 * spawned directly, so they run through cmd.exe with every argument quoted and escaped. No
 * argument is ever interpreted by a shell as an operator.
 */
export function resolveCommand(
  program: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { file: string; args: string[]; verbatim: boolean } {
  if (process.platform !== 'win32') return { file: program, args, verbatim: false };
  const found = whichWindows(program, cwd, env) ?? program;
  if (/\.(cmd|bat)$/i.test(found)) {
    // Shims (npm, npx, pnpm, node_modules.bin) hand %* to a second cmd parse, so arguments are escaped twice.
    const doubleEscape = true;
    const line = [escapeCmdProgram(path.normalize(found)), ...args.map((a) => quoteForCmd(a, doubleEscape))].join(' ');
    return { file: env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
  }
  return { file: found, args, verbatim: false };
}

function whichWindows(program: string, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const exts = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const hasExt = path.extname(program) !== '';
  const candidates = (base: string) => (hasExt ? [base] : [...exts.map((e) => base + e.toLowerCase()), base]);
  const isFile = (p: string) => {
    try {
      return existsSync(p) && statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (program.includes('/') || program.includes('\\')) {
    const base = path.resolve(cwd, program);
    return candidates(base).find(isFile);
  }
  const pathVar = env.Path ?? env.PATH ?? '';
  for (const dir of pathVar.split(';').filter(Boolean)) {
    const hit = candidates(path.join(dir, program)).find(isFile);
    if (hit) return hit;
  }
  return undefined;
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function escapeCmdProgram(program: string): string {
  return program.replace(CMD_META, '^$1');
}

/**
 * Quotes one argument for cmd.exe (same rules as cross-spawn): escaped for the program's
 * argv parser, then every cmd metacharacter caret-escaped so cmd treats it as text.
 */
export function quoteForCmd(arg: string, doubleEscape = false): string {
  let a = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  a = `"${a}"`.replace(CMD_META, '^$1');
  if (doubleEscape) a = a.replace(CMD_META, '^$1');
  return a;
}

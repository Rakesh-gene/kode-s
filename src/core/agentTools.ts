import type { KodesTool } from './agent';
import { kodesToolName } from './agent';
import type { CommandRunner } from './commandRunner';
import type { FolderChecker } from './selfCheck';
import type { AgentTool, Kodespace, McpServerConfig } from './types';

/**
 * Tools an agent is given in the kodespace (`tools` and `mcp` on its profile), beyond what its role
 * always has. Kode-S serves `git` and `run_command` itself; `web` and MCP servers are the runtime's.
 * What an agent is given runs without asking the user: assigning it is the user's approval.
 */

// ---------------------------------------------------------------- git

/** Git subcommands that only read. */
export const GIT_SUBCOMMANDS = ['log', 'show', 'blame', 'diff', 'status', 'grep', 'ls-files', 'shortlog'] as const;

/** Options that would write a file, run a program, or read outside the repository. */
const GIT_REFUSED: RegExp[] = [/^--output(=|$)/, /^-O/, /^--open-files-in-pager/, /^--no-index$/, /^--ext-diff$/, /^--textconv$/, /^--exec/, /^--upload-pack/];

const GIT_OUTPUT_CHARS = 20_000;

/** Why git arguments are refused, or undefined. */
export function gitArgsProblem(args: readonly string[]): string | undefined {
  const [sub, ...rest] = args;
  if (!sub || !(GIT_SUBCOMMANDS as readonly string[]).includes(sub)) return `Only these git commands can run: ${GIT_SUBCOMMANDS.join(', ')}. The first argument is the command, for example ["log", "-n", "10", "--", "src/cart.ts"].`;
  const bad = rest.find((a) => GIT_REFUSED.some((re) => re.test(a)));
  if (bad) return `The option "${bad}" is not allowed: this tool only reads the repository.`;
  return undefined;
}

/** The `git` tool: read-only git history in any kodespace folder. */
export function gitTool(folders: Record<string, string>, runner: CommandRunner, signal: AbortSignal, defaultFolder?: string): KodesTool {
  const aliases = Object.keys(folders);
  return {
    name: 'git',
    description: [
      'Read git history in a kodespace folder, without asking the user:',
      `${GIT_SUBCOMMANDS.join(', ')}.`,
      'Use it to see when and why the code you are looking at changed (log -L, log -S, blame, show).',
      'Keep the output small: limit it with -n, a path after --, or --stat.',
    ].join(' '),
    params: {
      args: { type: 'string[]', description: 'The git command and its arguments, without "git", for example ["log", "-n", "10", "--oneline", "--", "src/cart.ts"].' },
      folder: { type: 'string', optional: true, description: `The kodespace folder (default "${defaultFolder ?? aliases[0]}").`, values: aliases },
    },
    run: async (input, callSignal) => {
      const args = Array.isArray(input.args) ? input.args.map(String) : [];
      const problem = gitArgsProblem(args);
      if (problem) return { text: problem, isError: true };
      const alias = typeof input.folder === 'string' && input.folder ? input.folder : (defaultFolder ?? aliases[0]);
      const cwd = folders[alias];
      if (!cwd) return { text: `"${alias}" is not a kodespace folder (${aliases.join(', ')}).`, isError: true };
      const r = await runner.run({
        cwd,
        args: ['git', '--no-pager', '-c', 'core.quotepath=off', ...args],
        env: { GIT_PAGER: 'cat', PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
        timeoutSeconds: 30,
        signal: AbortSignal.any([signal, callSignal]),
      });
      if (r.cancelled) return { text: 'Cancelled.', isError: true };
      let out = r.output.trim() || '(no output)';
      if (out.length > GIT_OUTPUT_CHARS) out = `${out.slice(0, GIT_OUTPUT_CHARS)}\n… (${out.length - GIT_OUTPUT_CHARS} more characters left out: narrow it with -n, a path after --, or --stat)`;
      const failed = r.exitCode !== 0;
      return { text: failed ? `git ${args[0]} failed (${r.error ?? `exit ${r.exitCode}`}):\n${out}` : out, isError: failed };
    },
  };
}

// ---------------------------------------------------------------- the folders' commands, for read-only runs

/**
 * The `run_command` tool for read-only runs (planning, investigation, diagnosis): one of a
 * kodespace folder's declared commands, run the way Kode-S runs it, with a short result. It may
 * write build output and test reports, as when Kode-S runs it; Claude still edits nothing.
 */
export function runCommandTool(checkers: Record<string, FolderChecker>, signal: AbortSignal): KodesTool {
  const aliases = Object.keys(checkers);
  const listing = aliases.map((a) => `${a}: ${checkers[a].commands.map((c) => `"${c.name}"`).join(', ') || 'none'}`).join('; ');
  return {
    name: 'run_command',
    description: [
      "Run one of a kodespace folder's declared commands exactly as Kode-S runs it, without asking the user, and get a short result:",
      'PASSED or FAILED, the statuses of the tests you name with their failure messages, and only the error lines and the last lines of the output.',
      `Commands: ${listing}.`,
      'Use it to see what fails today, for example to reproduce a bug with the existing tests. It may write build output and test reports; it changes no source files.',
    ].join(' '),
    params: {
      folder: { type: 'string', description: 'The kodespace folder.', values: aliases },
      command: { type: 'string', description: 'The declared command to run.' },
      tests: { type: 'string[]', optional: true, description: 'Exact test IDs to report on, as the report shows them (for a command that writes a test report).' },
    },
    run: async (input, callSignal) => {
      const checker = checkers[String(input.folder ?? '')];
      if (!checker) return { text: `"${String(input.folder ?? '')}" is not a folder with declared commands (${aliases.join(', ')}).`, isError: true };
      const command = String(input.command ?? '');
      const tests = Array.isArray(input.tests) ? input.tests.map(String) : undefined;
      const r = await checker.run(command, tests, AbortSignal.any([signal, callSignal]), !tests?.length && !checker.required(command).length);
      return { text: r.text, isError: !checker.commands.some((c) => c.name === command) };
    },
  };
}

// ---------------------------------------------------------------- MCP servers

const ENV_REF = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * The MCP servers an agent uses, with `${env:NAME}` replaced by the environment's values. Names the
 * kodespace doesn't define, and variables that are not set, are reported instead of guessed.
 */
export function resolveMcpServers(
  ks: Pick<Kodespace, 'mcp_servers'>,
  names: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { servers: Record<string, McpServerConfig>; problems: string[] } {
  const servers: Record<string, McpServerConfig> = {};
  const problems: string[] = [];
  for (const name of names) {
    const cfg = ks.mcp_servers?.[name];
    if (!cfg) {
      problems.push(`The MCP server "${name}" is not defined in the kodespace.`);
      continue;
    }
    const missing = new Set<string>();
    const sub = (v: string) =>
      v.replace(ENV_REF, (_m, n: string) => {
        const value = env[n];
        if (value === undefined) missing.add(n);
        return value ?? '';
      });
    const map = (o?: Record<string, string>) => (o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, sub(v)])) : undefined);
    const out: McpServerConfig = { ...cfg };
    if (cfg.command) out.command = sub(cfg.command);
    if (cfg.args) out.args = cfg.args.map(sub);
    if (cfg.url) out.url = sub(cfg.url);
    if (cfg.env) out.env = map(cfg.env);
    if (cfg.headers) out.headers = map(cfg.headers);
    if (missing.size) {
      problems.push(`The MCP server "${name}" needs the environment variable${missing.size === 1 ? '' : 's'} ${[...missing].join(', ')}, which ${missing.size === 1 ? 'is' : 'are'} not set for VS Code.`);
      continue;
    }
    servers[name] = out;
  }
  return { servers, problems };
}

// ---------------------------------------------------------------- what the agent is told

/** The run's extra tools, for its system prompt. Empty when it has none. */
export function toolsNote(o: { git?: boolean; runCommand?: boolean; web?: boolean; mcp?: string[] }): string {
  const lines: string[] = [];
  if (o.runCommand) lines.push(`- ${kodesToolName('run_command')}: run the kodespace folders' declared commands (build, tests) and see what fails, for example to reproduce a bug. This overrides any instruction that says you can't run commands; you still change no files.`);
  if (o.git) lines.push(`- ${kodesToolName('git')}: read git history (log, show, blame, diff, status, grep) in any kodespace folder.`);
  if (o.web) lines.push('- WebSearch and WebFetch: look up documentation, error messages and known issues.');
  if (o.mcp?.length) lines.push(`- The MCP server${o.mcp.length === 1 ? '' : 's'} ${o.mcp.map((m) => `"${m}"`).join(', ')} (tools named mcp__<server>__<tool>).`);
  if (!lines.length) return '';
  return `The user gave you these tools for your work in this kodespace. They run without asking:\n${lines.join('\n')}`;
}

/** Which of an agent's tools a run gets: `commands` only matters for read-only runs (write runs always have their folder's). */
export function runGrants(tools: readonly AgentTool[] | undefined, mode: 'read-only' | 'write' | 'chat'): { git: boolean; runCommand: boolean; web: boolean } {
  const t = tools ?? [];
  return { git: t.includes('git'), runCommand: mode === 'read-only' && t.includes('commands'), web: t.includes('web') };
}

import * as path from 'node:path';
import type { CanUseTool, HookCallback, HookCallbackMatcher, McpSdkServerConfigWithInstance, Options, PermissionResult, Query, SDKMessage, createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
// Named imports keep the bundle small: the z namespace object pulls every zod locale into it.
import { array as zArray, enum as zEnum, record as zRecord, string as zString, unknown as zUnknown, type ZodType } from 'zod';
import { KODES_SERVER, kodesToolName, type AgentAdapter, type AgentEvent, type AgentRequest, type AgentRun, type AgentRunResult, type AgentRunSpec, type Decision, type KodesTool, type Question } from './agent';
import { childEnv, gatewayHost, keySourceAllowed, mapModel } from './credentials';
import { networkAdvice, networkProblem, describeChoice, type NetworkSetup, type NetworkTarget, type ProxyChoice } from './network';
import type { McpServerConfig, RunUsage } from './types';
import { AsyncQueue, isInside } from './util';

/** Token counts as the API reports them on assistant and result messages. */
interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export type QueryFn = (params: { prompt: string | AsyncIterable<never>; options?: Options }) => Query;

export interface ClaudeAdapterConfig {
  /** Kode-S storage folder: always denied to the agent. */
  storageDir: string;
  /** Environment for the active credential source (for example ANTHROPIC_API_KEY). */
  credentialEnv: () => Record<string, string> | undefined;
  /**
   * The runtime to start: the `kodeS.claudeExecutable` setting, or the runtime Kode-S downloaded
   * (fetched on first use, so this may take a while once). Undefined lets the SDK find its own.
   */
  claudeExecutable?: () => string | undefined | Promise<string | undefined>;
  /** Replaced by recorded streams in tests. Defaults to the SDK's query(). */
  queryFn?: QueryFn;
  /** Builds Kode-S's MCP server in tests. Defaults to the SDK's own. */
  sdk?: Pick<SdkModule, 'createSdkMcpServer' | 'tool'>;
  log?: (line: string) => void;
  baseEnv?: NodeJS.ProcessEnv;
  /** The proxy for the runtime process (see network.ts). Without it, the environment is passed on as it is. */
  network?: () => Promise<NetworkSetup>;
}

/** Read-only runs: file reading, questions and skills. No edits and no shell. */
export const READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep', 'AskUserQuestion', 'Skill'];
export const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
/** Web access, for an agent given the `web` tool. */
export const WEB_TOOLS = ['WebSearch', 'WebFetch'];

/** Whether a tool belongs to one of the run's own MCP servers (the agent was given them: they don't ask). */
export function isGrantedMcpTool(toolName: string, servers: Record<string, unknown> | undefined): boolean {
  return !!servers && Object.keys(servers).some((s) => toolName.startsWith(`mcp__${s}__`));
}

/** The parts of the SDK Kode-S uses. */
export interface SdkModule {
  query: QueryFn;
  createSdkMcpServer: typeof createSdkMcpServer;
  tool: typeof tool;
}

let sdkPromise: Promise<SdkModule> | undefined;
/** The SDK is ESM-only; load it lazily with a real dynamic import (not rewritten to require by the bundler). */
export function loadSdk(): Promise<SdkModule> {
  sdkPromise ??= (new Function('s', 'return import(s)') as (s: string) => Promise<SdkModule>)('@anthropic-ai/claude-agent-sdk');
  return sdkPromise;
}

/** A Kode-S tool's parameters as the zod shape the SDK's tool() takes. */
export function toolShape(params: KodesTool['params']): Record<string, ZodType> {
  const shape: Record<string, ZodType> = {};
  for (const [name, p] of Object.entries(params)) {
    let t: ZodType =
      p.type === 'string[]'
        ? zArray(zString())
        : p.type === 'object'
          ? zRecord(zString(), zUnknown())
          : p.values?.length
            ? zEnum(p.values as [string, ...string[]])
            : zString();
    t = t.describe(p.description);
    shape[name] = p.optional ? t.optional() : t;
  }
  return shape;
}

/**
 * Kode-S's tools for one run, as an in-process MCP server. Its tools are always loaded (never
 * deferred behind tool search), and a tool that throws reports the error to Claude.
 */
export function kodesMcpServer(tools: readonly KodesTool[], sdk: Pick<SdkModule, 'createSdkMcpServer' | 'tool'>): McpSdkServerConfigWithInstance {
  return sdk.createSdkMcpServer({
    name: KODES_SERVER,
    version: '1.0.0',
    alwaysLoad: true,
    tools: tools.map((t) =>
      sdk.tool(t.name, t.description, toolShape(t.params), async (args, extra) => {
        const signal = (extra as { signal?: AbortSignal } | undefined)?.signal ?? new AbortController().signal;
        try {
          const r = await t.run(args as Record<string, unknown>, signal);
          return { content: [{ type: 'text' as const, text: r.text }], isError: !!r.isError };
        } catch (err) {
          return { content: [{ type: 'text' as const, text: `Kode-S could not run ${t.name}: ${(err as Error).message}` }], isError: true };
        }
      }),
    ),
  });
}

/** Whether a tool is one of Kode-S's own (they never ask the user). */
export const isKodesTool = (toolName: string): boolean => toolName.startsWith(kodesToolName(''));

/** `C:\a\b` → `//c/a/b`, `/a/b` → `//a/b`: the absolute-path form of permission rules. */
export function ruleRoot(p: string): string {
  let s = path.resolve(p).replace(/\\/g, '/');
  const drive = /^([A-Za-z]):\/?(.*)$/.exec(s);
  if (drive) s = `/${drive[1].toLowerCase()}/${drive[2]}`;
  s = s.replace(/\/+$/, '');
  return `/${s}`;
}

function quoteRuleArg(a: string): string {
  return /[\s"']/.test(a) ? JSON.stringify(a) : a;
}

/** A Bash rule that allows exactly one declared command. */
export function bashRule(args: string[]): string {
  return `Bash(${args.map(quoteRuleArg).join(' ')})`;
}

const OTHER_FOLDER_MESSAGE = (folder: string) =>
  `${folder} belongs to another task in this kodespace. Only edit files in your own task folder; describe needed changes there in your HANDOFF instead.`;

/** Builds the SDK options for one run. Exported for adapter tests. */
export function buildOptions(
  spec: AgentRunSpec,
  cfg: ClaudeAdapterConfig,
  extras: { abortController: AbortController; canUseTool: CanUseTool; exe?: string; netEnv?: Record<string, string>; mcpServer?: McpSdkServerConfigWithInstance },
): Options {
  const cred = cfg.credentialEnv();
  if (!cred) throw new Error('No credentials are configured.');
  const storage = ruleRoot(cfg.storageDir);
  const disallowed = [`Read(${storage}/**)`, `Edit(${storage}/**)`];
  const options: Options = {
    cwd: spec.folder,
    additionalDirectories: spec.otherFolders,
    settingSources: ['project', 'local'],
    // A gateway's own name for a Claude model (ANTHROPIC_DEFAULT_*_MODEL).
    model: mapModel(spec.agent.model, cred),
    effort: spec.agent.effort,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: [spec.role ?? '', spec.agent.instructions ?? ''].filter(Boolean).join('\n\n'),
    },
    env: childEnv(cfg.baseEnv ?? process.env, cred, extras.netEnv),
    includePartialMessages: true,
    abortController: extras.abortController,
    canUseTool: extras.canUseTool,
    disallowedTools: disallowed,
  };
  if (Number.isFinite(spec.maxBudgetUsd)) options.maxBudgetUsd = spec.maxBudgetUsd;
  if (spec.resumeSessionId) options.resume = spec.resumeSessionId;
  if (extras.exe) options.pathToClaudeCodeExecutable = extras.exe;
  // Kode-S's own tools, and the MCP servers the agent was given. Their tools are allowed in
  // canUseTool rather than in allowedTools, where a bare MCP tool name makes the SDK warn that
  // canUseTool is bypassed.
  const servers: NonNullable<Options['mcpServers']> = {};
  for (const [name, cfg] of Object.entries(spec.mcpServers ?? {})) if (name !== KODES_SERVER) servers[name] = sdkMcpServer(cfg);
  if (extras.mcpServer) servers[KODES_SERVER] = extras.mcpServer;
  if (Object.keys(servers).length) options.mcpServers = servers;
  const preToolUse: HookCallbackMatcher[] = [];
  const web = spec.web ? WEB_TOOLS : [];

  if (spec.mode === 'read-only') {
    options.permissionMode = 'default';
    options.tools = [...READ_ONLY_TOOLS, ...web];
    options.allowedTools = ['Read', 'Glob', 'Grep', 'Skill', ...web];
  } else if (spec.mode === 'chat') {
    // A chat reads freely. Commands and edits are only available when the user allowed them,
    // and then every edit, and every command that is not declared, asks the user.
    const access = spec.chatAccess ?? { commands: false, edits: false };
    options.permissionMode = 'default';
    options.tools = [...READ_ONLY_TOOLS, ...web, ...(access.commands ? ['Bash'] : []), ...(access.edits ? EDIT_TOOLS : [])];
    options.allowedTools = ['Read', 'Glob', 'Grep', 'Skill', ...web, ...(access.commands ? spec.allowedCommands.map(bashRule) : [])];
  } else {
    options.permissionMode = 'acceptEdits';
    options.allowedTools = [...spec.allowedCommands.map(bashRule), ...web];
    // acceptEdits would auto-approve edits in added directories, so the other folders are denied.
    for (const other of spec.otherFolders) disallowed.push(`Edit(${ruleRoot(other)}/**)`);
    const guard: HookCallback = async (input) => {
      const toolInput = (input as { tool_input?: Record<string, unknown> }).tool_input ?? {};
      const target = String(toolInput.file_path ?? toolInput.notebook_path ?? '');
      if (!target) return {};
      const abs = path.resolve(spec.folder, target);
      const other = spec.otherFolders.find((o) => isInside(o, abs));
      if (!other) return {};
      return {
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: OTHER_FOLDER_MESSAGE(other) },
      };
    };
    preToolUse.push({ matcher: EDIT_TOOLS.join('|'), hooks: [guard] });
  }

  // Bash commands Kode-S steers elsewhere (shell edits, wrapped declared commands) are refused
  // with what to do instead, before the user is asked.
  const guardCommand = spec.guardCommand;
  if (guardCommand) {
    const bashGuard: HookCallback = async (input) => {
      const command = String((input as { tool_input?: { command?: unknown } }).tool_input?.command ?? '');
      const why = command ? guardCommand(command) : undefined;
      return why ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } } : {};
    };
    preToolUse.push({ matcher: 'Bash', hooks: [bashGuard] });
  }
  const hooks: NonNullable<Options['hooks']> = {};
  if (preToolUse.length) hooks.PreToolUse = preToolUse;

  // The finish check: when Claude is about to finish, Kode-S's checks may send it back to work.
  const beforeFinish = spec.beforeFinish;
  if (beforeFinish) {
    const stop: HookCallback = async (_input, _id, { signal }) => {
      try {
        const text = await beforeFinish(signal);
        return text ? { decision: 'block', reason: text } : {};
      } catch {
        return {};
      }
    };
    hooks.Stop = [{ hooks: [stop], timeout: spec.beforeFinishTimeoutSeconds ?? 1800 }];
  }
  if (Object.keys(hooks).length) options.hooks = hooks;
  return options;
}

/** An MCP server from the kodespace in the shape the SDK takes. */
function sdkMcpServer(cfg: McpServerConfig): NonNullable<Options['mcpServers']>[string] {
  if (cfg.type === 'http' || cfg.type === 'sse') return { type: cfg.type, url: cfg.url ?? '', ...(cfg.headers ? { headers: cfg.headers } : {}) };
  return { type: 'stdio', command: cfg.command ?? '', ...(cfg.args ? { args: cfg.args } : {}), ...(cfg.env ? { env: cfg.env } : {}) };
}

function permissionReason(toolName: string, input: Record<string, unknown>, spec: AgentRunSpec, blockedPath?: string, decisionReason?: string): string {
  const folder = spec.folder;
  if (spec.mode === 'chat') {
    const p = String(input.file_path ?? input.notebook_path ?? blockedPath ?? '');
    const inKodespace = !p || [spec.folder, ...spec.otherFolders].some((f) => isInside(f, path.resolve(folder, p)));
    if (EDIT_TOOLS.includes(toolName)) return inKodespace ? 'a chat edit: you approve every edit' : 'an edit outside the kodespace folders';
    if (blockedPath) return `outside the kodespace folders (${blockedPath})`;
  }
  if (blockedPath) return `outside the task folder (${blockedPath})`;
  if (toolName === 'Bash') return 'not a declared command';
  if (EDIT_TOOLS.includes(toolName)) {
    const p = String(input.file_path ?? input.notebook_path ?? '');
    if (p && !isInside(folder, path.resolve(folder, p))) return 'outside the task folder';
  }
  if (toolName.startsWith('mcp__')) return 'an MCP tool';
  if (toolName === 'WebFetch' || toolName === 'WebSearch') return 'web access';
  return decisionReason ?? 'not pre-approved';
}

let requestCounter = 0;

export class ClaudeAdapter implements AgentAdapter {
  constructor(private readonly cfg: ClaudeAdapterConfig) {}

  private async queryFn(): Promise<QueryFn> {
    return this.cfg.queryFn ?? (await loadSdk()).query;
  }

  start(spec: AgentRunSpec): AgentRun {
    const events = new AsyncQueue<AgentEvent>();
    const requests = new AsyncQueue<AgentRequest>();
    const abortController = new AbortController();
    const pending = new Map<string, (d: Decision) => void>();
    const closedListeners: ((id: string) => void)[] = [];
    let resolveSession!: (id: string) => void;
    let rejectSession!: (e: Error) => void;
    const sessionId = new Promise<string>((res, rej) => {
      resolveSession = res;
      rejectSession = rej;
    });
    sessionId.catch(() => undefined);
    let cancelled = false;

    const canUseTool: CanUseTool = async (toolName, input, options) => {
      if (isKodesTool(toolName) && spec.tools?.some((t) => kodesToolName(t.name) === toolName)) return { behavior: 'allow', updatedInput: input };
      if (isGrantedMcpTool(toolName, spec.mcpServers)) return { behavior: 'allow', updatedInput: input };
      const id = `r${++requestCounter}-${Date.now().toString(36)}`;
      const isQuestion = toolName === 'AskUserQuestion';
      const req: AgentRequest = isQuestion
        ? { id, kind: 'question', questions: ((input.questions as Question[]) ?? []).map((q) => ({ ...q, options: q.options ?? [] })) }
        : { id, kind: 'permission', toolName, input, reason: permissionReason(toolName, input, spec, options.blockedPath, options.decisionReason), blockedPath: options.blockedPath };
      const decision = await new Promise<Decision | undefined>((resolve) => {
        pending.set(id, resolve);
        const onAbort = () => {
          if (pending.delete(id)) {
            closedListeners.forEach((l) => l(id));
            resolve(undefined);
          }
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
        requests.push(req);
      });
      if (!decision) return { behavior: 'deny', message: 'The request was cancelled.', interrupt: true };
      return toPermissionResult(decision, toolName, input, abortController);
    };

    // Where the tokens go: summed per API call (deduplicated by message ID), replaced by the
    // runtime's own totals when the result arrives.
    const usage: RunUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0, toolCalls: {}, toolResultChars: 0 };
    const seenMessages = new Set<string>();
    const addUsage = (u: TokenUsage | undefined) => {
      if (!u) return;
      usage.inputTokens += u.input_tokens ?? 0;
      usage.outputTokens += u.output_tokens ?? 0;
      usage.cacheReadTokens += u.cache_read_input_tokens ?? 0;
      usage.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
    };

    const raw = (async (): Promise<AgentRunResult> => {
      let costUsd = 0;
      let finalMessage = '';
      let lastText = '';
      // The main agent's last message with a HANDOFF: line. The finish check can send Claude back
      // after it, and the final message then only covers the fix.
      let handoffText: string | undefined;
      const withHandoff = (r: AgentRunResult): AgentRunResult => (handoffText && handoffText !== r.finalMessage && !r.finalMessage.includes('HANDOFF:') ? { ...r, handoffMessage: handoffText } : r);
      let error: string | undefined;
      let net: NetworkSetup | undefined;
      // A failure caused by the network says which proxy was used and what to change.
      const explain = (err: string, detail = '') => withNetworkAdvice(err, detail, net?.choice, net?.target);
      try {
        net = await this.networkSetup();
        const mcpServer = spec.tools?.length ? kodesMcpServer(spec.tools, this.cfg.sdk ?? (await loadSdk())) : undefined;
        const options = buildOptions(spec, this.cfg, { abortController, canUseTool, exe: await this.cfg.claudeExecutable?.(), netEnv: net.env, mcpServer });
        const query = await this.queryFn();
        const q = query({ prompt: spec.prompt, options });
        for await (const msg of q as AsyncIterable<SDKMessage>) {
          const m = msg as SDKMessage & { session_id?: string };
          if (m.session_id) resolveSession(m.session_id);
          const wrongSource = keySourceProblem(m, this.cfg.credentialEnv());
          if (wrongSource) {
            abortController.abort();
            return { status: 'failed', finalMessage: '', costUsd, error: wrongSource };
          }
          switch (m.type) {
            case 'stream_event': {
              const ev = (m as { event?: { type?: string; delta?: { type?: string; text?: string } } }).event;
              if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
                events.push({ type: 'text', text: ev.delta.text, partial: true });
              }
              break;
            }
            case 'assistant': {
              const am = m as { message?: { id?: string; content?: unknown[]; usage?: TokenUsage }; error?: string; parent_tool_use_id?: string | null };
              if (am.error) error = describeAssistantError(am.error);
              // One API response can arrive as several messages with the same ID.
              const mid = am.message?.id;
              if (!mid || !seenMessages.has(mid)) {
                if (mid) seenMessages.add(mid);
                usage.turns++;
                addUsage(am.message?.usage);
              }
              for (const block of (am.message?.content ?? []) as { type: string; text?: string; id?: string; name?: string; input?: unknown }[]) {
                if (block.type === 'text' && block.text) {
                  lastText = block.text;
                  if (!am.parent_tool_use_id && block.text.includes('HANDOFF:')) handoffText = block.text;
                  events.push({ type: 'text', text: block.text });
                } else if (block.type === 'tool_use') {
                  const name = block.name ?? '';
                  usage.toolCalls[name] = (usage.toolCalls[name] ?? 0) + 1;
                  events.push({ type: 'tool', id: block.id ?? '', name, input: block.input });
                  if (block.name === 'Skill') {
                    const inp = block.input as { skill?: string; command?: string } | undefined;
                    events.push({ type: 'skill', name: String(inp?.skill ?? inp?.command ?? '') });
                  }
                }
              }
              break;
            }
            case 'user': {
              const um = m as { message?: { content?: unknown } };
              const content = Array.isArray(um.message?.content) ? (um.message!.content as { type: string; tool_use_id?: string; content?: unknown; is_error?: boolean }[]) : [];
              for (const block of content) {
                if (block.type === 'tool_result') {
                  const output = stringifyToolContent(block.content);
                  usage.toolResultChars += output.length;
                  events.push({ type: 'tool-result', id: block.tool_use_id ?? '', output, isError: !!block.is_error });
                }
              }
              break;
            }
            case 'result': {
              const r = m as { subtype: string; total_cost_usd?: number; result?: string; is_error?: boolean; errors?: string[]; usage?: TokenUsage; num_turns?: number };
              costUsd = r.total_cost_usd ?? costUsd;
              if (r.usage) {
                usage.inputTokens = r.usage.input_tokens ?? usage.inputTokens;
                usage.outputTokens = r.usage.output_tokens ?? usage.outputTokens;
                usage.cacheReadTokens = r.usage.cache_read_input_tokens ?? usage.cacheReadTokens;
                usage.cacheWriteTokens = r.usage.cache_creation_input_tokens ?? usage.cacheWriteTokens;
              }
              events.push({ type: 'usage', costUsd });
              if (r.subtype === 'success') {
                finalMessage = r.result ?? lastText;
                if (r.is_error) {
                  events.close();
                  requests.close();
                  return { status: 'failed', finalMessage, costUsd, error: explain(error ?? finalMessage, finalMessage) };
                }
                events.close();
                requests.close();
                return withHandoff({ status: 'completed', finalMessage, costUsd });
              }
              events.close();
              requests.close();
              if (r.subtype === 'error_max_budget_usd') return withHandoff({ status: 'budget', finalMessage: lastText, costUsd, error: 'The run reached its cost limit.' });
              return { status: 'failed', finalMessage: lastText, costUsd, error: explain(error ?? r.errors?.join('; ') ?? r.subtype, `${r.errors?.join('; ') ?? ''} ${lastText}`) };
            }
            default:
              break;
          }
        }
        if (cancelled || abortController.signal.aborted) return { status: 'cancelled', finalMessage: lastText, costUsd };
        return { status: 'failed', finalMessage: lastText, costUsd, error: explain(error ?? 'The agent stopped without a result.', lastText) };
      } catch (err) {
        if (cancelled || abortController.signal.aborted) return { status: 'cancelled', finalMessage: lastText, costUsd };
        return { status: 'failed', finalMessage: lastText, costUsd, error: explain(describeStartError(err)) };
      } finally {
        rejectSession(new Error('The run ended before a session started.'));
        for (const [id, resolve] of pending) {
          resolve({ type: 'deny', message: 'The run ended.' });
          closedListeners.forEach((l) => l(id));
        }
        pending.clear();
        events.close();
        requests.close();
      }
    })();
    const result = raw.then((r) => (usage.turns > 0 ? { ...r, usage: { ...usage, toolCalls: { ...usage.toolCalls } } } : r));

    return {
      sessionId,
      events,
      requests,
      onRequestClosed: (l) => closedListeners.push(l),
      decide: (requestId, decision) => {
        const resolve = pending.get(requestId);
        if (!resolve) return;
        pending.delete(requestId);
        resolve(decision);
      },
      cancel: async (reason) => {
        cancelled = true;
        this.cfg.log?.(`Cancelling run: ${reason}`);
        abortController.abort();
        await result.catch(() => undefined);
      },
      result,
    };
  }

  /** The models the runtime reports as available. */
  async listModels(): Promise<{ id: string; name: string; supportsEffort?: boolean }[]> {
    const cred = this.cfg.credentialEnv();
    const query = await this.queryFn();
    const abortController = new AbortController();
    const idle = (async function* () {
      await new Promise((r) => abortController.signal.addEventListener('abort', r, { once: true }));
    })() as AsyncIterable<never>;
    const net = await this.networkSetup();
    const options: Options = { abortController, settingSources: [], env: childEnv(this.cfg.baseEnv ?? process.env, cred ?? {}, net.env) };
    const exe = await this.cfg.claudeExecutable?.();
    if (exe) options.pathToClaudeCodeExecutable = exe;
    const q = query({ prompt: idle, options });
    try {
      const models = await q.supportedModels();
      // Aliases ("opus", "default") are shown as their canonical IDs, once each.
      const out: { id: string; name: string; supportsEffort?: boolean }[] = [];
      for (const m of models) {
        const id = m.value.startsWith('claude-') ? m.value : (m.resolvedModel ?? m.value);
        if (!out.some((o) => o.id === id)) out.push({ id, name: m.displayName, supportsEffort: m.supportsEffort });
      }
      return out;
    } finally {
      abortController.abort();
      try {
        q.close();
      } catch {
        /* already closed */
      }
    }
  }

  /** The runtime's proxy variables, or none when no network setup is configured. */
  private async networkSetup(): Promise<NetworkSetup> {
    return (await this.cfg.network?.()) ?? { env: {}, choice: {} };
  }

  /** The model a run with this model actually asks for (a gateway's own name for it). */
  resolveModel(model: string): string {
    return mapModel(model, this.cfg.credentialEnv());
  }

  /** Check Setup: starts the runtime and makes one minimal call. */
  async checkSetup(requestedModel: string): Promise<CheckResult> {
    const cred = this.cfg.credentialEnv();
    if (!cred) return { ok: false, kind: 'no-credentials', message: 'No credentials are set. Run "Kode-S: Connect to Claude".' };
    const model = mapModel(requestedModel, cred);
    const host = gatewayHost(cred);
    let query: QueryFn;
    try {
      query = await this.queryFn();
    } catch (err) {
      return { ok: false, kind: 'runtime-missing', message: `The Claude agent runtime could not be loaded: ${(err as Error).message}` };
    }
    const net = await this.networkSetup();
    this.cfg.log?.(`Check Setup: the Claude runtime calls ${host ? `the gateway ${host}` : 'api.anthropic.com'} with model ${model}, using ${describeChoice(net.choice)}.`);
    const abortController = new AbortController();
    const options: Options = {
      abortController,
      settingSources: [],
      tools: [],
      maxTurns: 1,
      model,
      // One retry, so a blocked network is reported in seconds instead of after minutes of retries.
      env: { ...childEnv(this.cfg.baseEnv ?? process.env, cred, net.env), CLAUDE_CODE_MAX_RETRIES: '1' },
      permissionMode: 'default',
    };
    try {
      const exe = await this.cfg.claudeExecutable?.();
      if (exe) options.pathToClaudeCodeExecutable = exe;
    } catch (err) {
      return { ok: false, kind: 'runtime-missing', message: (err as Error).message };
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abortController.abort();
    }, 120_000);
    let assistantError: string | undefined;
    let assistantText = '';
    try {
      for await (const msg of query({ prompt: 'Reply with the single word OK.', options }) as AsyncIterable<SDKMessage>) {
        const wrongSource = keySourceProblem(msg, cred);
        if (wrongSource) {
          abortController.abort();
          return { ok: false, kind: 'other', message: wrongSource };
        }
        if (msg.type === 'assistant') {
          const am = msg as { error?: string; message?: { content?: { type: string; text?: string }[] } };
          if (am.error) assistantError = am.error;
          assistantText = (am.message?.content ?? []).map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('') || assistantText;
        }
        if (msg.type === 'result') {
          const r = msg as { subtype: string; is_error?: boolean; result?: string };
          if (assistantError === 'authentication_failed') return { ok: false, kind: 'invalid-key', message: rejectedMessage(cred, net.target) };
          if (assistantError === 'model_not_found') return { ok: false, kind: 'model', message: modelMessage(model, net.target) };
          if (r.subtype === 'success' && !r.is_error) return { ok: true, kind: 'ok', message: host ? `Claude is reachable through the gateway ${host} and the gateway token works.` : 'Claude is reachable and the credentials work.' };
          // The runtime's own words ("Unable to connect to API (ECONNREFUSED)") say more than its error code.
          const detail = r.result || assistantText || assistantError || r.subtype;
          return networkResult(detail, net.choice, net.target) ?? { ok: false, kind: 'other', message: `The check call failed: ${detail}` };
        }
      }
      return { ok: false, kind: 'other', message: 'The runtime ended without a result.' };
    } catch (err) {
      const msg = (err as Error).message ?? String(err);
      if (timedOut) return { ok: false, kind: 'network', message: `Claude did not answer within 2 minutes. ${networkAdvice('connection', net.choice, net.target)}` };
      if (/ENOENT|not found|spawn|executable/i.test(msg)) return { ok: false, kind: 'runtime-missing', message: `The Claude agent runtime did not start: ${msg}. Run Check Setup again to download it, or set kodeS.claudeExecutable to an installed claude.` };
      if (/401|authentication|invalid x-api-key|api key/i.test(msg)) return { ok: false, kind: 'invalid-key', message: rejectedMessage(cred, net.target) };
      return networkResult(msg, net.choice, net.target) ?? { ok: false, kind: 'other', message: msg };
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface CheckResult {
  ok: boolean;
  kind: 'ok' | 'no-credentials' | 'invalid-key' | 'runtime-missing' | 'model' | 'network' | 'other';
  message: string;
}

function networkResult(detail: string, choice: ProxyChoice, target: NetworkTarget | undefined): CheckResult | undefined {
  const problem = networkProblem(detail);
  if (!problem) return undefined;
  const what = target?.gatewayFrom ? `The gateway ${target.host} could not be reached` : 'Claude could not be reached';
  return { ok: false, kind: 'network', message: `${what}: ${detail.trim().replace(/[.\s]*$/, '.')} ${networkAdvice(problem, choice, target)}` };
}

/** A rejected key or gateway token: what to check, and where. */
function rejectedMessage(cred: Record<string, string>, target: NetworkTarget | undefined): string {
  const host = target?.gatewayFrom ? target.host : gatewayHost(cred);
  if (!host) return 'The API key was rejected. Check it in the Claude Console and run "Kode-S: Update API Key".';
  const token = cred.ANTHROPIC_AUTH_TOKEN ? 'ANTHROPIC_AUTH_TOKEN (sent as a Bearer token)' : 'ANTHROPIC_API_KEY (sent as x-api-key)';
  return `The gateway ${host} rejected the token. Kode-S sent ${token}${target?.gatewayFrom ? ` from ${target.gatewayFrom}` : ''}: check that it is current and is the one your gateway expects.`;
}

function modelMessage(model: string, target: NetworkTarget | undefined): string {
  if (!target?.gatewayFrom) return `The model "${model}" is not available for these credentials.`;
  return `The gateway ${target.host} does not offer the model "${model}". Choose one of its models for the agent, or set ANTHROPIC_DEFAULT_OPUS_MODEL (and _SONNET_, _HAIKU_) in ${target.gatewayFrom} to the gateway's names.`;
}

/** Adds what to do when a run failed because of the network. */
export function withNetworkAdvice(error: string, detail: string, choice: ProxyChoice | undefined, target?: NetworkTarget): string {
  const problem = networkProblem(`${error} ${detail}`);
  if (!problem) return error;
  const text = networkProblem(detail) ? detail.trim() : error;
  return `${text.replace(/[.\s]*$/, '.')} ${networkAdvice(problem, choice ?? {}, target)}`;
}

/** Kode-S only ever uses the credentials it passed; any other sign-in is refused (T4). */
function keySourceProblem(msg: unknown, cred: Record<string, string> | undefined): string | undefined {
  const m = msg as { type?: string; subtype?: string; apiKeySource?: string };
  if (m.type !== 'system' || m.subtype !== 'init' || !cred) return undefined;
  if (!keySourceAllowed(cred, m.apiKeySource)) {
    const own = cred.ANTHROPIC_API_KEY ? 'your API key' : 'the gateway token';
    return `The Claude runtime chose a different sign-in (${m.apiKeySource}) instead of ${own}, so Kode-S stopped. Remove other Claude credentials from the environment and try again.`;
  }
  return undefined;
}

function toPermissionResult(decision: Decision, toolName: string, input: Record<string, unknown>, abortController: AbortController): PermissionResult {
  switch (decision.type) {
    case 'allow-once':
    case 'allow-task':
      // updatedPermissions is never returned: it could write .claude/settings.local.json into the folder.
      return { behavior: 'allow', updatedInput: input };
    case 'answer':
      if (toolName === 'AskUserQuestion') return { behavior: 'allow', updatedInput: { ...input, questions: input.questions, answers: decision.answers } };
      return { behavior: 'deny', message: 'Unexpected answer.' };
    case 'deny':
      return { behavior: 'deny', message: decision.message?.trim() || 'The user denied this request.' };
    case 'stop':
      setTimeout(() => abortController.abort(), 0);
      return { behavior: 'deny', message: 'The user stopped the task.', interrupt: true };
  }
}

function stringifyToolContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '')).join('');
  return content === undefined ? '' : JSON.stringify(content);
}

function describeAssistantError(code: string): string {
  switch (code) {
    case 'authentication_failed':
      return 'The API key was rejected.';
    case 'billing_error':
      return 'The account has a billing problem.';
    case 'rate_limit':
      return 'Rate limited by the API.';
    case 'model_not_found':
      return 'The model is not available.';
    default:
      return `API error: ${code}`;
  }
}

function describeStartError(err: unknown): string {
  const msg = (err as Error)?.message ?? String(err);
  if (/ENOENT|spawn/i.test(msg)) return `The Claude agent runtime did not start: ${msg}`;
  return msg;
}

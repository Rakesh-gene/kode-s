import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import type { AgentEvent, AgentRequest, AgentRunSpec, KodesTool } from '../../src/core/agent';
import { ClaudeAdapter, bashRule, buildOptions, kodesMcpServer, ruleRoot, toolShape, type QueryFn } from '../../src/core/claudeAdapter';

const KEY = 'sk-ant-api03-TESTKEYTESTKEYTESTKEYTESTKEY';
const root = process.platform === 'win32' ? 'C:\\work' : '/work';
const api = path.join(root, 'api');
const web = path.join(root, 'web');
const storage = path.join(root, 'storage');

function runSpec(mode: AgentRunSpec['mode'], extra: Partial<AgentRunSpec> = {}): AgentRunSpec {
  return {
    folder: web,
    otherFolders: [api],
    prompt: 'do it',
    mode,
    allowedCommands: [['npm', 'run', 'build'], ['npm', 'test', '--', '--reporter=json', '--outputFile=reports/tests.json']],
    agent: { name: 'ui-coder', model: 'claude-sonnet-5-5', effort: 'high', instructions: 'Use the design system.' },
    maxBudgetUsd: 2.5,
    timeoutMinutes: 30,
    role: 'KODE-S ROLE',
    ...extra,
  };
}

const cfg = { storageDir: storage, credentialEnv: () => ({ ANTHROPIC_API_KEY: KEY }), baseEnv: { PATH: '/bin', ANTHROPIC_API_KEY: 'inherited-should-be-dropped', HOME: '/home/u' } };

type Msg = Record<string, unknown>;
/** A recorded stream, optionally pausing to call canUseTool like the runtime does. */
function recorded(script: (opts: Options) => AsyncGenerator<Msg>): { fn: QueryFn; seen: Options[] } {
  const seen: Options[] = [];
  const fn = ((params: { options?: Options }) => {
    seen.push(params.options!);
    const gen = script(params.options!);
    return Object.assign(gen, {
      supportedModels: async () => [
        { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default', description: '', supportsEffort: true },
        { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: '', supportsEffort: true },
        { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet', description: '', supportsEffort: true },
      ],
      close: () => undefined,
    });
  }) as unknown as QueryFn;
  return { fn, seen };
}

const init = { type: 'system', subtype: 'init', session_id: 'sess-1' };
const result = (cost: number, text = 'done') => ({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: cost, result: text, session_id: 'sess-1' });

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe('ClaudeAdapter options', () => {
  const ac = new AbortController();
  const canUseTool = async () => ({ behavior: 'allow' as const });

  it('read-only runs: folders, setting sources, agent profile, read-only tools, no bypass', () => {
    const o = buildOptions(runSpec('read-only'), cfg, { abortController: ac, canUseTool });
    expect(o.cwd).toBe(web);
    expect(o.additionalDirectories).toEqual([api]);
    expect(o.settingSources).toEqual(['project', 'local']);
    expect(o.model).toBe('claude-sonnet-5-5');
    expect(o.effort).toBe('high');
    expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: 'KODE-S ROLE\n\nUse the design system.' });
    expect(o.permissionMode).toBe('default');
    expect(o.tools).toEqual(['Read', 'Glob', 'Grep', 'AskUserQuestion', 'Skill']);
    expect(o.tools).not.toContain('Bash');
    expect(o.tools).not.toContain('Edit');
    expect(o.maxBudgetUsd).toBe(2.5);
    expect(o.includePartialMessages).toBe(true);
    expect(o.disallowedTools).toEqual([`Read(${ruleRoot(storage)}/**)`, `Edit(${ruleRoot(storage)}/**)`]);
    expect(o.allowDangerouslySkipPermissions).toBeUndefined();
  });

  it('write runs: acceptEdits, scoped Bash rules, deny rules for other folders and storage', () => {
    const o = buildOptions(runSpec('write'), cfg, { abortController: ac, canUseTool });
    expect(o.permissionMode).toBe('acceptEdits');
    expect(o.allowedTools).toEqual(['Bash(npm run build)', 'Bash(npm test -- --reporter=json --outputFile=reports/tests.json)']);
    expect(o.disallowedTools).toContain(`Edit(${ruleRoot(api)}/**)`);
    expect(o.disallowedTools).toContain(`Read(${ruleRoot(storage)}/**)`);
    expect(o.tools).toBeUndefined();
    expect(o.hooks?.PreToolUse?.[0].matcher).toBe('Edit|Write|MultiEdit|NotebookEdit');
    expect(['bypassPermissions', 'auto', 'dontAsk']).not.toContain(o.permissionMode);
  });

  it('the edit guard denies other kodespace folders with an explanation', async () => {
    const o = buildOptions(runSpec('write'), cfg, { abortController: ac, canUseTool });
    const hook = o.hooks!.PreToolUse![0].hooks[0];
    const denied = (await hook({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(api, 'x.ts') } } as never, 't', { signal: ac.signal })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    expect(denied.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(denied.hookSpecificOutput?.permissionDecisionReason).toMatch(/belongs to another task/);
    const ok = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(web, 'x.ts') } } as never, 't', { signal: ac.signal });
    expect(ok).toEqual({});
  });

  it('puts the key only in the child process environment', () => {
    const before = process.env.ANTHROPIC_API_KEY;
    const o = buildOptions(runSpec('write'), cfg, { abortController: ac, canUseTool });
    expect(o.env?.ANTHROPIC_API_KEY).toBe(KEY);
    expect(o.env?.HOME).toBe('/home/u');
    expect(process.env.ANTHROPIC_API_KEY).toBe(before);
    const serialized = JSON.stringify({ ...o, env: undefined });
    expect(serialized).not.toContain(KEY);
  });

  it('chat runs read only by default; commands and edits add only their tools, and nothing is accepted without asking', () => {
    const reading = buildOptions(runSpec('chat'), cfg, { abortController: ac, canUseTool });
    expect(reading.permissionMode).toBe('default');
    expect(reading.tools).toEqual(['Read', 'Glob', 'Grep', 'AskUserQuestion', 'Skill']);
    expect(reading.allowedTools).toEqual(['Read', 'Glob', 'Grep', 'Skill']);
    expect(reading.hooks).toBeUndefined();
    expect(reading.additionalDirectories).toEqual([api]);

    const commands = buildOptions(runSpec('chat', { chatAccess: { commands: true, edits: false } }), cfg, { abortController: ac, canUseTool });
    expect(commands.tools).toEqual(['Read', 'Glob', 'Grep', 'AskUserQuestion', 'Skill', 'Bash']);
    expect(commands.allowedTools).toEqual(['Read', 'Glob', 'Grep', 'Skill', 'Bash(npm run build)', 'Bash(npm test -- --reporter=json --outputFile=reports/tests.json)']);

    const edits = buildOptions(runSpec('chat', { chatAccess: { commands: false, edits: true } }), cfg, { abortController: ac, canUseTool });
    expect(edits.tools).toEqual(['Read', 'Glob', 'Grep', 'AskUserQuestion', 'Skill', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
    // Edits are never pre-approved, in any folder, and storage stays off limits.
    expect(edits.permissionMode).toBe('default');
    expect(edits.allowedTools).toEqual(['Read', 'Glob', 'Grep', 'Skill']);
    expect(edits.disallowedTools).toEqual([`Read(${ruleRoot(storage)}/**)`, `Edit(${ruleRoot(storage)}/**)`]);
  });

  it('resume, executable and rule helpers', () => {
    const o = buildOptions(runSpec('write', { resumeSessionId: 'sess-9' }), cfg, { abortController: ac, canUseTool, exe: '/usr/bin/claude' });
    expect(o.resume).toBe('sess-9');
    expect(o.pathToClaudeCodeExecutable).toBe('/usr/bin/claude');
    expect(bashRule(['dotnet', 'test', '--logger', 'trx;LogFileName=a b.trx'])).toBe('Bash(dotnet test --logger "trx;LogFileName=a b.trx")');
    expect(ruleRoot('C:\\Repos\\Shop')).toMatch(process.platform === 'win32' ? /^\/\/c\/Repos\/Shop$/ : /Repos/);
  });
});

describe('ClaudeAdapter runs (recorded streams)', () => {
  it('maps a stream to events, session ID, final message and cost', async () => {
    const { fn } = recorded(async function* () {
      yield init;
      yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } }, session_id: 'sess-1' };
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }, { type: 'tool_use', id: 'tu1', name: 'Skill', input: { skill: 'api-client' } }] }, session_id: 'sess-1' };
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'skill loaded' }] }] }, session_id: 'sess-1' };
      yield result(0.42, 'All done.\nHANDOFF: added multiply');
    });
    const run = new ClaudeAdapter({ ...cfg, queryFn: fn }).start(runSpec('write'));
    const [events, r, sid] = await Promise.all([collect(run.events), run.result, run.sessionId]);
    expect(sid).toBe('sess-1');
    expect(r).toMatchObject({ status: 'completed', finalMessage: 'All done.\nHANDOFF: added multiply', costUsd: 0.42 });
    const types = events.map((e: AgentEvent) => e.type);
    expect(types).toEqual(['text', 'text', 'tool', 'skill', 'tool-result', 'usage']);
    expect(events.find((e) => e.type === 'skill')).toEqual({ type: 'skill', name: 'api-client' });
  });

  it('records where the tokens went: per-call usage (deduplicated), the runtime totals, tool calls and result sizes', async () => {
    const usage = (i: number, o: number, cr: number, cw: number) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: cr, cache_creation_input_tokens: cw });
    const { fn } = recorded(async function* () {
      yield init;
      // One API response split over two messages with the same ID counts once.
      yield { type: 'assistant', message: { id: 'm1', usage: usage(5, 100, 17000, 3000), content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }] }, session_id: 'sess-1' };
      yield { type: 'assistant', message: { id: 'm1', usage: usage(5, 100, 17000, 3000), content: [{ type: 'tool_use', id: 't2', name: 'Glob', input: { pattern: '**' } }] }, session_id: 'sess-1' };
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(1200) }, { type: 'tool_result', tool_use_id: 't2', content: 'y'.repeat(300) }] }, session_id: 'sess-1' };
      yield { type: 'assistant', message: { id: 'm2', usage: usage(3, 400, 20000, 500), content: [{ type: 'tool_use', id: 't3', name: 'Read', input: { file_path: 'b.ts' } }] }, session_id: 'sess-1' };
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', content: 'z'.repeat(500) }] }, session_id: 'sess-1' };
      yield { ...result(0.2), usage: usage(9, 520, 37000, 3600), num_turns: 2 };
    });
    const r = await new ClaudeAdapter({ ...cfg, queryFn: fn }).start(runSpec('read-only')).result;
    expect(r.usage).toEqual({ inputTokens: 9, outputTokens: 520, cacheReadTokens: 37000, cacheWriteTokens: 3600, turns: 2, toolCalls: { Read: 2, Glob: 1 }, toolResultChars: 2000 });
  });

  it('round-trips permission decisions through canUseTool', async () => {
    const decisions: unknown[] = [];
    const { fn } = recorded(async function* (opts) {
      yield init;
      const signal = new AbortController().signal;
      decisions.push(await opts.canUseTool!('Bash', { command: 'npx prisma migrate dev' }, { signal, toolUseID: '1' } as never));
      decisions.push(await opts.canUseTool!('Bash', { command: 'rm -rf x' }, { signal, toolUseID: '2' } as never));
      decisions.push(await opts.canUseTool!('Write', { file_path: '/etc/hosts' }, { signal, toolUseID: '3', blockedPath: '/etc/hosts' } as never));
      yield result(0.1);
    });
    const run = new ClaudeAdapter({ ...cfg, queryFn: fn }).start(runSpec('write'));
    const reqs: AgentRequest[] = [];
    void (async () => {
      for await (const req of run.requests) {
        reqs.push(req);
        if (reqs.length === 1) run.decide(req.id, { type: 'allow-task' });
        if (reqs.length === 2) run.decide(req.id, { type: 'deny', message: 'Use the migration script instead' });
        if (reqs.length === 3) run.decide(req.id, { type: 'allow-once' });
      }
    })();
    await run.result;
    expect(reqs.map((r) => r.kind === 'permission' && r.reason)).toEqual(['not a declared command', 'not a declared command', 'outside the task folder (/etc/hosts)']);
    expect(decisions[0]).toEqual({ behavior: 'allow', updatedInput: { command: 'npx prisma migrate dev' } });
    expect(decisions[1]).toEqual({ behavior: 'deny', message: 'Use the migration script instead' });
    // updatedPermissions is never returned (it would write .claude/settings.local.json).
    expect(JSON.stringify(decisions)).not.toContain('updatedPermissions');
  });

  it('a chat edit says it needs approval, in any kodespace folder; outside them it says so', async () => {
    const { fn } = recorded(async function* (opts) {
      yield init;
      const signal = new AbortController().signal;
      await opts.canUseTool!('Edit', { file_path: path.join(api, 'x.ts') }, { signal, toolUseID: '1' } as never);
      await opts.canUseTool!('Write', { file_path: path.join(root, 'elsewhere', 'y.ts') }, { signal, toolUseID: '2' } as never);
      yield result(0.1);
    });
    const run = new ClaudeAdapter({ ...cfg, queryFn: fn }).start(runSpec('chat', { chatAccess: { commands: false, edits: true } }));
    const reqs: AgentRequest[] = [];
    void (async () => {
      for await (const req of run.requests) {
        reqs.push(req);
        run.decide(req.id, { type: 'allow-once' });
      }
    })();
    await run.result;
    expect(reqs.map((r) => r.kind === 'permission' && r.reason)).toEqual(['a chat edit: you approve every edit', 'an edit outside the kodespace folders']);
  });

  it('answers questions keyed by question text', async () => {
    let answer: unknown;
    const questions = [{ question: 'Which database?', header: 'DB', options: [{ label: 'Postgres' }, { label: 'SQLite' }], multiSelect: false }];
    const { fn } = recorded(async function* (opts) {
      yield init;
      answer = await opts.canUseTool!('AskUserQuestion', { questions }, { signal: new AbortController().signal, toolUseID: 'q' } as never);
      yield result(0.05);
    });
    const run = new ClaudeAdapter({ ...cfg, queryFn: fn }).start(runSpec('read-only'));
    void (async () => {
      for await (const req of run.requests) {
        expect(req.kind).toBe('question');
        run.decide(req.id, { type: 'answer', answers: { 'Which database?': 'SQLite' } });
      }
    })();
    await run.result;
    expect(answer).toEqual({ behavior: 'allow', updatedInput: { questions, answers: { 'Which database?': 'SQLite' } } });
  });

  it('Stop task denies with interrupt and aborts the run', async () => {
    let decision: unknown;
    const { fn } = recorded(async function* (opts) {
      yield init;
      decision = await opts.canUseTool!('Bash', { command: 'curl x' }, { signal: new AbortController().signal, toolUseID: '1' } as never);
      await new Promise((r) => setTimeout(r, 20));
      if (opts.abortController!.signal.aborted) throw new Error('aborted');
      yield result(0.1);
    });
    const run = new ClaudeAdapter({ ...cfg, queryFn: fn }).start(runSpec('write'));
    void (async () => {
      for await (const req of run.requests) run.decide(req.id, { type: 'stop' });
    })();
    const r = await run.result;
    expect(decision).toMatchObject({ behavior: 'deny', interrupt: true });
    // The run is aborted; the Coordinator reports it as "stopped by you".
    expect(r.status).toBe('cancelled');
  });

  it('cancel aborts the run and closes pending requests', async () => {
    const { fn } = recorded(async function* (opts) {
      yield init;
      await opts.canUseTool!('Bash', { command: 'x' }, { signal: opts.abortController!.signal, toolUseID: '1' } as never);
      await new Promise((r) => setTimeout(r, 10));
      if (opts.abortController!.signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      yield result(0.1);
    });
    const run = new ClaudeAdapter({ ...cfg, queryFn: fn }).start(runSpec('write'));
    const closed: string[] = [];
    run.onRequestClosed?.((id) => closed.push(id));
    for await (const req of run.requests) {
      await run.cancel('user');
      expect(closed).toContain(req.id);
      break;
    }
    expect((await run.result).status).toBe('cancelled');
  });

  it('reports a budget stop', async () => {
    const { fn } = recorded(async function* () {
      yield init;
      yield { type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 2.5, session_id: 'sess-1' };
    });
    const r = await new ClaudeAdapter({ ...cfg, queryFn: fn }).start(runSpec('write')).result;
    expect(r).toMatchObject({ status: 'budget', costUsd: 2.5 });
  });

  it('passes resume by session ID', async () => {
    const { fn, seen } = recorded(async function* () {
      yield { ...init, session_id: 'sess-old' };
      yield result(0.1);
    });
    const run = new ClaudeAdapter({ ...cfg, queryFn: fn }).start(runSpec('write', { resumeSessionId: 'sess-old' }));
    await run.result;
    expect(seen[0].resume).toBe('sess-old');
    expect(await run.sessionId).toBe('sess-old');
  });

  it('never borrows another sign-in: inherited Claude session variables are stripped', () => {
    const o = buildOptions(runSpec('write'), { ...cfg, baseEnv: { PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_MESSAGING_TOKEN: 't', CLAUDE_CODE_OAUTH_TOKEN: 'o', CLAUDE_CONFIG_DIR: '/x', ANTHROPIC_AUTH_TOKEN: 'a' } }, { abortController: new AbortController(), canUseTool: async () => ({ behavior: 'allow' as const }) });
    expect(Object.keys(o.env!).sort()).toEqual(['ANTHROPIC_API_KEY', 'PATH']);
  });

  it('stops a run when the runtime picks a sign-in other than the API key', async () => {
    const { fn } = recorded(async function* () {
      yield { ...init, apiKeySource: 'oauth' };
      yield result(0.1);
    });
    const r = await new ClaudeAdapter({ ...cfg, queryFn: fn }).start(runSpec('write')).result;
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/different sign-in \(oauth\)/);
    const ok = recorded(async function* () {
      yield { ...init, apiKeySource: 'ANTHROPIC_API_KEY' };
      yield result(0.1);
    });
    expect((await new ClaudeAdapter({ ...cfg, queryFn: ok.fn }).start(runSpec('write')).result).status).toBe('completed');
  });

  it('fails clearly without credentials and lists models', async () => {
    const { fn } = recorded(async function* () {
      yield result(0);
    });
    const noCred = new ClaudeAdapter({ ...cfg, credentialEnv: () => undefined, queryFn: fn });
    expect((await noCred.start(runSpec('write')).result).error).toMatch(/No credentials/);
    expect((await noCred.checkSetup('claude-haiku-5-5')).kind).toBe('no-credentials');
    // Runtime aliases are listed once, as canonical model IDs.
    expect(await new ClaudeAdapter({ ...cfg, queryFn: fn }).listModels()).toEqual([
      { id: 'claude-opus-5-5', name: 'Default', supportsEffort: true },
      { id: 'claude-sonnet-5-5', name: 'Sonnet', supportsEffort: true },
    ]);
  });

  it('Check Setup distinguishes a working key, an invalid key and a missing runtime', async () => {
    const ok = recorded(async function* () {
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } };
      yield result(0.0001, 'OK');
    });
    expect((await new ClaudeAdapter({ ...cfg, queryFn: ok.fn }).checkSetup('m')).kind).toBe('ok');
    const bad = recorded(async function* () {
      yield { type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Invalid API key' }] } };
      yield { type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key', total_cost_usd: 0 };
    });
    expect((await new ClaudeAdapter({ ...cfg, queryFn: bad.fn }).checkSetup('m')).kind).toBe('invalid-key');
    const missing = (() => {
      throw new Error('spawn claude ENOENT');
    }) as unknown as QueryFn;
    expect((await new ClaudeAdapter({ ...cfg, queryFn: missing }).checkSetup('m')).kind).toBe('runtime-missing');
  });

  const proxied = { env: { HTTPS_PROXY: 'http://proxy.corp.example:8080', HTTP_PROXY: 'http://proxy.corp.example:8080' }, choice: { url: 'http://proxy.corp.example:8080', origin: 'kodeS.proxy' as const } };

  it('every runtime start gets the proxy: runs, model lists and Check Setup', async () => {
    const { fn, seen } = recorded(async function* () {
      yield result(0.01);
    });
    const a = new ClaudeAdapter({ ...cfg, baseEnv: { PATH: '/bin', https_proxy: 'http://inherited:1' }, queryFn: fn, network: async () => proxied });
    await a.start(runSpec('write')).result;
    await a.listModels();
    await a.checkSetup('m');
    expect(seen).toHaveLength(3);
    for (const o of seen) {
      expect(o.env!.HTTPS_PROXY).toBe('http://proxy.corp.example:8080');
      expect(o.env!.https_proxy).toBeUndefined();
    }
    // Check Setup retries once, so a blocked network is reported in seconds.
    expect(seen[2].env!.CLAUDE_CODE_MAX_RETRIES).toBe('1');
    expect(seen[0].env!.CLAUDE_CODE_MAX_RETRIES).toBeUndefined();
  });

  it("Check Setup reports a network failure with the runtime's words, the proxy it used and what to change", async () => {
    const { fn } = recorded(async function* () {
      yield { type: 'assistant', error: 'unknown', message: { content: [{ type: 'text', text: 'API Error: Connection error.' }] } };
      yield { type: 'result', subtype: 'success', is_error: true, result: 'Unable to connect to API (ECONNREFUSED)', total_cost_usd: 0 };
    });
    const r = await new ClaudeAdapter({ ...cfg, queryFn: fn, network: async () => proxied }).checkSetup('m');
    expect(r.kind).toBe('network');
    expect(r.message).toBe(
      'Claude could not be reached: Unable to connect to API (ECONNREFUSED). The Claude runtime used proxy http://proxy.corp.example:8080 (from kodeS.proxy). Check that this proxy is right and allows api.anthropic.com, or set kodeS.proxy to the proxy to use.',
    );
    const direct = await new ClaudeAdapter({ ...cfg, queryFn: fn }).checkSetup('m');
    expect(direct.message).toMatch(/No proxy is set for the Claude runtime/);
    const tls = recorded(async function* () {
      yield { type: 'result', subtype: 'success', is_error: true, result: 'Unable to connect to API: SSL certificate verification failed (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)', total_cost_usd: 0 };
    });
    const t = await new ClaudeAdapter({ ...cfg, queryFn: tls.fn }).checkSetup('m');
    expect(t.kind).toBe('network');
    expect(t.message).toMatch(/certificate store.*NODE_EXTRA_CA_CERTS/);
  });

  const gatewayCred = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ANTHROPIC_BASE_URL: 'https://llm-gateway.corp.example', ANTHROPIC_AUTH_TOKEN: 'gw-token-0123456789', ANTHROPIC_DEFAULT_OPUS_MODEL: 'corp-opus', ANTHROPIC_DEFAULT_SONNET_MODEL: 'corp-sonnet' };
  const gatewayNet = { env: {}, choice: {}, target: { host: 'llm-gateway.corp.example', gatewayFrom: "the Claude Code extension's settings (claudeCode.environmentVariables)" } };

  it("a gateway run gets the gateway's variables and model names, and its Bearer token is accepted as the sign-in", async () => {
    const { fn, seen } = recorded(async function* () {
      yield { ...init, apiKeySource: 'none' };
      yield result(0.01);
    });
    const a = new ClaudeAdapter({ ...cfg, credentialEnv: () => gatewayCred, queryFn: fn, network: async () => gatewayNet });
    const r = await a.start(runSpec('write', { agent: { name: 'coder', model: 'claude-sonnet-5-5', effort: 'high' } })).result;
    expect(r.status).toBe('completed');
    expect(seen[0].model).toBe('corp-sonnet');
    expect(seen[0].env!.ANTHROPIC_BASE_URL).toBe('https://llm-gateway.corp.example');
    expect(seen[0].env!.ANTHROPIC_AUTH_TOKEN).toBe('gw-token-0123456789');
    expect(seen[0].env!.ANTHROPIC_API_KEY).toBeUndefined();
    expect(a.resolveModel('claude-opus-5-5')).toBe('corp-opus');
    // A Claude sign-in of the runtime's own is still refused.
    const oauth = recorded(async function* () {
      yield { ...init, apiKeySource: 'oauth' };
      yield result(0.01);
    });
    const refused = await new ClaudeAdapter({ ...cfg, credentialEnv: () => gatewayCred, queryFn: oauth.fn }).start(runSpec('write')).result;
    expect(refused.error).toMatch(/different sign-in \(oauth\) instead of the gateway token/);
  });

  it('Check Setup through a gateway names the gateway: success, a rejected token, a model it does not offer, a refused proxy', async () => {
    const run = async (msgs: Msg[]) => {
      const { fn, seen } = recorded(async function* () {
        for (const m of msgs) yield m;
      });
      return { r: await new ClaudeAdapter({ ...cfg, credentialEnv: () => gatewayCred, queryFn: fn, network: async () => gatewayNet }).checkSetup('claude-opus-5-5'), seen };
    };
    const ok = await run([{ type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } }, result(0, 'OK')]);
    expect(ok.r).toEqual({ ok: true, kind: 'ok', message: 'Claude is reachable through the gateway llm-gateway.corp.example and the gateway token works.' });
    expect(ok.seen[0].model).toBe('corp-opus');

    const rejected = await run([{ type: 'assistant', error: 'authentication_failed', message: { content: [] } }, { type: 'result', subtype: 'success', is_error: true, result: 'Invalid bearer token', total_cost_usd: 0 }]);
    expect(rejected.r.kind).toBe('invalid-key');
    expect(rejected.r.message).toBe(
      "The gateway llm-gateway.corp.example rejected the token. Kode-S sent ANTHROPIC_AUTH_TOKEN (sent as a Bearer token) from the Claude Code extension's settings (claudeCode.environmentVariables): check that it is current and is the one your gateway expects.",
    );
    expect(rejected.r.message).not.toMatch(/Claude Console/);

    const model = await run([{ type: 'assistant', error: 'model_not_found', message: { content: [] } }, { type: 'result', subtype: 'success', is_error: true, result: 'not found', total_cost_usd: 0 }]);
    expect(model.r.message).toMatch(/^The gateway llm-gateway\.corp\.example does not offer the model "corp-opus"\./);

    const proxy = await run([{ type: 'result', subtype: 'success', is_error: true, result: "API Error: Couldn't connect through your proxy (ERR_PROXY_TUNNEL) — the proxy refused the tunnel", total_cost_usd: 0 }]);
    expect(proxy.r.kind).toBe('network');
    expect(proxy.r.message).toMatch(/^The gateway llm-gateway\.corp\.example could not be reached: /);
    expect(proxy.r.message).not.toMatch(/IT department|api\.anthropic\.com/);
  });

  it('a run that fails on the network says so, with the proxy advice', async () => {
    const { fn } = recorded(async function* () {
      yield { type: 'assistant', error: 'unknown', message: { content: [{ type: 'text', text: 'API Error: Connection error.' }] } };
      yield { type: 'result', subtype: 'success', is_error: true, result: 'API Error: Connection error.', total_cost_usd: 0 };
    });
    const r = await new ClaudeAdapter({ ...cfg, queryFn: fn, network: async () => proxied }).start(runSpec('write')).result;
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/^API Error: Connection error\. The Claude runtime used proxy http:\/\/proxy\.corp\.example:8080 \(from kodeS\.proxy\)/);
  });
});

describe("Kode-S's own tools and hooks", () => {
  const ac = new AbortController();
  const canUseTool = async () => ({ behavior: 'allow' as const });
  const tool: KodesTool = {
    name: 'check',
    description: 'Run a declared command',
    params: {
      command: { type: 'string', description: 'which', values: ['build', 'test'] },
      tests: { type: 'string[]', description: 'ids', optional: true },
      spec: { type: 'object', description: 'a spec', optional: true },
      note: { type: 'string', description: 'free text', optional: true },
    },
    run: async (args) => ({ text: `ran ${String(args.command)}` }),
  };

  it('the tools become the in-process MCP server "kodes", always loaded', async () => {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    const server = kodesMcpServer([tool], sdk);
    expect(server).toMatchObject({ type: 'sdk', name: 'kodes' });
    const shape = toolShape(tool.params);
    expect(shape.command.safeParse('build').success).toBe(true);
    expect(shape.command.safeParse('deploy').success).toBe(false);
    expect(shape.tests.safeParse(undefined).success).toBe(true);
    expect(shape.tests.safeParse(['a', 'b']).success).toBe(true);
    expect(shape.spec.safeParse({ title: 'x', tasks: [] }).success).toBe(true);
    expect(shape.note.safeParse('anything').success).toBe(true);
    const o = buildOptions(runSpec('read-only', { tools: [tool] }), cfg, { abortController: ac, canUseTool, mcpServer: server });
    expect(o.mcpServers).toEqual({ kodes: server });
    // Allowed in canUseTool, not by a bare allowedTools entry (the SDK warns about those).
    expect(o.allowedTools).toEqual(['Read', 'Glob', 'Grep', 'Skill']);
  });

  it('the finish check is a Stop hook: failures block with the text, a pass or an error lets the run finish', async () => {
    let answer: string | undefined = 'Kode-S ran the checks and they fail';
    const o = buildOptions(runSpec('write', { beforeFinish: async () => answer, beforeFinishTimeoutSeconds: 1234 }), cfg, { abortController: ac, canUseTool });
    expect(o.hooks?.Stop?.[0].timeout).toBe(1234);
    const stop = o.hooks!.Stop![0].hooks[0];
    const input = { hook_event_name: 'Stop', stop_hook_active: false } as never;
    expect(await stop(input, undefined, { signal: ac.signal })).toEqual({ decision: 'block', reason: 'Kode-S ran the checks and they fail' });
    answer = undefined;
    expect(await stop(input, undefined, { signal: ac.signal })).toEqual({});
    const failing = buildOptions(runSpec('write', { beforeFinish: async () => Promise.reject(new Error('boom')) }), cfg, { abortController: ac, canUseTool });
    expect(await failing.hooks!.Stop![0].hooks[0](input, undefined, { signal: ac.signal })).toEqual({});
    // Without a finish check there is no Stop hook.
    expect(buildOptions(runSpec('write'), cfg, { abortController: ac, canUseTool }).hooks?.Stop).toBeUndefined();
  });

  it('the shell guard is a PreToolUse hook on Bash next to the edit guard', async () => {
    const o = buildOptions(runSpec('write', { guardCommand: (c) => (c.startsWith('sed -i') ? 'use Edit' : undefined) }), cfg, { abortController: ac, canUseTool });
    expect(o.hooks?.PreToolUse?.map((m) => m.matcher)).toEqual(['Edit|Write|MultiEdit|NotebookEdit', 'Bash']);
    const bash = o.hooks!.PreToolUse![1].hooks[0];
    const call = (command: string) => bash({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } } as never, 't', { signal: ac.signal });
    expect(await call('sed -i s/a/b/ x')).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'use Edit' } });
    expect(await call('git status')).toEqual({});
  });

  it("calls to the run's own Kode-S tools never ask; other MCP tools still do", async () => {
    const decisions: unknown[] = [];
    const { fn } = recorded(async function* (opts) {
      yield init;
      const signal = new AbortController().signal;
      decisions.push(await opts.canUseTool!('mcp__kodes__check', { command: 'test' }, { signal, toolUseID: '1' } as never));
      decisions.push(await opts.canUseTool!('mcp__kodes__submit_spec', { spec: {} }, { signal, toolUseID: '2' } as never));
      decisions.push(await opts.canUseTool!('mcp__other__x', {}, { signal, toolUseID: '3' } as never));
      yield result(0.1);
    });
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    const run = new ClaudeAdapter({ ...cfg, queryFn: fn, sdk }).start(runSpec('write', { tools: [tool] }));
    const reqs: AgentRequest[] = [];
    void (async () => {
      for await (const req of run.requests) {
        reqs.push(req);
        run.decide(req.id, { type: 'deny', message: 'no' });
      }
    })();
    await run.result;
    expect(decisions[0]).toEqual({ behavior: 'allow', updatedInput: { command: 'test' } });
    // submit_spec is not a tool of this run, so it asks like any other MCP tool.
    expect(reqs.map((r) => r.kind === 'permission' && r.toolName)).toEqual(['mcp__kodes__submit_spec', 'mcp__other__x']);
  });
});

/**
 * The real runtime (the npm-installed platform package) against a stand-in for the Messages API
 * that plays a fixed conversation, so nothing is billed: Claude calls the check tool, tries a
 * wrapped Bash command, and finishes twice. Skipped where the platform package isn't installed.
 */
const platformExe = path.join(__dirname, '..', '..', 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, process.platform === 'win32' ? 'claude.exe' : 'claude');
describe.skipIf(!fs.existsSync(platformExe))('the real runtime with Kode-S tools and hooks (no billing)', () => {
  it('calls the check tool without asking, refuses the guarded command, and goes back to work once after the finish check', async () => {
    const turns: { tools: string[]; lastUser: string }[] = [];
    let checkSchema: unknown;
    let step = 0;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const json = JSON.parse(body || '{}') as { model?: string; stream?: boolean; tools?: { name: string; input_schema?: unknown }[]; messages?: { role: string; content: unknown }[] };
        const p = (req.url ?? '').split('?')[0];
        if (p.endsWith('/count_tokens')) return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":5}');
        const tools = (json.tools ?? []).map((t) => t.name);
        const main = tools.includes('mcp__kodes__check');
        let content: { type: string; text?: string; id?: string; name?: string; input?: unknown }[] = [{ type: 'text', text: 'ok' }];
        if (main) {
          checkSchema ??= json.tools!.find((t) => t.name === 'mcp__kodes__check')?.input_schema;
          const lastUser = [...(json.messages ?? [])].reverse().find((m) => m.role === 'user');
          turns.push({ tools: tools.filter((t) => t.startsWith('mcp__') || t === 'Bash'), lastUser: JSON.stringify(lastUser?.content ?? '') });
          step++;
          if (step === 1) content = [{ type: 'tool_use', id: 'tu1', name: 'mcp__kodes__check', input: { command: 'test', tests: ['adds'] } }];
          else if (step === 2) content = [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'npm run build 2>&1 | tail -5' } }];
          else if (step === 3) content = [{ type: 'text', text: 'Done.\nHANDOFF: first try' }];
          // After the finish check sent it back, Claude does not repeat its handoff.
          else content = [{ type: 'text', text: 'Fixed what the check found.' }];
        }
        const stop = content[0].type === 'tool_use' ? 'tool_use' : 'end_turn';
        const message = { id: `msg_${turns.length}_${step}`, type: 'message', role: 'assistant', model: json.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } };
        if (!json.stream) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message, content, stop_reason: stop }));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        ev('message_start', { message });
        content.forEach((b, i) => {
          if (b.type === 'text') {
            ev('content_block_start', { index: i, content_block: { type: 'text', text: '' } });
            ev('content_block_delta', { index: i, delta: { type: 'text_delta', text: b.text } });
          } else {
            ev('content_block_start', { index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
            ev('content_block_delta', { index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
          }
          ev('content_block_stop', { index: i });
        });
        ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } });
        ev('message_stop', {});
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kodes-live-'));
    try {
      const calls: unknown[] = [];
      const guarded: string[] = [];
      const finishes: (string | undefined)[] = [];
      const check: KodesTool = {
        name: 'check',
        description: 'Run a declared command',
        params: { command: { type: 'string', description: 'which', values: ['build', 'test'] }, tests: { type: 'string[]', description: 'ids', optional: true } },
        run: async (args) => (calls.push(args), { text: 'test: FAILED (exit 1)\n- failed: adds\n  Expected 2, received 3' }),
      };
      const sdk = await import('@anthropic-ai/claude-agent-sdk');
      const adapter = new ClaudeAdapter({
        storageDir: path.join(work, 'storage'),
        // The stand-in is reached the way a company gateway is: its URL comes with the credentials.
        credentialEnv: () => ({ ANTHROPIC_API_KEY: 'sk-ant-api03-LIVETESTLIVETESTLIVETEST', ANTHROPIC_BASE_URL: base, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', NO_PROXY: '127.0.0.1,localhost' }),
        baseEnv: process.env,
        claudeExecutable: () => platformExe,
        queryFn: sdk.query as unknown as QueryFn,
        sdk,
      });
      const run = adapter.start({
        ...runSpec('write', { folder: work, otherFolders: [], allowedCommands: [['npm', 'run', 'build']] }),
        tools: [check],
        guardCommand: (c) => (guarded.push(c), c.includes('|') ? 'Run it with mcp__kodes__check instead.' : undefined),
        beforeFinish: async () => {
          const text = finishes.length === 0 ? 'Kode-S ran the checks and they fail: adds' : undefined;
          finishes.push(text);
          return text;
        },
      });
      const reqs: AgentRequest[] = [];
      void (async () => {
        for await (const r of run.requests) {
          reqs.push(r);
          run.decide(r.id, { type: 'deny', message: 'not in this test' });
        }
      })();
      const r = await run.result;
      expect(r.status).toBe('completed');
      expect(r.finalMessage).toBe('Fixed what the check found.');
      // The handoff written before the finish check is still there for Kode-S.
      expect(r.handoffMessage).toBe('Done.\nHANDOFF: first try');
      expect(calls).toEqual([{ command: 'test', tests: ['adds'] }]);
      expect(guarded).toEqual(['npm run build 2>&1 | tail -5']);
      expect(finishes).toEqual(['Kode-S ran the checks and they fail: adds', undefined]);
      expect(reqs).toEqual([]);
      expect(turns[0].tools).toContain('mcp__kodes__check');
      // What Claude sees of the tool: the command names and each parameter's description.
      expect(checkSchema).toMatchObject({
        type: 'object',
        properties: { command: { type: 'string', enum: ['build', 'test'], description: 'which' }, tests: { type: 'array', items: { type: 'string' }, description: 'ids' } },
        required: ['command'],
      });
      expect(turns[1].lastUser).toContain('test: FAILED (exit 1)');
      expect(turns[2].lastUser).toContain('Run it with mcp__kodes__check instead.');
      expect(turns[3].lastUser).toContain('Kode-S ran the checks and they fail: adds');
    } finally {
      server.close();
      fs.rmSync(work, { recursive: true, force: true });
    }
  }, 60000);
});

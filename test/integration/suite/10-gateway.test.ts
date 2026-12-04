import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getApi, stub, waitFor } from './support';

const TOKEN = 'gw-token-INTEGRATIONGATEWAY0123456789';
const WRONG = 'gw-token-WRONGWRONGWRONG0123456789';

interface Seen {
  path: string;
  auth?: string;
  apiKey?: string;
  model?: string;
}

/**
 * A company gateway stand-in that speaks the Anthropic Messages API (streamed or not), accepts
 * only `Authorization: Bearer <TOKEN>`, and records what it was sent.
 */
async function fakeGateway(): Promise<{ base: string; seen: Seen[]; close(): Promise<void> }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let json: { model?: string; stream?: boolean } = {};
      try {
        json = JSON.parse(body);
      } catch {
        // not JSON
      }
      const p = (req.url ?? '').split('?')[0];
      seen.push({ path: p, auth: req.headers.authorization, apiKey: req.headers['x-api-key'] as string | undefined, model: json.model });
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (!p.endsWith('/v1/messages') && !p.endsWith('/v1/messages/count_tokens')) return send(404, { type: 'error', error: { type: 'not_found_error', message: 'Not found' } });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid bearer token' } });
      if (p.endsWith('/count_tokens')) return send(200, { input_tokens: 5 });
      const message = { id: 'msg_gw', type: 'message', role: 'assistant', model: json.model, content: [] as unknown[], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } };
      if (!json.stream) return send(200, { ...message, content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const ev = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`);
      ev('message_start', { message });
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'OK' } });
      ev('content_block_stop', { index: 0 });
      ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
      ev('message_stop', {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/**
 * Writes claudeCode.environmentVariables into the user settings file, as the Claude Code
 * extension's users have it. VS Code will not write a setting no installed extension declares,
 * so the file is edited directly, and VS Code picks the change up.
 */
const settingsFile = () => path.join(process.env.KODES_TEST_TMP!, 'user-data', 'User', 'settings.json');
async function setClaudeCodeVariables(vars: Record<string, string> | undefined): Promise<void> {
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
  } catch {
    // no settings yet
  }
  if (vars) settings['claudeCode.environmentVariables'] = Object.entries(vars).map(([name, value]) => ({ name, value }));
  else delete settings['claudeCode.environmentVariables'];
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
  await waitFor(() => {
    const now = vscode.workspace.getConfiguration('claudeCode').get<{ name: string; value: string }[]>('environmentVariables');
    return vars ? JSON.stringify(now) === JSON.stringify(settings['claudeCode.environmentVariables']) : now === undefined;
  }, 15000, 'VS Code to read the changed settings file');
}

type Adapter = { checkSetup(m: string): Promise<{ ok: boolean; kind: string; message: string }>; listModels(): Promise<{ id: string }[]> };

describe('Company gateway, set up as for the Claude Code extension', function () {
  this.timeout(120000);
  let gw: Awaited<ReturnType<typeof fakeGateway>>;
  let vars: Record<string, string>;

  before(async () => {
    gw = await fakeGateway();
    vars = {
      ANTHROPIC_BASE_URL: gw.base,
      ANTHROPIC_AUTH_TOKEN: TOKEN,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'corp-haiku',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'corp-opus',
      NO_PROXY: '127.0.0.1,localhost',
    };
    await setClaudeCodeVariables(vars);
  });

  after(async () => {
    await setClaudeCodeVariables(undefined);
    const c = vscode.workspace.getConfiguration('kodeS');
    await c.update('provider', undefined, vscode.ConfigurationTarget.Global);
    await c.update('gateway.source', undefined, vscode.ConfigurationTarget.Global);
    await gw.close();
  });

  it("Connect to Claude › Company gateway uses the Claude Code extension's settings, without copying the token", async () => {
    const api = await getApi();
    const pick = stub(api, 'pick', (items) => {
      const list = items as { label: string }[];
      return list.find((i) => i.label === 'Company gateway') ?? list.find((i) => i.label === "Use the Claude Code extension's settings");
    });
    try {
      assert.strictEqual(await vscode.commands.executeCommand('kodeS.connect', { skipCheck: true }), true);
      const second = pick.calls[1][0] as { label: string; description?: string }[];
      assert.ok(second[0].description?.startsWith('127.0.0.1:'), 'the choice shows the gateway');
      assert.ok(!second[0].description?.includes(TOKEN), 'the choice never shows the token');
    } finally {
      pick.restore();
    }
    const c = vscode.workspace.getConfiguration('kodeS');
    assert.strictEqual(c.get('provider'), 'gateway');
    assert.strictEqual(c.get('gateway.source'), 'claudeCode');
    assert.ok(api.credentials.isConnected());
    const env = api.credentials.env()!;
    assert.strictEqual(env.ANTHROPIC_BASE_URL, gw.base);
    assert.strictEqual(env.ANTHROPIC_AUTH_TOKEN, TOKEN);
    assert.strictEqual(env.ANTHROPIC_API_KEY, undefined, 'the Anthropic API key is not sent to the gateway');
    assert.ok(!JSON.stringify(c).includes(TOKEN), 'the token is not copied into Kode-S settings');
    await waitFor(() => /through the gateway 127\.0\.0\.1/.test(api.statusText().tooltip ?? ''), 5000, 'the status bar to name the gateway');

    // Update API Key says where this token lives instead of asking for one.
    const info = stub(api, 'info', () => undefined);
    try {
      assert.strictEqual(await vscode.commands.executeCommand('kodeS.updateApiKey'), false);
      assert.match(String(info.calls[0][0]), /claudeCode\.environmentVariables\)\. Change it there/);
    } finally {
      info.restore();
    }
  });

  it("the real Claude runtime calls the gateway with the Bearer token and the gateway's model name, and Check Setup passes", async () => {
    const api = await getApi();
    gw.seen.length = 0;
    const adapter = (api as unknown as { claudeAdapter: Adapter }).claudeAdapter;
    const r = await adapter.checkSetup('claude-haiku-5-5');
    const calls = gw.seen.filter((s) => s.path.endsWith('/v1/messages'));
    assert.ok(calls.length > 0, `the gateway saw: ${gw.seen.map((s) => s.path).join(', ') || 'nothing'}`);
    assert.strictEqual(r.kind, 'ok', r.message);
    assert.match(r.message, /through the gateway 127\.0\.0\.1:\d+ and the gateway token works/);
    for (const c of gw.seen) {
      assert.ok(c.path.startsWith('/gateway/'), `the gateway's path is kept: ${c.path}`);
      assert.strictEqual(c.auth, `Bearer ${TOKEN}`);
      assert.strictEqual(c.apiKey, undefined);
    }
    assert.ok(calls.some((c) => c.model === 'corp-haiku'), `models sent: ${calls.map((c) => c.model).join(', ')}`);
    // Agents set to Claude models pass the features' and chats' model check: the runtime lists the
    // gateway's names, and Kode-S asks for the gateway's model of the same family.
    const ids = (await adapter.listModels()).map((m) => m.id);
    // Earlier suites script the agent; the coordinator checks models with the real adapter otherwise.
    const co = api.coordinator as unknown as { resolveModel(m: string): string; adapter: unknown };
    const scripted = co.adapter;
    api.setAdapter(adapter);
    try {
      for (const m of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) assert.ok(ids.includes(co.resolveModel(m)), `${m} → ${co.resolveModel(m)} is not in ${ids.join(', ')}`);
      assert.strictEqual(co.resolveModel('claude-opus-5-5'), 'corp-opus');
    } finally {
      api.setAdapter(scripted);
    }
    const log = api.log.lines.join('');
    assert.match(log, /Claude runtime network: gateway 127\.0\.0\.1:\d+ \(from the Claude Code extension's settings \(claudeCode\.environmentVariables\)\)/);
    assert.ok(!log.includes(TOKEN), 'the gateway token is never logged');
  });

  it('a token the gateway rejects is reported as a gateway problem, naming where the token comes from', async () => {
    const api = await getApi();
    await setClaudeCodeVariables({ ...vars, ANTHROPIC_AUTH_TOKEN: WRONG });
    try {
      const r = await (api as unknown as { claudeAdapter: Adapter }).claudeAdapter.checkSetup('claude-haiku-5-5');
      assert.strictEqual(r.kind, 'invalid-key', r.message);
      assert.match(r.message, /^The gateway 127\.0\.0\.1:\d+ rejected the token\. Kode-S sent ANTHROPIC_AUTH_TOKEN \(sent as a Bearer token\) from the Claude Code extension's settings/);
      assert.ok(!r.message.includes(WRONG));
    } finally {
      await setClaudeCodeVariables(vars);
    }
  });
});

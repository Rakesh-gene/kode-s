import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getApi } from './support';

/** A corporate proxy stand-in: records every request and tunnel, and refuses them all. */
async function fakeProxy(): Promise<{ url: string; seen: string[]; close(): Promise<void> }> {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(403);
    res.end();
  });
  server.on('connect', (req: http.IncomingMessage, socket: import('node:net').Socket) => {
    seen.push(`CONNECT ${req.url}`);
    // The client may reset the refused tunnel; that is not an error here.
    socket.on('error', () => undefined);
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  server.on('clientError', (_err, socket) => socket.destroy());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const G = vscode.ConfigurationTarget.Global;
const manifest = (url: string) => ({ 'test-platform': { name: '@anthropic-ai/claude-agent-sdk-test', version: '1.0.0', url, integrity: 'sha512-x' } });
const tmp = () => fs.mkdtempSync(path.join(process.env.KODES_TEST_TMP!, 'runtime-'));

describe('Behind a corporate proxy', function () {
  this.timeout(120000);

  afterEach(async () => {
    await vscode.workspace.getConfiguration('http').update('proxy', undefined, G);
    await vscode.workspace.getConfiguration('kodeS').update('proxy', undefined, G);
    await vscode.workspace.getConfiguration('kodeS').update('runtimeRegistry', undefined, G);
  });

  it("the runtime download goes through VS Code's proxy (http.proxy)", async () => {
    const api = await getApi();
    const proxy = await fakeProxy();
    try {
      await vscode.workspace.getConfiguration('http').update('proxy', proxy.url, G);
      const url = 'https://registry.kode-s.invalid/@anthropic-ai/claude-agent-sdk-test/-/claude-agent-sdk-test-1.0.0.tgz';
      await assert.rejects(api.downloadRuntime({ manifest: manifest(url), storageDir: tmp(), key: 'test-platform' }));
      assert.ok(proxy.seen.includes('CONNECT registry.kode-s.invalid:443'), `the proxy saw: ${proxy.seen.join(', ') || 'nothing'}`);
    } finally {
      await proxy.close();
    }
  });

  it('the runtime is downloaded from the registry mirror in kodeS.runtimeRegistry', async () => {
    const api = await getApi();
    const asked: string[] = [];
    const mirror = http.createServer((req, res) => {
      asked.push(req.url ?? '');
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mirror.listen(0, '127.0.0.1', r));
    try {
      await vscode.workspace.getConfiguration('kodeS').update('runtimeRegistry', `http://127.0.0.1:${(mirror.address() as AddressInfo).port}/artifactory/api/npm/npm-remote/`, G);
      const url = 'https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-test/-/claude-agent-sdk-test-1.0.0.tgz';
      await assert.rejects(api.downloadRuntime({ manifest: manifest(url), storageDir: tmp(), key: 'test-platform' }), /HTTP 404/);
      assert.deepStrictEqual(asked, ['/artifactory/api/npm/npm-remote/@anthropic-ai/claude-agent-sdk-test/-/claude-agent-sdk-test-1.0.0.tgz']);
    } finally {
      await new Promise<void>((r) => mirror.close(() => r()));
    }
  });

  it('the Claude runtime gets kodeS.proxy first, then http.proxy, and a proxy password stays out of the log', async () => {
    const api = await getApi();
    const kodeS = vscode.workspace.getConfiguration('kodeS');
    await kodeS.update('proxy', 'proxy.example.com:3128', G);
    await vscode.workspace.getConfiguration('http').update('proxy', 'http://other.example.com:8080', G);
    let n = await api.network();
    assert.strictEqual(n.choice.origin, 'kodeS.proxy');
    assert.strictEqual(n.env.HTTPS_PROXY, 'http://proxy.example.com:3128');

    await kodeS.update('proxy', undefined, G);
    n = await api.network();
    assert.strictEqual(n.choice.origin, 'http.proxy');
    assert.strictEqual(n.env.HTTPS_PROXY, 'http://other.example.com:8080');

    await kodeS.update('proxy', 'http://alice:Sup3rSecretProxyPw@proxy.example.com:3128', G);
    n = await api.network();
    assert.strictEqual(n.env.HTTPS_PROXY, 'http://alice:Sup3rSecretProxyPw@proxy.example.com:3128');
    const log = api.log.lines.join('');
    assert.ok(log.includes('proxy http://…@proxy.example.com:3128 (from kodeS.proxy)'), 'the proxy is logged without its password');
    assert.ok(!log.includes('Sup3rSecretProxyPw'), 'the proxy password must not be logged');
  });

  it('the real Claude runtime connects through kodeS.proxy, and Check Setup explains a proxy that refuses it', async () => {
    const api = await getApi();
    const proxy = await fakeProxy();
    try {
      await vscode.workspace.getConfiguration('kodeS').update('proxy', proxy.url, G);
      const adapter = (api as unknown as { claudeAdapter: { checkSetup(m: string): Promise<{ kind: string; message: string }> } }).claudeAdapter;
      const r = await adapter.checkSetup('claude-haiku-5-5');
      assert.ok(proxy.seen.includes('CONNECT api.anthropic.com:443'), `the proxy saw: ${proxy.seen.join(', ') || 'nothing'}`);
      assert.strictEqual(r.kind, 'network', r.message);
      assert.match(r.message, /^Claude could not be reached: /);
      assert.ok(r.message.includes(`proxy ${proxy.url} (from kodeS.proxy)`), r.message);
      assert.ok(!r.message.includes('INTEGRATIONTESTKEY'));
    } finally {
      await proxy.close();
    }
  });
});

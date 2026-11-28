import { createHash } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureRuntime, extractFile, installedRuntime, platformKey, type RuntimeManifest } from '../../src/core/runtime';
// @ts-expect-error: a plain .mjs build helper, shared with esbuild.mjs.
import { manifestFromLock } from '../../scripts/runtime-manifest.mjs';
import { tempDir, write } from './helpers';

/** A tar entry: a ustar header (optionally preceded by a GNU long-name or pax entry) and padded data. */
function tarEntry(name: string, data: Buffer, opts: { type?: string; prefix?: string } = {}): Buffer {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write(opts.type ?? '0', 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  if (opts.prefix) h.write(opts.prefix, 345);
  h.fill(' ', 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([h, data, pad]);
}

function tgz(entries: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

/** A fake platform package like npm's: package.json, README and the binary under `package/`. */
function runtimePackage(binName: string, bin: Buffer): Buffer {
  return tgz([
    tarEntry('package/package.json', Buffer.from('{"name":"@anthropic-ai/claude-agent-sdk-test"}')),
    tarEntry('package/README.md', Buffer.alloc(700, 'r')),
    tarEntry(`package/${binName}`, bin),
  ]);
}

const sri = (b: Buffer) => `sha512-${createHash('sha512').update(b).digest('base64')}`;

let server: http.Server | undefined;
afterEach(() => server?.close());

/** Serves `body` at /pkg.tgz, behind a redirect at /redirect, and counts requests. */
async function serve(body: Buffer): Promise<{ base: string; hits: () => number }> {
  let hits = 0;
  server = http.createServer((req, res) => {
    hits++;
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/pkg.tgz' });
      return res.end();
    }
    if (req.url === '/pkg.tgz') {
      res.writeHead(200, { 'content-length': body.length });
      return res.end(body);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits: () => hits };
}

describe('Claude runtime: pinned, downloaded once, verified', () => {
  it('names platforms the way the SDK packages do', () => {
    expect(platformKey('win32', 'x64', false)).toBe('win32-x64');
    expect(platformKey('darwin', 'arm64', false)).toBe('darwin-arm64');
    expect(platformKey('linux', 'x64', false)).toBe('linux-x64');
    expect(platformKey('linux', 'arm64', true)).toBe('linux-arm64-musl');
    // musl only applies to Linux.
    expect(platformKey('darwin', 'arm64', true)).toBe('darwin-arm64');
  });

  it('pins every platform runtime from package-lock.json: https URL, version and sha512', () => {
    const manifest = manifestFromLock(JSON.parse(readFileSync(path.join(__dirname, '../../package-lock.json'), 'utf8'))) as RuntimeManifest;
    const sdkVersion = JSON.parse(readFileSync(path.join(__dirname, '../../package.json'), 'utf8')).dependencies['@anthropic-ai/claude-agent-sdk'];
    for (const key of ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64', 'linux-x64-musl', 'linux-arm64-musl']) {
      const p = manifest[key];
      expect(p, key).toBeDefined();
      expect(p.name).toBe(`@anthropic-ai/claude-agent-sdk-${key}`);
      expect(p.version).toBe(sdkVersion);
      expect(p.url).toMatch(/^https:\/\/registry\.npmjs\.org\//);
      expect(p.integrity).toMatch(/^sha512-/);
    }
  });

  it('downloads through a redirect, checks the hash, keeps only the binary, and reuses it', async () => {
    const bin = Buffer.concat([Buffer.from('#!runtime\n'), Buffer.alloc(300_000, 7)]);
    const body = runtimePackage('claude', bin);
    const { base, hits } = await serve(body);
    const storageDir = await tempDir();
    const manifest: RuntimeManifest = { 'linux-x64': { name: '@anthropic-ai/claude-agent-sdk-linux-x64', version: '9.9.9', url: `${base}/redirect`, integrity: sri(body) } };
    const progress: [number, number | undefined][] = [];
    const opts = { manifest, storageDir, key: 'linux-x64' };
    expect(await installedRuntime(opts)).toBeUndefined();

    // Two callers at once share one download.
    const [p1, p2] = await Promise.all([ensureRuntime({ ...opts, onProgress: (r, t) => progress.push([r, t]) }), ensureRuntime(opts)]);
    expect(p1).toBe(p2);
    expect(p1).toBe(path.join(storageDir, 'runtime', '9.9.9-linux-x64', 'claude'));
    expect(await fs.readFile(p1)).toEqual(bin);
    expect(hits()).toBe(2); // the redirect and the file
    expect(progress.at(-1)).toEqual([body.length, body.length]);
    // Nothing else is left behind: no archive, no partial file.
    expect((await fs.readdir(path.join(storageDir, 'runtime'))).sort()).toEqual(['9.9.9-linux-x64']);
    expect((await fs.readdir(path.dirname(p1))).sort()).toEqual(['claude', 'installed.json']);

    // Later calls use the stored runtime without the network.
    expect(await installedRuntime(opts)).toBe(p1);
    expect(await ensureRuntime(opts)).toBe(p1);
    expect(hits()).toBe(2);
  });

  it('discards a download whose hash differs from the pinned one', async () => {
    const body = runtimePackage('claude.exe', Buffer.from('tampered'));
    const { base } = await serve(body);
    const storageDir = await tempDir();
    const manifest: RuntimeManifest = { 'win32-x64': { name: 'x', version: '1.0.0', url: `${base}/pkg.tgz`, integrity: sri(Buffer.from('the real package')) } };
    await expect(ensureRuntime({ manifest, storageDir, key: 'win32-x64' })).rejects.toThrow(/does not match the hash/);
    const left = await fs.readdir(path.join(storageDir, 'runtime', '1.0.0-win32-x64'));
    expect(left).toEqual([]);
    expect((await fs.readdir(path.join(storageDir, 'runtime'))).filter((f) => f.startsWith('.download'))).toEqual([]);
  });

  it('a newer version replaces the old one on disk', async () => {
    const storageDir = await tempDir();
    await write(path.join(storageDir, 'runtime', '0.0.1-linux-x64', 'claude'), 'old');
    const body = runtimePackage('claude', Buffer.from('new'));
    const { base } = await serve(body);
    const manifest: RuntimeManifest = { 'linux-x64': { name: 'x', version: '0.0.2', url: `${base}/pkg.tgz`, integrity: sri(body) } };
    await ensureRuntime({ manifest, storageDir, key: 'linux-x64' });
    expect(await fs.readdir(path.join(storageDir, 'runtime'))).toEqual(['0.0.2-linux-x64']);
  });

  it('uses a runtime installed next to the extension (development builds) without downloading', async () => {
    const extensionDir = await tempDir();
    const local = path.join(extensionDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk-darwin-arm64', 'claude');
    await write(local, 'bin');
    const manifest: RuntimeManifest = { 'darwin-arm64': { name: 'x', version: '1', url: 'https://registry.invalid/x.tgz', integrity: 'sha512-x' } };
    expect(await ensureRuntime({ manifest, storageDir: await tempDir(), key: 'darwin-arm64', extensionDir })).toBe(local);
  });

  it('says what to do on a platform with no runtime, and refuses plain http from the internet', async () => {
    await expect(ensureRuntime({ manifest: {}, storageDir: await tempDir(), key: 'aix-ppc64' })).rejects.toThrow(/no Claude runtime for aix-ppc64.*kodeS\.claudeExecutable/);
    const manifest: RuntimeManifest = { 'linux-x64': { name: 'x', version: '1', url: 'http://registry.example.com/x.tgz', integrity: 'sha512-x' } };
    await expect(ensureRuntime({ manifest, storageDir: await tempDir(), key: 'linux-x64' })).rejects.toThrow(/Refusing to download the runtime over http:/);
  });

  it('extracts by base name through ustar prefixes, GNU long names and pax paths', async () => {
    const dir = await tempDir();
    const long = `package/${'deep/'.repeat(30)}claude`;
    const pax = Buffer.from(`${`xx path=package/pax/claude\n`.length} path=package/pax/claude\n`);
    const cases: [string, Buffer][] = [
      ['prefix', tgz([tarEntry('claude', Buffer.from('from-prefix'), { prefix: 'package/bin' })])],
      ['gnu', tgz([tarEntry('././@LongLink', Buffer.from(long + '\0'), { type: 'L' }), tarEntry(long.slice(0, 100), Buffer.from('from-gnu'))])],
      ['pax', tgz([tarEntry('PaxHeader', pax, { type: 'x' }), tarEntry('short-name', Buffer.from('from-pax'))])],
    ];
    for (const [name, archive] of cases) {
      const file = path.join(dir, `${name}.tgz`);
      await fs.writeFile(file, archive);
      await extractFile(file, 'claude', path.join(dir, `${name}.out`));
      expect(await fs.readFile(path.join(dir, `${name}.out`), 'utf8')).toBe(`from-${name}`);
    }
    const none = path.join(dir, 'none.tgz');
    await fs.writeFile(none, tgz([tarEntry('package/README.md', Buffer.from('x'))]));
    await expect(extractFile(none, 'claude', path.join(dir, 'none.out'))).rejects.toThrow(/has no claude/);
  });
});

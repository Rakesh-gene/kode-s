import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs, type WriteStream } from 'node:fs';
import { once } from 'node:events';
// In the extension host these are VS Code's proxy-aware modules (http.proxy, the system proxy
// and PAC scripts, proxy sign-in, the system certificate store), so the download works behind
// the proxies VS Code itself works behind. The Claude runtime process gets none of that; see network.ts.
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

/**
 * The Claude runtime is not shipped in the VSIX (it is over 300 MB per platform). Kode-S downloads
 * Anthropic's unmodified platform package from npm the first time it is needed, checks it against
 * the hash pinned at build time (from package-lock.json), and keeps only the binary in its global
 * storage, so one VSIX serves every platform.
 */

/** One platform's runtime package, as pinned in package-lock.json. */
export interface RuntimePackage {
  name: string;
  version: string;
  url: string;
  /** npm's Subresource Integrity string, for example `sha512-…`. */
  integrity: string;
}

/** Platform key (`win32-x64`, `linux-x64-musl`, …) → its runtime package. */
export type RuntimeManifest = Record<string, RuntimePackage>;

export function isMusl(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
    return !report?.header?.glibcVersionRuntime;
  } catch {
    return false;
  }
}

/** The SDK's name for a platform: `${platform}-${arch}`, with `-musl` on musl Linux (Alpine). */
export function platformKey(platform: string = process.platform, arch: string = process.arch, musl: boolean = isMusl()): string {
  return `${platform}-${arch}${platform === 'linux' && musl ? '-musl' : ''}`;
}

export function binaryName(key: string): string {
  return key.startsWith('win32') ? 'claude.exe' : 'claude';
}

export interface EnsureRuntimeOptions {
  manifest: RuntimeManifest;
  /** Where downloaded runtimes are kept: the extension's global storage, shared by all windows. */
  storageDir: string;
  key?: string;
  /** The extension's folder. A development build keeps the platform package in its node_modules. */
  extensionDir?: string;
  /**
   * An npm registry mirror (Artifactory, Nexus, Verdaccio…) to download from instead of
   * registry.npmjs.org. The package is still checked against the pinned hash, so a mirror can
   * be plain http.
   */
  registry?: string;
  onProgress?: (received: number, total: number | undefined) => void;
  signal?: AbortSignal;
}

/** The package's address on a mirror: the same `/@scope/name/-/name-version.tgz` path under its URL. */
export function runtimeUrl(pkg: RuntimePackage, registry?: string): string {
  const base = registry?.trim().replace(/\/+$/, '');
  if (!base) return pkg.url;
  return `${base}${new URL(pkg.url).pathname}`;
}

/** The package this platform needs, so the user can fetch it with their own npm setup. */
export function runtimePackageFor(manifest: RuntimeManifest, key: string = platformKey()): RuntimePackage | undefined {
  return manifest[key];
}

interface Located {
  pkg: RuntimePackage;
  dir: string;
  bin: string;
  marker: string;
}

function locate(o: EnsureRuntimeOptions): Located {
  const key = o.key ?? platformKey();
  const pkg = o.manifest[key];
  if (!pkg) throw new Error(`Kode-S has no Claude runtime for ${key}. Set kodeS.claudeExecutable to an installed claude.`);
  const dir = path.join(o.storageDir, 'runtime', `${pkg.version}-${key}`);
  return { pkg, dir, bin: path.join(dir, binaryName(key)), marker: path.join(dir, 'installed.json') };
}

const exists = (p: string) =>
  fs.access(p).then(
    () => true,
    () => false,
  );

/** The runtime when it is already on disk (next to the extension, or downloaded before); never downloads. */
export async function installedRuntime(o: EnsureRuntimeOptions): Promise<string | undefined> {
  const key = o.key ?? platformKey();
  if (o.extensionDir) {
    const local = path.join(o.extensionDir, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${key}`, binaryName(key));
    if (await exists(local)) return local;
  }
  const l = locate(o);
  try {
    const m = JSON.parse(await fs.readFile(l.marker, 'utf8')) as { integrity?: string };
    if (m.integrity === l.pkg.integrity && (await exists(l.bin))) return l.bin;
  } catch {
    // Not downloaded yet.
  }
  return undefined;
}

const inflight = new Map<string, Promise<string>>();

/** The runtime's path, downloading and verifying it first if it is not on disk yet. */
export async function ensureRuntime(o: EnsureRuntimeOptions): Promise<string> {
  const l = locate(o);
  // Registered before anything is awaited, so the first caller's download (and its progress
  // callback) is the one every concurrent caller shares.
  let p = inflight.get(l.dir);
  if (!p) {
    p = (async () => (await installedRuntime(o)) ?? download(o, l))().finally(() => inflight.delete(l.dir));
    inflight.set(l.dir, p);
  }
  return p;
}

async function download(o: EnsureRuntimeOptions, l: Located): Promise<string> {
  const root = path.dirname(l.dir);
  await fs.mkdir(l.dir, { recursive: true });
  const tgz = path.join(root, `.download-${randomUUID()}.tgz`);
  try {
    const res = await get(runtimeUrl(l.pkg, o.registry), o.signal, 0, !!o.registry?.trim());
    const total = Number(res.headers['content-length']) || undefined;
    const hash = createHash('sha512');
    let received = 0;
    const tap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        received += chunk.length;
        o.onProgress?.(received, total);
        cb(null, chunk);
      },
    });
    await pipeline(res, tap, createWriteStream(tgz), { signal: o.signal });
    if (!matchesPin(l.pkg, hash.digest('base64'))) {
      throw new Error(`The downloaded runtime ${l.pkg.name}@${l.pkg.version} does not match the hash Kode-S was built with, so it was discarded.`);
    }
    return await install(l, tgz);
  } finally {
    await fs.rm(tgz, { force: true });
  }
}

function matchesPin(pkg: RuntimePackage, sha512Base64: string): boolean {
  const expected = pkg.integrity.split(/\s+/).find((s) => s.startsWith('sha512-'));
  return !!expected && `sha512-${sha512Base64}` === expected;
}

/**
 * Installs the runtime from a package file the user fetched themselves (for example with
 * `npm pack`, through their company's registry). The file must be exactly the pinned package.
 */
export async function installRuntimeFromFile(o: EnsureRuntimeOptions, file: string): Promise<string> {
  const l = locate(o);
  const hash = createHash('sha512');
  await pipeline(createReadStream(file), hash);
  if (!matchesPin(l.pkg, hash.digest('base64'))) {
    throw new Error(`${path.basename(file)} is not ${l.pkg.name}@${l.pkg.version}, the runtime this version of Kode-S needs, so it was not installed.`);
  }
  await fs.mkdir(l.dir, { recursive: true });
  return install(l, file);
}

/** Extracts the binary from a verified package into place and records it. */
async function install(l: Located, tgz: string): Promise<string> {
  const root = path.dirname(l.dir);
  await fs.mkdir(l.dir, { recursive: true });
  const part = `${l.bin}.${randomUUID()}.part`;
  try {
    await extractFile(tgz, path.basename(l.bin), part);
    if (process.platform !== 'win32') await fs.chmod(part, 0o755);
    try {
      await fs.rename(part, l.bin);
    } catch (err) {
      // Another window finished first (and Windows can't replace a running binary).
      if (!(await exists(l.bin))) throw err;
    }
  } finally {
    await fs.rm(part, { force: true });
  }
  await fs.writeFile(l.marker, JSON.stringify({ name: l.pkg.name, version: l.pkg.version, integrity: l.pkg.integrity, installedAt: new Date().toISOString() }));
  await removeOtherVersions(root, l.dir);
  return l.bin;
}

async function removeOtherVersions(root: string, keep: string): Promise<void> {
  for (const e of await fs.readdir(root, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(root, e.name);
    // A runtime still running in another window can't be deleted on Windows; try again next time.
    if (e.isDirectory() && p !== keep) await fs.rm(p, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * GET with redirects. Only https, except for a local test server or a mirror the user set
 * (whatever arrives is checked against the pinned hash).
 */
function get(url: string, signal?: AbortSignal, redirects = 0, allowHttp = false): Promise<http.IncomingMessage> {
  const u = new URL(url);
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (local || allowHttp))) return Promise.reject(new Error(`Refusing to download the runtime over ${u.protocol}`));
  return new Promise((resolve, reject) => {
    const req = (u.protocol === 'https:' ? https : http).get(u, { signal }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (redirects >= 5) return reject(new Error('Too many redirects while downloading the runtime.'));
        return resolve(get(new URL(res.headers.location, u).toString(), signal, redirects + 1, allowHttp));
      }
      if (status !== 200) {
        res.resume();
        const why = status === 407 ? ' (the proxy asks for a sign-in)' : status === 401 || status === 403 ? ' (the registry refused it)' : status === 404 ? ' (the registry does not have this package)' : '';
        return reject(new Error(`Downloading the runtime failed: HTTP ${status}${why}.`));
      }
      resolve(res);
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------- tar

function cstring(b: Buffer, start: number, len: number): string {
  const s = b.subarray(start, start + len);
  const end = s.indexOf(0);
  return s.subarray(0, end < 0 ? len : end).toString('utf8');
}

function octal(b: Buffer): number {
  // Base-256 (GNU) for very large entries.
  if (b[0] & 0x80) return b.subarray(1).reduce((n, x) => n * 256 + x, b[0] & 0x7f);
  return parseInt(cstring(b, 0, b.length).trim() || '0', 8);
}

/**
 * Streams a .tgz and writes the first regular file whose base name is `wanted` to `dest`.
 * Handles ustar prefixes, GNU long names and pax `path` records.
 */
export async function extractFile(tgz: string, wanted: string, dest: string): Promise<void> {
  type Mode = 'header' | 'data' | 'skip' | 'meta' | 'pad' | 'end';
  let mode: Mode = 'header';
  let header = Buffer.alloc(0);
  let remaining = 0;
  let pad = 0;
  let meta: Buffer[] = [];
  let metaType = '';
  let nextName: string | undefined;
  let out: WriteStream | undefined;
  let found = false;

  const endEntry = async () => {
    if (mode === 'data' && out) {
      const o = out;
      out = undefined;
      await new Promise<void>((resolve, reject) => {
        o.once('error', reject);
        o.end(() => resolve());
      });
    }
    if (mode === 'meta') {
      const text = Buffer.concat(meta).toString('utf8');
      nextName = metaType === 'L' ? text.replace(/\0[\s\S]*$/, '') : (/(?:^|\n)\d+ path=([^\n]*)\n/.exec(text)?.[1] ?? nextName);
    }
    mode = pad ? 'pad' : 'header';
  };

  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      (async () => {
        let off = 0;
        while (off < chunk.length && mode !== 'end') {
          if (mode === 'header') {
            const take = Math.min(512 - header.length, chunk.length - off);
            header = Buffer.concat([header, chunk.subarray(off, off + take)]);
            off += take;
            if (header.length < 512) break;
            const h = header;
            header = Buffer.alloc(0);
            if (h.every((x) => x === 0)) {
              mode = 'end';
              break;
            }
            const type = h[156] ? String.fromCharCode(h[156]) : '0';
            const prefix = h.toString('ascii', 257, 262) === 'ustar' ? cstring(h, 345, 155) : '';
            const name = nextName ?? (prefix ? `${prefix}/${cstring(h, 0, 100)}` : cstring(h, 0, 100));
            remaining = octal(h.subarray(124, 136));
            pad = (512 - (remaining % 512)) % 512;
            if (type === 'L' || type === 'x') {
              mode = 'meta';
              metaType = type;
              meta = [];
            } else {
              nextName = undefined;
              if ((type === '0' || type === '7') && !found && path.posix.basename(name) === wanted) {
                found = true;
                out = createWriteStream(dest);
                mode = 'data';
              } else mode = 'skip';
            }
            if (remaining === 0) await endEntry();
          } else if (mode === 'pad') {
            const take = Math.min(pad, chunk.length - off);
            off += take;
            pad -= take;
            if (pad === 0) mode = 'header';
          } else {
            const take = Math.min(remaining, chunk.length - off);
            const part = chunk.subarray(off, off + take);
            off += take;
            remaining -= take;
            if (mode === 'data' && out && !out.write(part)) await once(out, 'drain');
            else if (mode === 'meta') meta.push(Buffer.from(part));
            if (remaining === 0) await endEntry();
          }
        }
      })().then(() => cb(), (err: Error) => cb(err));
    },
  });
  try {
    await pipeline(createReadStream(tgz), createGunzip(), sink);
  } finally {
    out?.destroy();
  }
  if (!found) throw new Error(`The runtime package has no ${wanted}.`);
}

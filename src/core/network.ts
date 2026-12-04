import { execFile } from 'node:child_process';
import * as path from 'node:path';

/**
 * How the Claude runtime reaches the API from behind a corporate proxy.
 *
 * The runtime is a separate process. VS Code's proxy support (the `http.proxy` setting, the
 * system proxy, PAC scripts, proxy sign-in, the system certificate store) only applies inside
 * the extension host, and the runtime itself reads nothing but the HTTPS_PROXY family of
 * environment variables. So Kode-S picks a proxy and hands it over in those variables.
 */

export type ProxyOrigin = 'kodeS.proxy' | 'http.proxy' | 'environment' | 'system';

/** The system's proxy settings (Windows Internet Options, macOS network settings). */
export interface SystemProxy {
  url?: string;
  noProxy?: string;
  /** A proxy auto-config script. The runtime can't run one, so it is only reported. */
  pacUrl?: string;
}

export interface ProxyChoice {
  /** The proxy the runtime goes through; undefined for a direct connection. */
  url?: string;
  origin?: ProxyOrigin;
  noProxy?: string;
  /** The system's auto-config script, when there is one and no proxy was found elsewhere. */
  pacUrl?: string;
}

export interface NetworkSetup {
  /** Variables added to the runtime's environment. */
  env: Record<string, string>;
  choice: ProxyChoice;
}

const PROXY_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'];

/** `proxy:8080` → `http://proxy:8080`. Only http and https proxies; anything else is ignored. */
export function normalizeProxyUrl(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `http://${v}`;
  try {
    const u = new URL(withScheme);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return undefined;
    return withScheme;
  } catch {
    return undefined;
  }
}

/** Reads a variable the way Windows does: names are not case-sensitive. */
function envGet(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key ? env[key] || undefined : undefined;
}

/** The proxy in the environment (HTTPS_PROXY, then HTTP_PROXY, then ALL_PROXY, any case). */
export function envProxy(env: NodeJS.ProcessEnv): string | undefined {
  for (const k of PROXY_KEYS) {
    const v = normalizeProxyUrl(envGet(env, k));
    if (v) return v;
  }
  return undefined;
}

/**
 * The proxy for the runtime: `kodeS.proxy`, then VS Code's `http.proxy`, then the environment,
 * then the system's fixed proxy. A PAC script can't be used, so it is only reported.
 */
export function chooseProxy(o: { kodeSProxy?: string; httpProxy?: string; httpNoProxy?: string[]; env: NodeJS.ProcessEnv; system?: SystemProxy }): ProxyChoice {
  const noProxy = o.httpNoProxy?.map((h) => h.trim()).filter(Boolean).join(',') || undefined;
  const own = normalizeProxyUrl(o.kodeSProxy);
  if (own) return { url: own, origin: 'kodeS.proxy', noProxy };
  const vscodeProxy = normalizeProxyUrl(o.httpProxy);
  if (vscodeProxy) return { url: vscodeProxy, origin: 'http.proxy', noProxy };
  const fromEnv = envProxy(o.env);
  if (fromEnv) return { url: fromEnv, origin: 'environment', noProxy: envGet(o.env, 'NO_PROXY') };
  if (o.system?.url) return { url: o.system.url, origin: 'system', noProxy: o.system.noProxy };
  return o.system?.pacUrl ? { pacUrl: o.system.pacUrl } : {};
}

/** The variables that give the runtime the chosen proxy. An inherited proxy is passed on as it is. */
export function proxyEnv(choice: ProxyChoice): Record<string, string> {
  if (!choice.url || choice.origin === 'environment') return {};
  return { HTTPS_PROXY: choice.url, HTTP_PROXY: choice.url, ...(choice.noProxy ? { NO_PROXY: choice.noProxy } : {}) };
}

/** A proxy URL without its user name and password, for logs and messages. */
export function displayProxy(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.username || u.password ? '…@' : ''}${u.host}`;
  } catch {
    return '(invalid proxy URL)';
  }
}

/** The password in a proxy URL, so it can be redacted from logs. */
export function proxyPassword(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const p = new URL(url).password;
    return p ? decodeURIComponent(p) : undefined;
  } catch {
    return undefined;
  }
}

export function describeChoice(c: ProxyChoice): string {
  if (c.url) return `proxy ${displayProxy(c.url)} (from ${c.origin === 'system' ? 'the system settings' : c.origin === 'environment' ? 'the environment' : c.origin})`;
  if (c.pacUrl) return `no proxy (the system uses the auto-config script ${c.pacUrl}, which the Claude runtime can't use)`;
  return 'no proxy (direct connection)';
}

// ---------------------------------------------------------------- system settings

/** `*.corp.com;10.*;<local>` → `.corp.com`: the entries NO_PROXY can express. */
function bypassList(entries: string[]): string | undefined {
  const out: string[] = [];
  for (const raw of entries) {
    const e = raw.trim();
    if (!e || e === '<local>') continue;
    const host = e.startsWith('*.') ? e.slice(1) : e;
    if (host.includes('*')) continue;
    if (!out.includes(host)) out.push(host);
  }
  return out.length ? out.join(',') : undefined;
}

/** `proxy:8080`, or `http=a:80;https=b:443;socks=c:1080`: the proxy for https traffic. */
function windowsServer(value: string): string | undefined {
  if (!value.includes('=')) return normalizeProxyUrl(value.split(';')[0]);
  const parts = new Map<string, string>();
  for (const p of value.split(';')) {
    const i = p.indexOf('=');
    if (i > 0) parts.set(p.slice(0, i).trim().toLowerCase(), p.slice(i + 1).trim());
  }
  return normalizeProxyUrl(parts.get('https') ?? parts.get('http'));
}

/** Parses `reg query "HKCU\…\Internet Settings"`. */
export function parseWindowsProxy(regOutput: string): SystemProxy {
  const v = new Map<string, string>();
  for (const line of regOutput.split(/\r?\n/)) {
    const m = /^\s+(\S+)\s+REG_\w+\s+(.*?)\s*$/.exec(line);
    if (m) v.set(m[1].toLowerCase(), m[2]);
  }
  const enabled = /^0x0*1$/i.test(v.get('proxyenable') ?? '');
  const out: SystemProxy = {};
  if (enabled && v.get('proxyserver')) {
    out.url = windowsServer(v.get('proxyserver')!);
    if (out.url) out.noProxy = bypassList((v.get('proxyoverride') ?? '').split(';'));
  }
  if (v.get('autoconfigurl')) out.pacUrl = v.get('autoconfigurl');
  return out;
}

/** Parses `scutil --proxy`. */
export function parseMacProxy(scutilOutput: string): SystemProxy {
  const v = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;
  for (const line of scutilOutput.split(/\r?\n/)) {
    if (/^\s*ExceptionsList\s*:\s*<array>/.test(line)) {
      inExceptions = true;
      continue;
    }
    if (inExceptions) {
      if (/^\s*}/.test(line)) inExceptions = false;
      else {
        const m = /^\s*\d+\s*:\s*(.+?)\s*$/.exec(line);
        if (m) exceptions.push(m[1]);
      }
      continue;
    }
    const m = /^\s*(\w+)\s*:\s*(.+?)\s*$/.exec(line);
    if (m) v.set(m[1], m[2]);
  }
  const out: SystemProxy = {};
  for (const kind of ['HTTPS', 'HTTP']) {
    if (v.get(`${kind}Enable`) === '1' && v.get(`${kind}Proxy`)) {
      out.url = normalizeProxyUrl(`${v.get(`${kind}Proxy`)}${v.get(`${kind}Port`) ? `:${v.get(`${kind}Port`)}` : ''}`);
      if (out.url) break;
    }
  }
  if (out.url) out.noProxy = bypassList(exceptions);
  if (v.get('ProxyAutoConfigEnable') === '1' && v.get('ProxyAutoConfigURLString')) out.pacUrl = v.get('ProxyAutoConfigURLString');
  return out;
}

function run(file: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 5000, windowsHide: true }, (err, stdout) => resolve(err ? undefined : stdout));
  });
}

/** The system's proxy settings, or undefined where Kode-S does not read them (Linux uses the environment). */
export async function readSystemProxy(platform: NodeJS.Platform = process.platform): Promise<SystemProxy | undefined> {
  if (platform === 'win32') {
    const reg = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
    const out = await run(reg, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']);
    return out === undefined ? undefined : parseWindowsProxy(out);
  }
  if (platform === 'darwin') {
    const out = await run('/usr/sbin/scutil', ['--proxy']);
    return out === undefined ? undefined : parseMacProxy(out);
  }
  return undefined;
}

// ---------------------------------------------------------------- diagnosis

export type NetworkProblem = 'proxy-auth' | 'proxy-refused' | 'certificate' | 'connection';

/**
 * Recognises the runtime's network failures in an error or result text. The runtime words them
 * as "Unable to connect to API (CODE)", "Connection refused — … (ECONNREFUSED)", "Couldn't
 * connect through your proxy (ERR_PROXY_TUNNEL) — …", "Unable to connect to API: SSL …".
 */
export function networkProblem(text: string | undefined): NetworkProblem | undefined {
  if (!text) return undefined;
  if (/\b407\b|Proxy Authentication Required/i.test(text)) return 'proxy-auth';
  if (/ERR_PROXY_TUNNEL|through your proxy|proxy refused/i.test(text)) return 'proxy-refused';
  if (/certificate|\bSSL\b|\bTLS\b|self.signed|UNABLE_TO_VERIFY|CERT_|local issuer/i.test(text)) return 'certificate';
  if (
    /Unable to connect to API|Connection error|Connection refused|Connection dropped|Can't reach the API server|No internet route|ECONNREFUSED|ConnectionRefused|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNABORTED|EPIPE|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EHOSTDOWN|ERR_SOCKET_CLOSED|UND_ERR_SOCKET|FailedToOpenSocket|ERR_PROXY_INVALID_CONFIG|socket hang up|getaddrinfo|tunneling socket|Request timed out/i.test(
      text,
    )
  )
    return 'connection';
  return undefined;
}

/** What to do about a network problem, given the proxy the runtime used. */
export function networkAdvice(problem: NetworkProblem, choice: ProxyChoice): string {
  const via = choice.url ? `The Claude runtime used ${describeChoice(choice)}.` : '';
  switch (problem) {
    case 'proxy-auth':
      return `${via} The proxy asks for a user name and password: put them in the kodeS.proxy setting as http://user:password@host:port (Kode-S keeps them out of its log). Proxies that only accept Windows sign-in (NTLM or Kerberos) are not supported by the Claude runtime; ask IT for a proxy that takes a password, or for an exception for api.anthropic.com.`.trim();
    case 'proxy-refused':
      return `${via} The proxy refused the connection to api.anthropic.com: it may need a user name and password (http://user:password@host:port in kodeS.proxy), or it does not allow api.anthropic.com, which your IT department can change.`.trim();
    case 'certificate':
      return `${via} Your network appears to inspect HTTPS traffic. The Claude runtime trusts the system's certificate store, so your company's root certificate must be installed there; or set the NODE_EXTRA_CA_CERTS environment variable to a PEM file containing it and restart VS Code.`.trim();
    case 'connection':
      if (choice.url) return `${via} Check that this proxy is right and allows api.anthropic.com, or set kodeS.proxy to the proxy to use.`;
      if (choice.pacUrl) return `This computer picks its proxy with an auto-config script (${choice.pacUrl}), which the Claude runtime can't use. Set kodeS.proxy to the proxy it names for internet sites (for example http://proxy.example.com:8080; your IT department can tell you), then run Check Setup again.`;
      return 'No proxy is set for the Claude runtime, so it connected directly to api.anthropic.com. Behind a corporate proxy, set kodeS.proxy (for example http://proxy.example.com:8080), or ask IT to allow api.anthropic.com.';
  }
}

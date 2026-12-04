import { describe, expect, it } from 'vitest';
import { chooseProxy, describeChoice, displayProxy, networkAdvice, networkProblem, normalizeProxyUrl, parseMacProxy, parseWindowsProxy, proxyEnv, proxyPassword } from '../../src/core/network';

const WIN_STATIC = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    CertificateRevocation    REG_DWORD    0x1
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    proxy.corp.example:8080
    ProxyOverride    REG_SZ    *.corp.example;10.*;intranet;<local>
`;

const WIN_PER_PROTOCOL_AND_PAC = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=web.corp.example:80;https=secure.corp.example:8443;socks=socks.corp.example:1080
    AutoConfigURL    REG_SZ    http://wpad.corp.example/proxy.pac
`;

const WIN_PAC_ONLY = `
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    stale.example:3128
    AutoConfigURL    REG_SZ    http://wpad.corp.example/proxy.pac
`;

const MAC = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : *.corp.example
  }
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 80
  HTTPProxy : web.corp.example
  HTTPSEnable : 1
  HTTPSPort : 8443
  HTTPSProxy : secure.corp.example
  ProxyAutoConfigEnable : 0
}`;

describe('the proxy for the Claude runtime', () => {
  it('reads a proxy address with or without a scheme, and only http(s) proxies', () => {
    expect(normalizeProxyUrl('proxy.example.com:3128')).toBe('http://proxy.example.com:3128');
    expect(normalizeProxyUrl(' https://proxy.example.com ')).toBe('https://proxy.example.com');
    expect(normalizeProxyUrl('http://u:p%40ss@proxy:3128')).toBe('http://u:p%40ss@proxy:3128');
    expect(normalizeProxyUrl('socks5://proxy:1080')).toBeUndefined();
    expect(normalizeProxyUrl('')).toBeUndefined();
    expect(normalizeProxyUrl(undefined)).toBeUndefined();
  });

  it('prefers kodeS.proxy, then http.proxy, then the environment, then the system proxy', () => {
    const env = { https_proxy: 'http://env.example:3128', NO_PROXY: 'internal.example' };
    const system = { url: 'http://system.example:8080', noProxy: '.corp.example' };
    expect(chooseProxy({ kodeSProxy: 'own.example:1', httpProxy: 'http://vscode.example:2', httpNoProxy: ['a.example', ' b.example '], env, system })).toEqual({ url: 'http://own.example:1', origin: 'kodeS.proxy', noProxy: 'a.example,b.example,internal.example' });
    expect(chooseProxy({ httpProxy: 'http://vscode.example:2', env, system })).toEqual({ url: 'http://vscode.example:2', origin: 'http.proxy', noProxy: 'internal.example' });
    expect(chooseProxy({ env, system })).toEqual({ url: 'http://env.example:3128', origin: 'environment', noProxy: 'internal.example' });
    expect(chooseProxy({ env: {}, system })).toEqual({ url: 'http://system.example:8080', origin: 'system', noProxy: '.corp.example' });
    expect(chooseProxy({ env: {}, system: { pacUrl: 'http://wpad/proxy.pac' } })).toEqual({ pacUrl: 'http://wpad/proxy.pac' });
    expect(chooseProxy({ env: {} })).toEqual({});
  });

  it('keeps hosts the environment already excludes when Kode-S picks the proxy', () => {
    const env = { NO_PROXY: 'llm-gateway.corp.example,localhost' };
    expect(chooseProxy({ kodeSProxy: 'p:1', httpNoProxy: ['a.example'], env }).noProxy).toBe('a.example,llm-gateway.corp.example,localhost');
    expect(chooseProxy({ httpProxy: 'http://p:1', env }).noProxy).toBe('llm-gateway.corp.example,localhost');
    expect(chooseProxy({ env, system: { url: 'http://system:8080', noProxy: '.corp.example' } }).noProxy).toBe('.corp.example,llm-gateway.corp.example,localhost');
  });

  it("uses a gateway's own proxy; set up for the Claude Code extension, it adds nothing that extension would not", () => {
    const gatewayEnv = { ANTHROPIC_BASE_URL: 'https://gw.corp.example', HTTPS_PROXY: 'http://zscaler.corp.example:9000', NO_PROXY: 'localhost' };
    expect(chooseProxy({ httpProxy: 'http://vscode:1', env: { HTTPS_PROXY: 'http://env:2' }, gatewayEnv })).toEqual({ url: 'http://zscaler.corp.example:9000', origin: 'gateway', noProxy: 'localhost' });
    expect(proxyEnv({ url: 'http://zscaler.corp.example:9000', origin: 'gateway' })).toEqual({});
    // kodeS.proxy still wins, as the user's explicit choice.
    expect(chooseProxy({ kodeSProxy: 'own:3', env: {}, gatewayEnv }).origin).toBe('kodeS.proxy');
    const noProxyVars = { ANTHROPIC_BASE_URL: 'https://gw.corp.example' };
    const system = { url: 'http://system:8080' };
    expect(chooseProxy({ httpProxy: 'http://vscode:1', env: {}, system, gatewayEnv: noProxyVars, sameAsClaudeCode: true })).toEqual({});
    expect(chooseProxy({ httpProxy: 'http://vscode:1', env: { HTTPS_PROXY: 'http://env:2' }, system, gatewayEnv: noProxyVars, sameAsClaudeCode: true }).origin).toBe('environment');
    expect(chooseProxy({ env: {}, system, gatewayEnv: noProxyVars }).origin).toBe('system');
  });

  it('hands the runtime the chosen proxy, but passes an inherited one on untouched', () => {
    expect(proxyEnv({ url: 'http://p:1', origin: 'kodeS.proxy', noProxy: 'a.example' })).toEqual({ HTTPS_PROXY: 'http://p:1', HTTP_PROXY: 'http://p:1', NO_PROXY: 'a.example' });
    expect(proxyEnv({ url: 'http://p:1', origin: 'system' })).toEqual({ HTTPS_PROXY: 'http://p:1', HTTP_PROXY: 'http://p:1' });
    expect(proxyEnv({ url: 'http://p:1', origin: 'environment' })).toEqual({});
    expect(proxyEnv({ pacUrl: 'http://wpad/proxy.pac' })).toEqual({});
  });

  it('shows a proxy without its user name and password', () => {
    expect(displayProxy('http://alice:secret@proxy.example:3128')).toBe('http://…@proxy.example:3128');
    expect(displayProxy('http://proxy.example:3128')).toBe('http://proxy.example:3128');
    expect(proxyPassword('http://alice:p%40ss@proxy.example:3128')).toBe('p@ss');
    expect(proxyPassword('http://proxy.example:3128')).toBeUndefined();
    expect(describeChoice({ url: 'http://alice:secret@proxy.example:3128', origin: 'kodeS.proxy' })).toBe('proxy http://…@proxy.example:3128 (from kodeS.proxy)');
    expect(describeChoice({})).toBe('no proxy (direct connection)');
  });
});

describe('system proxy settings', () => {
  it('reads the fixed proxy and its exceptions from Windows Internet Options', () => {
    expect(parseWindowsProxy(WIN_STATIC)).toEqual({ url: 'http://proxy.corp.example:8080', noProxy: '.corp.example,intranet' });
  });

  it('takes the https proxy of a per-protocol list, and reports an auto-config script', () => {
    expect(parseWindowsProxy(WIN_PER_PROTOCOL_AND_PAC)).toEqual({ url: 'http://secure.corp.example:8443', noProxy: undefined, pacUrl: 'http://wpad.corp.example/proxy.pac' });
  });

  it('ignores a proxy that is switched off, and keeps the auto-config script for the advice', () => {
    expect(parseWindowsProxy(WIN_PAC_ONLY)).toEqual({ pacUrl: 'http://wpad.corp.example/proxy.pac' });
    expect(parseWindowsProxy('')).toEqual({});
  });

  it('reads the macOS https proxy and its exceptions', () => {
    expect(parseMacProxy(MAC)).toEqual({ url: 'http://secure.corp.example:8443', noProxy: '.local,169.254/16,.corp.example' });
    expect(parseMacProxy('<dictionary> {\n  ProxyAutoConfigEnable : 1\n  ProxyAutoConfigURLString : http://wpad/proxy.pac\n}')).toEqual({ pacUrl: 'http://wpad/proxy.pac' });
  });
});

describe('network failures', () => {
  it("recognises the runtime's connection, certificate and proxy sign-in failures", () => {
    expect(networkProblem('Unable to connect to API (ECONNREFUSED)')).toBe('connection');
    expect(networkProblem('API Error: Connection error.')).toBe('connection');
    expect(networkProblem('getaddrinfo ENOTFOUND api.anthropic.com')).toBe('connection');
    expect(networkProblem('Unable to connect to API: SSL certificate verification failed (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)')).toBe('certificate');
    expect(networkProblem('self signed certificate in certificate chain')).toBe('certificate');
    expect(networkProblem('407 Proxy Authentication Required')).toBe('proxy-auth');
    // The runtime's own wording, one per error code it names (seen in claude 0.3.322).
    expect(networkProblem("API Error: Couldn't connect through your proxy (ERR_PROXY_TUNNEL) — the proxy refused the tunnel: check its credentials and that it allows this host")).toBe('proxy-refused');
    expect(networkProblem('Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)')).toBe('connection');
    expect(networkProblem("Can't reach the API server — check your internet or DNS (ENOTFOUND)")).toBe('connection');
    expect(networkProblem('No internet route — check your connection or VPN (EHOSTUNREACH)')).toBe('connection');
    expect(networkProblem('Connection dropped (ECONNRESET)')).toBe('connection');
    expect(networkProblem('Unable to connect to API: Self-signed certificate detected')).toBe('certificate');
    expect(networkProblem('The API key was rejected.')).toBeUndefined();
    expect(networkProblem('model_not_found')).toBeUndefined();
  });

  it('says what to change for each case', () => {
    expect(networkAdvice('connection', {})).toMatch(/No proxy is set .* set kodeS\.proxy/);
    expect(networkAdvice('connection', { pacUrl: 'http://wpad/proxy.pac' })).toMatch(/auto-config script \(http:\/\/wpad\/proxy\.pac\), which the Claude runtime can't use\. Set kodeS\.proxy/);
    expect(networkAdvice('connection', { url: 'http://p.example:8080', origin: 'system' })).toMatch(/used proxy http:\/\/p\.example:8080 \(from the system settings\)\. Check that this proxy .* allows api\.anthropic\.com/);
    expect(networkAdvice('certificate', {})).toMatch(/system's certificate store.*NODE_EXTRA_CA_CERTS/);
    expect(networkAdvice('proxy-auth', { url: 'http://p.example:8080', origin: 'http.proxy' })).toMatch(/http:\/\/user:password@host:port.*NTLM or Kerberos/);
    const gw = { host: 'llm-gateway.corp.example', gatewayFrom: "the Claude Code extension's settings (claudeCode.environmentVariables)" };
    const refused = networkAdvice('proxy-refused', { url: 'http://zscaler:9000', origin: 'environment' }, gw);
    expect(refused).toMatch(/refused the connection to the gateway llm-gateway\.corp\.example\. If the gateway is inside your company network, add llm-gateway\.corp\.example to NO_PROXY in the Claude Code extension's settings/);
    expect(refused).not.toMatch(/api\.anthropic\.com|IT department/);
    expect(networkAdvice('connection', {}, gw)).toMatch(/connected directly to the gateway llm-gateway\.corp\.example, without a proxy\. Check the gateway address \(ANTHROPIC_BASE_URL\)/);
    expect(networkAdvice('proxy-refused', { url: 'http://p.example:8080', origin: 'kodeS.proxy' })).toBe(
      'The Claude runtime used proxy http://p.example:8080 (from kodeS.proxy). The proxy refused the connection to api.anthropic.com: it may need a user name and password (http://user:password@host:port in kodeS.proxy), or it does not allow api.anthropic.com, which your IT department can change.',
    );
  });
});

import { describe, expect, it } from 'vitest';
import { childEnv, credentialEnv, gatewayCredentialEnv, keyInputMessage, keySourceAllowed, looksLikeAnthropicKey, mapModel, normalizeKey, parseEnvironmentVariables } from '../../src/core/credentials';

const KEY = 'sk-ant-api03-' + 'Ab9_-'.repeat(18) + 'AA';

describe('API key input', () => {
  it('accepts an Anthropic API key, also with spaces or line breaks picked up when pasting', () => {
    expect(keyInputMessage(KEY)).toBeUndefined();
    const pasted = `  ${KEY.slice(0, 40)}\n${KEY.slice(40)}  `;
    expect(keyInputMessage(pasted)).toBeUndefined();
    expect(normalizeKey(pasted)).toBe(KEY);
    expect(looksLikeAnthropicKey(pasted)).toBe(true);
  });

  it('only warns about a format it does not recognise, so Enter still uses the key', () => {
    for (const k of ['sk-1234567890abcdefghijklmnop', 'sk-ant-short', 'my-proxy-key']) {
      expect(keyInputMessage(k)?.severity, k).toBe('warning');
    }
  });

  it('blocks an empty key and explains a Claude subscription token', () => {
    expect(keyInputMessage('   ')).toEqual({ message: 'Enter a key.', severity: 'error' });
    const m = keyInputMessage('sk-ant-oat01-' + 'x'.repeat(80));
    expect(m?.severity).toBe('error');
    expect(m?.message).toMatch(/subscription sign-in token.*Claude Console/);
  });
});

describe('the runtime environment', () => {
  const base = {
    PATH: '/bin',
    CLAUDECODE: '1',
    CLAUDE_CODE_OAUTH_TOKEN: 'borrowed',
    CLAUDE_CODE_CERT_STORE: 'bundled,system',
    CLAUDE_CODE_CLIENT_CERT: '/certs/me.pem',
    CLAUDE_CODE_CLIENT_KEY: '/certs/me.key',
    CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: 'pass',
    NODE_EXTRA_CA_CERTS: '/certs/corp-root.pem',
    https_proxy: 'http://inherited.example:3128',
    HTTP_PROXY: 'http://inherited.example:3128',
    no_proxy: 'inherited.example',
  };
  const cred = { ANTHROPIC_API_KEY: 'sk-ant-api03-x' };

  it("keeps the runtime's certificate and client-certificate settings, but no other Claude variable", () => {
    const env = childEnv(base, cred);
    expect(env.CLAUDE_CODE_CERT_STORE).toBe('bundled,system');
    expect(env.CLAUDE_CODE_CLIENT_CERT).toBe('/certs/me.pem');
    expect(env.CLAUDE_CODE_CLIENT_KEY).toBe('/certs/me.key');
    expect(env.CLAUDE_CODE_CLIENT_KEY_PASSPHRASE).toBe('pass');
    expect(env.NODE_EXTRA_CA_CERTS).toBe('/certs/corp-root.pem');
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it('passes an inherited proxy on when Kode-S chose none', () => {
    const env = childEnv(base, cred);
    expect(env.https_proxy).toBe('http://inherited.example:3128');
    expect(env.no_proxy).toBe('inherited.example');
  });

  it('replaces inherited proxy variables of any case with the chosen proxy', () => {
    const env = childEnv(base, cred, { HTTPS_PROXY: 'http://chosen.example:8080', HTTP_PROXY: 'http://chosen.example:8080', NO_PROXY: 'corp.example' });
    expect(env.https_proxy).toBeUndefined();
    expect(env.no_proxy).toBeUndefined();
    expect(env.HTTPS_PROXY).toBe('http://chosen.example:8080');
    expect(env.HTTP_PROXY).toBe('http://chosen.example:8080');
    expect(env.NO_PROXY).toBe('corp.example');
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-api03-x');
  });
});

describe('a company gateway', () => {
  const vars = {
    ANTHROPIC_BASE_URL: 'https://llm-gateway.corp.example/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'gw-token-0123456789',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'corp-opus',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'corp-sonnet',
    HTTPS_PROXY: 'http://zscaler.corp.example:9000',
    NO_PROXY: 'llm-gateway.corp.example',
  };

  it("reads the Claude Code extension's variables as it writes them, or as a plain object", () => {
    expect(
      parseEnvironmentVariables([
        { name: 'ANTHROPIC_BASE_URL', value: 'https://gw.example' },
        { name: 'ANTHROPIC_AUTH_TOKEN', value: 't' },
        { name: 'BAD NAME', value: 'x' },
        { value: 'no name' },
        'junk',
      ]),
    ).toEqual({ ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_AUTH_TOKEN: 't' });
    expect(parseEnvironmentVariables({ ANTHROPIC_BASE_URL: 'https://gw.example', MAX: 5 })).toEqual({ ANTHROPIC_BASE_URL: 'https://gw.example', MAX: '5' });
    expect(parseEnvironmentVariables(undefined)).toEqual({});
  });

  it('gives the runtime the gateway variables, without background calls to Anthropic or a Claude sign-in', () => {
    const r = gatewayCredentialEnv({ source: 'claudeCode', env: { ...vars, CLAUDE_CODE_OAUTH_TOKEN: 'subscription', CLAUDE_CONFIG_DIR: '/other' } });
    expect(r.env).toEqual({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...vars });
    expect(credentialEnv({ provider: 'gateway', gateway: { source: 'claudeCode', env: vars } }, 'ignored-api-key').env?.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('says what is missing, and where', () => {
    expect(gatewayCredentialEnv(undefined).missing).toMatch(/Connect to Claude.*Company gateway/);
    expect(gatewayCredentialEnv({ source: 'claudeCode', env: { ANTHROPIC_AUTH_TOKEN: 't' } }).missing).toBe(
      "The gateway address (ANTHROPIC_BASE_URL) is missing from the Claude Code extension's settings (claudeCode.environmentVariables).",
    );
    expect(gatewayCredentialEnv({ source: 'kodeS', env: { ANTHROPIC_BASE_URL: 'ftp://gw', ANTHROPIC_AUTH_TOKEN: 't' } }).missing).toMatch(/not an http\(s\) address/);
    expect(gatewayCredentialEnv({ source: 'kodeS', env: { ANTHROPIC_BASE_URL: 'https://gw.example' } }).missing).toMatch(/no gateway token \(ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY\) in Kode-S's gateway settings/);
  });

  it("asks for the gateway's model of the same family, and leaves other models alone", () => {
    expect(mapModel('claude-opus-5-5', vars)).toBe('corp-opus');
    expect(mapModel('claude-3-5-sonnet-20241022', vars)).toBe('corp-sonnet');
    expect(mapModel('sonnet', vars)).toBe('corp-sonnet');
    expect(mapModel('claude-haiku-5-5', vars)).toBe('claude-haiku-5-5'); // no haiku mapping
    expect(mapModel('corp-special-opus', vars)).toBe('corp-special-opus');
    expect(mapModel('claude-opus-5-5', undefined)).toBe('claude-opus-5-5');
  });

  it("accepts the gateway token's sign-in, but no Claude sign-in of the runtime's own", () => {
    expect(keySourceAllowed({ ANTHROPIC_AUTH_TOKEN: 't' }, 'none')).toBe(true);
    expect(keySourceAllowed({ ANTHROPIC_AUTH_TOKEN: 't' }, 'oauth')).toBe(false);
    expect(keySourceAllowed({ ANTHROPIC_AUTH_TOKEN: 't' }, '/login managed key')).toBe(false);
    expect(keySourceAllowed({ ANTHROPIC_API_KEY: 'k' }, 'ANTHROPIC_API_KEY')).toBe(true);
    expect(keySourceAllowed({ ANTHROPIC_API_KEY: 'k' }, 'none')).toBe(false);
    expect(keySourceAllowed({ ANTHROPIC_API_KEY: 'k' }, undefined)).toBe(true);
  });

  it("uses the gateway's own proxy over Kode-S's choice, and drops inherited proxy variables of any case", () => {
    const base = { PATH: '/bin', https_proxy: 'http://inherited:1', no_proxy: 'inherited.example' };
    const env = childEnv(base, vars, { HTTPS_PROXY: 'http://kode-s-choice:2', HTTP_PROXY: 'http://kode-s-choice:2', NO_PROXY: 'x.example' });
    expect(env.HTTPS_PROXY).toBe('http://zscaler.corp.example:9000');
    expect(env.HTTP_PROXY).toBeUndefined();
    expect(env.NO_PROXY).toBe('llm-gateway.corp.example');
    expect(env.https_proxy).toBeUndefined();
    expect(env.no_proxy).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('gw-token-0123456789');
  });
});

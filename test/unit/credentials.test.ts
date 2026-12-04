import { describe, expect, it } from 'vitest';
import { childEnv, keyInputMessage, looksLikeAnthropicKey, normalizeKey } from '../../src/core/credentials';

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

import { describe, expect, it } from 'vitest';
import { keyInputMessage, looksLikeAnthropicKey, normalizeKey } from '../../src/core/credentials';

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

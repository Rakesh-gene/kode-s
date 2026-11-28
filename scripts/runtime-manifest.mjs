// The Claude runtime of every platform, pinned from package-lock.json: Kode-S downloads exactly
// these packages at run time and refuses anything whose hash differs (see src/core/runtime.ts).

/** @param {{ packages?: Record<string, { version?: string, resolved?: string, integrity?: string }> }} lock */
export function manifestFromLock(lock) {
  /** @type {Record<string, { name: string, version: string, url: string, integrity: string }>} */
  const out = {};
  for (const [key, p] of Object.entries(lock.packages ?? {})) {
    const m = /(?:^|\/)node_modules\/(@anthropic-ai\/claude-agent-sdk-([a-z0-9-]+))$/.exec(key);
    if (!m || !p.version || !p.resolved || !p.integrity) continue;
    if (!p.resolved.startsWith('https://')) throw new Error(`${m[1]} resolves to ${p.resolved}; the runtime must come from an https registry.`);
    out[m[2]] = { name: m[1], version: p.version, url: p.resolved, integrity: p.integrity };
  }
  return out;
}

import * as esbuild from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { manifestFromLock } from './scripts/runtime-manifest.mjs';

const watch = process.argv.includes('--watch');
// `vscode:prepublish` builds for release: minified, no sourcemap.
const production = process.argv.includes('--production');

const options = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: !production,
  minify: production,
  // The Agent SDK is ESM-only, so it ships unbundled (its own files only; see .vscodeignore)
  // and is loaded with a dynamic import at run time.
  external: ['vscode', '@anthropic-ai/claude-agent-sdk'],
  logLevel: 'info',
};

// The runtime packages Kode-S may download, pinned to the lockfile's versions and hashes.
const manifest = manifestFromLock(JSON.parse(readFileSync('package-lock.json', 'utf8')));
if (Object.keys(manifest).length === 0) throw new Error('package-lock.json lists no Claude runtime packages.');
mkdirSync('dist', { recursive: true });
writeFileSync('dist/runtime.json', JSON.stringify(manifest, null, 2) + '\n');

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  await esbuild.build(options);
}

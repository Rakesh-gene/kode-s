import { spawn } from 'node:child_process';
import * as fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { KodespaceRegistry } from '../../src/core/kodespaceRegistry';
import { tempDir, write } from './helpers';

const ks = (name: string, ...paths: string[]) =>
  YAML.stringify({ name, folders: Object.fromEntries(paths.map((p, i) => [`f${i}`, { path: p }])), agents: {} });

describe('Saved kodespaces', () => {
  it('lists every saved kodespace with its name and folders, most recently opened first', async () => {
    const reg = new KodespaceRegistry(await tempDir());
    await write(path.join(reg.dir('shop-1a2b'), 'kodespace.yaml'), ks('shop', 'C:/repos/api', 'C:/repos/web'));
    await write(path.join(reg.dir('docs-3c4d'), 'kodespace.yaml'), ks('docs'));
    await fs.mkdir(path.join(reg.root, '.none'), { recursive: true }); // not a kodespace
    await reg.markOpened('shop-1a2b', new Date('2026-01-01T00:00:00Z'));
    await reg.markOpened('docs-3c4d', new Date('2026-02-01T00:00:00Z'));

    const list = await reg.list();
    expect(list.map((k) => [k.id, k.name, k.folders])).toEqual([
      ['docs-3c4d', 'docs', []],
      ['shop-1a2b', 'shop', ['C:/repos/api', 'C:/repos/web']],
    ]);
    expect(await reg.exists('shop-1a2b')).toBe(true);
    expect(await reg.exists('.none')).toBe(false);
  });

  it('lists nothing when no kodespace was ever saved', async () => {
    expect(await new KodespaceRegistry(path.join(await tempDir(), 'missing')).list()).toEqual([]);
  });

  it('makes readable, unused IDs from the name', async () => {
    const reg = new KodespaceRegistry(await tempDir());
    const a = reg.newId('My Shop / Checkout!');
    expect(a).toMatch(/^my-shop-checkout-[0-9a-f]{4}$/);
    expect(reg.newId('***')).toMatch(/^kodespace-[0-9a-f]{4}$/);
    await fs.mkdir(reg.dir(a), { recursive: true });
    const ids = new Set(Array.from({ length: 50 }, () => reg.newId('My Shop / Checkout!')));
    expect(ids.has(a)).toBe(false);
  });

  it('a lock held by this process or a dead process does not block; a live other process does', async () => {
    const reg = new KodespaceRegistry(await tempDir());
    reg.lock('a');
    expect(reg.heldBy('a')).toBeUndefined(); // ours

    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      fsSync.writeFileSync(path.join(reg.dir('a'), '.lock'), JSON.stringify({ pid: child.pid }));
      expect(reg.heldBy('a')).toBe(child.pid);
      reg.unlock('a'); // not ours: kept
      expect(reg.heldBy('a')).toBe(child.pid);
    } finally {
      child.kill();
    }
    await new Promise((r) => child.once('exit', r));
    expect(reg.heldBy('a')).toBeUndefined(); // the holder is gone

    reg.lock('a');
    reg.unlock('a');
    expect(fsSync.existsSync(path.join(reg.dir('a'), '.lock'))).toBe(false);
  });

  it('moves a kodespace from the old per-workspace storage into the registry', async () => {
    const legacy = await tempDir();
    await write(path.join(legacy, 'kodespace.yaml'), ks('calc', 'C:/repos/calc'));
    await write(path.join(legacy, 'setup', 'f0.yaml'), 'commands: {}\n');
    const oldReport = path.join(legacy, 'features', 'x1', 'reports', 'abc.json');
    await write(path.join(legacy, 'features', 'x1', 'feature.json'), JSON.stringify({ proofs: [{ reportCopy: oldReport }] }));
    await write(path.join(legacy, 'unrelated.txt'), 'stays');
    const reg = new KodespaceRegistry(await tempDir());

    const id = await reg.adopt(legacy);
    expect(id).toMatch(/^calc-/);
    expect(fsSync.existsSync(path.join(reg.dir(id!), 'setup', 'f0.yaml'))).toBe(true);
    const moved = JSON.parse(await fs.readFile(path.join(reg.dir(id!), 'features', 'x1', 'feature.json'), 'utf8'));
    expect(moved.proofs[0].reportCopy).toBe(path.join(reg.dir(id!), 'features', 'x1', 'reports', 'abc.json'));
    expect(fsSync.existsSync(path.join(legacy, 'kodespace.yaml'))).toBe(false);
    expect(fsSync.existsSync(path.join(legacy, 'unrelated.txt'))).toBe(true);
    expect((await reg.list()).map((k) => k.name)).toEqual(['calc']);
    // Nothing left to move the second time.
    expect(await reg.adopt(legacy)).toBeUndefined();
  });

  it('deletes only the kodespace directory, and refuses paths', async () => {
    const reg = new KodespaceRegistry(await tempDir());
    await write(path.join(reg.dir('a-1'), 'kodespace.yaml'), ks('a'));
    await write(path.join(reg.dir('b-2'), 'kodespace.yaml'), ks('b'));
    await reg.remove('a-1');
    expect((await reg.list()).map((k) => k.id)).toEqual(['b-2']);
    await expect(reg.remove('..')).rejects.toThrow();
    await expect(reg.remove('b-2/../..')).rejects.toThrow();
  });
});

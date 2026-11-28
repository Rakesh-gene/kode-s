import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import YAML from 'yaml';
import type { Kodespace } from './types';

/** One saved kodespace, as the Open Kodespace list shows it. */
export interface SavedKodespace {
  id: string;
  dir: string;
  name: string;
  folders: string[];
  /** When it was last opened in a window (ISO), or when it was saved. */
  openedAt: string;
}

const LOCK = '.lock';
const OPENED = '.opened';
/** The files a kodespace directory holds; a legacy per-workspace storage folder holds the same. */
const CONTENT = ['kodespace.yaml', 'setup', 'features', 'context'];

/**
 * Every kodespace lives in its own directory under `root` (global extension storage), so any
 * window can open any of them:
 *
 *   <root>/<id>/{kodespace.yaml, setup/, features/, context/, .opened, .lock}
 *
 * `.lock` names the extension host (process ID) that has the kodespace open, so two windows
 * do not run the same features.
 */
export class KodespaceRegistry {
  constructor(readonly root: string) {}

  dir(id: string): string {
    return path.join(this.root, id);
  }

  async exists(id: string): Promise<boolean> {
    return fsSync.existsSync(path.join(this.dir(id), 'kodespace.yaml'));
  }

  /** Saved kodespaces, most recently opened first. */
  async list(): Promise<SavedKodespace[]> {
    let names: string[] = [];
    try {
      names = await fs.readdir(this.root);
    } catch {
      return [];
    }
    const out: SavedKodespace[] = [];
    for (const id of names) {
      const dir = this.dir(id);
      let text: string;
      try {
        text = await fs.readFile(path.join(dir, 'kodespace.yaml'), 'utf8');
      } catch {
        continue;
      }
      let data: Partial<Kodespace> | null = null;
      try {
        data = YAML.parse(text) as Partial<Kodespace> | null;
      } catch {
        // A damaged file still shows up, so it can be deleted.
      }
      const opened = await fs.readFile(path.join(dir, OPENED), 'utf8').catch(() => undefined);
      const saved = (await fs.stat(path.join(dir, 'kodespace.yaml'))).mtime.toISOString();
      out.push({
        id,
        dir,
        name: data?.name ?? id,
        folders: Object.values(data?.folders ?? {}).map((f) => f.path),
        openedAt: opened?.trim() || saved,
      });
    }
    return out.sort((a, b) => b.openedAt.localeCompare(a.openedAt));
  }

  /** A new, unused ID made from the name, for example `checkout-3f9a`. */
  newId(name: string): string {
    const slug =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'kodespace';
    for (;;) {
      const id = `${slug}-${randomBytes(2).toString('hex')}`;
      if (!fsSync.existsSync(this.dir(id))) return id;
    }
  }

  async markOpened(id: string, at = new Date()): Promise<void> {
    await fs.mkdir(this.dir(id), { recursive: true });
    await fs.writeFile(path.join(this.dir(id), OPENED), at.toISOString());
  }

  /** The process ID of another live extension host that has this kodespace open. */
  heldBy(id: string): number | undefined {
    let pid: number;
    try {
      pid = Number(JSON.parse(fsSync.readFileSync(path.join(this.dir(id), LOCK), 'utf8')).pid);
    } catch {
      return undefined;
    }
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return undefined;
    return isAlive(pid) ? pid : undefined;
  }

  lock(id: string): void {
    fsSync.mkdirSync(this.dir(id), { recursive: true });
    fsSync.writeFileSync(path.join(this.dir(id), LOCK), JSON.stringify({ pid: process.pid }));
  }

  /** Removes the lock if this process holds it. Synchronous, so it also works while VS Code closes. */
  unlock(id: string): void {
    const file = path.join(this.dir(id), LOCK);
    try {
      if (Number(JSON.parse(fsSync.readFileSync(file, 'utf8')).pid) === process.pid) fsSync.rmSync(file, { force: true });
    } catch {
      // No lock, or not ours.
    }
  }

  /** Deletes the kodespace's own data: its definition, setups and features. Folders on disk are not touched. */
  async remove(id: string): Promise<void> {
    if (!id || id.includes('/') || id.includes('\\') || id === '.' || id === '..') throw new Error(`Not a kodespace ID: ${id}`);
    await fs.rm(this.dir(id), { recursive: true, force: true, maxRetries: 3 });
  }

  /**
   * Moves a kodespace kept in the old per-workspace storage folder into the registry.
   * Returns its new ID, or undefined when the folder holds no kodespace.
   */
  async adopt(legacyDir: string): Promise<string | undefined> {
    let text: string;
    try {
      text = await fs.readFile(path.join(legacyDir, 'kodespace.yaml'), 'utf8');
    } catch {
      return undefined;
    }
    const name = (YAML.parse(text) as Partial<Kodespace> | null)?.name ?? 'kodespace';
    const id = this.newId(name);
    const dest = this.dir(id);
    await fs.mkdir(dest, { recursive: true });
    for (const entry of CONTENT) {
      const from = path.join(legacyDir, entry);
      if (!fsSync.existsSync(from)) continue;
      const to = path.join(dest, entry);
      try {
        await fs.rename(from, to);
      } catch {
        // Another drive, or a file in use: copy, then remove the original.
        await fs.cp(from, to, { recursive: true });
        await fs.rm(from, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    // Features keep absolute paths to their proof report copies; point them at the new place.
    const json = (p: string) => JSON.stringify(p).slice(1, -1);
    const features = path.join(dest, 'features');
    for (const f of await fs.readdir(features).catch(() => [] as string[])) {
      const file = path.join(features, f, 'feature.json');
      const text = await fs.readFile(file, 'utf8').catch(() => undefined);
      if (text?.includes(json(legacyDir))) await fs.writeFile(file, text.split(json(legacyDir)).join(json(dest)));
    }
    return id;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

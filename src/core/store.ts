import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import YAML from 'yaml';
import type { Feature, FolderSetup, Kodespace, Spec } from './types';
import { exists, sha256, writeFileAtomic } from './util';
import { readReportText } from './reports';
import type { OpenSpecChange } from './openspec';

/** Writes an OpenSpec change's files into `dir` (its `openspec/changes/<change>/` folder) and returns it. */
export async function writeOpenSpecChange(dir: string, change: OpenSpecChange): Promise<string> {
  for (const [rel, text] of Object.entries(change.files)) {
    const file = path.join(dir, ...rel.split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  return dir;
}

const MAX_ACTIVITY_LINES = 5000;

/**
 * JSON and YAML files in the open kodespace's storage directory (see KodespaceRegistry):
 *
 *   kodespace.yaml, setup/<alias>.yaml, features/<id>/{feature.json,spec.json,activity.jsonl,reports/}
 */
export class Store {
  constructor(private dir: string) {}

  /**
   * Activity writes in flight, per file. Callers append without waiting (a run's activity must not
   * slow it down), so writes to one file run one after another: lines keep their order, a trim never
   * drops a line appended meanwhile, and a read waits for them, so it sees every entry written so far.
   */
  private writes = new Map<string, Promise<void>>();

  private serial(file: string, op: () => Promise<void>): Promise<void> {
    const next = (this.writes.get(file) ?? Promise.resolve()).then(op);
    const settled = next.catch(() => undefined);
    this.writes.set(file, settled);
    void settled.then(() => {
      if (this.writes.get(file) === settled) this.writes.delete(file);
    });
    return next;
  }

  private async readLog(file: string, limit: number): Promise<unknown[]> {
    await this.writes.get(file);
    return readLines(file, limit);
  }

  get root(): string {
    return this.dir;
  }

  /** Points the store at another kodespace's directory. */
  use(dir: string): void {
    this.dir = dir;
  }

  get kodespaceFile(): string {
    return path.join(this.root, 'kodespace.yaml');
  }
  setupFile(alias: string): string {
    return path.join(this.root, 'setup', `${safeName(alias)}.yaml`);
  }
  featureDir(id: string): string {
    return path.join(this.root, 'features', safeName(id));
  }
  specFile(id: string): string {
    return path.join(this.featureDir(id), 'spec.json');
  }
  reportsDir(id: string): string {
    return path.join(this.featureDir(id), 'reports');
  }
  /** context/<alias>.map.json (project map) and context/<alias>.inventory.json (collected test inventory). */
  contextFile(alias: string, kind: 'map' | 'inventory'): string {
    return path.join(this.root, 'context', `${safeName(alias)}.${kind}.json`);
  }

  async readJson<T>(file: string): Promise<T | undefined> {
    const text = await readText(file);
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text) as T;
    } catch {
      return undefined;
    }
  }

  async writeJson(file: string, value: unknown): Promise<void> {
    await writeFileAtomic(file, JSON.stringify(value));
  }

  async readKodespace(): Promise<Kodespace | undefined> {
    const text = await readText(this.kodespaceFile);
    if (text === undefined) return undefined;
    const data = YAML.parse(text) as Kodespace | null;
    if (!data) return undefined;
    return {
      name: data.name ?? 'kodespace',
      folders: data.folders ?? {},
      agents: data.agents ?? {},
      ...(data.workflows && typeof data.workflows === 'object' ? { workflows: data.workflows } : {}),
      ...(data.mcp_servers && typeof data.mcp_servers === 'object' ? { mcp_servers: data.mcp_servers } : {}),
    };
  }

  async writeKodespace(ks: Kodespace): Promise<void> {
    await writeFileAtomic(this.kodespaceFile, YAML.stringify(ks));
  }

  async readSetup(alias: string): Promise<FolderSetup | undefined> {
    const text = await readText(this.setupFile(alias));
    if (text === undefined) return undefined;
    const data = YAML.parse(text) as FolderSetup | null;
    if (!data) return undefined;
    return { commands: data.commands ?? {}, dependencies: data.dependencies, verify: data.verify ?? [] };
  }

  async writeSetup(alias: string, setup: FolderSetup): Promise<void> {
    await writeFileAtomic(this.setupFile(alias), YAML.stringify(setup));
  }

  async deleteSetup(alias: string): Promise<void> {
    await fs.rm(this.setupFile(alias), { force: true });
  }

  async listFeatures(): Promise<Feature[]> {
    const dir = path.join(this.root, 'features');
    let names: string[] = [];
    try {
      names = await fs.readdir(dir);
    } catch {
      return [];
    }
    const out: Feature[] = [];
    for (const n of names) {
      const f = await this.readFeature(n);
      if (f) out.push(f);
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async readFeature(id: string): Promise<Feature | undefined> {
    const text = await readText(path.join(this.featureDir(id), 'feature.json'));
    return text === undefined ? undefined : (JSON.parse(text) as Feature);
  }

  async writeFeature(f: Feature): Promise<void> {
    await writeFileAtomic(path.join(this.featureDir(f.id), 'feature.json'), JSON.stringify(f, null, 2));
  }

  async readSpecText(id: string): Promise<string | undefined> {
    return readText(this.specFile(id));
  }

  /** The feature's spec as an OpenSpec tree: <featureDir>/openspec/changes/<change>/… */
  openSpecDir(id: string): string {
    return path.join(this.featureDir(id), 'openspec');
  }

  /** Replaces the feature's OpenSpec copy and returns its change folder. */
  async writeOpenSpec(id: string, change: OpenSpecChange): Promise<string> {
    await fs.rm(this.openSpecDir(id), { recursive: true, force: true });
    return writeOpenSpecChange(path.join(this.openSpecDir(id), 'changes', change.change), change);
  }

  async writeSpec(id: string, spec: Spec): Promise<void> {
    await writeFileAtomic(this.specFile(id), JSON.stringify(spec, null, 2) + '\n');
  }

  async appendActivity(id: string, entry: unknown): Promise<void> {
    const file = path.join(this.featureDir(id), 'activity.jsonl');
    await this.serial(file, () => appendLine(file, entry));
  }

  /** Keeps the activity log bounded. Called at natural break points, not on every append. */
  async trimActivity(id: string): Promise<void> {
    const file = path.join(this.featureDir(id), 'activity.jsonl');
    await this.serial(file, () => trimLines(file));
  }

  async readActivity(id: string, limit = 2000): Promise<unknown[]> {
    return this.readLog(path.join(this.featureDir(id), 'activity.jsonl'), limit);
  }

  // ---- chats: chats/<id>/{chat.json, activity.jsonl}

  chatDir(id: string): string {
    return path.join(this.root, 'chats', safeName(id));
  }

  async listChats<T extends { updatedAt: string }>(): Promise<T[]> {
    let names: string[] = [];
    try {
      names = await fs.readdir(path.join(this.root, 'chats'));
    } catch {
      return [];
    }
    const out: T[] = [];
    for (const n of names) {
      const c = await this.readChat<T>(n);
      if (c) out.push(c);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async readChat<T>(id: string): Promise<T | undefined> {
    const text = await readText(path.join(this.chatDir(id), 'chat.json'));
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text) as T;
    } catch {
      return undefined;
    }
  }

  async writeChat(chat: { id: string }): Promise<void> {
    await writeFileAtomic(path.join(this.chatDir(chat.id), 'chat.json'), JSON.stringify(chat, null, 2));
  }

  async deleteChat(id: string): Promise<void> {
    await fs.rm(this.chatDir(id), { recursive: true, force: true });
  }

  async appendChatActivity(id: string, entry: unknown): Promise<void> {
    const file = path.join(this.chatDir(id), 'activity.jsonl');
    await this.serial(file, () => appendLine(file, entry));
  }

  async trimChatActivity(id: string): Promise<void> {
    const file = path.join(this.chatDir(id), 'activity.jsonl');
    await this.serial(file, () => trimLines(file));
  }

  async readChatActivity(id: string, limit = 2000): Promise<unknown[]> {
    return this.readLog(path.join(this.chatDir(id), 'activity.jsonl'), limit);
  }

  /** Copies a proof report into storage under its content hash. Returns the stored path. */
  async copyReport(id: string, reportPath: string): Promise<string | undefined> {
    if (!(await exists(reportPath))) return undefined;
    const isDir = (await fs.stat(reportPath)).isDirectory();
    // A report folder is kept as one file holding all its XML reports.
    const data = isDir ? Buffer.from(await readReportText(reportPath), 'utf8') : await fs.readFile(reportPath);
    const ext = isDir ? '.xml' : path.extname(reportPath) || '.json';
    const dest = path.join(this.reportsDir(id), `${sha256(data).slice(0, 16)}${ext}`);
    await writeFileAtomic(dest, data);
    return dest;
  }
}

async function appendLine(file: string, entry: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, JSON.stringify(entry) + '\n');
}

async function trimLines(file: string): Promise<void> {
  const text = await readText(file);
  if (!text) return;
  const lines = text.split('\n').filter(Boolean);
  if (lines.length > MAX_ACTIVITY_LINES) await writeFileAtomic(file, lines.slice(-MAX_ACTIVITY_LINES).join('\n') + '\n');
}

async function readLines(file: string, limit: number): Promise<unknown[]> {
  const text = await readText(file);
  if (!text) return [];
  return text
    .split('\n')
    .filter(Boolean)
    .slice(-limit)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return undefined;
      }
    })
    .filter((x) => x !== undefined);
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, '_');
}

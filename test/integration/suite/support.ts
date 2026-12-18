import * as vscode from 'vscode';

// Structural copies of the extension's types, so this suite compiles on its own.
export interface Decision {
  type: string;
  message?: string;
  answers?: Record<string, string>;
}
export interface RunSpec {
  folder: string;
  otherFolders: string[];
  prompt: string;
  mode: 'read-only' | 'write' | 'chat';
  chatAccess?: { commands: boolean; edits: boolean };
  allowedCommands: string[][];
  agent: { name: string; model: string; effort: string };
  maxBudgetUsd: number;
  resumeSessionId?: string;
  role?: string;
}
export interface Ctl {
  spec: RunSpec;
  emit(e: unknown): void;
  ask(req: Record<string, unknown>): Promise<Decision>;
  signal: AbortSignal;
}
export type Script = (ctl: Ctl) => Promise<{ status?: string; finalMessage?: string; costUsd?: number; error?: string }>;

export interface Api {
  coordinator: {
    getFeature(id: string): Promise<{ id: string; status: string; reason?: string; costUsd: number; runs: { costUsd: number; kind: string; sessionId?: string }[]; approval?: unknown; skipProof?: boolean; review?: 'pending' | 'accepted'; proof?: { passed: boolean; proofs: { kind: string; passed: boolean }[] } } | undefined>;
    readSpec(id: string): Promise<{ spec?: { title: string; tasks: { id: string; agent: string }[]; proofs: unknown[] } }>;
    pendingRequests(): { request: { id: string; kind: string; toolName?: string; input?: unknown }; state: string; ownerId: string; ownerKind: string }[];
    allRequests(): { request: { id: string }; state: string; decision?: Decision }[];
    decide(id: string, d: Decision): boolean;
    activeFeatureId: string | undefined;
    listFeatures(): Promise<{ id: string; status: string }[]>;
  };
  chats: {
    list(): Promise<{ id: string; title: string; costUsd: number; sessionId?: string; access: { commands: boolean; edits: boolean } }[]>;
    get(id: string): Promise<{ id: string; title: string; costUsd: number; sessionId?: string; focus?: string; access: { commands: boolean; edits: boolean } } | undefined>;
    transcript(id: string): Promise<{ kind: string; text: string }[]>;
    isRunning(id: string): boolean;
    runningIds(): string[];
  };
  credentials: { isConnected(): boolean; hasApiKey(): boolean; load(): Promise<void>; env(): Record<string, string> | undefined };
  kodespace: {
    current?: { name: string; folders: Record<string, { path: string }>; agents: Record<string, { model: string; effort: string }> };
    currentId?: string;
    list(): Promise<{ id: string; dir: string; name: string; folders: string[] }[]>;
  };
  ui: Record<string, (...args: unknown[]) => Thenable<unknown>>;
  log: { lines: string[] };
  storageDir: string;
  webviewTraffic: string[];
  trees: Record<string, { getChildren(n?: unknown): Promise<{ label?: unknown; description?: unknown; children?: unknown; contextValue?: string }[]> }>;
  statusText(): { main: string; bell?: string; tooltip?: string };
  setAdapter(a: unknown): void;
  network(): Promise<{ env: Record<string, string>; choice: { url?: string; origin?: string; pacUrl?: string } }>;
  downloadRuntime(o: { manifest: Record<string, { name: string; version: string; url: string; integrity: string }>; storageDir: string; key: string }): Promise<string>;
  store: { readSetup(alias: string): Promise<unknown>; writeSetup(alias: string, s: unknown): Promise<void> };
}

export async function getApi(): Promise<Api> {
  const ext = vscode.extensions.getExtension('RakeshRajaiah.kode-s');
  if (!ext) throw new Error('Kode-S is not loaded.');
  return (await ext.activate()) as Api;
}

export function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 30000, what = 'condition'): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        if (await cond()) return resolve();
      } catch {
        /* keep waiting */
      }
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timed out waiting for ${what}`));
      setTimeout(tick, 50);
    };
    void tick();
  });
}

/** A scripted agent: plays one script per run, like a recorded Claude session. */
export class ScriptedAgent {
  readonly runs: RunSpec[] = [];
  private n = 0;
  constructor(private readonly scripts: Script[]) {}

  start(spec: RunSpec) {
    const index = this.n++;
    this.runs.push(spec);
    const script = this.scripts[index];
    const events = new Queue<unknown>();
    const requests = new Queue<Record<string, unknown>>();
    const pending = new Map<string, (d: Decision) => void>();
    const abort = new AbortController();
    let rid = 0;
    const ctl: Ctl = {
      spec,
      emit: (e) => events.push(e),
      ask: (req) =>
        new Promise((resolve) => {
          const id = `it-${index}-${++rid}`;
          pending.set(id, resolve);
          requests.push({ ...req, id });
        }),
      signal: abort.signal,
    };
    const result = (async () => {
      try {
        if (!script) throw new Error(`No script for run ${index}`);
        const r = await script(ctl);
        return { status: abort.signal.aborted ? 'cancelled' : r.status ?? 'completed', finalMessage: r.finalMessage ?? '', costUsd: r.costUsd ?? 0.01, error: r.error };
      } catch (err) {
        return { status: abort.signal.aborted ? 'cancelled' : 'failed', finalMessage: '', costUsd: 0, error: (err as Error).message };
      } finally {
        events.close();
        requests.close();
      }
    })();
    return {
      sessionId: Promise.resolve(spec.resumeSessionId ?? `it-session-${index}`),
      events,
      requests,
      decide: (id: string, d: Decision) => {
        const r = pending.get(id);
        pending.delete(id);
        r?.(d);
      },
      cancel: async () => {
        abort.abort();
        for (const r of pending.values()) r({ type: 'deny' });
        await result;
      },
      result,
    };
  }

  async listModels() {
    return [
      { id: 'claude-opus-5-5', name: 'Opus 5.5' },
      { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' },
    ];
  }
}

class Queue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;
  push(x: T) {
    const w = this.waiters.shift();
    if (w) w({ value: x, done: false });
    else this.items.push(x);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
    };
  }
}

/** Replaces a UI method for the duration of a test and records calls. */
export function stub(api: Api, method: string, impl: (...args: unknown[]) => unknown): { calls: unknown[][]; restore(): void } {
  const original = api.ui[method];
  const calls: unknown[][] = [];
  api.ui[method] = (...args: unknown[]) => {
    calls.push(args);
    return Promise.resolve(impl(...args));
  };
  return { calls, restore: () => (api.ui[method] = original) };
}

export async function labels(api: Api, tree: string, parent?: unknown): Promise<string[]> {
  const kids = await api.trees[tree].getChildren(parent);
  return kids.map((k) => `${String(k.label)}${k.description ? ` — ${String(k.description)}` : ''}`);
}

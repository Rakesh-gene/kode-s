import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentAdapter, AgentEvent, AgentRequest, AgentRun, AgentRunResult, AgentRunSpec, Decision } from '../../src/core/agent';
import { AsyncQueue } from '../../src/core/util';

export async function tempDir(prefix = 'kodes-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function write(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** What a scripted run can do while it "works". */
export interface ScriptCtl {
  spec: AgentRunSpec;
  emit(e: AgentEvent): void;
  ask(req: DistributiveOmit<AgentRequest, "id">): Promise<Decision>;
  signal: AbortSignal;
}

export type Script = (ctl: ScriptCtl) => Promise<Partial<AgentRunResult> & { finalMessage?: string }>;

/** A fake AgentAdapter that plays one script per run, in order. */
export class ScriptedAdapter implements AgentAdapter {
  readonly runs: AgentRunSpec[] = [];
  private n = 0;
  constructor(private readonly scripts: Script[] | ((spec: AgentRunSpec, index: number) => Script)) {}

  start(spec: AgentRunSpec): AgentRun {
    const index = this.n++;
    this.runs.push(spec);
    const script = typeof this.scripts === 'function' ? this.scripts(spec, index) : this.scripts[index];
    const events = new AsyncQueue<AgentEvent>();
    const requests = new AsyncQueue<AgentRequest>();
    const pending = new Map<string, (d: Decision) => void>();
    const abort = new AbortController();
    const closed: ((id: string) => void)[] = [];
    let rid = 0;
    const sessionId = Promise.resolve(spec.resumeSessionId ?? `session-${index}`);
    const ctl: ScriptCtl = {
      spec,
      emit: (e) => events.push(e),
      ask: (req) =>
        new Promise<Decision>((resolve, reject) => {
          const id = `req-${index}-${++rid}`;
          pending.set(id, resolve);
          abort.signal.addEventListener('abort', () => {
            if (pending.delete(id)) {
              closed.forEach((c) => c(id));
              reject(new Error('aborted'));
            }
          });
          requests.push({ ...(req as AgentRequest), id });
        }),
      signal: abort.signal,
    };
    const result = (async (): Promise<AgentRunResult> => {
      try {
        if (!script) throw new Error(`No script for run ${index}`);
        const r = await script(ctl);
        if (abort.signal.aborted) return { status: 'cancelled', finalMessage: '', costUsd: r.costUsd ?? 0 };
        return { status: r.status ?? 'completed', finalMessage: r.finalMessage ?? '', costUsd: r.costUsd ?? 0.01, error: r.error, handoffMessage: r.handoffMessage };
      } catch (err) {
        if (abort.signal.aborted) return { status: 'cancelled', finalMessage: '', costUsd: 0 };
        return { status: 'failed', finalMessage: '', costUsd: 0, error: (err as Error).message };
      } finally {
        events.close();
        requests.close();
      }
    })();
    return {
      sessionId,
      events,
      requests,
      onRequestClosed: (l) => closed.push(l),
      decide: (id, d) => {
        const r = pending.get(id);
        if (r) {
          pending.delete(id);
          r(d);
        }
      },
      cancel: async () => {
        abort.abort();
        await result;
      },
      result,
    };
  }
}

export function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      if (await cond()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(tick, 20);
    };
    void tick();
  });
}

/** Node script text that writes a minimal report with the given tests. */
export function reportScript(reportRel: string, tests: { id: string; status: string }[], exitCode = 0): string {
  return `const fs=require('fs');const p=require('path');const f=p.resolve(${JSON.stringify(reportRel)});fs.mkdirSync(p.dirname(f),{recursive:true});fs.writeFileSync(f,JSON.stringify({tests:${JSON.stringify(tests)}}));process.exit(${exitCode});`;
}

/** A criterion written as a valid OpenSpec requirement (name, capability, SHALL, one scenario). */
export function crit(id: string, text: string, capability = 'calculator'): import('../../src/core/types').Criterion {
  return {
    id,
    name: `Requirement ${id}`,
    capability,
    text: /\b(SHALL|MUST)\b/.test(text) ? text : `The system SHALL make sure that ${text}.`,
    scenarios: [{ name: `${id} holds`, when: ['the feature is used'], then: [text] }],
  };
}

/** The OpenSpec change fields every approvable spec needs. */
export const CHANGE = { change: 'add-feature', why: 'Users need this behaviour and the code does not provide it today, so it has to be added.' };

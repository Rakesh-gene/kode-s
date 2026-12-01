import type { AgentRequest, AgentRun, Decision } from './agent';
import { Emitter, nowIso, stableStringify } from './util';

/** A question or permission request from a run, waiting for (or decided by) the user. */
export interface PendingRequest {
  request: AgentRequest;
  /** The feature or chat whose run asked. */
  ownerId: string;
  ownerKind: 'feature' | 'chat';
  folder: string;
  folderAlias: string;
  /** Every kodespace folder (alias → path), to show paths in the request as `alias/rel`. */
  roots?: Record<string, string>;
  agent: string;
  label: string;
  createdAt: string;
  state: 'pending' | 'decided' | 'cancelled' | 'remembered';
  decision?: Decision;
}

export interface HostContext {
  ownerId: string;
  ownerKind: 'feature' | 'chat';
  folder: string;
  folderAlias: string;
  roots?: Record<string, string>;
  agent: string;
  label: string;
  /** "Allow for this task/chat" memory: exact tool name + input. Kept by the caller for its scope. */
  remembered: Set<string>;
  /** A request now waits for the user. */
  onPending?: (pr: PendingRequest) => void;
  /** The user chose Stop on one of this run's requests. */
  onStop?: () => void;
}

export interface HostedRun {
  /** Requests of this run still waiting for the user (active time is not counted meanwhile). */
  pendingCount(): number;
  /** Waits briefly for the run's request stream to end, then cancels what is still pending. */
  finish(): Promise<void>;
}

const MAX_DONE = 200;

/**
 * The one place requests live, for feature runs and chats alike: the Requests view, the status
 * bar, notifications, the modal and the chats all read and decide through it.
 */
export class RequestBroker {
  readonly changed = new Emitter<PendingRequest[]>();
  /** A request was decided (by any view). Owners log it in their own transcript. */
  readonly decided = new Emitter<PendingRequest>();
  private requests: PendingRequest[] = [];
  private decideFns = new Map<string, (d: Decision) => void>();
  private seq = 0;

  pending(): PendingRequest[] {
    return this.requests.filter((r) => r.state === 'pending');
  }

  all(): PendingRequest[] {
    return [...this.requests];
  }

  /** Forgets every request (another kodespace was opened). */
  clear(): void {
    this.requests = [];
    this.decideFns.clear();
    this.changed.fire([]);
  }

  /** A decision is accepted only for a request that is still pending, and only once. */
  decide(requestId: string, decision: Decision): boolean {
    const pr = this.requests.find((r) => r.request.id === requestId);
    if (!pr || pr.state !== 'pending') return false;
    if (pr.request.kind === 'question' && decision.type !== 'answer' && decision.type !== 'deny' && decision.type !== 'stop') return false;
    if (pr.request.kind === 'permission' && decision.type === 'answer') return false;
    const fn = this.decideFns.get(requestId);
    if (!fn) return false;
    pr.state = 'decided';
    pr.decision = decision;
    this.decideFns.delete(requestId);
    fn(decision);
    this.changed.fire(this.all());
    this.decided.fire(pr);
    return true;
  }

  /** Routes one run's requests to the user until the run ends. */
  host(run: AgentRun, ctx: HostContext): HostedRun {
    let pendingCount = 0;
    // Kode-S gives every request its own ID; adapter IDs are only unique within one run.
    const ownIds = new Map<string, string>();
    const base = { ownerId: ctx.ownerId, ownerKind: ctx.ownerKind, folder: ctx.folder, folderAlias: ctx.folderAlias, roots: ctx.roots, agent: ctx.agent, label: ctx.label };
    const pump = (async () => {
      for await (const adapterReq of run.requests) {
        const req = { ...adapterReq, id: `q${++this.seq}-${adapterReq.id}` } as AgentRequest;
        ownIds.set(adapterReq.id, req.id);
        if (req.kind === 'permission' && ctx.remembered.has(rememberKey(req))) {
          run.decide(adapterReq.id, { type: 'allow-once' });
          this.add({ ...base, request: req, createdAt: nowIso(), state: 'remembered', decision: { type: 'allow-task' } });
          continue;
        }
        pendingCount++;
        this.decideFns.set(req.id, (decision) => {
          pendingCount = Math.max(0, pendingCount - 1);
          if (decision.type === 'allow-task' && req.kind === 'permission') ctx.remembered.add(rememberKey(req));
          if (decision.type === 'stop') ctx.onStop?.();
          run.decide(adapterReq.id, decision);
        });
        const pr: PendingRequest = { ...base, request: req, createdAt: nowIso(), state: 'pending' };
        this.add(pr);
        ctx.onPending?.(pr);
      }
    })();
    run.onRequestClosed?.((adapterId) => {
      const rid = ownIds.get(adapterId);
      const pr = rid && this.requests.find((r) => r.request.id === rid && r.state === 'pending');
      if (pr) {
        pr.state = 'cancelled';
        pendingCount = Math.max(0, pendingCount - 1);
        this.decideFns.delete(pr.request.id);
        this.changed.fire(this.all());
      }
    });
    return {
      pendingCount: () => pendingCount,
      finish: async () => {
        await Promise.race([pump, new Promise((r) => setTimeout(r, 2000))]);
        // Requests of a finished run can no longer be answered.
        let changed = false;
        for (const pr of this.requests) {
          if (pr.state === 'pending' && pr.label === ctx.label && pr.ownerId === ctx.ownerId) {
            pr.state = 'cancelled';
            this.decideFns.delete(pr.request.id);
            changed = true;
          }
        }
        if (changed) this.changed.fire(this.all());
      },
    };
  }

  private add(pr: PendingRequest): void {
    this.requests.push(pr);
    // Keep the history bounded.
    const done = this.requests.filter((r) => r.state !== 'pending');
    if (done.length > MAX_DONE) {
      const drop = new Set(done.slice(0, done.length - MAX_DONE));
      this.requests = this.requests.filter((r) => !drop.has(r));
    }
    this.changed.fire(this.all());
  }
}

function rememberKey(req: AgentRequest): string {
  return req.kind === 'permission' ? `${req.toolName}:${stableStringify(req.input)}` : req.id;
}

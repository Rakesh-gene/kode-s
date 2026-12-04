import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { inventoryFromReport, type CommandInventory, type FolderInventory } from './context/inventory';
import { buildProjectMap, MAP_VERSION, type ProjectMap } from './context/projectMap';
import { PLANNING_BUDGET_CHARS, renderFolderContext, TASK_BUDGET_CHARS } from './context/render';
import type { AgentAdapter, AgentEvent, AgentRequest, AgentRun, AgentRunResult, AgentRunSpec, Decision } from './agent';
import type { CommandRunner } from './commandRunner';
import type { ProofChecker } from './proofChecker';
import {
  KODE_S_ROLE,
  KODE_S_ROLE_NO_PROOF,
  diagnosisPrompt,
  failureList,
  extractHandoff,
  fixPrompt,
  isRepeatedStrategy,
  parseDiagnosis,
  planningPrompt,
  specCorrectionPrompt,
  taskPrompt,
  type FolderConfigInfo,
} from './prompts';
import { renderOpenSpec, type OpenSpecChange } from './openspec';
import type { Redactor } from './redact';
import { RequestBroker, type PendingRequest } from './requests';
import { discoverClaudeConfig } from './setupDiscovery';
import { approvalHash, inventoryProblems, normalizeSpec, parseSpec, setupAdditions, specFolders, taskFileProblems, validateSpec, withoutProofs } from './spec';
import type { Store } from './store';
import type {
  CommandOutcome,
  Feature,
  FeatureStatus,
  FolderSetup,
  Kodespace,
  ProofRecord,
  ProofResult,
  RunKind,
  RunUsage,
  Spec,
  TaskRun,
} from './types';
import { ACTIVE_STATUSES } from './types';
import { Emitter, newId, nowIso, stableStringify, tail, withTimeout } from './util';
import { readReportText } from './reports';

/** The default number of automatic repair cycles per approval (setting `kodeS.maxRepairCycles`). */
export const MAX_REPAIR_CYCLES = 3;
/** The most automatic repair cycles the setting allows. */
export const REPAIR_CYCLES_LIMIT = 10;
/** How many times the planner is sent back to correct a spec Kode-S can't approve. */
export const MAX_SPEC_CORRECTIONS = 2;

/**
 * A spec with no tasks is the planner saying nothing needs to change, not a mistake to correct:
 * the feature stops for the user (cancel it, or re-plan with feedback) with the planner's reason.
 */
export function nothingToBuild(spec: Spec): string {
  const why = (spec.summary ?? '').trim() || 'The spec has no tasks';
  return `Claude found nothing to build. ${/[.!?]$/.test(why) ? why : `${why}.`} Cancel the feature, or re-plan with feedback.`;
}

/** Shown in the feature's activity when proof is turned off. */
export const NO_PROOF_NOTE = 'Without proof: Claude plans and implements the feature, but Kode-S runs no build or tests, so nothing is verified.';

/** A folder's own CLAUDE.md, skills and subagents, for the prompts of runs in it (undefined if it can't be read). */
export async function folderClaudeConfig(folderPath: string | undefined): Promise<FolderConfigInfo | undefined> {
  if (!folderPath) return undefined;
  try {
    const c = await discoverClaudeConfig(folderPath);
    return { claudeMd: c.claudeMd, skills: c.skills, subagents: c.subagents, skillInfo: c.skillInfo, subagentInfo: c.subagentInfo };
  } catch {
    return undefined;
  }
}

export interface CoordinatorSettings {
  featureBudgetUsd: number;
  taskTimeoutMinutes: number;
  /** Automatic repair cycles per approval (0 turns automatic repair off; Fix still works). Default 3. */
  maxRepairCycles?: number;
}

/** The repair limit from settings: a whole number from 0 to REPAIR_CYCLES_LIMIT, else the default. */
export function repairLimit(value: number | undefined): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? Math.min(value, REPAIR_CYCLES_LIMIT) : MAX_REPAIR_CYCLES;
}

/** Why the feature failed once automatic repair is used up (or off). */
function repairsExhausted(limit: number, reason: string | undefined): string {
  return limit === 0
    ? `Proof failed: ${reason ?? ''} Automatic repair is off (kodeS.maxRepairCycles is 0). Describe what to fix and use Fix, or re-plan.`
    : `Proof still fails after ${limit} repair cycle${limit === 1 ? '' : 's'}: ${reason ?? ''} Describe what to fix and use Fix, or re-plan.`;
}

export interface ActivityEntry {
  at: string;
  /** `user` entries are what the user typed in the feature chat (description, feedback, fix notes). */
  kind: 'user' | 'text' | 'tool' | 'tool-result' | 'skill' | 'command' | 'output' | 'status' | 'cost' | 'error' | 'request';
  text: string;
  label?: string;
  partial?: boolean;
}

export type { PendingRequest } from './requests';

export interface CoordinatorDeps {
  store: Store;
  adapter: AgentAdapter;
  runner: CommandRunner;
  proof: ProofChecker;
  redactor: Redactor;
  settings: () => CoordinatorSettings;
  log?: (line: string) => void;
  /** Shared with chats; a new broker is made when none is given. */
  requests?: RequestBroker;
  /** Why no feature may run now (for example a chat that can edit files is running). */
  blockedBy?: () => string | undefined;
}

interface Busy {
  featureId: string;
  abort: AbortController;
  run?: AgentRun;
  cancelReason?: 'user' | 'stop-task' | 'timeout';
}

class StopError extends Error {
  constructor(
    readonly status: FeatureStatus,
    message: string,
    readonly budget = false,
  ) {
    super(message);
  }
}

/** Owns the feature lifecycle. It is the only component that changes feature state. */
export class Coordinator {
  readonly featureChanged = new Emitter<Feature>();
  readonly activity = new Emitter<{ featureId: string; entry: ActivityEntry }>();
  /** Requests of feature runs and chats (one broker for both). */
  readonly broker: RequestBroker;
  readonly requestsChanged: Emitter<PendingRequest[]>;
  /** Folder setups Kode-S changed itself (commands added by an approved spec). */
  readonly setupsChanged = new Emitter<string[]>();
  /** A feature started or stopped running (its id). Views that show "running" refresh on it. */
  readonly runningChanged = new Emitter<string>();

  private cache = new Map<string, Feature>();
  private busy: Busy | undefined;

  constructor(private readonly d: CoordinatorDeps) {
    this.broker = d.requests ?? new RequestBroker();
    this.requestsChanged = this.broker.changed;
    this.broker.decided.on((pr) => {
      if (pr.ownerKind === 'feature' && pr.decision) this.entry(pr.ownerId, 'request', `${describeDecision(pr.decision)}: ${describeRequest(pr.request, pr.roots)}`, pr.label);
    });
  }

  // ---------------------------------------------------------------- queries

  /** Swaps the agent adapter (used by integration tests to script the agent). */
  setAdapter(adapter: AgentAdapter): void {
    this.d.adapter = adapter;
  }

  get adapter(): AgentAdapter {
    return this.d.adapter;
  }

  get activeFeatureId(): string | undefined {
    return this.busy?.featureId;
  }

  async getFeature(id: string): Promise<Feature | undefined> {
    const cached = this.cache.get(id);
    if (cached) return cached;
    const f = await this.d.store.readFeature(id);
    if (f) this.cache.set(id, f);
    return f;
  }

  async listFeatures(): Promise<Feature[]> {
    const list = await this.d.store.listFeatures();
    return list.map((f) => this.cache.get(f.id) ?? f);
  }

  async readSpec(id: string): Promise<{ spec?: Spec; error?: string }> {
    const text = await this.d.store.readSpecText(id);
    if (text === undefined) return {};
    try {
      return { spec: normalizeSpec(JSON.parse(text)) };
    } catch (err) {
      return { error: `spec.json is not valid JSON: ${(err as Error).message}` };
    }
  }

  pendingRequests(): PendingRequest[] {
    return this.broker.pending();
  }

  allRequests(): PendingRequest[] {
    return this.broker.all();
  }

  // ---------------------------------------------------------------- startup

  /** Throws when a feature is running, so the open kodespace must not change. */
  assertIdle(): void {
    if (this.busy) throw new Error('A feature is running. Stop it before switching kodespaces.');
  }

  /** Forgets everything read from the previous kodespace, then recovers the new one's features. */
  async reset(): Promise<void> {
    this.assertIdle();
    this.cache.clear();
    this.mapCache.clear();
    this.mapBuilds.clear();
    this.broker.clear();
    await this.recover();
  }

  /** A feature left mid-work becomes blocked. Nothing restarts silently. */
  async recover(): Promise<void> {
    for (const f of await this.d.store.listFeatures()) {
      if (!ACTIVE_STATUSES.includes(f.status)) continue;
      for (const r of f.runs) if (r.status === 'running') r.status = 'interrupted';
      f.status = 'blocked';
      f.reason = 'Interrupted. Review and continue.';
      f.updatedAt = nowIso();
      await this.d.store.writeFeature(f);
      this.cache.set(f.id, f);
    }
  }

  // ---------------------------------------------------------------- planning

  async createFeature(description: string, budgetUsd?: number, opts: { skipProof?: boolean } = {}): Promise<Feature> {
    if (!description.trim()) throw new Error('Describe the feature first.');
    if (this.busy) throw new Error('Another feature is running. Kode-S runs one feature at a time.');
    const blocked = this.d.blockedBy?.();
    if (blocked) throw new Error(blocked);
    const f: Feature = {
      id: newId(),
      description: description.trim(),
      status: 'planning',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      budgetUsd: budgetUsd ?? this.d.settings().featureBudgetUsd,
      costUsd: 0,
      runs: [],
      repairs: [],
      ...(opts.skipProof ? { skipProof: true } : {}),
    };
    await this.save(f);
    this.entry(f.id, 'user', f.description);
    if (f.skipProof) this.status(f.id, NO_PROOF_NOTE);
    return f;
  }

  /**
   * Implement without proof from now on (for example when folders have no test commands yet).
   * The approval is removed and the spec loses its proofs and added commands. Returns 'plan'
   * when there is no spec with tasks yet, so the caller plans; otherwise the spec waits for
   * approval again ('ready'), or is blocked when it is still not valid ('blocked').
   */
  async withoutProof(id: string): Promise<'plan' | 'ready' | 'blocked'> {
    const f = await this.must(id);
    if (this.busy?.featureId === id || ACTIVE_STATUSES.includes(f.status)) throw new Error('The feature is busy. Wait for it to stop, or cancel it first.');
    if (f.status === 'passed') throw new Error('This feature has passed: it is already proven.');
    if (f.skipProof) throw new Error('This feature is already implemented without proof.');
    const { spec } = await this.readSpec(id);
    await this.update(f, { skipProof: true, approval: undefined, reason: undefined, budgetExhausted: undefined });
    this.status(id, NO_PROOF_NOTE);
    if (!spec || spec.tasks.length === 0) return 'plan';
    const stripped = withoutProofs(spec);
    await this.d.store.writeSpec(id, stripped);
    await this.writeOpenSpec(id).catch((err: Error) => this.d.log?.(`OpenSpec copy of ${id} not written: ${err.message}`));
    const { ks, setups } = await this.context();
    const errors = validateSpec(stripped, ks, setups, { skipProof: true });
    if (errors.length) {
      await this.update(f, { status: 'blocked', reason: `The spec is not valid: ${errors.join(' ')} Edit the spec or re-plan with feedback.` });
      return 'blocked';
    }
    await this.update(f, { status: 'awaiting-approval' });
    return 'ready';
  }

  /**
   * Turns proof back on for a feature implemented without it, and re-plans: the spec gains a
   * proof for every criterion, plus tasks for the tests that are still missing. Tasks already
   * done keep their IDs, so they are not run again.
   */
  async addProof(id: string): Promise<void> {
    const f = await this.must(id);
    if (!f.skipProof) throw new Error('This feature is already implemented with proof.');
    if (this.busy) throw new Error(this.busy.featureId === id ? 'This feature is already running.' : 'Another feature is running. Kode-S runs one feature at a time.');
    const { ks, setups } = await this.context();
    const notSetUp = Object.keys(ks.folders).filter((a) => !setups[a]);
    if (notSetUp.length) throw new Error(`Set up these folders before adding proof: ${notSetUp.join(', ')}. Proof needs their build and test commands.`);
    const { spec } = await this.readSpec(id);
    const done = (spec?.tasks ?? []).filter((t) => f.runs.some((r) => r.kind === 'task' && r.taskId === t.id && r.status === 'completed')).map((t) => t.id);
    await this.update(f, { skipProof: false, approval: undefined, reason: undefined });
    const feedback = [
      'Prove this feature now: add a proof for every criterion, using the folder commands that write a test report (add a command under "setup" only where a folder has a runner but no command for it).',
      done.length
        ? `Tasks ${done.join(', ')} are already implemented. Keep them in the spec unchanged, with the same IDs (Kode-S does not run them again), check what they built, and add new tasks with new IDs only for the tests and changes still needed to prove the criteria.`
        : 'No task has been implemented yet.',
    ].join(' ');
    await this.plan(id, feedback);
  }

  /** Runs the planner read-only and stores a spec awaiting approval. */
  async plan(id: string, feedback?: string): Promise<void> {
    await this.exclusive(id, async (busy) => {
      const f = await this.must(id);
      const { ks, setups } = await this.context();
      const proofOpts = { skipProof: !!f.skipProof };
      const notSetUp = Object.keys(ks.folders).filter((a) => !setups[a]);
      if (Object.keys(ks.folders).length === 0) throw new StopError('blocked', 'The kodespace has no folders.');
      // Proof needs every folder's commands. Without proof, Kode-S runs nothing, so none are needed.
      if (notSetUp.length && !f.skipProof) {
        throw new StopError('blocked', `Set up these folders before planning: ${notSetUp.join(', ')}. Or continue without proof.`);
      }
      const previous = feedback ? (await this.readSpec(id)).spec : undefined;
      if (feedback) this.entry(id, 'user', feedback);
      await this.update(f, { status: 'planning', reason: undefined, approval: undefined, feedback });
      this.status(id, feedback ? 'Re-planning with your feedback' : 'Claude is reading the code to plan the feature');

      const [firstAlias, ...rest] = Object.keys(ks.folders);
      const configs: Record<string, FolderConfigInfo | undefined> = {};
      for (const [alias, folder] of Object.entries(ks.folders)) configs[alias] = await folderClaudeConfig(folder.path);
      // What exists today, built locally: the planner starts from it instead of exploring.
      this.status(id, 'Indexing the folders (project map and existing tests)');
      const { texts: contexts, inventories } = await this.folderContexts(ks, setups, Object.keys(ks.folders), PLANNING_BUDGET_CHARS);
      const mapped = Object.entries(contexts).filter(([, t]) => t);
      if (mapped.length) this.status(id, `Project maps ready: ${mapped.map(([a, t]) => `${a} (~${Math.round(t!.length / 4)} tokens)`).join(', ')}`);
      const base = { kind: 'plan' as RunKind, folderAlias: firstAlias, otherAliases: rest, agentName: 'planner', mode: 'read-only' as const, ks, setups };
      let result = await this.runAgent(busy, f, { ...base, prompt: planningPrompt(f.description, ks, setups, feedback, previous, configs, contexts, proofOpts) });
      if (result.status !== 'completed') throw this.runStop(result, 'Planning');

      // Kode-S checks the spec against the folders as they are, and sends the planner back to fix
      // what can't be approved (an unknown command, a criterion without proof, …) before blocking.
      for (let attempt = 0; ; attempt++) {
        let spec: Spec | undefined;
        let problems: string[];
        try {
          spec = parseSpec(result.finalMessage);
          // Proofs the planner wrote anyway are dropped rather than sent back for correction.
          if (f.skipProof) spec = withoutProofs(spec);
          await this.d.store.writeSpec(id, spec);
          await this.writeOpenSpec(id).catch((err: Error) => this.d.log?.(`OpenSpec copy of ${id} not written: ${err.message}`));
          problems = validateSpec(spec, ks, setups, proofOpts);
          if (problems.length === 0) problems = [...inventoryProblems(spec, inventories), ...(await taskFileProblems(spec, ks))];
        } catch (err) {
          problems = [`No spec JSON was found in the answer (${(err as Error).message}).`];
        }
        // No tasks is the planner's answer that nothing needs to change, not a mistake to correct:
        // stop for the user (cancel, or re-plan with feedback) without paying for corrections.
        if (spec && spec.tasks.length === 0) throw new StopError('blocked', nothingToBuild(spec));
        if (spec && problems.length === 0) {
          await this.update(f, { status: 'awaiting-approval', reason: undefined });
          this.status(id, `Spec ready: ${spec.title}`);
          return;
        }
        if (attempt >= MAX_SPEC_CORRECTIONS) {
          throw new StopError(
            'blocked',
            spec ? `The spec is not valid: ${problems.join(' ')} Edit the spec or re-plan with feedback.` : `Claude did not return a spec: ${problems.join(' ')}`,
          );
        }
        this.status(id, `The spec can't be approved yet (${problems.length} problem${problems.length === 1 ? '' : 's'}); asking Claude to correct it`);
        for (const p of problems) this.entry(id, 'status', `Spec check: ${p}`);
        const sessionId = [...(await this.must(id)).runs].reverse().find((r) => r.kind === 'plan')?.sessionId;
        result = await this.runAgent(busy, f, {
          ...base,
          prompt: sessionId
            ? specCorrectionPrompt(problems, proofOpts)
            : planningPrompt(f.description, ks, setups, `${feedback ? `${feedback}\n\n` : ''}Kode-S rejected the last spec:\n${problems.map((p) => `- ${p}`).join('\n')}`, spec, configs, contexts, proofOpts),
          resumeSessionId: sessionId,
        });
        if (result.status !== 'completed') throw this.runStop(result, 'Planning');
      }
    });
  }

  // ---------------------------------------------------------------- spec and approval

  /** The spec as an OpenSpec change, with tasks and proofs checked off as they are done and pass. */
  async openSpec(id: string): Promise<OpenSpecChange | undefined> {
    const f = await this.getFeature(id);
    const { spec } = await this.readSpec(id);
    if (!f || !spec) return undefined;
    return renderOpenSpec(spec, {
      description: f.description,
      taskDone: (taskId) => f.runs.some((r) => r.kind === 'task' && r.taskId === taskId && r.status === 'completed'),
      proven: (criterion) => {
        const results = f.proof?.proofs.filter((p) => p.criterion === criterion) ?? [];
        return results.length > 0 && results.every((p) => p.passed);
      },
    });
  }

  /** Refreshes the OpenSpec copy kept next to spec.json; returns its change folder. */
  async writeOpenSpec(id: string): Promise<string | undefined> {
    const change = await this.openSpec(id);
    return change && this.d.store.writeOpenSpec(id, change);
  }

  /** Saves a changed spec (for example a different agent on a task) and re-checks approval. */
  async saveSpec(id: string, spec: Spec): Promise<void> {
    await this.d.store.writeSpec(id, spec);
    await this.specChanged(id);
  }

  async setTaskAgent(id: string, taskId: string, agent: string): Promise<void> {
    const { spec } = await this.readSpec(id);
    if (!spec) throw new Error('The feature has no spec.');
    const task = spec.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Unknown task ${taskId}.`);
    task.agent = agent;
    await this.saveSpec(id, spec);
  }

  /**
   * Called when spec.json, a folder setup or an agent changed. A changed hash removes the
   * approval; a passed feature becomes stale.
   */
  async specChanged(id: string): Promise<void> {
    const f = await this.getFeature(id);
    if (!f || ACTIVE_STATUSES.includes(f.status)) return;
    await this.writeOpenSpec(id).catch((err: Error) => this.d.log?.(`OpenSpec copy of ${id} not written: ${err.message}`));
    const { spec, error } = await this.readSpec(id);
    const { ks, setups } = await this.context();
    if (!spec) {
      if (error && f.status !== 'cancelled') await this.update(f, { status: 'blocked', reason: error, approval: undefined });
      return;
    }
    const proofOpts = { skipProof: !!f.skipProof };
    const hash = approvalHash(spec, ks, setups, proofOpts);
    if (f.approval && f.approval.hash === hash) return;
    if (f.status === 'passed') {
      await this.update(f, { status: 'stale', reason: 'The spec or folder setup changed after the feature passed. Approve again and continue to re-verify.', approval: undefined });
      return;
    }
    if (f.status === 'cancelled') return;
    if (spec.tasks.length === 0) {
      const reason = nothingToBuild(spec);
      if (f.status !== 'blocked' || f.reason !== reason || f.approval) await this.update(f, { status: 'blocked', reason, approval: undefined });
      return;
    }
    const errors = validateSpec(spec, ks, setups, proofOpts);
    if (errors.length) {
      await this.update(f, { status: 'blocked', reason: `The spec is not valid: ${errors.join(' ')}`, approval: undefined });
    } else if (f.approval || f.status === 'blocked' || f.status === 'failed' || f.status === 'awaiting-approval' || f.status === 'stale') {
      await this.update(f, {
        status: 'awaiting-approval',
        reason: f.approval ? 'The spec, a folder setup or an agent changed. Review and approve again.' : undefined,
        approval: undefined,
      });
    }
  }

  async specChangedAll(): Promise<void> {
    for (const f of await this.listFeatures()) await this.specChanged(f.id);
  }

  /** Records the approval hash. Approving does not start work. */
  async approve(id: string): Promise<void> {
    const f = await this.must(id);
    if (ACTIVE_STATUSES.includes(f.status)) throw new Error('The feature is busy.');
    const { spec, error } = await this.readSpec(id);
    if (!spec) throw new Error(error ?? 'The feature has no spec yet.');
    const ctx = await this.context();
    const proofOpts = { skipProof: !!f.skipProof };
    const errors = validateSpec(spec, ctx.ks, ctx.setups, proofOpts);
    if (errors.length) throw new Error(`The spec is not valid: ${errors.join(' ')}`);
    // Approving the spec approves the proof commands it adds: save them to the folder setups.
    const additions = f.skipProof ? {} : setupAdditions(spec, ctx.setups);
    for (const [alias, setup] of Object.entries(additions)) {
      await this.d.store.writeSetup(alias, setup);
      const added = (spec.setup ?? []).filter((c) => c.folder === alias).map((c) => `"${c.name}" (${c.run.join(' ')})`);
      this.entry(id, 'status', `Added to the setup of ${alias}: ${added.join(', ')}`);
    }
    if (Object.keys(additions).length) this.setupsChanged.fire(Object.keys(additions));
    const { ks, setups } = Object.keys(additions).length ? await this.context() : ctx;
    const hash = approvalHash(spec, ks, setups, proofOpts);
    const sameApproval = f.approval?.hash === hash;
    await this.update(f, {
      status: f.status === 'passed' || f.status === 'implemented' ? f.status : 'approved',
      approval: { hash, at: nowIso() },
      reason: undefined,
      // The repair budget is per approval.
      repairs: sameApproval ? f.repairs : [],
    });
  }

  // ---------------------------------------------------------------- implement, continue

  /** Implement or Continue: runs unfinished tasks in order, then proof and repair. */
  async implement(id: string): Promise<void> {
    await this.exclusive(id, async (busy) => {
      let f = await this.must(id);
      const { spec, ks, setups } = await this.checkApproval(f);
      await this.update(f, { status: 'implementing', reason: undefined, budgetExhausted: false });
      const proofOpts = { skipProof: !!f.skipProof };

      // Without proof Kode-S runs no commands at all, not even the dependency check.
      if (!f.skipProof) await this.ensureDependencies(busy, f, spec, ks, setups);

      for (const task of spec.tasks) {
        f = await this.must(id);
        if (f.runs.some((r) => r.kind === 'task' && r.taskId === task.id && r.status === 'completed')) continue;
        await this.checkApproval(f);
        const handoffs = spec.tasks
          .map((t) => {
            const done = f.runs.find((r) => r.kind === 'task' && r.taskId === t.id && r.status === 'completed');
            return done ? { taskId: t.id, folder: t.folder, handoff: done.handoff ?? '' } : undefined;
          })
          .filter((h): h is { taskId: string; folder: string; handoff: string } => !!h);
        const previous = [...f.runs].reverse().find((r) => r.kind === 'task' && r.taskId === task.id);
        const resumeSessionId = previous?.sessionId && previous.status !== 'completed' ? previous.sessionId : undefined;
        const others = Object.keys(ks.folders).filter((a) => a !== task.folder);
        this.status(id, `Task ${task.id} in ${task.folder}: ${task.title}`);

        const base = { kind: 'task' as RunKind, taskId: task.id, folderAlias: task.folder, otherAliases: others, agentName: task.agent, mode: 'write' as const, ks, setups };
        const claude = await folderClaudeConfig(ks.folders[task.folder]?.path);
        // The task's folder map, with the planner's files for this task first.
        const folderContext = resumeSessionId
          ? undefined
          : (await this.folderContexts(ks, setups, [task.folder], TASK_BUDGET_CHARS, { [task.folder]: (task.files ?? []).map((x) => x.path) })).texts[task.folder];
        let result = await this.runAgent(busy, f, {
          ...base,
          prompt: resumeSessionId
            ? 'Your previous run on this task was interrupted. Continue where you stopped and complete the task. End with a HANDOFF: line.'
            : taskPrompt(spec, task, ks, handoffs, undefined, folderContext, claude, proofOpts),
          resumeSessionId,
        });
        if (resumeSessionId && result.status === 'failed' && !result.finalMessage) {
          // The session is gone: start a new one told to finish the partial work.
          const fresh = (await this.folderContexts(ks, setups, [task.folder], TASK_BUDGET_CHARS, { [task.folder]: (task.files ?? []).map((x) => x.path) })).texts[task.folder];
          result = await this.runAgent(busy, f, {
            ...base,
            prompt: taskPrompt(spec, task, ks, handoffs, 'An earlier attempt at this task was interrupted and may have left partial changes. Inspect the folder and complete the work.', fresh, claude, proofOpts),
          });
        }
        if (result.status !== 'completed') throw this.runStop(result, `Task ${task.id}`);
      }

      if (f.skipProof) {
        f = await this.must(id);
        await this.update(f, { status: 'implemented', reason: undefined });
        this.status(id, 'Implemented: every task is done. It was implemented without proof, so nothing was verified.');
        return;
      }
      await this.proveAndRepair(busy, id, spec, ks, setups);
    });
  }

  /** Whether Fix applies: the feature is approved, not running, and its last proof failed. */
  async canFix(id: string): Promise<boolean> {
    const f = await this.getFeature(id);
    return !!f && !!f.approval && !!f.proof && !f.proof.passed && !ACTIVE_STATUSES.includes(f.status) && f.status !== 'passed';
  }

  /**
   * Fix: one targeted diagnose-and-fix for the failures of the last proof, optionally guided by
   * the user's note, then one proof run. Nothing else is redone and no automatic cycles follow.
   */
  async fix(id: string, note?: string): Promise<void> {
    if (!(await this.canFix(id))) throw new Error('Fix needs an approved feature whose last proof failed. Use Continue to finish unfinished tasks.');
    await this.exclusive(id, async (busy) => {
      const f = await this.must(id);
      const { spec, ks, setups } = await this.checkApproval(f);
      const trimmed = note?.trim() || undefined;
      if (trimmed) this.entry(id, 'user', trimmed);
      await this.update(f, { budgetExhausted: false });
      await this.repairCycle(busy, id, spec, ks, setups, f.proof!, { note: trimmed, requested: true });
      await this.proveAndRepair(busy, id, spec, ks, setups, false);
    });
  }

  async raiseBudget(id: string, newBudgetUsd: number): Promise<void> {
    const f = await this.must(id);
    if (!(newBudgetUsd > f.costUsd)) throw new Error(`The new budget must be more than the $${f.costUsd.toFixed(2)} already spent.`);
    await this.update(f, { budgetUsd: newBudgetUsd, budgetExhausted: false });
  }

  async cancel(id: string): Promise<void> {
    if (this.busy?.featureId === id) {
      this.busy.cancelReason = 'user';
      this.busy.abort.abort();
      await this.busy.run?.cancel('Cancelled by the user');
      return;
    }
    const f = await this.must(id);
    if (f.status !== 'passed') await this.update(f, { status: 'cancelled', reason: 'Cancelled by you.' });
  }

  /** Stops everything (window closing). */
  async dispose(): Promise<void> {
    if (this.busy) {
      this.busy.cancelReason = 'user';
      this.busy.abort.abort();
      await this.busy.run?.cancel('VS Code is closing').catch(() => undefined);
    }
    this.d.runner.killAll();
  }

  /** A passed feature whose source changed since the proof becomes stale. */
  async checkStale(id: string): Promise<boolean> {
    const f = await this.getFeature(id);
    if (!f || f.status !== 'passed' || !f.proof) return false;
    const { ks, setups } = await this.context();
    for (const [alias, fp] of Object.entries(f.proof.fingerprints)) {
      const folder = ks.folders[alias];
      const setup = setups[alias];
      if (!folder || !setup) continue;
      const now = await this.d.proof.folderFingerprint(folder.path, setup);
      if (now !== fp) {
        await this.update(f, { status: 'stale', reason: `The source in ${alias} changed after the feature passed. Continue to verify again.` });
        return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------- requests

  /** A decision is accepted only for a request that is still pending, and only once (feature or chat). */
  decide(requestId: string, decision: Decision): boolean {
    return this.broker.decide(requestId, decision);
  }

  // ---------------------------------------------------------------- try commands (folder setup)

  /** Runs the dependency check (install only if it fails) and the verify commands once. */
  async tryCommands(
    folderPath: string,
    setup: FolderSetup,
    onOutput: (text: string) => void,
    signal?: AbortSignal,
  ): Promise<{ installs: number; outcomes: CommandOutcome[] }> {
    const outcomes: CommandOutcome[] = [];
    const run = async (name: string): Promise<CommandOutcome> => {
      const cmd = setup.commands[name];
      onOutput(`\n$ ${cmd.run.join(' ')}\n`);
      const r = await this.d.runner.run({
        cwd: folderPath,
        args: cmd.run,
        env: cmd.env,
        timeoutSeconds: cmd.timeout_seconds,
        signal,
        onOutput: (t) => onOutput(this.d.redactor.redact(t)),
      });
      const o: CommandOutcome = { folder: folderPath, command: name, exitCode: r.exitCode, passed: r.exitCode === 0, timedOut: r.timedOut, outputTail: tail(this.d.redactor.redact(r.output), 2000) };
      onOutput(`→ ${name}: ${o.passed ? 'ok' : r.error ?? `exit code ${r.exitCode}`}\n`);
      outcomes.push(o);
      return o;
    };
    let installs = 0;
    if (setup.dependencies) {
      const check = await run(setup.dependencies.check);
      if (!check.passed && !signal?.aborted) {
        installs++;
        await run(setup.dependencies.install);
        await run(setup.dependencies.check);
      }
    }
    for (const v of setup.verify) {
      if (signal?.aborted) break;
      await run(v);
    }
    return { installs, outcomes };
  }

  // ---------------------------------------------------------------- project context (maps and test inventory)

  private mapCache = new Map<string, { key: string; map: ProjectMap }>();
  private mapBuilds = new Map<string, Promise<ProjectMap | undefined>>();

  /**
   * The folder's project map, rebuilt only when its source changed (keyed by the folder
   * fingerprint). Returns undefined when it can't be built in time; planning then goes without.
   */
  async projectMap(alias: string, folderPath: string, setup: FolderSetup | undefined, timeoutMs = 30000): Promise<ProjectMap | undefined> {
    const running = this.mapBuilds.get(alias);
    if (running) return running;
    const work = (async () => {
      const reports = Object.values(setup?.commands ?? {})
        .map((c) => c.report)
        .filter((r): r is string => !!r);
      const key = `${MAP_VERSION}:${await this.d.proof.folderFingerprint(folderPath, setup ?? { commands: {}, verify: [] }).catch(() => reports.join(','))}`;
      const mem = this.mapCache.get(alias);
      if (mem?.key === key) return mem.map;
      const file = this.d.store.contextFile(alias, 'map');
      const stored = await this.d.store.readJson<{ key: string; map: ProjectMap }>(file);
      if (stored?.key === key && stored.map?.version === MAP_VERSION) {
        this.mapCache.set(alias, stored);
        return stored.map;
      }
      const map = await buildProjectMap(folderPath);
      this.mapCache.set(alias, { key, map });
      await this.d.store.writeJson(file, { key, map }).catch(() => undefined);
      return map;
    })();
    const timed = Promise.race([work, new Promise<undefined>((r) => setTimeout(() => r(undefined), timeoutMs))]).catch((err) => {
      this.d.log?.(`Project map of ${alias} failed: ${(err as Error).message}`);
      return undefined;
    });
    this.mapBuilds.set(alias, timed);
    try {
      return await timed;
    } finally {
      this.mapBuilds.delete(alias);
    }
  }

  /**
   * The tests each proof command reports today: from the newest report Kode-S stored for that
   * command (a proof, or Collect test inventory), plus test IDs read from source.
   */
  async folderInventory(alias: string, setup: FolderSetup | undefined, map: ProjectMap | undefined): Promise<FolderInventory> {
    const commands: Record<string, CommandInventory> = {};
    const collected = await this.d.store.readJson<Record<string, CommandInventory>>(this.d.store.contextFile(alias, 'inventory'));
    for (const [name, c] of Object.entries(collected ?? {})) if (setup?.commands[name]?.report) commands[name] = c;
    for (const f of await this.listFeatures()) {
      const proof = f.proof;
      if (!proof) continue;
      for (const p of proof.proofs) {
        if (p.folder !== alias || !p.reportCopy || !setup?.commands[p.command]?.report) continue;
        if (commands[p.command] && commands[p.command].at >= proof.at) continue;
        try {
          const text = await fs.readFile(p.reportCopy, 'utf8');
          commands[p.command] = inventoryFromReport(p.command, text, setup.commands[p.command].report_format, proof.at, 'report');
        } catch {
          /* the stored report is gone */
        }
      }
    }
    return { commands, fromSource: map?.tests ?? [] };
  }

  /** Runs each of the folder's commands that write a report once, and stores the tests they report. */
  async collectTestInventory(alias: string, onOutput: (text: string) => void, signal?: AbortSignal): Promise<Record<string, CommandInventory>> {
    if (this.busy) throw new Error('A feature is running. Collect the test inventory when it has finished.');
    const { ks, setups } = await this.context();
    const folder = ks.folders[alias];
    const setup = setups[alias];
    if (!folder || !setup) throw new Error(`Set up the folder "${alias}" first.`);
    const file = this.d.store.contextFile(alias, 'inventory');
    const out = (await this.d.store.readJson<Record<string, CommandInventory>>(file)) ?? {};
    for (const [name, cmd] of Object.entries(setup.commands)) {
      if (!cmd.report || signal?.aborted) continue;
      const reportPath = path.resolve(folder.path, cmd.report);
      await fs.rm(reportPath, { force: true, recursive: true }).catch(() => undefined);
      onOutput(`\n$ ${cmd.run.join(' ')}\n`);
      const r = await this.d.runner.run({ cwd: folder.path, args: cmd.run, env: cmd.env, timeoutSeconds: cmd.timeout_seconds, signal, onOutput: (t) => onOutput(this.d.redactor.redact(t)) });
      try {
        const text = await readReportText(reportPath);
        out[name] = inventoryFromReport(name, text, cmd.report_format, nowIso(), 'collected');
        onOutput(`→ ${name}: ${out[name].ids.length} tests (${out[name].passed} passed, ${out[name].failed} failed)\n`);
      } catch (err) {
        onOutput(`→ ${name}: no readable report at ${cmd.report} (exit ${r.exitCode}${(err as Error).message ? `; ${(err as Error).message}` : ''})\n`);
      }
    }
    await this.d.store.writeJson(file, out);
    return out;
  }

  /** The project maps (and test inventories) of the given folders, rendered for a chat prompt. */
  /** The model IDs the runtime offers (cached for ten minutes), or undefined when it can't tell. For chats. */
  knownModelIds(): Promise<string[] | undefined> {
    return this.knownModels();
  }

  async contextTexts(aliases: string[], budgetChars: number): Promise<Record<string, string | undefined>> {
    const { ks, setups } = await this.context();
    return (await this.folderContexts(ks, setups, aliases, budgetChars)).texts;
  }

  /** Maps and inventories of the given folders, rendered for a prompt within a size budget. */
  private async folderContexts(
    ks: Kodespace,
    setups: Record<string, FolderSetup | undefined>,
    aliases: string[],
    budgetChars: number,
    focus: Record<string, string[]> = {},
  ): Promise<{ texts: Record<string, string | undefined>; inventories: Record<string, FolderInventory | undefined> }> {
    const texts: Record<string, string | undefined> = {};
    const inventories: Record<string, FolderInventory | undefined> = {};
    for (const alias of aliases) {
      const folder = ks.folders[alias];
      if (!folder) continue;
      const map = await this.projectMap(alias, folder.path, setups[alias]);
      const inv = await this.folderInventory(alias, setups[alias], map).catch(() => undefined);
      inventories[alias] = inv;
      texts[alias] = map || inv ? renderFolderContext(alias, map, inv, budgetChars, focus[alias]) : undefined;
    }
    return { texts, inventories };
  }

  // ================================================================ internals

  private async context(): Promise<{ ks: Kodespace; setups: Record<string, FolderSetup | undefined> }> {
    const ks = (await this.d.store.readKodespace()) ?? { name: 'kodespace', folders: {}, agents: {} };
    const setups: Record<string, FolderSetup | undefined> = {};
    for (const alias of Object.keys(ks.folders)) setups[alias] = await this.d.store.readSetup(alias);
    return { ks, setups };
  }

  private async checkApproval(f: Feature): Promise<{ spec: Spec; ks: Kodespace; setups: Record<string, FolderSetup | undefined> }> {
    const { spec, error } = await this.readSpec(f.id);
    if (!spec) throw new StopError('blocked', error ?? 'The feature has no spec.');
    const { ks, setups } = await this.context();
    if (!f.approval) throw new StopError('awaiting-approval', 'Approve the spec before implementing.');
    if (approvalHash(spec, ks, setups, { skipProof: !!f.skipProof }) !== f.approval.hash) {
      throw new StopError('awaiting-approval', 'The spec, a folder setup or an agent changed after approval. Review and approve again.');
    }
    return { spec, ks, setups };
  }

  private async ensureDependencies(busy: Busy, f: Feature, spec: Spec, ks: Kodespace, setups: Record<string, FolderSetup | undefined>): Promise<void> {
    for (const alias of specFolders(spec)) {
      const setup = setups[alias];
      const folder = ks.folders[alias];
      if (!setup || !folder || !setup.dependencies) continue;
      const check = await this.runCommand(busy, f.id, alias, folder.path, setup, setup.dependencies.check);
      if (check.passed) continue;
      this.status(f.id, `Installing dependencies in ${alias}`);
      await this.runCommand(busy, f.id, alias, folder.path, setup, setup.dependencies.install);
      const again = await this.runCommand(busy, f.id, alias, folder.path, setup, setup.dependencies.check);
      if (!again.passed) throw new StopError('blocked', `Dependencies in ${alias} are not healthy after install ("${setup.dependencies.check}" still fails).`);
    }
  }

  private async runCommand(busy: Busy, featureId: string, alias: string, folderPath: string, setup: FolderSetup, name: string): Promise<CommandOutcome> {
    const cmd = setup.commands[name];
    if (!cmd) return { folder: alias, command: name, exitCode: null, passed: false, outputTail: `Unknown command "${name}".` };
    this.entry(featureId, 'command', `${alias}$ ${cmd.run.join(' ')}`);
    const r = await this.d.runner.run({
      cwd: folderPath,
      args: cmd.run,
      env: cmd.env,
      timeoutSeconds: cmd.timeout_seconds,
      signal: busy.abort.signal,
      onOutput: (t) => this.entry(featureId, 'output', t, alias, true),
    });
    if (r.cancelled) throw this.cancelStop(busy);
    const passed = r.exitCode === 0;
    this.entry(featureId, 'command', `${alias}: ${name} → ${passed ? 'exit 0' : r.error ?? `exit ${r.exitCode}`}`);
    return { folder: alias, command: name, exitCode: r.exitCode, passed, timedOut: r.timedOut, outputTail: tail(this.d.redactor.redact(r.output)) };
  }

  /** Runs verify commands and proofs. Commands used by a proof run once, as the proof. */
  private async prove(busy: Busy, f: Feature, spec: Spec, ks: Kodespace, setups: Record<string, FolderSetup | undefined>): Promise<ProofRecord> {
    const verify: CommandOutcome[] = [];
    const proofs: ProofResult[] = [];
    const fingerprints: Record<string, string> = {};
    let reason: string | undefined;

    for (const alias of specFolders(spec)) {
      const setup = setups[alias]!;
      const folderPath = ks.folders[alias].path;
      const proofCommands = [...new Set(spec.proofs.filter((p) => p.folder === alias).map((p) => p.command))];
      for (const name of setup.verify) {
        if (proofCommands.includes(name)) continue;
        verify.push(await this.runCommand(busy, f.id, alias, folderPath, setup, name));
      }
      const seen: string[] = [];
      for (const command of proofCommands) {
        const group = spec.proofs.filter((p) => p.folder === alias && p.command === command);
        const tests = [...new Set(group.flatMap((p) => p.tests))];
        this.entry(f.id, 'command', `${alias}$ ${setup.commands[command]?.run.join(' ')}  (proof: ${group.map((g) => `${g.criterion}/${g.kind}`).join(', ')})`);
        const r = await this.d.proof.runProof({
          criterion: '',
          folderAlias: alias,
          folderPath,
          setup,
          command,
          kind: group[0].kind,
          tests,
          signal: busy.abort.signal,
          onOutput: (t) => this.entry(f.id, 'output', t, alias, true),
          keepReport: (p) => this.d.store.copyReport(f.id, p),
        });
        if (busy.abort.signal.aborted) throw this.cancelStop(busy);
        seen.push(r.fingerprint);
        if (setup.verify.includes(command)) {
          verify.push({ folder: alias, command, exitCode: r.exitCode, passed: r.exitCode === 0, outputTail: r.outputTail });
        }
        const sourceChanged = r.reason?.startsWith('The source changed') ?? false;
        for (const p of group) {
          const tests = r.tests.filter((t) => p.tests.includes(t.id));
          const passed = !sourceChanged && tests.length > 0 && tests.every((t) => t.status === 'passed');
          proofs.push({
            criterion: p.criterion,
            folder: alias,
            command,
            kind: p.kind,
            passed,
            tests,
            reason: passed ? undefined : r.reason,
            exitCode: r.exitCode,
            reportCopy: r.reportCopy,
            outputTail: this.d.redactor.redact(r.outputTail ?? ''),
          });
          this.entry(f.id, 'command', `${p.criterion} (${p.kind === 'ui' ? 'UI automation' : 'integration'}): ${proofs[proofs.length - 1].passed ? 'passed' : `failed: ${r.reason ?? ''}`}`);
        }
      }
      const final = await this.d.proof.folderFingerprint(folderPath, setup);
      if (seen.some((s) => s && s !== final)) {
        reason = `The source in ${alias} changed during proof.`;
      }
      fingerprints[alias] = final;
    }
    const passed = !reason && verify.every((v) => v.passed) && proofs.length > 0 && proofs.every((p) => p.passed) && spec.criteria.every((c) => proofs.some((p) => p.criterion === c.id && p.passed));
    if (!passed && !reason) {
      const failures = [
        ...verify.filter((v) => !v.passed).map((v) => `${v.folder}: ${v.command} failed (exit ${v.exitCode})`),
        ...proofs.filter((p) => !p.passed).map((p) => `${p.criterion}: ${p.reason ?? 'failed'}`),
      ];
      reason = failures.join('; ');
    }
    return { at: nowIso(), passed, verify, proofs, fingerprints, reason };
  }

  private async proveAndRepair(busy: Busy, id: string, spec: Spec, ks: Kodespace, setups: Record<string, FolderSetup | undefined>, autoRepair = true): Promise<void> {
    const automatic = (f: Feature) => f.repairs.filter((r) => !r.requested).length;
    for (;;) {
      let f = await this.must(id);
      this.status(id, 'Verifying: running build and tests');
      await this.update(f, { status: 'verifying' });
      const record = await this.prove(busy, f, spec, ks, setups);
      f = await this.must(id);
      const last = f.repairs[f.repairs.length - 1];
      if (last?.outcome === 'pending') last.outcome = record.passed ? 'passed' : 'failed';
      if (record.passed) {
        await this.update(f, { status: 'passed', proof: record, reason: undefined, repairs: f.repairs });
        this.status(id, 'Passed: every criterion is proven');
        return;
      }
      await this.update(f, { proof: record, repairs: f.repairs });

      if (!autoRepair) {
        throw new StopError('failed', `The fix did not make the proof pass: ${record.reason ?? ''} Describe what to fix and use Fix again, or re-plan.`);
      }
      const limit = repairLimit(this.d.settings().maxRepairCycles);
      if (automatic(f) >= limit) throw new StopError('failed', repairsExhausted(limit, record.reason));
      await this.repairCycle(busy, id, spec, ks, setups, record);
    }
  }

  private async repairCycle(
    busy: Busy,
    id: string,
    spec: Spec,
    ks: Kodespace,
    setups: Record<string, FolderSetup | undefined>,
    record: ProofRecord,
    user: { note?: string; requested?: boolean } = {},
  ): Promise<void> {
    let f = await this.must(id);
    const cycle = f.repairs.length + 1;
    const limit = repairLimit(this.d.settings().maxRepairCycles);
    const label = user.requested ? `Fix ${cycle}` : `Repair ${f.repairs.filter((r) => !r.requested).length + 1}/${limit}`;
    const failures = failureList(record.verify, record.proofs);
    await this.update(f, { status: 'repairing' });
    this.status(id, `${label}: diagnosing ${failures.length} failure${failures.length === 1 ? '' : 's'}`);
    await this.checkApproval(f);

    const failingAlias = record.proofs.find((p) => !p.passed)?.folder ?? record.verify.find((v) => !v.passed)?.folder ?? specFolders(spec)[0];
    const diag = await this.runAgent(busy, f, {
      kind: 'diagnose',
      folderAlias: failingAlias,
      otherAliases: Object.keys(ks.folders).filter((a) => a !== failingAlias),
      agentName: 'diagnoser',
      prompt: diagnosisPrompt(spec, record.verify, record.proofs, f.repairs, user.note, await folderClaudeConfig(ks.folders[failingAlias]?.path)),
      mode: 'read-only',
      ks,
      setups,
    });
    if (diag.status !== 'completed') throw this.runStop(diag, 'Diagnosis');
    let d;
    try {
      d = parseDiagnosis(diag.finalMessage);
    } catch (err) {
      d = { diagnosis: diag.finalMessage.slice(0, 2000), strategy: '', folder: failingAlias, instructions: '' };
      f = await this.must(id);
      f.repairs.push({ cycle, diagnosis: d.diagnosis, strategy: `(no usable diagnosis: ${(err as Error).message})`, folder: failingAlias, outcome: 'rejected', note: user.note, requested: user.requested });
      await this.update(f, { repairs: f.repairs });
      if (user.requested) throw new StopError('failed', 'The diagnosis did not return a usable fix. Describe the problem in more detail and use Fix again.');
      return;
    }
    if (!ks.folders[d.folder]) d.folder = failingAlias;
    f = await this.must(id);
    // A fix the user asked for is guided by their note, so it may revisit an earlier strategy.
    if (!user.requested && isRepeatedStrategy(d.strategy, f.repairs.map((r) => r.strategy))) {
      f.repairs.push({ cycle, diagnosis: d.diagnosis, strategy: d.strategy, folder: d.folder, outcome: 'rejected' });
      await this.update(f, { repairs: f.repairs });
      this.entry(id, 'status', `${label} rejected: it repeats an earlier strategy.`);
      if (f.repairs.filter((r) => !r.requested).length >= limit) throw new StopError('failed', repairsExhausted(limit, record.reason));
      return this.repairCycle(busy, id, spec, ks, setups, record);
    }
    f.repairs.push({ cycle, diagnosis: d.diagnosis, strategy: d.strategy, folder: d.folder, outcome: 'pending', note: user.note, requested: user.requested });
    await this.update(f, { repairs: f.repairs });

    this.status(id, `${label}: fixing in ${d.folder}: ${d.strategy}`);
    const agentName = [...spec.tasks].reverse().find((t) => t.folder === d.folder)?.agent ?? 'coder';
    // The fix continues the session that last worked in this folder with this agent (its task, or
    // an earlier fix), which already knows the code. A new session is used when there is none or it is gone.
    const continueFrom = repairSession(f.runs, d.folder, agentName);
    const claude = await folderClaudeConfig(ks.folders[d.folder]?.path);
    const base = { kind: 'fix' as RunKind, folderAlias: d.folder, otherAliases: Object.keys(ks.folders).filter((a) => a !== d.folder), agentName, mode: 'write' as const, ks, setups };
    let fix = await this.runAgent(busy, f, {
      ...base,
      prompt: fixPrompt(spec, d, cycle, failures, user.note, claude, { continued: !!continueFrom }),
      resumeSessionId: continueFrom,
    });
    if (continueFrom && fix.status === 'failed' && !fix.finalMessage && !busy.cancelReason) {
      this.status(id, `${label}: the earlier session could not be continued; fixing in a new session`);
      fix = await this.runAgent(busy, await this.must(id), { ...base, prompt: fixPrompt(spec, d, cycle, failures, user.note, claude) });
    }
    if (fix.status !== 'completed') {
      f = await this.must(id);
      const last = f.repairs[f.repairs.length - 1];
      if (last) last.outcome = 'stopped';
      await this.update(f, { repairs: f.repairs });
      throw this.runStop(fix, label);
    }
  }

  private async runAgent(
    busy: Busy,
    f: Feature,
    o: {
      kind: RunKind;
      taskId?: string;
      folderAlias: string;
      otherAliases: string[];
      agentName: string;
      prompt: string;
      mode: 'read-only' | 'write';
      ks: Kodespace;
      setups: Record<string, FolderSetup | undefined>;
      resumeSessionId?: string;
    },
  ): Promise<AgentRunResult> {
    const agent = o.ks.agents[o.agentName];
    if (!agent) throw new StopError('blocked', `The agent "${o.agentName}" does not exist in the kodespace.`);
    const folder = o.ks.folders[o.folderAlias];
    if (!folder) throw new StopError('blocked', `The folder "${o.folderAlias}" is not in the kodespace.`);

    const known = await this.knownModels();
    const runModel = this.resolveModel(agent.model);
    if (known && known.length > 0 && !known.includes(runModel)) {
      const named = runModel === agent.model ? `"${agent.model}"` : `"${agent.model}" (asked for as "${runModel}")`;
      throw new StopError('blocked', `The agent "${o.agentName}" uses the model ${named}, which the runtime does not offer (${known.join(', ')}). Edit the agent.`);
    }

    const remaining = f.budgetUsd - f.costUsd;
    if (remaining <= 0.0001) throw new StopError('blocked', `The feature budget of $${f.budgetUsd.toFixed(2)} is spent. Raise the budget to continue.`, true);
    // A resumed session reports its cost since the session began, so earlier runs of the
    // same session are subtracted and its limit is raised by the same amount.
    const priorSessionCost = sessionCostSoFar(f.runs, o.resumeSessionId);
    const maxBudgetUsd = Math.min(agent.budget_usd ?? Number.POSITIVE_INFINITY, remaining) + priorSessionCost;
    const timeoutMinutes = agent.timeout_minutes ?? this.d.settings().taskTimeoutMinutes;

    const setup = o.setups[o.folderAlias];
    const allowedCommands = o.mode === 'write' && setup ? Object.values(setup.commands).map((c) => c.run) : [];
    const spec: AgentRunSpec = {
      folder: folder.path,
      otherFolders: o.otherAliases.map((a) => o.ks.folders[a]?.path).filter((p): p is string => !!p),
      prompt: o.prompt,
      mode: o.mode,
      allowedCommands,
      agent: { name: o.agentName, model: agent.model, effort: agent.effort, instructions: agent.instructions },
      maxBudgetUsd,
      timeoutMinutes,
      resumeSessionId: o.resumeSessionId,
      role: f.skipProof ? KODE_S_ROLE_NO_PROOF : KODE_S_ROLE,
    };

    const label = `${o.kind === 'task' ? o.taskId : o.kind} · ${o.folderAlias} · ${o.agentName} (${agent.model}, ${agent.effort})`;
    const record: TaskRun = {
      kind: o.kind,
      taskId: o.taskId,
      agent: o.agentName,
      folder: o.folderAlias,
      model: agent.model,
      effort: agent.effort,
      status: 'running',
      costUsd: 0,
      startedAt: nowIso(),
      sessionId: o.resumeSessionId,
    };
    f = await this.must(f.id);
    f.runs.push(record);
    await this.update(f, { runs: f.runs });
    this.entry(f.id, 'status', `Started ${label}`, label);

    if (busy.abort.signal.aborted) throw this.cancelStop(busy);
    const run = this.d.adapter.start(spec);
    busy.run = run;
    // A cancel that arrived while the run was being set up still stops it.
    if (busy.abort.signal.aborted) void run.cancel('Cancelled');
    const baseCost = f.costUsd;
    run.sessionId.then(
      async (sid) => {
        record.sessionId = sid;
        const cur = await this.must(f.id);
        await this.update(cur, { runs: cur.runs });
      },
      () => undefined,
    );

    // Per-run "allow for this task" memory: exact tool name + input.
    const hosted = this.broker.host(run, {
      ownerId: f.id,
      ownerKind: 'feature',
      folder: folder.path,
      folderAlias: o.folderAlias,
      roots: Object.fromEntries(Object.entries(o.ks.folders).map(([a, x]) => [a, x.path])),
      agent: o.agentName,
      label,
      remembered: new Set<string>(),
      onPending: (pr) => this.entry(f.id, 'request', `Waiting for you: ${describeRequest(pr.request, pr.roots)}`, label),
      onStop: () => {
        busy.cancelReason = 'stop-task';
      },
    });
    let activeMs = 0;
    let lastTick = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      if (hosted.pendingCount() === 0) activeMs += now - lastTick;
      lastTick = now;
      if (activeMs > timeoutMinutes * 60_000 && !busy.cancelReason) {
        busy.cancelReason = 'timeout';
        void run.cancel(`Active-time limit of ${timeoutMinutes} minutes reached`);
      }
    }, 1000);

    const pumpEvents = (async () => {
      for await (const ev of run.events) this.onAgentEvent(f.id, ev, label, baseCost, priorSessionCost);
    })();

    let result: AgentRunResult;
    try {
      result = await run.result;
    } catch (err) {
      result = { status: 'failed', finalMessage: '', costUsd: 0, error: (err as Error).message };
    } finally {
      clearInterval(timer);
    }
    await Promise.race([pumpEvents, new Promise((r) => setTimeout(r, 2000))]);
    await hosted.finish();
    busy.run = undefined;

    if (busy.cancelReason === 'timeout' && result.status === 'cancelled') {
      result = { ...result, status: 'failed', error: `The active-time limit of ${timeoutMinutes} minutes was reached.` };
      record.status = 'timeout';
    } else {
      record.status = result.status === 'completed' ? 'completed' : result.status === 'budget' ? 'budget' : result.status === 'cancelled' ? 'cancelled' : 'failed';
    }
    result = { ...result, costUsd: runCost(result.costUsd, priorSessionCost) };
    record.costUsd = result.costUsd;
    if (result.usage) record.usage = result.usage;
    record.endedAt = nowIso();
    record.error = result.error ? this.d.redactor.redact(result.error) : undefined;
    if (o.kind === 'task' || o.kind === 'fix') record.handoff = this.d.redactor.redact(extractHandoff(result.finalMessage));
    const cur = await this.must(f.id);
    await this.update(cur, { runs: cur.runs, costUsd: round(cur.costUsd + result.costUsd) });
    this.entry(
      f.id,
      'cost',
      `${label}: $${result.costUsd.toFixed(4)}${result.usage ? ` · ${describeUsage(result.usage)}` : ''} · ${result.status}${result.error ? ` (${this.d.redactor.redact(result.error)})` : ''}`,
      label,
    );
    if (result.finalMessage) this.entry(f.id, 'text', result.finalMessage, label);
    return result;
  }

  private onAgentEvent(featureId: string, ev: AgentEvent, label: string, baseCost: number, priorSessionCost = 0): void {
    switch (ev.type) {
      case 'text':
        if (ev.partial) this.entry(featureId, 'text', ev.text, label, true);
        else this.entry(featureId, 'text', ev.text, label);
        break;
      case 'tool':
        this.entry(featureId, 'tool', `${ev.name} ${summarizeInput(ev.input)}`, label);
        break;
      case 'tool-result':
        this.entry(featureId, 'tool-result', `${ev.isError ? '✗ ' : ''}${tail(ev.output, 1500)}`, label);
        break;
      case 'skill':
        this.entry(featureId, 'skill', `Skill: ${ev.name}`, label);
        break;
      case 'usage': {
        const f = this.cache.get(featureId);
        if (f) this.featureChanged.fire({ ...f, costUsd: round(baseCost + runCost(ev.costUsd, priorSessionCost)) });
        break;
      }
      case 'status':
        this.entry(featureId, 'status', ev.text, label);
        break;
    }
  }

  private modelCache: { at: number; ids: string[] | undefined; adapter: AgentAdapter } | undefined;
  private modelLookup: { adapter: AgentAdapter; ids: Promise<string[] | undefined> } | undefined;

  /**
   * Models the runtime offers, cached for ten minutes (a failure too). Unknown when the runtime
   * can't tell or does not answer within 30 seconds. Callers at the same time share one lookup.
   */
  /** The model a run with this model asks for: a gateway names Claude models itself. */
  resolveModel(model: string): string {
    return this.d.adapter.resolveModel?.(model) ?? model;
  }

  /** Forgets the cached model list, after the credentials changed (a gateway lists its own). */
  forgetModels(): void {
    this.modelCache = undefined;
    this.modelLookup = undefined;
  }

  private async knownModels(): Promise<string[] | undefined> {
    const adapter = this.d.adapter;
    if (!adapter.listModels) return undefined;
    if (this.modelCache && this.modelCache.adapter === adapter && Date.now() - this.modelCache.at < 600_000) return this.modelCache.ids;
    if (this.modelLookup?.adapter === adapter) return this.modelLookup.ids;
    const ids = (async () => {
      let found: string[] | undefined;
      try {
        found = (await withTimeout(adapter.listModels!(), 30_000, 'Listing the models')).map((m) => m.id);
      } catch {
        found = undefined;
      }
      this.modelCache = { at: Date.now(), ids: found, adapter };
      return found;
    })().finally(() => {
      if (this.modelLookup?.ids === ids) this.modelLookup = undefined;
    });
    this.modelLookup = { adapter, ids };
    return ids;
  }

  /** Runs one phase with the feature locked; maps stops and errors to feature states. */
  private async exclusive(id: string, body: (busy: Busy) => Promise<void>): Promise<void> {
    if (this.busy) throw new Error(this.busy.featureId === id ? 'This feature is already running.' : 'Another feature is running. Kode-S runs one feature at a time.');
    const blocked = this.d.blockedBy?.();
    if (blocked) throw new Error(blocked);
    const busy: Busy = { featureId: id, abort: new AbortController() };
    this.busy = busy;
    this.runningChanged.fire(id);
    try {
      await body(busy);
    } catch (err) {
      const f = await this.getFeature(id);
      if (f) {
        if (busy.cancelReason === 'user') {
          await this.update(f, { status: 'cancelled', reason: 'Cancelled by you.' });
        } else if (err instanceof StopError) {
          await this.update(f, { status: err.status, reason: err.message, budgetExhausted: err.budget || undefined });
        } else {
          await this.update(f, { status: 'blocked', reason: `Unexpected error: ${this.d.redactor.redact((err as Error).message ?? String(err))}` });
          this.d.log?.(`Coordinator error: ${this.d.redactor.redact(String((err as Error).stack ?? err))}`);
        }
        this.status(id, f.reason ?? f.status);
      }
    } finally {
      this.busy = undefined;
      // The last state change was announced while the feature was still running.
      this.runningChanged.fire(id);
      void this.d.store.trimActivity(id).catch(() => undefined);
    }
  }

  private runStop(result: AgentRunResult, what: string): StopError {
    if (this.busy?.cancelReason === 'user') return new StopError('cancelled', 'Cancelled by you.');
    if (this.busy?.cancelReason === 'stop-task') return new StopError('blocked', `${what} was stopped by you.`);
    if (result.status === 'budget') return new StopError('blocked', `${what} reached its cost limit. Raise the budget and continue.`, true);
    if (result.status === 'cancelled') return new StopError('blocked', `${what} was cancelled.`);
    return new StopError('blocked', `${what} did not finish: ${this.d.redactor.redact(result.error ?? 'the agent reported an error')}`);
  }

  private cancelStop(busy: Busy): StopError {
    return busy.cancelReason === 'user' ? new StopError('cancelled', 'Cancelled by you.') : new StopError('blocked', 'Stopped.');
  }

  private async must(id: string): Promise<Feature> {
    const f = await this.getFeature(id);
    if (!f) throw new Error(`Unknown feature ${id}.`);
    return f;
  }

  private async update(f: Feature, patch: Partial<Feature>): Promise<void> {
    const cur = this.cache.get(f.id) ?? f;
    Object.assign(cur, patch, { updatedAt: nowIso() });
    for (const k of Object.keys(patch) as (keyof Feature)[]) if (patch[k] === undefined) delete cur[k];
    await this.save(cur);
  }

  private async save(f: Feature): Promise<void> {
    this.cache.set(f.id, f);
    await this.d.store.writeFeature(f);
    this.featureChanged.fire(f);
  }

  private status(featureId: string, text: string): void {
    this.entry(featureId, 'status', text);
  }

  private entry(featureId: string, kind: ActivityEntry['kind'], text: string, label?: string, partial = false): void {
    const e: ActivityEntry = { at: nowIso(), kind, text: this.d.redactor.redact(text), label, partial: partial || undefined };
    this.activity.fire({ featureId, entry: e });
    if (!partial) void this.d.store.appendActivity(featureId, e).catch(() => undefined);
  }
}

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** "12.3k new in · 85.8k cached · 4.5k out · 5 turns · Read×6 Glob×2" */
export function describeUsage(u: RunUsage): string {
  const tools = Object.entries(u.toolCalls)
    .sort((a, b) => b[1] - a[1])
    .map(([n, c]) => `${n}×${c}`)
    .join(' ');
  return `${k(u.inputTokens + u.cacheWriteTokens)} new in · ${k(u.cacheReadTokens)} cached · ${k(u.outputTokens)} out · ${u.turns} turn${u.turns === 1 ? '' : 's'}${tools ? ` · ${tools}` : ''}`;
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** A path shown short: `alias/rel` inside a kodespace folder (alias → path), otherwise as given. */
export function displayPath(p: string, roots?: Record<string, string>): string {
  if (!roots || !path.isAbsolute(p)) return p;
  for (const [alias, root] of Object.entries(roots)) {
    const rel = path.relative(root, p);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return `${alias}/${rel.split(path.sep).join('/')}`;
  }
  return p;
}

export function summarizeInput(input: unknown, roots?: Record<string, string>): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  if (typeof o.command === 'string') return o.command;
  if (typeof o.file_path === 'string') return displayPath(o.file_path, roots);
  if (typeof o.notebook_path === 'string') return displayPath(o.notebook_path, roots);
  if (typeof o.pattern === 'string') return o.pattern;
  if (typeof o.skill === 'string') return o.skill;
  const s = JSON.stringify(o);
  return s.length > 200 ? s.slice(0, 200) + '…' : s;
}

export function describeRequest(r: AgentRequest, roots?: Record<string, string>): string {
  if (r.kind === 'question') return r.questions.map((q) => q.question).join(' / ');
  return `${r.toolName} ${summarizeInput(r.input, roots)}`.trim();
}

export function describeDecision(d: Decision, scope: 'task' | 'chat' = 'task'): string {
  switch (d.type) {
    case 'allow-once':
      return 'Allowed once';
    case 'allow-task':
      return `Allowed for this ${scope}`;
    case 'deny':
      return d.message ? `Denied ("${d.message}")` : 'Denied';
    case 'stop':
      return scope === 'chat' ? 'Stopped the answer' : 'Stopped the task';
    case 'answer':
      return 'Answered';
  }
}

/**
 * The session a repair fix continues: the newest completed task or fix run in that folder by that
 * agent, which already knows the code. Undefined when there is none (the fix starts a new session).
 */
export function repairSession(runs: readonly TaskRun[], folder: string, agent: string): string | undefined {
  return [...runs].reverse().find((r) => (r.kind === 'task' || r.kind === 'fix') && r.folder === folder && r.agent === agent && r.status === 'completed' && !!r.sessionId)?.sessionId;
}

/** Cost already recorded for a session by earlier runs of this feature (0 for a new session). */
export function sessionCostSoFar(runs: readonly TaskRun[], sessionId: string | undefined): number {
  if (!sessionId) return 0;
  return round(runs.filter((r) => r.sessionId === sessionId).reduce((a, r) => a + (r.costUsd || 0), 0));
}

/**
 * The cost of one run from the cost the runtime reports. A resumed session reports its total
 * since the session began; a report below the earlier total is taken as this run's own cost.
 */
export function runCost(reported: number, priorSessionCost: number): number {
  if (priorSessionCost <= 0 || reported < priorSessionCost) return reported;
  return round(reported - priorSessionCost);
}

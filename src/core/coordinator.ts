import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { inventoryFromReport, type CommandInventory, type FolderInventory } from './context/inventory';
import { buildProjectMap, MAP_VERSION, type ProjectMap } from './context/projectMap';
import { PLANNING_BUDGET_CHARS, renderFolderContext, TASK_BUDGET_CHARS } from './context/render';
import type { AgentAdapter, AgentEvent, AgentRequest, AgentRun, AgentRunResult, AgentRunSpec, Decision, KodesTool } from './agent';
import { checkTool, failingFirstMessage, failingFirstProblems, finishCheckLimit, finishCheckMessage, FolderChecker, guardShellCommand, type DeclaredCommand } from './selfCheck';
import { gitTool, resolveMcpServers, runCommandTool, runGrants, toolsNote } from './agentTools';
import { DEFAULT_WORKFLOW, featureWorkflow, hasWorkflow, resolveWorkflow, type ResolvedWorkflow } from './workflows';
import type { CommandRunner } from './commandRunner';
import type { ProofChecker } from './proofChecker';
import {
  KODE_S_ROLE,
  KODE_S_ROLE_NO_PROOF,
  diagnosisPrompt,
  failureList,
  fixPrompt,
  isRepeatedStrategy,
  parseDiagnosis,
  planningPrompt,
  reworkPrompt,
  runHandoff,
  specCorrectionPrompt,
  taskPrompt,
  type FeatureMemory,
  type FolderConfigInfo,
  type PromptProofOptions,
  type PromptWorkflow,
  type WorkNote,
} from './prompts';
import { renderOpenSpec, type OpenSpecChange } from './openspec';
import type { Redactor } from './redact';
import { RequestBroker, type PendingRequest } from './requests';
import { discoverClaudeConfig } from './setupDiscovery';
import { approvalHash, inventoryProblems, normalizeSpec, parseSpec, setupAdditions, specFolders, taskFileProblems, testsFirstProblems, validateSpec, withoutProofs, type ProofOptions } from './spec';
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
  SpecProof,
  SpecTask,
  TaskRun,
} from './types';
import { ACTIVE_STATUSES, MAX_REPAIR_CYCLES, REPAIR_CYCLES_LIMIT } from './types';
import { Emitter, newId, nowIso, stableStringify, tail, withTimeout } from './util';
import { readReportText } from './reports';

/** What a run gets beyond its prompt: Kode-S's tools and hooks. */
type RunExtras = Pick<AgentRunSpec, 'tools' | 'beforeFinish' | 'beforeFinishTimeoutSeconds' | 'guardCommand'>;

export { MAX_REPAIR_CYCLES, REPAIR_CYCLES_LIMIT };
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
  /**
   * How many times the finish check may send a task or fix back to work when its folder's build or
   * required tests fail (0 turns the finish check off; the check tool stays). Default 2.
   */
  finishChecks?: number;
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
  /** Settles when the feature is released (its stop is saved and nothing of it runs any more). */
  done: Promise<void>;
}

/** How long Cancel waits for a feature to be released before it returns anyway. */
const CANCEL_WAIT_MS = 20_000;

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
      if (pr.ownerKind === 'feature' && pr.decision?.type === 'answer') void this.recordAnswers(pr.ownerId, pr.decision.answers);
    });
  }

  /**
   * Keeps the user's answers on the feature. Otherwise only the run that asked knows them: a task,
   * a fix or a re-plan (a new session) would not.
   */
  private async recordAnswers(id: string, answers: Record<string, string>): Promise<void> {
    const given = Object.entries(answers).filter(([q, a]) => q.trim() && String(a ?? '').trim());
    if (!given.length) return;
    const f = await this.getFeature(id).catch(() => undefined);
    if (!f) return;
    const at = nowIso();
    const kept = [...(f.answers ?? []), ...given.map(([question, answer]) => ({ at, question: this.d.redactor.redact(question), answer: this.d.redactor.redact(String(answer)) }))];
    await this.update(f, { answers: kept.slice(-50) });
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

  /**
   * Creates a feature that follows a workflow of the kodespace (default `feature`). Without a
   * choice about proof, the workflow decides it.
   */
  async createFeature(description: string, budgetUsd?: number, opts: { skipProof?: boolean; workflow?: string } = {}): Promise<Feature> {
    if (!description.trim()) throw new Error('Describe the feature first.');
    if (this.busy) throw new Error('Another feature is running. Kode-S runs one feature at a time.');
    const blocked = this.d.blockedBy?.();
    if (blocked) throw new Error(blocked);
    const { ks } = await this.context();
    const name = opts.workflow?.trim() || DEFAULT_WORKFLOW;
    if (!hasWorkflow(ks, name)) throw new Error(`The workflow "${name}" does not exist in this kodespace.`);
    const wf = resolveWorkflow(ks, name);
    const skipProof = opts.skipProof ?? !wf.proof;
    const f: Feature = {
      id: newId(),
      description: description.trim(),
      ...(name !== DEFAULT_WORKFLOW ? { workflow: name } : {}),
      status: 'planning',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      budgetUsd: budgetUsd ?? this.d.settings().featureBudgetUsd,
      costUsd: 0,
      runs: [],
      repairs: [],
      ...(skipProof ? { skipProof: true } : {}),
    };
    await this.save(f);
    this.entry(f.id, 'user', f.description);
    if (name !== DEFAULT_WORKFLOW) this.status(f.id, `${wf.title}: ${wf.description || `the ${name} workflow`}`);
    if (f.skipProof) this.status(f.id, NO_PROOF_NOTE);
    return f;
  }

  /** What a spec of this feature must satisfy, and what its approval binds, under its workflow. */
  private specOpts(f: Feature, wf: ResolvedWorkflow): ProofOptions {
    return { skipProof: !!f.skipProof, testsFirst: wf.testsFirst, bug: wf.kind === 'bug', diagnoser: wf.diagnoser };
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
    const errors = validateSpec(stripped, ks, setups, { ...this.specOpts(f, featureWorkflow(ks, f)), skipProof: true });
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
    await this.update(f, { skipProof: false, approval: undefined, reason: undefined });
    // plan() tells the planner which tasks are already implemented.
    await this.plan(
      id,
      'Prove this feature now: add a proof for every criterion, using the folder commands that write a test report (add a command under "setup" only where a folder has a runner but no command for it). Check what the implemented tasks built, and add tasks only for the tests and changes still needed to prove the criteria.',
    );
  }

  /**
   * Runs the workflow's planner read-only and stores a spec awaiting approval. A workflow without
   * approval approves it and implements it at once.
   */
  async plan(id: string, feedback?: string): Promise<void> {
    await this.exclusive(id, async (busy) => {
      const f = await this.must(id);
      const { ks, setups } = await this.context();
      const wf = featureWorkflow(ks, f);
      const proofOpts = this.specOpts(f, wf);
      if (!ks.agents[wf.planner]) throw new StopError('blocked', `The ${wf.title} workflow plans with the agent "${wf.planner}", which this kodespace does not have. Add the agent or change the workflow.`);
      const notSetUp = Object.keys(ks.folders).filter((a) => !setups[a]);
      if (Object.keys(ks.folders).length === 0) throw new StopError('blocked', 'The kodespace has no folders.');
      // Proof needs every folder's commands. Without proof, Kode-S runs nothing, so none are needed.
      if (notSetUp.length && !f.skipProof) {
        throw new StopError('blocked', `Set up these folders before planning: ${notSetUp.join(', ')}. Or continue without proof.`);
      }
      const previous = feedback ? (await this.readSpec(id)).spec : undefined;
      // A re-plan continues the feature: tasks already implemented keep their IDs and are not run
      // again, so the planner is told which they are, and new work must get new IDs.
      const done = (previous?.tasks ?? []).filter((t) => taskDone(f, t.id));
      const plannerFeedback = feedback && done.length ? `${feedback}\n\n${doneTasksNote(done.map((t) => t.id))}` : feedback;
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
      // What Kode-S can't approve in a spec: an unknown command, a criterion without proof, a task
      // file that does not exist, a test the inventory says is missing, …
      const problemsOf = async (spec: Spec): Promise<string[]> => {
        const problems = [...validateSpec(spec, ks, setups, proofOpts), ...changedDoneTasks(done, spec)];
        if (problems.length) return problems;
        return [...inventoryProblems(spec, inventories), ...(wf.testsFirst && !f.skipProof ? testsFirstProblems(spec, inventories) : []), ...(await taskFileProblems(spec, ks))];
      };
      // The planner submits the spec with a tool and Kode-S checks it at once, so it corrects
      // problems in the same turn instead of in a correction run, and doesn't write the spec twice.
      let submitted: Spec | undefined;
      const submitSpec: KodesTool = {
        name: 'submit_spec',
        description:
          "Submit the feature spec to Kode-S. Kode-S checks it at once against the folders, their commands and the code, and replies with the problems it can't approve, or accepts it.",
        params: { spec: { type: 'object', description: 'The whole spec, as a JSON object in the shape the prompt describes.' } },
        run: async (args) => {
          let spec: Spec;
          try {
            const raw = typeof args.spec === 'string' ? (JSON.parse(args.spec) as unknown) : args.spec;
            const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
            spec = normalizeSpec((obj.spec && typeof obj.spec === 'object' ? obj.spec : obj) as Record<string, unknown>);
          } catch (err) {
            return { text: `Kode-S could not read the spec (${(err as Error).message}). Submit it as a JSON object in the shape the prompt describes.`, isError: true };
          }
          if (f.skipProof) spec = withoutProofs(spec);
          submitted = spec;
          if (spec.tasks.length === 0) return { text: 'Kode-S received a spec with no tasks: it will tell the user nothing needs building. End your turn with one sentence saying why.' };
          const problems = await problemsOf(spec);
          if (problems.length === 0) {
            this.entry(id, 'status', 'Spec submitted: Kode-S accepted it');
            return { text: "Kode-S accepted the spec. End your turn now with one short sentence; don't repeat the spec." };
          }
          this.entry(id, 'status', `Spec submitted: ${problems.length} problem${problems.length === 1 ? '' : 's'} sent back to Claude`);
          for (const p of problems) this.entry(id, 'status', `Spec check: ${p}`);
          return { text: `Kode-S can't approve this spec yet:\n${problems.map((p) => `- ${p}`).join('\n')}\nFix these and submit the whole corrected spec again.`, isError: true };
        },
      };
      const planOpts: PromptProofOptions = { skipProof: !!f.skipProof, submitSpec: true, answers: f.answers, workflow: promptWorkflow(wf) };
      const base = { kind: 'plan' as RunKind, folderAlias: firstAlias, otherAliases: rest, agentName: wf.planner, mode: 'read-only' as const, ks, setups, extra: { tools: [submitSpec] } };
      let result = await this.runAgent(busy, f, { ...base, prompt: planningPrompt(f.description, ks, setups, plannerFeedback, previous, configs, contexts, planOpts) });
      if (result.status !== 'completed') throw this.runStop(result, 'Planning');

      // Kode-S checks the spec against the folders as they are, and sends the planner back to fix
      // what can't be approved (an unknown command, a criterion without proof, …) before blocking.
      for (let attempt = 0; ; attempt++) {
        let spec: Spec | undefined;
        let problems: string[];
        try {
          // The spec the planner submitted in this run is its answer; otherwise the JSON in its reply.
          spec = submitted ?? parseSpec(result.finalMessage);
          submitted = undefined;
          // Proofs the planner wrote anyway are dropped rather than sent back for correction.
          if (f.skipProof) spec = withoutProofs(spec);
          await this.d.store.writeSpec(id, spec);
          await this.writeOpenSpec(id).catch((err: Error) => this.d.log?.(`OpenSpec copy of ${id} not written: ${err.message}`));
          problems = await problemsOf(spec);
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
            ? specCorrectionPrompt(problems, planOpts)
            : planningPrompt(f.description, ks, setups, `${plannerFeedback ? `${plannerFeedback}\n\n` : ''}Kode-S rejected the last spec:\n${problems.map((p) => `- ${p}`).join('\n')}`, spec, configs, contexts, planOpts),
          resumeSessionId: sessionId,
        });
        if (result.status !== 'completed') throw this.runStop(result, 'Planning');
      }
    });
    await this.approveAutomatically(id);
  }

  /**
   * A workflow without approval approves a spec that is ready and starts the work. A spec that adds
   * commands to folder setups still waits for the user, because approving it saves them.
   */
  private async approveAutomatically(id: string): Promise<void> {
    const f = await this.getFeature(id);
    if (!f || f.status !== 'awaiting-approval') return;
    const { ks } = await this.context();
    const wf = featureWorkflow(ks, f);
    if (wf.approval) return;
    const { spec } = await this.readSpec(id);
    if (!spec || spec.tasks.length === 0) return;
    if (spec.setup?.length && !f.skipProof) {
      this.status(id, `The spec adds commands to folder setups, so it waits for your approval (the ${wf.title} workflow approves other specs automatically).`);
      return;
    }
    try {
      await this.approve(id);
    } catch (err) {
      this.status(id, `The spec could not be approved automatically: ${(err as Error).message}`);
      return;
    }
    this.status(id, `Approved automatically: the ${wf.title} workflow does not ask for approval.`);
    await this.implement(id);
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
    const proofOpts = this.specOpts(f, featureWorkflow(ks, f));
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
    const proofOpts = this.specOpts(f, featureWorkflow(ctx.ks, f));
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
      // The repair budget is per approval, and a new spec has its tests checked before the change again.
      repairs: sameApproval ? f.repairs : [],
      reproduction: sameApproval ? f.reproduction : undefined,
    });
  }

  /**
   * Go on although the required tests did not all fail before the change (for a bug: it was not
   * reproduced). The user decides this after reading why; the next Continue makes the change.
   */
  async continueWithoutReproduction(id: string): Promise<void> {
    const f = await this.must(id);
    if (this.busy?.featureId === id || ACTIVE_STATUSES.includes(f.status)) throw new Error('The feature is busy. Wait for it to stop, or cancel it first.');
    if (!f.reproduction || f.reproduction.confirmed || f.reproduction.waived) throw new Error('There is no failed tests-first check to skip.');
    await this.update(f, { reproduction: { ...f.reproduction, waived: true } });
    const { ks } = await this.context();
    this.status(id, featureWorkflow(ks, f).kind === 'bug' ? 'You chose to fix the bug without a confirmed reproduction.' : 'You chose to go on although not every required test failed before the change.');
  }

  // ---------------------------------------------------------------- implement, continue

  /**
   * Implement or Continue: runs unfinished tasks in order, then proof and repair. With tests first,
   * the tasks that write the required tests run first, Kode-S checks that those tests fail, and only
   * then do the other tasks make the change.
   */
  async implement(id: string): Promise<void> {
    await this.exclusive(id, async (busy) => {
      let f = await this.must(id);
      const { spec, ks, setups } = await this.checkApproval(f);
      await this.update(f, { status: 'implementing', reason: undefined, budgetExhausted: false });
      const wf = featureWorkflow(ks, f);
      const proofOpts = { skipProof: !!f.skipProof };
      const testsFirst = wf.testsFirst && !f.skipProof;
      const testTasks = testsFirst ? spec.tasks.filter((t) => t.phase === 'test') : [];
      const changeTasks = spec.tasks.filter((t) => !testTasks.includes(t));
      const order = [...testTasks, ...changeTasks];

      // Without proof Kode-S runs no commands at all, not even the dependency check.
      if (!f.skipProof) await this.ensureDependencies(busy, f, spec, ks, setups);

      const runTask = async (task: SpecTask): Promise<void> => {
        f = await this.must(id);
        if (taskDone(f, task.id)) return;
        await this.checkApproval(f);
        // Everything done so far, fixes and reworks included: a task added by a re-plan runs after them.
        const handoffs = workLog(f);
        const previous = [...f.runs].reverse().find((r) => r.kind === 'task' && r.taskId === task.id);
        const resumeSessionId = previous?.sessionId && previous.status !== 'completed' ? previous.sessionId : undefined;
        const others = Object.keys(ks.folders).filter((a) => a !== task.folder);
        const writesTestsFirst = testTasks.includes(task);
        this.status(id, `Task ${task.id} in ${task.folder}${writesTestsFirst ? ' (tests first)' : ''}: ${task.title}`);

        // The task checks its own work: the check tool, the finish check and the shell guard. While a
        // later task works in the same folder, its finish check only builds: some of the folder's
        // required tests belong to that task. A task that writes the tests first checks they fail.
        const laterInFolder = order.slice(order.indexOf(task) + 1).some((t) => t.folder === task.folder && testTasks.includes(t) === writesTestsFirst);
        const checks = this.selfChecks(busy, f, spec, ks, setups, task.folder, !laterInFolder, writesTestsFirst ? { failingFirst: !laterInFolder, bug: wf.kind === 'bug' } : {});
        const base = { kind: 'task' as RunKind, taskId: task.id, folderAlias: task.folder, otherAliases: others, agentName: task.agent, mode: 'write' as const, ks, setups, extra: checks.extra };
        const taskOpts: PromptProofOptions = { ...proofOpts, ...checks.prompt, answers: f.answers, workflow: promptWorkflow(wf), reproduction: f.reproduction, failingFirst: writesTestsFirst };
        const claude = await folderClaudeConfig(ks.folders[task.folder]?.path);
        // The task's folder map, with the planner's files for this task first.
        const folderContext = resumeSessionId
          ? undefined
          : (await this.folderContexts(ks, setups, [task.folder], TASK_BUDGET_CHARS, { [task.folder]: (task.files ?? []).map((x) => x.path) })).texts[task.folder];
        let result = await this.runAgent(busy, f, {
          ...base,
          prompt: resumeSessionId
            ? 'Your previous run on this task was interrupted. Continue where you stopped and complete the task. End with a HANDOFF: line.'
            : taskPrompt(spec, task, ks, handoffs, undefined, folderContext, claude, taskOpts),
          resumeSessionId,
        });
        if (resumeSessionId && result.status === 'failed' && !result.finalMessage) {
          // The session is gone: start a new one told to finish the partial work.
          const fresh = (await this.folderContexts(ks, setups, [task.folder], TASK_BUDGET_CHARS, { [task.folder]: (task.files ?? []).map((x) => x.path) })).texts[task.folder];
          result = await this.runAgent(busy, f, {
            ...base,
            prompt: taskPrompt(spec, task, ks, handoffs, interruptedNote(previous), fresh, claude, taskOpts),
          });
        }
        if (result.status !== 'completed') throw this.runStop(result, `Task ${task.id}`);
      };

      for (const task of testTasks) await runTask(task);
      // Before the change starts, the required tests must fail. Once a task has made the change,
      // this is not checked again.
      f = await this.must(id);
      if (testsFirst && !changeTasks.some((t) => taskDone(f, t.id)) && !f.reproduction?.confirmed && !f.reproduction?.waived) {
        await this.checkFailingFirst(busy, id, spec, ks, setups, wf);
      }
      for (const task of changeTasks) await runTask(task);

      if (f.skipProof) {
        f = await this.must(id);
        await this.update(f, { status: 'implemented', reason: undefined, ...finishedReview(f, wf) });
        this.status(id, `Implemented: every task is done. It was implemented without proof, so nothing was verified.${wf.review ? ' Review it, then accept it or ask for rework.' : ` The ${wf.title} workflow accepts it without review.`}`);
        return;
      }
      await this.proveAndRepair(busy, id, spec, ks, setups);
    });
  }

  /**
   * Tests first: runs the required tests before the change. Every one must exist and fail; for a
   * bug, that shows the tests reproduce it. Otherwise the feature stops with what is wrong.
   */
  private async checkFailingFirst(busy: Busy, id: string, spec: Spec, ks: Kodespace, setups: Record<string, FolderSetup | undefined>, wf: ResolvedWorkflow): Promise<void> {
    const bug = wf.kind === 'bug';
    let f = await this.must(id);
    this.status(id, bug ? 'Reproducing the bug: running the new tests before the fix (they must fail)' : 'Running the required tests before the change (they must fail)');
    const proofs: ProofResult[] = [];
    for (const alias of specFolders(spec)) {
      const setup = setups[alias];
      const folder = ks.folders[alias];
      if (!setup || !folder) continue;
      for (const command of [...new Set(spec.proofs.filter((p) => p.folder === alias).map((p) => p.command))]) {
        const group = spec.proofs.filter((p) => p.folder === alias && p.command === command);
        const tests = [...new Set(group.flatMap((p) => p.tests))];
        this.entry(id, 'command', `${alias}$ ${setup.commands[command]?.run.join(' ')}  (before the ${bug ? 'fix' : 'change'}: ${tests.length} test${tests.length === 1 ? '' : 's'} must fail)`);
        const r = await this.d.proof.runProof({
          criterion: '',
          folderAlias: alias,
          folderPath: folder.path,
          setup,
          command,
          kind: group[0].kind,
          tests,
          signal: busy.abort.signal,
          onOutput: (t) => this.entry(id, 'output', t, alias, true),
          keepReport: (p) => this.d.store.copyReport(id, p),
        });
        if (busy.abort.signal.aborted) throw this.cancelStop(busy);
        for (const p of group) {
          const results = r.tests.filter((t) => p.tests.includes(t.id));
          proofs.push({
            criterion: p.criterion,
            folder: alias,
            command,
            kind: p.kind,
            passed: results.length > 0 && results.every((t) => t.status === 'passed'),
            tests: results,
            reason: r.reason,
            exitCode: r.exitCode,
            reportCopy: r.reportCopy,
            outputTail: this.d.redactor.redact(r.outputTail ?? ''),
          });
        }
      }
    }
    const tests = proofs.flatMap((p) => p.tests);
    const problems = failingFirstProblems(tests, bug);
    const confirmed = tests.length > 0 && problems.length === 0;
    const reason = confirmed ? undefined : problems.join(' ') || 'No required test ran.';
    f = await this.must(id);
    await this.update(f, { reproduction: { at: nowIso(), confirmed, proofs, ...(reason ? { reason } : {}) } });
    if (confirmed) {
      this.status(id, bug ? `Reproduced: ${tests.length} test${tests.length === 1 ? ' fails' : 's fail'} because of the bug, as ${tests.length === 1 ? 'it' : 'they'} should. Now the fix.` : `${tests.length} required test${tests.length === 1 ? ' fails' : 's fail'} before the change, as ${tests.length === 1 ? 'it' : 'they'} should.`);
      return;
    }
    throw new StopError(
      'blocked',
      `${bug ? "The tests don't reproduce the bug yet" : "The required tests don't all fail before the change"}: ${reason} Fix the tests and Continue, re-plan with feedback, or continue without ${bug ? 'a reproduction' : 'this check'}.`,
    );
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

  // ---------------------------------------------------------------- review

  /** Whether Rework applies: the feature is finished (passed, or implemented without proof), approved and not running. */
  async canRework(id: string): Promise<boolean> {
    const f = await this.getFeature(id);
    return !!f && !!f.approval && (f.status === 'passed' || f.status === 'implemented') && this.busy?.featureId !== id;
  }

  /** The user accepts the finished feature after reviewing it: the feature is done. */
  async accept(id: string): Promise<void> {
    const f = await this.must(id);
    if (this.busy?.featureId === id) throw new Error('The feature is busy.');
    if (f.status !== 'passed' && f.status !== 'implemented') throw new Error('Only a finished feature can be accepted: one that passed, or was implemented without proof.');
    if (f.review === 'accepted') return;
    await this.update(f, { review: 'accepted', acceptedAt: nowIso() });
    this.status(id, 'Accepted by you: the feature is done.');
  }

  /**
   * Rework: the user reviewed the finished feature and asks for more. The request runs in each of
   * the feature's folders in turn, continuing the session that last worked there (it knows the
   * code), with the self-checks a task has. Then Kode-S proves the feature again, repairing what
   * fails with the automatic cycles of a new round, and the feature waits for review again.
   * Without proof, it is implemented again and waits for review.
   */
  async rework(id: string, request: string): Promise<void> {
    const text = request.trim();
    if (!text) throw new Error('Describe the changes you want.');
    if (!(await this.canRework(id))) throw new Error('Rework applies to a finished feature: one that passed, or was implemented without proof.');
    await this.exclusive(id, async (busy) => {
      let f = await this.must(id);
      const { spec, ks, setups } = await this.checkApproval(f);
      this.entry(id, 'user', text);
      const reworks = [...(f.reworks ?? []), { at: nowIso(), request: text }];
      const round = reworks.length;
      await this.update(f, { status: 'implementing', review: undefined, reworks, reason: undefined, budgetExhausted: false });
      const proofOpts = { skipProof: !!f.skipProof };
      const folders = specFolders(spec).filter((a) => ks.folders[a]);
      const earlier: { folder: string; handoff: string }[] = [];
      const brief = text.split('\n')[0].slice(0, 80);
      for (const alias of folders) {
        f = await this.must(id);
        await this.checkApproval(f);
        const agentName = [...spec.tasks].reverse().find((t) => t.folder === alias)?.agent ?? featureWorkflow(ks, f).coder;
        const continueFrom = repairSession(f.runs, alias, agentName);
        const claude = await folderClaudeConfig(ks.folders[alias]?.path);
        const checks = this.selfChecks(busy, f, spec, ks, setups, alias);
        const work = workLog(f, alias);
        const prompt = (continued: boolean) => reworkPrompt(spec, text, { ...proofOpts, ...checks.prompt, answers: f.answers, round, folder: alias, folders, earlier: [...earlier], continued, work, claude });
        const base = { kind: 'rework' as RunKind, round, folderAlias: alias, otherAliases: Object.keys(ks.folders).filter((a) => a !== alias), agentName, mode: 'write' as const, ks, setups, extra: checks.extra };
        this.status(id, `Rework ${round} in ${alias}: ${brief}`);
        let result = await this.runAgent(busy, f, { ...base, prompt: prompt(!!continueFrom), resumeSessionId: continueFrom });
        if (continueFrom && result.status === 'failed' && !result.finalMessage && !busy.cancelReason) {
          this.status(id, `Rework ${round} in ${alias}: the earlier session could not be continued; working in a new session`);
          result = await this.runAgent(busy, await this.must(id), { ...base, prompt: prompt(false) });
        }
        if (result.status !== 'completed') throw this.runStop(result, `Rework ${round} in ${alias}`);
        const last = [...(await this.must(id)).runs].reverse().find((r) => r.kind === 'rework' && r.folder === alias);
        earlier.push({ folder: alias, handoff: last?.handoff ?? '' });
      }
      if (f.skipProof) {
        f = await this.must(id);
        const wf = featureWorkflow(ks, f);
        await this.update(f, { status: 'implemented', reason: undefined, ...finishedReview(f, wf) });
        this.status(id, `Rework ${round} is done. It was implemented without proof, so nothing was verified.${wf.review ? ' Review it, then accept it or ask for more.' : ''}`);
        return;
      }
      await this.proveAndRepair(busy, id, spec, ks, setups);
    });
  }

  async raiseBudget(id: string, newBudgetUsd: number): Promise<void> {
    const f = await this.must(id);
    if (!(newBudgetUsd > f.costUsd)) throw new Error(`The new budget must be more than the $${f.costUsd.toFixed(2)} already spent.`);
    await this.update(f, { budgetUsd: newBudgetUsd, budgetExhausted: false });
  }

  async cancel(id: string): Promise<void> {
    const busy = this.busy;
    if (busy?.featureId === id) {
      busy.cancelReason = 'user';
      busy.abort.abort();
      await busy.run?.cancel('Cancelled by the user');
      // Return once the feature is cancelled and released, not while it still winds down: what the
      // user does next (a new feature, Re-plan) would be refused as "another feature is running".
      await withTimeout(busy.done, CANCEL_WAIT_MS).catch(() => undefined);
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
    if (approvalHash(spec, ks, setups, this.specOpts(f, featureWorkflow(ks, f))) !== f.approval.hash) {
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
    for (;;) {
      let f = await this.must(id);
      this.status(id, 'Verifying: running build and tests');
      await this.update(f, { status: 'verifying' });
      const record = await this.prove(busy, f, spec, ks, setups);
      f = await this.must(id);
      const last = f.repairs[f.repairs.length - 1];
      if (last?.outcome === 'pending') last.outcome = record.passed ? 'passed' : 'failed';
      if (record.passed) {
        const wf = featureWorkflow(ks, f);
        await this.update(f, { status: 'passed', proof: record, reason: undefined, repairs: f.repairs, ...finishedReview(f, wf) });
        this.status(id, wf.review ? 'Passed: every criterion is proven' : `Passed: every criterion is proven. The ${wf.title} workflow accepts it without review: it is done.`);
        return;
      }
      await this.update(f, { proof: record, repairs: f.repairs });

      if (!autoRepair) {
        throw new StopError('failed', `The fix did not make the proof pass: ${record.reason ?? ''} Describe what to fix and use Fix again, or re-plan.`);
      }
      const limit = this.repairLimitOf(f, ks);
      if (automaticRepairs(f) >= limit) throw new StopError('failed', repairsExhausted(limit, record.reason));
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
    const wf = featureWorkflow(ks, f);
    const limit = this.repairLimitOf(f, ks);
    // After a rework, repairs belong to its round, which has automatic cycles of its own.
    const rework = f.reworks?.length || undefined;
    const label = user.requested ? `Fix ${cycle}` : `Repair ${automaticRepairs(f) + 1}/${limit}`;
    const failures = failureList(record.verify, record.proofs);
    await this.update(f, { status: 'repairing' });
    this.status(id, `${label}: diagnosing ${failures.length} failure${failures.length === 1 ? '' : 's'}`);
    await this.checkApproval(f);

    const failingAlias = record.proofs.find((p) => !p.passed)?.folder ?? record.verify.find((v) => !v.passed)?.folder ?? specFolders(spec)[0];
    const diag = await this.runAgent(busy, f, {
      kind: 'diagnose',
      folderAlias: failingAlias,
      otherAliases: Object.keys(ks.folders).filter((a) => a !== failingAlias),
      agentName: wf.diagnoser,
      proofs: spec.proofs,
      prompt: diagnosisPrompt(spec, record.verify, record.proofs, f.repairs, user.note, await folderClaudeConfig(ks.folders[failingAlias]?.path), featureMemory(f)),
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
      f.repairs.push({ cycle, diagnosis: d.diagnosis, strategy: `(no usable diagnosis: ${(err as Error).message})`, folder: failingAlias, outcome: 'rejected', note: user.note, requested: user.requested, rework });
      await this.update(f, { repairs: f.repairs });
      if (user.requested) throw new StopError('failed', 'The diagnosis did not return a usable fix. Describe the problem in more detail and use Fix again.');
      return;
    }
    if (!ks.folders[d.folder]) d.folder = failingAlias;
    f = await this.must(id);
    // A fix the user asked for is guided by their note, so it may revisit an earlier strategy.
    if (!user.requested && isRepeatedStrategy(d.strategy, f.repairs.map((r) => r.strategy))) {
      f.repairs.push({ cycle, diagnosis: d.diagnosis, strategy: d.strategy, folder: d.folder, outcome: 'rejected', rework });
      await this.update(f, { repairs: f.repairs });
      this.entry(id, 'status', `${label} rejected: it repeats an earlier strategy.`);
      if (automaticRepairs(f) >= limit) throw new StopError('failed', repairsExhausted(limit, record.reason));
      return this.repairCycle(busy, id, spec, ks, setups, record);
    }
    f.repairs.push({ cycle, diagnosis: d.diagnosis, strategy: d.strategy, folder: d.folder, outcome: 'pending', note: user.note, requested: user.requested, rework });
    await this.update(f, { repairs: f.repairs });

    this.status(id, `${label}: fixing in ${d.folder}: ${d.strategy}`);
    const agentName = [...spec.tasks].reverse().find((t) => t.folder === d.folder)?.agent ?? wf.coder;
    // The fix continues the session that last worked in this folder with this agent (its task, or
    // an earlier fix), which already knows the code. A new session is used when there is none or it is gone.
    const continueFrom = repairSession(f.runs, d.folder, agentName);
    const claude = await folderClaudeConfig(ks.folders[d.folder]?.path);
    // The fix checks its own work the way a task does, before Kode-S proves the whole feature again.
    const checks = this.selfChecks(busy, f, spec, ks, setups, d.folder);
    const base = { kind: 'fix' as RunKind, round: cycle, folderAlias: d.folder, otherAliases: Object.keys(ks.folders).filter((a) => a !== d.folder), agentName, mode: 'write' as const, ks, setups, extra: checks.extra };
    const memory = featureMemory(f, d.folder);
    let fix = await this.runAgent(busy, f, {
      ...base,
      prompt: fixPrompt(spec, d, cycle, failures, user.note, claude, { continued: !!continueFrom, memory, ...checks.prompt }),
      resumeSessionId: continueFrom,
    });
    if (continueFrom && fix.status === 'failed' && !fix.finalMessage && !busy.cancelReason) {
      this.status(id, `${label}: the earlier session could not be continued; fixing in a new session`);
      fix = await this.runAgent(busy, await this.must(id), { ...base, prompt: fixPrompt(spec, d, cycle, failures, user.note, claude, { memory, ...checks.prompt }) });
    }
    if (fix.status !== 'completed') {
      f = await this.must(id);
      const last = f.repairs[f.repairs.length - 1];
      if (last) last.outcome = 'stopped';
      await this.update(f, { repairs: f.repairs });
      throw this.runStop(fix, label);
    }
  }

  /**
   * How a task or fix in one folder checks its own work:
   * - the check tool, when the folder declares commands: Claude runs them without asking the user
   *   and gets back only what failed;
   * - the finish check, with proof and unless `kodeS.finishChecks` is 0: before the run may finish,
   *   Kode-S runs the folder's verify commands and the tests the spec requires there, and sends the
   *   failures back (at most that many times) while the session still has the code in context;
   * - the shell guard: shell edits and wrapped declared commands are refused with what to use instead.
   */
  private selfChecks(
    busy: Busy,
    f: Feature,
    spec: Spec,
    ks: Kodespace,
    setups: Record<string, FolderSetup | undefined>,
    alias: string,
    finishWithTests = true,
    /** A task that writes the tests first: its finish check expects them to fail. */
    first: { failingFirst?: boolean; bug?: boolean } = {},
  ): { extra: RunExtras; prompt: PromptProofOptions } {
    const setup = setups[alias];
    const folder = ks.folders[alias];
    const declared: DeclaredCommand[] = setup ? Object.entries(setup.commands).map(([name, c]) => ({ name, run: c.run })) : [];
    if (!setup || !folder || declared.length === 0) {
      return { extra: { guardCommand: (c) => guardShellCommand(c, declared, false) }, prompt: {} };
    }
    const checker = new FolderChecker({
      runner: this.d.runner,
      proof: this.d.proof,
      folderAlias: alias,
      folderPath: folder.path,
      setup,
      proofs: f.skipProof ? [] : spec.proofs.filter((p) => p.folder === alias),
      finishWithTests,
      // A folder as it was when the last proof passed needs no checks (a rework that left it alone).
      provenAt: f.proof?.passed ? f.proof.fingerprints[alias] : undefined,
      onCommand: (t) => this.entry(f.id, 'command', t),
      onOutput: (t) => this.entry(f.id, 'output', t, alias, true),
      redact: (t) => this.d.redactor.redact(t),
    });
    const extra: RunExtras = {
      tools: [checkTool(checker, busy.abort.signal)],
      guardCommand: (c) => guardShellCommand(c, declared, true),
    };
    const limit = finishCheckLimit(this.d.settings().finishChecks);
    if (first.failingFirst) {
      // The tests this task writes must exist and fail before the change.
      const required = (spec.proofs ?? []).filter((p) => p.folder === alias);
      const failingFirst = !f.skipProof && limit > 0 && required.length > 0;
      if (failingFirst) {
        let round = 0;
        extra.beforeFinishTimeoutSeconds = checker.finishTimeoutSeconds();
        extra.beforeFinish = async (signal) => {
          if (round >= limit || busy.abort.signal.aborted) return undefined;
          round++;
          this.status(f.id, `Checking that the new tests in ${alias} fail before the ${first.bug ? 'fix' : 'change'}`);
          const r = await checker.failingFirstCheck(AbortSignal.any([signal, busy.abort.signal]), first.bug);
          if (r.cancelled) return undefined;
          if (r.passed) {
            this.entry(f.id, 'status', `The new tests in ${alias} fail, as they should`);
            return undefined;
          }
          this.entry(f.id, 'status', `Not every new test in ${alias} fails yet: Claude was sent back to fix the tests (${round} of ${limit})`);
          return failingFirstMessage(r.text, round, limit, first.bug);
        };
      }
      return { extra, prompt: { checkCommands: declared.map((d) => d.name), finishCheck: failingFirst, failingFirst: true } };
    }
    const finishCheck = !f.skipProof && limit > 0 && checker.finishPlan().length > 0;
    if (finishCheck) {
      let round = 0;
      extra.beforeFinishTimeoutSeconds = checker.finishTimeoutSeconds();
      extra.beforeFinish = async (signal) => {
        // Past the limit, the run finishes and Kode-S's proof decides.
        if (round >= limit || busy.abort.signal.aborted) return undefined;
        round++;
        this.status(f.id, `Checking ${alias} before the run finishes: ${finishWithTests ? 'build and required tests' : 'build'}`);
        const r = await checker.finishCheck(AbortSignal.any([signal, busy.abort.signal]));
        if (r.cancelled) return undefined;
        if (r.passed) {
          this.entry(f.id, 'status', r.unchanged ? `Nothing changed in ${alias} since the last proof passed: no checks needed` : `Checks pass in ${alias}`);
          return undefined;
        }
        this.entry(f.id, 'status', `Checks fail in ${alias}: Claude was sent back to fix them (${round} of ${limit})`);
        return finishCheckMessage(r.text, round, limit);
      };
    }
    return { extra, prompt: { checkCommands: declared.map((d) => d.name), finishCheck, finishCheckTests: finishWithTests } };
  }

  private async runAgent(
    busy: Busy,
    f: Feature,
    o: {
      kind: RunKind;
      taskId?: string;
      /** A fix: its repair cycle. A rework: its round. */
      round?: number;
      folderAlias: string;
      otherAliases: string[];
      agentName: string;
      prompt: string;
      mode: 'read-only' | 'write';
      ks: Kodespace;
      setups: Record<string, FolderSetup | undefined>;
      resumeSessionId?: string;
      /** Kode-S's tools and hooks for the run. */
      extra?: RunExtras;
      /** The spec's proofs: the tests a read-only run's run_command tool reports on. */
      proofs?: readonly SpecProof[];
    },
  ): Promise<AgentRunResult> {
    const agent = o.ks.agents[o.agentName];
    if (!agent) throw new StopError('blocked', `The agent "${o.agentName}" does not exist in the kodespace.`);
    const folder = o.ks.folders[o.folderAlias];
    if (!folder) throw new StopError('blocked', `The folder "${o.folderAlias}" is not in the kodespace.`);
    // The MCP servers the agent was given, with their environment references filled in.
    const mcp = resolveMcpServers(o.ks, agent.mcp ?? []);
    if (mcp.problems.length) throw new StopError('blocked', `${mcp.problems.join(' ')} Set it, or edit the agent "${o.agentName}".`);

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
    const { tools, note, web } = this.agentTools(busy, f.id, agent, o);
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
      role: [f.skipProof ? KODE_S_ROLE_NO_PROOF : KODE_S_ROLE, note].filter(Boolean).join('\n\n'),
      ...o.extra,
      tools: tools.length ? tools : undefined,
      ...(web ? { web: true } : {}),
      ...(Object.keys(mcp.servers).length ? { mcpServers: mcp.servers } : {}),
    };

    const label = `${o.kind === 'task' ? o.taskId : o.kind} · ${o.folderAlias} · ${o.agentName} (${agent.model}, ${agent.effort})`;
    const record: TaskRun = {
      kind: o.kind,
      taskId: o.taskId,
      round: o.round,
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
    if (WRITE_KINDS.includes(o.kind)) record.handoff = this.d.redactor.redact(runHandoff(result.finalMessage, result.handoffMessage));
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

  /**
   * The tools the agent was given (`tools` on its profile) for one run, with the run's own Kode-S
   * tools: `git` in any run, `run_command` in a read-only run (write runs have their folder's
   * commands anyway), and web access. Also the note that tells Claude about them.
   */
  private agentTools(
    busy: Busy,
    featureId: string,
    agent: Kodespace['agents'][string],
    o: { mode: 'read-only' | 'write'; ks: Kodespace; setups: Record<string, FolderSetup | undefined>; folderAlias: string; extra?: RunExtras; proofs?: readonly SpecProof[] },
  ): { tools: KodesTool[]; note: string; web: boolean } {
    const grants = runGrants(agent.tools, o.mode);
    const tools: KodesTool[] = [...(o.extra?.tools ?? [])];
    if (grants.git) tools.push(gitTool(Object.fromEntries(Object.entries(o.ks.folders).map(([a, x]) => [a, x.path])), this.d.runner, busy.abort.signal, o.folderAlias));
    let runCommand = false;
    if (grants.runCommand) {
      const checkers: Record<string, FolderChecker> = {};
      for (const [alias, x] of Object.entries(o.ks.folders)) {
        const setup = o.setups[alias];
        if (!setup || Object.keys(setup.commands).length === 0) continue;
        checkers[alias] = new FolderChecker({
          runner: this.d.runner,
          proof: this.d.proof,
          folderAlias: alias,
          folderPath: x.path,
          setup,
          proofs: (o.proofs ?? []).filter((p) => p.folder === alias),
          onCommand: (t) => this.entry(featureId, 'command', t),
          onOutput: (t) => this.entry(featureId, 'output', t, alias, true),
          redact: (t) => this.d.redactor.redact(t),
        });
      }
      if (Object.keys(checkers).length) {
        tools.push(runCommandTool(checkers, busy.abort.signal));
        runCommand = true;
      }
    }
    const note = toolsNote({ git: grants.git, runCommand, web: grants.web, mcp: agent.mcp });
    return { tools, note, web: grants.web };
  }

  /** The automatic repair cycles of a feature: its workflow's, else the setting. */
  private repairLimitOf(f: Feature, ks: Kodespace): number {
    return repairLimit(featureWorkflow(ks, f).repairCycles ?? this.d.settings().maxRepairCycles);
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
    let release = (): void => undefined;
    const busy: Busy = { featureId: id, abort: new AbortController(), done: new Promise<void>((r) => (release = r)) };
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
      release();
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
 * What the feature's completed tasks, fixes and reworks said they did, oldest first (in one folder,
 * when given). Later runs get it, so work is handed on past fixes and reworks too.
 */
export function workLog(f: Pick<Feature, 'runs' | 'reworks'>, folder?: string): WorkNote[] {
  return f.runs
    .filter((r) => WRITE_KINDS.includes(r.kind) && r.status === 'completed' && (!folder || r.folder === folder))
    .map((r) => ({ label: workLabel(r, f.reworks), folder: r.folder, handoff: r.handoff ?? '' }));
}

function workLabel(r: TaskRun, reworks: Feature['reworks']): string {
  if (r.kind === 'task') return r.taskId ?? 'Task';
  if (r.kind === 'fix') return r.round ? `Fix (repair ${r.round})` : 'Fix';
  const request = r.round ? reworks?.[r.round - 1]?.request : undefined;
  return `${r.round ? `Rework ${r.round}` : 'Rework'}${request ? ` ("${request.replace(/\s+/g, ' ').trim().slice(0, 120)}")` : ''}`;
}

/** What a diagnosis or a fix in a new session gets beyond the spec: the work so far, the user's rework and answers. */
export function featureMemory(f: Pick<Feature, 'runs' | 'reworks' | 'answers'>, folder?: string): FeatureMemory {
  return { work: workLog(f, folder), reworks: (f.reworks ?? []).map((r) => r.request), answers: f.answers };
}

/** What a task retried in a new session is told about the attempt that was interrupted. */
function interruptedNote(previous: TaskRun | undefined): string {
  const last = previous?.handoff?.trim();
  return [
    'An earlier attempt at this task was interrupted and may have left partial changes. Inspect the folder and complete the work.',
    last ? `Its last message was:\n> ${last.replace(/\n/g, '\n> ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Whether a task of the feature has been implemented (a completed run). */
function taskDone(f: Pick<Feature, 'runs'>, taskId: string): boolean {
  return f.runs.some((r) => r.kind === 'task' && r.taskId === taskId && r.status === 'completed');
}

/** What a re-plan tells the planner about the tasks already implemented. */
export function doneTasksNote(ids: string[]): string {
  return `Tasks ${ids.join(', ')} are already implemented. Keep them in the spec unchanged, with the same IDs (Kode-S does not run them again), and put all new work in new tasks with new IDs.`;
}

/** A re-planned spec may not change a task that is already implemented: Kode-S would not run it again. */
export function changedDoneTasks(done: readonly SpecTask[], spec: Spec): string[] {
  return done
    .filter((d) => {
      const t = spec.tasks.find((x) => x.id === d.id);
      return !!t && (t.folder !== d.folder || t.instructions.trim() !== d.instructions.trim());
    })
    .map((d) => `Task ${d.id} is already implemented, so Kode-S does not run it again, but this spec changes it. Keep ${d.id} as it was, and put the new work in a new task with a new ID.`);
}

/** The runs that change code: a task, a fix, and a rework. */
const WRITE_KINDS: readonly RunKind[] = ['task', 'fix', 'rework'];

/** Automatic repair cycles used so far: since the approval, or since the last rework when there is one. */
export function automaticRepairs(f: Pick<Feature, 'repairs' | 'reworks'>): number {
  const round = f.reworks?.length || undefined;
  return f.repairs.filter((r) => !r.requested && r.rework === round).length;
}

/**
 * The review a feature gets when it finishes: it waits for the user, unless they accepted it
 * before and Claude has changed nothing since (a re-verification after the source went stale).
 */
export function reviewAfterFinish(f: Pick<Feature, 'review' | 'acceptedAt' | 'runs'>): 'pending' | 'accepted' {
  const changedSince = (at: string) => f.runs.some((r) => WRITE_KINDS.includes(r.kind) && r.startedAt > at);
  return f.review === 'accepted' && f.acceptedAt && !changedSince(f.acceptedAt) ? 'accepted' : 'pending';
}

/**
 * The review of a feature that just finished: a workflow without review accepts it at once;
 * otherwise it waits for the user (see reviewAfterFinish).
 */
export function finishedReview(f: Pick<Feature, 'review' | 'acceptedAt' | 'runs'>, wf: Pick<ResolvedWorkflow, 'review'>): Pick<Feature, 'review' | 'acceptedAt'> {
  if (!wf.review) return { review: 'accepted', acceptedAt: nowIso() };
  return { review: reviewAfterFinish(f) };
}

/** What prompts need to know about a workflow. */
export function promptWorkflow(wf: ResolvedWorkflow): PromptWorkflow {
  return { kind: wf.kind, title: wf.title, testsFirst: wf.testsFirst, coder: wf.coder, ...(wf.instructions ? { instructions: wf.instructions } : {}) };
}

/**
 * The session a fix or a rework continues: the newest completed task, fix or rework run in that
 * folder by that agent, which already knows the code. Undefined when there is none (a new session).
 */
export function repairSession(runs: readonly TaskRun[], folder: string, agent: string): string | undefined {
  return [...runs].reverse().find((r) => WRITE_KINDS.includes(r.kind) && r.folder === folder && r.agent === agent && r.status === 'completed' && !!r.sessionId)?.sessionId;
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

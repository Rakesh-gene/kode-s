import type { Feature, Kodespace, Workflow, WorkflowKind } from './types';
import { REPAIR_CYCLES_LIMIT, WORKFLOW_KINDS } from './types';

/**
 * Workflows: how each kind of work runs in a kodespace. Every kodespace has the built-in `feature`
 * and `bug` workflows; its `workflows` section changes their settings and adds workflows of its
 * own. A workflow names the agent for each stage and turns stages on or off:
 *
 *   Describe → Plan (or Investigate) → Approve → Tests first (or Reproduce) → Implement (or Fix) → Prove → Accept
 *
 * Kode-S runs every workflow with the same engine (the Coordinator); a workflow only configures it.
 */

/** The workflow of a feature that names none (every feature made before workflows existed). */
export const DEFAULT_WORKFLOW = 'feature';

/** A workflow with every setting decided. */
export interface ResolvedWorkflow {
  name: string;
  kind: WorkflowKind;
  title: string;
  description: string;
  planner: string;
  coder: string;
  diagnoser: string;
  approval: boolean;
  testsFirst: boolean;
  proof: boolean;
  review: boolean;
  /** Unset: the setting kodeS.maxRepairCycles. */
  repairCycles?: number;
  instructions?: string;
  builtIn: boolean;
}

type Defaults = Omit<ResolvedWorkflow, 'name' | 'builtIn' | 'repairCycles' | 'instructions'>;

/** What a workflow of each kind starts from. */
export const KIND_DEFAULTS: Record<WorkflowKind, Defaults> = {
  feature: {
    kind: 'feature',
    title: 'Feature',
    description: 'New or changed behaviour: Claude plans a spec, implements it folder by folder, and Kode-S proves it with tests.',
    planner: 'planner',
    coder: 'coder',
    diagnoser: 'diagnoser',
    approval: true,
    testsFirst: false,
    proof: true,
    review: true,
  },
  bug: {
    kind: 'bug',
    title: 'Bug fix',
    description: 'Something is broken: Claude finds the cause, a test reproduces the bug (it must fail first), and the fix makes it pass.',
    planner: 'investigator',
    coder: 'coder',
    diagnoser: 'diagnoser',
    approval: true,
    testsFirst: true,
    proof: true,
    review: true,
  },
};

/** The workflows every kodespace has. They can be changed, but not renamed or deleted. */
export const BUILT_IN_WORKFLOWS: readonly string[] = ['feature', 'bug'];

/** Workflow names, built-in first. */
export function workflowNames(ks: Pick<Kodespace, 'workflows'> | undefined): string[] {
  return [...BUILT_IN_WORKFLOWS, ...Object.keys(ks?.workflows ?? {}).filter((n) => !BUILT_IN_WORKFLOWS.includes(n))];
}

export function hasWorkflow(ks: Pick<Kodespace, 'workflows'> | undefined, name: string): boolean {
  return BUILT_IN_WORKFLOWS.includes(name) || !!ks?.workflows?.[name];
}

/** A workflow with the kodespace's settings over the defaults of its kind. Throws for an unknown name. */
export function resolveWorkflow(ks: Pick<Kodespace, 'workflows'> | undefined, name: string = DEFAULT_WORKFLOW): ResolvedWorkflow {
  const builtIn = BUILT_IN_WORKFLOWS.includes(name);
  const own = ks?.workflows?.[name];
  if (!builtIn && !own) throw new Error(`The workflow "${name}" does not exist in this kodespace.`);
  const kind: WorkflowKind = builtIn ? (name as WorkflowKind) : own?.kind && WORKFLOW_KINDS.includes(own.kind) ? own.kind : 'feature';
  const d = KIND_DEFAULTS[kind];
  const text = (v: string | undefined, fallback: string) => (v?.trim() ? v.trim() : fallback);
  const flag = (v: boolean | undefined, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
  const out: ResolvedWorkflow = {
    name,
    kind,
    title: text(own?.title, builtIn ? d.title : name),
    description: text(own?.description, builtIn ? d.description : ''),
    planner: text(own?.planner, d.planner),
    coder: text(own?.coder, d.coder),
    diagnoser: text(own?.diagnoser, d.diagnoser),
    approval: flag(own?.approval, d.approval),
    testsFirst: flag(own?.tests_first, d.testsFirst),
    proof: flag(own?.proof, d.proof),
    review: flag(own?.review, d.review),
    builtIn,
  };
  if (validRepairCycles(own?.repair_cycles)) out.repairCycles = own!.repair_cycles;
  if (own?.instructions?.trim()) out.instructions = own.instructions.trim();
  return out;
}

/** The workflow a feature follows; `feature` when it names one the kodespace no longer has. */
export function featureWorkflow(ks: Pick<Kodespace, 'workflows'> | undefined, f: Pick<Feature, 'workflow'>): ResolvedWorkflow {
  return resolveWorkflow(ks, f.workflow && hasWorkflow(ks, f.workflow) ? f.workflow : DEFAULT_WORKFLOW);
}

function validRepairCycles(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= REPAIR_CYCLES_LIMIT;
}

export function validateWorkflowName(name: string): string | undefined {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) return 'Use 1 to 32 lowercase letters, digits, "-" or "_".';
  return undefined;
}

/** What is wrong with a workflow's settings, or undefined. Agents must exist in the kodespace. */
export function validateWorkflow(ks: Pick<Kodespace, 'agents'>, wf: Workflow): string | undefined {
  if (wf.kind !== undefined && !WORKFLOW_KINDS.includes(wf.kind)) return `The kind must be one of ${WORKFLOW_KINDS.join(', ')}.`;
  for (const role of ['planner', 'coder', 'diagnoser'] as const) {
    const agent = wf[role]?.trim();
    if (agent && !ks.agents[agent]) return `The ${role} "${agent}" is not an agent of this kodespace.`;
  }
  if (wf.repair_cycles !== undefined && !validRepairCycles(wf.repair_cycles)) return `Repair cycles must be a whole number from 0 to ${REPAIR_CYCLES_LIMIT}.`;
  return undefined;
}

/** Only the settings given, trimmed: unset fields keep following the defaults. */
function cleanWorkflow(wf: Workflow, builtIn: boolean): Workflow {
  const out: Workflow = {};
  if (!builtIn && wf.kind) out.kind = wf.kind;
  for (const k of ['title', 'description', 'planner', 'coder', 'diagnoser', 'instructions'] as const) if (wf[k]?.trim()) out[k] = wf[k]!.trim();
  for (const k of ['approval', 'tests_first', 'proof', 'review'] as const) if (typeof wf[k] === 'boolean') out[k] = wf[k];
  if (wf.repair_cycles !== undefined) out.repair_cycles = wf.repair_cycles;
  return out;
}

/** Adds or changes a workflow. Built-in workflows keep their name and kind. */
export function upsertWorkflow(ks: Kodespace, name: string, wf: Workflow, previousName?: string): Kodespace {
  if (previousName && BUILT_IN_WORKFLOWS.includes(previousName) && previousName !== name) throw new Error(`"${previousName}" is built in and can't be renamed.`);
  const nameErr = validateWorkflowName(name);
  if (nameErr) throw new Error(nameErr);
  if (previousName !== name && hasWorkflow(ks, name)) throw new Error(`A workflow named "${name}" already exists.`);
  const err = validateWorkflow(ks, wf);
  if (err) throw new Error(err);
  const workflows = { ...(ks.workflows ?? {}) };
  if (previousName && previousName !== name) delete workflows[previousName];
  workflows[name] = cleanWorkflow(wf, BUILT_IN_WORKFLOWS.includes(name));
  return { ...ks, workflows };
}

/** Puts a built-in workflow back to its defaults. */
export function resetWorkflow(ks: Kodespace, name: string): Kodespace {
  if (!BUILT_IN_WORKFLOWS.includes(name)) throw new Error(`"${name}" is not a built-in workflow.`);
  return withoutWorkflow(ks, name);
}

/**
 * Deletes a workflow of the kodespace's own. `inUse` is how many unfinished features follow it:
 * they would lose their settings, so it can't be deleted until they are finished or cancelled.
 */
export function deleteWorkflow(ks: Kodespace, name: string, inUse = 0): Kodespace {
  if (BUILT_IN_WORKFLOWS.includes(name)) throw new Error(`"${name}" is built in and can't be deleted. Reset it to its defaults instead.`);
  if (!ks.workflows?.[name]) throw new Error(`There is no workflow named "${name}".`);
  if (inUse > 0) throw new Error(`"${name}" is used by ${inUse} unfinished feature${inUse === 1 ? '' : 's'}. Finish or cancel ${inUse === 1 ? 'it' : 'them'} first.`);
  return withoutWorkflow(ks, name);
}

function withoutWorkflow(ks: Kodespace, name: string): Kodespace {
  const workflows = { ...(ks.workflows ?? {}) };
  delete workflows[name];
  const out: Kodespace = { ...ks, workflows };
  if (Object.keys(workflows).length === 0) delete out.workflows;
  return out;
}

/** The workflows that use an agent for a stage, as "bug (planner)". */
export function workflowUses(ks: Kodespace, agent: string): string[] {
  const uses: string[] = [];
  for (const name of workflowNames(ks)) {
    const wf = resolveWorkflow(ks, name);
    const roles = (['planner', 'coder', 'diagnoser'] as const).filter((r) => wf[r] === agent);
    if (roles.length) uses.push(`${name} (${roles.join(', ')})`);
  }
  return uses;
}

// ---------------------------------------------------------------- stages, for the UI

export type StageKey = 'describe' | 'plan' | 'approve' | 'tests' | 'implement' | 'prove' | 'accept';
export type StageState = 'todo' | 'now' | 'done' | 'err' | 'auto' | 'skip';

export interface Stage {
  key: StageKey;
  label: string;
  state: StageState;
  /** Why a stage is automatic or skipped. */
  title?: string;
}

/** A workflow's stages, as the feature's header shows them before anything ran. */
export function workflowStages(wf: ResolvedWorkflow, skipProof = !wf.proof): Stage[] {
  const bug = wf.kind === 'bug';
  const stages: Stage[] = [
    { key: 'describe', label: 'Describe', state: 'todo' },
    { key: 'plan', label: bug ? 'Investigate' : 'Plan', state: 'todo' },
    wf.approval
      ? { key: 'approve', label: 'Approve spec', state: 'todo' }
      : { key: 'approve', label: 'Approve spec', state: 'auto', title: 'This workflow approves specs automatically (unless a spec adds commands to a folder setup).' },
  ];
  if (wf.testsFirst && !skipProof) stages.push({ key: 'tests', label: bug ? 'Reproduce' : 'Tests first', state: 'todo', title: bug ? 'The tests that reproduce the bug are written first; Kode-S checks they fail before the fix.' : 'The required tests are written first; Kode-S checks they fail before the change.' });
  stages.push({ key: 'implement', label: bug ? 'Fix' : 'Implement', state: 'todo' });
  stages.push(skipProof ? { key: 'prove', label: 'No proof', state: 'skip', title: 'Kode-S runs no build or tests for this work.' } : { key: 'prove', label: 'Prove', state: 'todo' });
  stages.push(wf.review ? { key: 'accept', label: 'Accept', state: 'todo' } : { key: 'accept', label: 'Accept', state: 'auto', title: 'This workflow accepts the work when it is done, without your review.' });
  return stages;
}

/**
 * Where a feature is in its workflow: the stages before the current one are done, the current one
 * is `now` (or `err` when the feature stopped there). Automatic and skipped stages keep their state.
 */
export function featureStages(
  wf: ResolvedWorkflow,
  f: Pick<Feature, 'status' | 'skipProof' | 'approval' | 'proof' | 'review' | 'reproduction' | 'runs'>,
  hasSpec: boolean,
  changeStarted: boolean,
): Stage[] {
  const stages = workflowStages(wf, !!f.skipProof);
  const keys = stages.map((s) => s.key);
  const at = (k: StageKey) => (keys.includes(k) ? keys.indexOf(k) : keys.indexOf('implement'));
  const testsDone = !!f.reproduction?.confirmed || !!f.reproduction?.waived || changeStarted;
  const implementStage = keys.includes('tests') && !testsDone ? at('tests') : at('implement');
  let now: number;
  let err = false;
  let finished = false;
  switch (f.status) {
    case 'planning':
      now = at('plan');
      break;
    case 'awaiting-approval':
      now = at('approve');
      break;
    case 'approved':
    case 'implementing':
      now = implementStage;
      break;
    case 'verifying':
    case 'repairing':
      now = at('prove');
      break;
    case 'passed':
    case 'implemented':
      now = at('accept');
      finished = f.review !== 'pending';
      break;
    default:
      err = true;
      now = f.proof ? at('prove') : f.approval ? implementStage : hasSpec ? at('approve') : at('plan');
  }
  return stages.map((s, i) => {
    if (s.state === 'skip') return s;
    if (i < now || (i === now && finished)) return { ...s, state: s.state === 'auto' ? 'auto' : 'done' };
    if (i === now) return { ...s, state: err ? 'err' : 'now' };
    return s;
  });
}

/** A one-line summary of what a workflow does, for the Workflows view. */
export function workflowSummary(wf: ResolvedWorkflow): string {
  const parts = [`${wf.planner} plans`];
  parts.push(wf.approval ? 'you approve' : 'approved automatically');
  if (wf.testsFirst && wf.proof) parts.push(wf.kind === 'bug' ? 'reproduced first' : 'tests first');
  parts.push(wf.proof ? 'proven' : 'without proof');
  parts.push(wf.review ? 'you accept' : 'accepted automatically');
  return parts.join(' · ');
}

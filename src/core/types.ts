// Domain types shared by the core (no VS Code imports here).

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Tools an agent can be given beyond what its role always has:
 * - `commands`: run the folders' declared commands (build, tests) through Kode-S, also in read-only
 *   runs (planning, investigation, diagnosis), for example to reproduce a failure. Write runs can
 *   always run their folder's commands.
 * - `git`: read git history (log, show, blame, diff, status, grep) in any kodespace folder.
 * - `web`: search the web and fetch pages without asking the user.
 */
export type AgentTool = 'commands' | 'git' | 'web';
export const AGENT_TOOLS: readonly AgentTool[] = ['commands', 'git', 'web'];
export const AGENT_TOOL_TEXT: Record<AgentTool, string> = {
  commands: "Run the folders' declared commands (build, tests) without asking, also when planning or diagnosing",
  git: 'Read git history (log, show, blame, diff, status, grep) without asking',
  web: 'Search the web and fetch pages without asking',
};

export interface AgentProfile {
  model: string;
  effort: Effort;
  description?: string;
  instructions?: string;
  budget_usd?: number;
  timeout_minutes?: number;
  /** Tools beyond the role's own. */
  tools?: AgentTool[];
  /** MCP servers of the kodespace (`mcp_servers`) this agent may use: their tools run without asking. */
  mcp?: string[];
}

/**
 * An MCP server the kodespace's agents can be given, in the shape of an entry in Claude's
 * `.mcp.json`. Values may use `${env:NAME}` for an environment variable, so secrets stay out of
 * the kodespace file.
 */
export interface McpServerConfig {
  type?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/** What the planner of a workflow is asked to do: plan new behaviour, or investigate a bug. */
export type WorkflowKind = 'feature' | 'bug';
export const WORKFLOW_KINDS: readonly WorkflowKind[] = ['feature', 'bug'];

/**
 * How one kind of work runs in a kodespace: the agent for each stage, and which stages run.
 * Every field is optional: unset fields take the built-in workflow's value (`feature` and `bug`),
 * or the default of the workflow's kind for a workflow the kodespace adds.
 */
export interface Workflow {
  kind?: WorkflowKind;
  /** Shown in the UI, for example "Bug fix". */
  title?: string;
  /** One line on when to use it. */
  description?: string;
  /** The agent that plans (or investigates) and writes the spec. */
  planner?: string;
  /** The agent the planner assigns tasks to unless another fits better. */
  coder?: string;
  /** The agent that diagnoses a failed proof. */
  diagnoser?: string;
  /** The user approves the spec before anything changes (default true). Off: approved automatically, unless the spec adds commands. */
  approval?: boolean;
  /**
   * The required tests are written first and must fail before the change is made (default: on for
   * bugs, where it shows the test reproduces the bug; off for features).
   */
  tests_first?: boolean;
  /** Proven by tests (default true). Off: work of this kind starts without proof. */
  proof?: boolean;
  /** The user reviews and accepts the finished work (default true). Off: done as soon as it passes. */
  review?: boolean;
  /** Automatic repair cycles (0 to 10); unset uses the setting kodeS.maxRepairCycles. */
  repair_cycles?: number;
  /** Added to the planner's prompt for work of this kind. */
  instructions?: string;
}

export interface KodespaceFolder {
  path: string;
}

export interface Kodespace {
  name: string;
  folders: Record<string, KodespaceFolder>;
  agents: Record<string, AgentProfile>;
  /** Changes to the built-in workflows (`feature`, `bug`) and workflows of its own. */
  workflows?: Record<string, Workflow>;
  /** MCP servers agents can be given. */
  mcp_servers?: Record<string, McpServerConfig>;
}

export const ROLE_AGENTS = { planner: 'planner', coder: 'coder', diagnoser: 'diagnoser', assistant: 'assistant', investigator: 'investigator' } as const;

/** Agents Kode-S itself uses for a role: they keep their names, can't be deleted and are not assigned to tasks. */
export const FIXED_ROLE_AGENTS: readonly string[] = ['planner', 'diagnoser', 'assistant', 'investigator'];

/** What each fixed role agent is used for. */
export const ROLE_PURPOSE: Record<string, string> = { planner: 'planning', diagnoser: 'repair diagnosis', assistant: 'chats', investigator: 'investigating bugs' };

/** The default number of automatic repair cycles per approval (setting `kodeS.maxRepairCycles`). */
export const MAX_REPAIR_CYCLES = 3;
/** The most automatic repair cycles the setting (or a workflow) allows. */
export const REPAIR_CYCLES_LIMIT = 10;

// ---- Folder setup ----

export type ReportFormat = 'auto' | 'jest' | 'playwright' | 'junit' | 'trx' | 'mocha' | 'rspec' | 'dart' | 'minimal';
export const REPORT_FORMATS: readonly ReportFormat[] = ['auto', 'jest', 'playwright', 'junit', 'trx', 'mocha', 'rspec', 'dart', 'minimal'];

export interface SetupCommand {
  run: string[];
  timeout_seconds?: number;
  /**
   * Path (relative to the folder) of the test report the command writes. A folder is read as
   * every XML file in it (JUnit or TRX), for runners that write one file per test class.
   */
  report?: string;
  report_format?: ReportFormat;
  /** Extra environment variables, for example a reporter's output path. */
  env?: Record<string, string>;
}

export interface FolderSetup {
  commands: Record<string, SetupCommand>;
  dependencies?: { check: string; install: string };
  verify: string[];
}

// ---- Spec ----

/**
 * How a criterion is proven:
 * - `integration`: tests that exercise behaviour through code (APIs, services, data, CLIs).
 * - `ui`: UI automation that drives what a user sees and clicks (for example Playwright).
 */
export type ProofKind = 'integration' | 'ui';
export const PROOF_KINDS: readonly ProofKind[] = ['integration', 'ui'];

/** An OpenSpec scenario: optional GIVEN steps, then WHEN and THEN steps. */
export interface Scenario {
  name: string;
  given?: string[];
  when: string[];
  then: string[];
}

/**
 * An acceptance criterion, written as an OpenSpec requirement: a name (the `### Requirement:`
 * heading), the requirement stated with SHALL or MUST, the capability it belongs to, and the
 * scenarios that show it. The ID links it to its proofs.
 */
export interface Criterion {
  id: string;
  text: string;
  name?: string;
  /** Kebab-case capability, for example `todo-persistence` (the OpenSpec specs/<capability>/ folder). */
  capability?: string;
  scenarios?: Scenario[];
}

export interface SpecTask {
  id: string;
  folder: string;
  agent: string;
  title: string;
  instructions: string;
  /** Where the implementing agent starts: files the planner found (relative to the task folder). */
  files?: TaskFile[];
  /** The planner's estimate of the task's size. */
  size?: 'small' | 'medium' | 'large';
  /**
   * `test`: the task writes the required tests before the change (a workflow with tests first).
   * Kode-S runs these tasks first, then checks that their tests fail, then runs the other tasks.
   */
  phase?: 'test';
}

export interface TaskFile {
  path: string;
  /** For example "40-120". */
  lines?: string;
  why?: string;
  /** The task creates this file. */
  new?: boolean;
}

export interface SpecProof {
  criterion: string;
  folder: string;
  command: string;
  kind: ProofKind;
  tests: string[];
}

/**
 * A command the spec adds to a folder's setup, for a proof the folder can't run today
 * (for example its UI runner exists but was never declared). Shown in the spec sheet and
 * added to the folder setup only when the user approves the spec. Existing commands are never changed.
 */
export interface SpecCommand {
  folder: string;
  name: string;
  run: string[];
  report?: string;
  report_format?: ReportFormat;
  timeout_seconds?: number;
  reason: string;
}

export interface Spec {
  /** OpenSpec change name: kebab-case, starting with a verb, for example `add-todo-persistence`. */
  change?: string;
  title: string;
  /** Why the change is needed (the OpenSpec proposal's Why): 50 to 1000 characters. */
  why?: string;
  summary?: string;
  /** A bug's root cause, from the investigation: the files and lines, and why the code does the wrong thing. */
  cause?: string;
  criteria: Criterion[];
  tasks: SpecTask[];
  proofs: SpecProof[];
  /** Proof commands to add to folder setups on approval. */
  setup?: SpecCommand[];
}

// ---- Feature ----

export type FeatureStatus =
  | 'planning'
  | 'awaiting-approval'
  | 'approved'
  | 'implementing'
  | 'verifying'
  | 'repairing'
  | 'passed'
  /** Every task is done, but the feature was implemented without proof: nothing was verified. */
  | 'implemented'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'stale';

export const ACTIVE_STATUSES: readonly FeatureStatus[] = ['planning', 'implementing', 'verifying', 'repairing'];

export type RunKind = 'plan' | 'task' | 'diagnose' | 'fix' | 'rework' | 'chat';
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'budget' | 'interrupted' | 'timeout';

export interface TaskRun {
  kind: RunKind;
  taskId?: string;
  agent: string;
  folder: string;
  model: string;
  effort: Effort;
  sessionId?: string;
  status: RunStatus;
  costUsd: number;
  /** What the run says it did and what later runs need to know: its HANDOFF line, or its last message. */
  handoff?: string;
  /** A fix: the repair cycle it carried out. A rework: the rework round. */
  round?: number;
  startedAt: string;
  endedAt?: string;
  error?: string;
  usage?: RunUsage;
}

/** What a run consumed, from the runtime's messages. Used to see where tokens go. */
export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** API calls (assistant messages). */
  turns: number;
  /** Tool calls by tool name, for example { Read: 6, Glob: 2 }. */
  toolCalls: Record<string, number>;
  /** Characters of tool results fed back to the model. */
  toolResultChars: number;
}

export type TestStatus = 'passed' | 'failed' | 'skipped' | 'missing' | 'duplicate';

export interface CommandOutcome {
  folder: string;
  command: string;
  exitCode: number | null;
  passed: boolean;
  timedOut?: boolean;
  outputTail?: string;
}

export interface ProofResult {
  criterion: string;
  folder: string;
  command: string;
  kind: ProofKind;
  passed: boolean;
  tests: { id: string; status: TestStatus; message?: string }[];
  reason?: string;
  exitCode: number | null;
  reportCopy?: string;
  outputTail?: string;
}

export interface ProofRecord {
  at: string;
  passed: boolean;
  verify: CommandOutcome[];
  proofs: ProofResult[];
  fingerprints: Record<string, string>;
  reason?: string;
}

export interface RepairAttempt {
  cycle: number;
  diagnosis: string;
  strategy: string;
  folder: string;
  outcome: 'pending' | 'passed' | 'failed' | 'rejected' | 'stopped';
  /** Set when the user asked for this fix (the Fix action); these don't count toward the automatic cycles. */
  note?: string;
  requested?: boolean;
  /** The rework round the repair belongs to (unset before the first rework): each round has its own automatic cycles. */
  rework?: number;
}

/** The user's answer to a question Claude asked during the feature, kept for the runs that come later. */
export interface UserAnswer {
  at: string;
  question: string;
  answer: string;
}

/** More work the user asked for after reviewing the finished feature. */
export interface ReworkRequest {
  at: string;
  request: string;
}

/**
 * The required tests, run before the change is made (a workflow with tests first). Each must exist
 * and fail: for a bug, that shows the test reproduces it.
 */
export interface Reproduction {
  at: string;
  /** Every required test exists and fails. */
  confirmed: boolean;
  /** The results, as a proof records them (`passed` is whether the tests passed). */
  proofs: ProofResult[];
  reason?: string;
  /** The user chose to go on without a confirmed reproduction. */
  waived?: boolean;
}

export interface Feature {
  id: string;
  description: string;
  /** The kodespace workflow it follows (unset: `feature`). */
  workflow?: string;
  status: FeatureStatus;
  createdAt: string;
  updatedAt: string;
  budgetUsd: number;
  costUsd: number;
  reason?: string;
  budgetExhausted?: boolean;
  approval?: { hash: string; at: string };
  runs: TaskRun[];
  proof?: ProofRecord;
  repairs: RepairAttempt[];
  feedback?: string;
  /**
   * Implement without proof: folders need no commands, the spec has no proofs, Kode-S runs no
   * builds or tests, and the feature ends as `implemented` instead of `passed`. Part of what an
   * approval binds.
   */
  skipProof?: boolean;
  /**
   * A finished feature (passed, or implemented without proof) waits for the user: `pending` until
   * they accept it, or ask for rework, which continues the feature and comes back for review.
   * Unset on features finished before reviews existed.
   */
  review?: 'pending' | 'accepted';
  acceptedAt?: string;
  /** Rework the user asked for after reviewing, oldest first. */
  reworks?: ReworkRequest[];
  /** The user's answers to Claude's questions, oldest first. Only the run that asked sees them otherwise. */
  answers?: UserAnswer[];
  /** The required tests before the change, for a workflow with tests first. */
  reproduction?: Reproduction;
}

/** A finished feature the user has not accepted yet. */
export function awaitingReview(f: Pick<Feature, 'status' | 'review'>): boolean {
  return (f.status === 'passed' || f.status === 'implemented') && f.review === 'pending';
}

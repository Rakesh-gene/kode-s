// Domain types shared by the core (no VS Code imports here).

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface AgentProfile {
  model: string;
  effort: Effort;
  description?: string;
  instructions?: string;
  budget_usd?: number;
  timeout_minutes?: number;
}

export interface KodespaceFolder {
  path: string;
}

export interface Kodespace {
  name: string;
  folders: Record<string, KodespaceFolder>;
  agents: Record<string, AgentProfile>;
}

export const ROLE_AGENTS = { planner: 'planner', coder: 'coder', diagnoser: 'diagnoser', assistant: 'assistant' } as const;

/** Agents Kode-S itself uses for a role: they keep their names, can't be deleted and are not assigned to tasks. */
export const FIXED_ROLE_AGENTS: readonly string[] = ['planner', 'diagnoser', 'assistant'];

/** What each fixed role agent is used for. */
export const ROLE_PURPOSE: Record<string, string> = { planner: 'planning', diagnoser: 'repair diagnosis', assistant: 'chats' };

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

export type RunKind = 'plan' | 'task' | 'diagnose' | 'fix' | 'chat';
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
  handoff?: string;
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
}

export interface Feature {
  id: string;
  description: string;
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
}

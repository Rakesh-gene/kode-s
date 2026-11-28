import type { Effort, RunUsage } from './types';

/** The interface the Coordinator uses. It keeps Claude SDK types out of the rest of the code. */
export interface AgentAdapter {
  start(run: AgentRunSpec): AgentRun;
  /** Models the runtime reports as available (for the agent editor). */
  listModels?(): Promise<{ id: string; name: string; supportsEffort?: boolean }[]>;
}

export interface AgentRunSpec {
  folder: string;
  otherFolders: string[];
  prompt: string;
  mode: 'read-only' | 'write';
  allowedCommands: string[][];
  agent: { name: string; model: string; effort: Effort; instructions?: string };
  maxBudgetUsd: number;
  timeoutMinutes: number;
  resumeSessionId?: string;
  /** Appended to the system prompt: Kode-S's role and rules for this run. */
  role?: string;
}

export type AgentEvent =
  | { type: 'text'; text: string; partial?: boolean }
  | { type: 'tool'; id: string; name: string; input: unknown }
  | { type: 'tool-result'; id: string; output: string; isError: boolean }
  | { type: 'skill'; name: string }
  | { type: 'usage'; costUsd: number }
  | { type: 'status'; text: string };

export interface Question {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
}

export type AgentRequest =
  | {
      id: string;
      kind: 'permission';
      toolName: string;
      input: Record<string, unknown>;
      reason: string;
      blockedPath?: string;
    }
  | { id: string; kind: 'question'; questions: Question[] };

export type Decision =
  | { type: 'allow-once' }
  | { type: 'allow-task' }
  | { type: 'deny'; message?: string }
  | { type: 'stop' }
  | { type: 'answer'; answers: Record<string, string> };

export interface AgentRunResult {
  status: 'completed' | 'failed' | 'cancelled' | 'budget';
  finalMessage: string;
  costUsd: number;
  error?: string;
  usage?: RunUsage;
}

export interface AgentRun {
  sessionId: Promise<string>;
  events: AsyncIterable<AgentEvent>;
  requests: AsyncIterable<AgentRequest>;
  /** Called when a request is no longer pending (decided, or its run aborted). */
  onRequestClosed?: (listener: (requestId: string) => void) => void;
  decide(requestId: string, decision: Decision): void;
  cancel(reason: string): Promise<void>;
  result: Promise<AgentRunResult>;
}

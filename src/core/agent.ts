import type { Effort, McpServerConfig, RunUsage } from './types';

/** What a chat may do beyond reading. Both are off by default. */
export interface ChatAccess {
  /** Run commands: the focus folder's declared commands without asking, others with approval. */
  commands: boolean;
  /** Edit files in any kodespace folder, each edit with approval. */
  edits: boolean;
}

/** The interface the Coordinator uses. It keeps Claude SDK types out of the rest of the code. */
export interface AgentAdapter {
  start(run: AgentRunSpec): AgentRun;
  /** Models the runtime reports as available (for the agent editor). */
  listModels?(): Promise<{ id: string; name: string; supportsEffort?: boolean }[]>;
  /** The model a run actually asks for, when the adapter renames it (a gateway's own model names). */
  resolveModel?(model: string): string;
}

export interface AgentRunSpec {
  folder: string;
  otherFolders: string[];
  prompt: string;
  /**
   * read-only: planning and diagnosis. write: a task or fix in its own folder (edits accepted there).
   * chat: a conversation; what it may do beyond reading is `chatAccess`, and every edit asks.
   */
  mode: 'read-only' | 'write' | 'chat';
  /** For `chat` runs: whether commands and edits are allowed (both ask unless pre-approved). */
  chatAccess?: ChatAccess;
  allowedCommands: string[][];
  agent: { name: string; model: string; effort: Effort; instructions?: string };
  maxBudgetUsd: number;
  timeoutMinutes: number;
  resumeSessionId?: string;
  /** Appended to the system prompt: Kode-S's role and rules for this run. */
  role?: string;
  /** Kode-S's own tools for this run (served as the in-process MCP server "kodes"). Calls never ask the user. */
  tools?: KodesTool[];
  /**
   * Called when Claude is about to finish (a Stop hook). Returns text that sends Claude back to
   * work in the same session (for example the checks that fail), or undefined to let it finish.
   */
  beforeFinish?: (signal: AbortSignal) => Promise<string | undefined>;
  /** The longest `beforeFinish` may take, in seconds. */
  beforeFinishTimeoutSeconds?: number;
  /**
   * Called before a Bash command runs (and before the user is asked about it). Returns why it is
   * refused and what to do instead, or undefined to let it go on as usual.
   */
  guardCommand?: (command: string) => string | undefined;
  /** The agent was given web access: WebSearch and WebFetch run without asking. */
  web?: boolean;
  /** MCP servers the agent was given (environment references resolved). Their tools run without asking. */
  mcpServers?: Record<string, McpServerConfig>;
}

/** The MCP server name Kode-S's tools are served under: Claude sees them as `mcp__kodes__<name>`. */
export const KODES_SERVER = 'kodes';
export const kodesToolName = (name: string): string => `mcp__${KODES_SERVER}__${name}`;

/** One parameter of a Kode-S tool: a string (optionally one of `values`), a list of strings, or a JSON object. */
export interface KodesToolParam {
  type: 'string' | 'string[]' | 'object';
  description: string;
  optional?: boolean;
  values?: string[];
}

/** A tool Kode-S itself serves to Claude during a run. */
export interface KodesTool {
  name: string;
  description: string;
  params: Record<string, KodesToolParam>;
  run(args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError?: boolean }>;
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
  /**
   * The run's last message that has a HANDOFF: line, when that is not the final message: Kode-S's
   * finish check sent Claude back to work after it wrote its handoff.
   */
  handoffMessage?: string;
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

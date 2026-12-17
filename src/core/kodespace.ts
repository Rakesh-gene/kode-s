import * as path from 'node:path';
import type { AgentProfile, AgentTool, Effort, Kodespace, McpServerConfig, Spec } from './types';
import { AGENT_TOOLS, EFFORTS, FIXED_ROLE_AGENTS, ROLE_PURPOSE } from './types';
import { DEFAULT_AGENT_TEXT, type RoleAgent } from './defaultAgents';
import { KODES_SERVER } from './agent';
import { workflowUses } from './workflows';

export { DEFAULT_AGENT_TEXT };

export interface AgentDefaults {
  model: string;
  effort: Effort;
}

/**
 * A new kodespace starts with the planner, coder and diagnoser agents (D5: same defaults for all
 * three), the investigator for bug fixes, and the assistant for chats.
 */
export function createKodespace(name: string, folderPaths: string[], defaults: AgentDefaults): Kodespace {
  const agent = (role: RoleAgent): AgentProfile => ({ model: defaults.model, effort: defaults.effort, ...DEFAULT_AGENT_TEXT[role] });
  let ks: Kodespace = {
    name: name.trim() || 'kodespace',
    folders: {},
    agents: { planner: agent('planner'), coder: agent('coder'), diagnoser: agent('diagnoser'), investigator: investigatorAgent(defaults), assistant: assistantAgent(defaults) },
  };
  for (const p of folderPaths) ks = addFolder(ks, p).kodespace;
  return ks;
}

/**
 * The bug investigator: read-only like the planner, with the folders' commands (to see the bug
 * fail) and git history (to see what changed in the code it suspects).
 */
export function investigatorAgent(defaults: AgentDefaults): AgentProfile {
  return { model: defaults.model, effort: defaults.effort, ...DEFAULT_AGENT_TEXT.investigator, tools: ['commands', 'git'] };
}

/**
 * The kodespace with the role agents it is missing (kodespaces made before bug fixes lack the
 * investigator), each with the planner's model and effort. The same object when none is missing.
 */
export function withRoleAgents(ks: Kodespace, defaults?: AgentDefaults): Kodespace {
  if (ks.agents.investigator) return ks;
  const base = ks.agents.planner ?? defaults ?? Object.values(ks.agents)[0];
  if (!base) return ks;
  return { ...ks, agents: { ...ks.agents, investigator: investigatorAgent({ model: base.model, effort: base.effort }) } };
}

/**
 * The chat agent: the default model, at medium effort (lower when the default is lower), since
 * most chat turns are questions. Kodespaces made before chats existed get it on their first chat.
 */
export function assistantAgent(defaults: AgentDefaults): AgentProfile {
  return { model: defaults.model, effort: defaults.effort === 'low' ? 'low' : 'medium', ...DEFAULT_AGENT_TEXT.assistant };
}

export function suggestAlias(ks: Kodespace, folderPath: string): string {
  const base =
    path
      .basename(path.resolve(folderPath))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'folder';
  let alias = base;
  for (let i = 2; ks.folders[alias]; i++) alias = `${base}-${i}`;
  return alias;
}

export function validateAlias(alias: string): string | undefined {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(alias)) {
    return 'Use 1â€“32 lowercase letters, digits, "-" or "_", starting with a letter or digit.';
  }
  return undefined;
}

function samePath(a: string, b: string): boolean {
  const n = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return n(a) === n(b);
}

/** Adds a folder. It never touches the folder on disk. */
export function addFolder(ks: Kodespace, folderPath: string, alias?: string): { kodespace: Kodespace; alias: string } {
  const existing = Object.entries(ks.folders).find(([, f]) => samePath(f.path, folderPath));
  if (existing) return { kodespace: ks, alias: existing[0] };
  const a = alias ?? suggestAlias(ks, folderPath);
  const err = validateAlias(a);
  if (err) throw new Error(err);
  if (ks.folders[a]) throw new Error(`The alias "${a}" is already used.`);
  return {
    kodespace: { ...ks, folders: { ...ks.folders, [a]: { path: path.resolve(folderPath) } } },
    alias: a,
  };
}

/** Removes a folder from the kodespace only. Files on disk are never deleted. */
export function removeFolder(ks: Kodespace, alias: string): Kodespace {
  const folders = { ...ks.folders };
  delete folders[alias];
  return { ...ks, folders };
}

export function validateAgentName(name: string): string | undefined {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) {
    return 'Use 1â€“32 lowercase letters, digits, "-" or "_".';
  }
  return undefined;
}

export function validateAgent(agent: AgentProfile, knownModels?: string[]): string | undefined {
  if (!agent?.model?.trim()) return 'Choose a model.';
  if (knownModels && knownModels.length > 0 && !knownModels.includes(agent.model)) {
    return `The model "${agent.model}" is not available from the runtime.`;
  }
  if (!EFFORTS.includes(agent.effort)) return `Effort must be one of ${EFFORTS.join(', ')}.`;
  if (agent.budget_usd !== undefined && !(agent.budget_usd > 0)) return 'Budget must be a positive number.';
  if (agent.timeout_minutes !== undefined && !(agent.timeout_minutes >= 1)) return 'Timeout must be at least 1 minute.';
  const unknownTool = (agent.tools ?? []).find((t) => !AGENT_TOOLS.includes(t));
  if (unknownTool) return `"${unknownTool}" is not a tool Kode-S can give an agent (${AGENT_TOOLS.join(', ')}).`;
  return undefined;
}

export function upsertAgent(ks: Kodespace, name: string, agent: AgentProfile, previousName?: string): Kodespace {
  const nameErr = validateAgentName(name);
  if (nameErr) throw new Error(nameErr);
  const err = validateAgent(agent);
  if (err) throw new Error(err);
  const unknownServer = (agent.mcp ?? []).find((m) => !ks.mcp_servers?.[m]);
  if (unknownServer) throw new Error(`"${unknownServer}" is not an MCP server of this kodespace.`);
  if (previousName && previousName !== name && workflowUses(ks, previousName).length) {
    throw new Error(`"${previousName}" is used by the workflow${workflowUses(ks, previousName).length === 1 ? '' : 's'} ${workflowUses(ks, previousName).join(', ')}. Change the workflow first.`);
  }
  const agents = { ...ks.agents };
  if (previousName && previousName !== name) {
    if (agents[name]) throw new Error(`An agent named "${name}" already exists.`);
    delete agents[previousName];
  }
  agents[name] = clean(agent);
  return { ...ks, agents };
}

export function duplicateAgentName(ks: Kodespace, name: string): string {
  let n = `${name}-copy`;
  for (let i = 2; ks.agents[n]; i++) n = `${name}-copy-${i}`;
  return n;
}

/** Agents that can't be deleted: the role agents, agents a workflow uses and any agent a spec assigns to a task. */
export function agentDeleteBlocker(ks: Kodespace, name: string, specs: Spec[]): string | undefined {
  if (!ks.agents[name]) return `There is no agent named "${name}".`;
  if (FIXED_ROLE_AGENTS.includes(name)) return `"${name}" is used for ${ROLE_PURPOSE[name]}.`;
  const inWorkflows = workflowUses(ks, name);
  if (inWorkflows.length) return `"${name}" is used by the workflow${inWorkflows.length === 1 ? '' : 's'} ${inWorkflows.join(', ')}.`;
  const uses = specs.reduce((n, s) => n + s.tasks.filter((t) => t.agent === name).length, 0);
  if (uses > 0) return `"${name}" is used by ${uses} task${uses === 1 ? '' : 's'} in a spec.`;
  return undefined;
}

export function deleteAgent(ks: Kodespace, name: string, specs: Spec[]): Kodespace {
  const blocker = agentDeleteBlocker(ks, name, specs);
  if (blocker) throw new Error(blocker);
  const agents = { ...ks.agents };
  delete agents[name];
  return { ...ks, agents };
}

export function agentRole(ks: Kodespace, name: string, specs: Spec[]): string {
  if (name === 'planner') return 'planner';
  if (name === 'diagnoser') return 'diagnoser';
  if (name === 'investigator') return 'bug investigator';
  if (name === 'assistant') return 'chats';
  const uses = specs.reduce((n, s) => n + s.tasks.filter((t) => t.agent === name).length, 0);
  return `used by ${uses} task${uses === 1 ? '' : 's'}`;
}

/** The agent's extra tools and MCP servers, as "commands, git, mcp:jira" (empty without any). */
export function agentToolsText(agent: AgentProfile): string {
  return [...(agent.tools ?? []), ...(agent.mcp ?? []).map((m) => `mcp:${m}`)].join(', ');
}

function clean(agent: AgentProfile): AgentProfile {
  const out: AgentProfile = { model: agent.model.trim(), effort: agent.effort };
  if (agent.description?.trim()) out.description = agent.description.trim();
  if (agent.instructions?.trim()) out.instructions = agent.instructions.trim();
  if (agent.budget_usd !== undefined) out.budget_usd = agent.budget_usd;
  if (agent.timeout_minutes !== undefined) out.timeout_minutes = agent.timeout_minutes;
  const tools = AGENT_TOOLS.filter((t) => agent.tools?.includes(t));
  if (tools.length) out.tools = tools as AgentTool[];
  const mcp = [...new Set((agent.mcp ?? []).map((m) => m.trim()).filter(Boolean))];
  if (mcp.length) out.mcp = mcp;
  return out;
}

// ---------------------------------------------------------------- MCP servers

export function validateMcpServerName(name: string): string | undefined {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(name)) return 'Use 1 to 32 letters, digits, "-" or "_".';
  if (name === KODES_SERVER) return `"${KODES_SERVER}" is the name of Kode-S's own tools.`;
  return undefined;
}

/**
 * An MCP server's settings from JSON in the shape of a `.mcp.json` entry: a local server
 * (`command`, `args`, `env`) or a remote one (`type` "http" or "sse", `url`, `headers`).
 */
export function parseMcpServer(raw: unknown): McpServerConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('An MCP server is a JSON object with "command" (a local server) or "url" (a remote one).');
  const o = raw as Record<string, unknown>;
  const strings = (v: unknown, what: string): string[] | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`"${what}" must be a list of strings.`);
    return v as string[];
  };
  const record = (v: unknown, what: string): Record<string, string> | undefined => {
    if (v === undefined) return undefined;
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.values(v).some((x) => typeof x !== 'string')) throw new Error(`"${what}" must be an object of strings.`);
    return v as Record<string, string>;
  };
  const type = o.type === undefined ? undefined : String(o.type);
  if (type !== undefined && !['stdio', 'http', 'sse'].includes(type)) throw new Error('"type" must be "stdio", "http" or "sse".');
  const out: McpServerConfig = {};
  if (type === 'http' || type === 'sse') {
    if (typeof o.url !== 'string' || !/^https?:\/\//.test(o.url)) throw new Error(`A ${type} server needs "url" (http or https).`);
    out.type = type;
    out.url = o.url;
    const headers = record(o.headers, 'headers');
    if (headers) out.headers = headers;
    return out;
  }
  if (typeof o.command !== 'string' || !o.command.trim()) throw new Error('A local MCP server needs "command" (or "type": "http" with "url" for a remote one).');
  if (type) out.type = 'stdio';
  out.command = o.command.trim();
  const args = strings(o.args, 'args');
  if (args) out.args = args;
  const env = record(o.env, 'env');
  if (env) out.env = env;
  return out;
}

export function upsertMcpServer(ks: Kodespace, name: string, server: McpServerConfig): Kodespace {
  const err = validateMcpServerName(name);
  if (err) throw new Error(err);
  return { ...ks, mcp_servers: { ...(ks.mcp_servers ?? {}), [name]: parseMcpServer(server) } };
}

/** The agents that use an MCP server. */
export function mcpServerUsers(ks: Kodespace, name: string): string[] {
  return Object.entries(ks.agents)
    .filter(([, a]) => a.mcp?.includes(name))
    .map(([n]) => n);
}

/** Removes an MCP server. An agent still using it blocks this. */
export function deleteMcpServer(ks: Kodespace, name: string): Kodespace {
  if (!ks.mcp_servers?.[name]) throw new Error(`There is no MCP server named "${name}".`);
  const users = mcpServerUsers(ks, name);
  if (users.length) throw new Error(`"${name}" is used by the agent${users.length === 1 ? '' : 's'} ${users.join(', ')}. Remove it from ${users.length === 1 ? 'that agent' : 'them'} first.`);
  const servers = { ...ks.mcp_servers };
  delete servers[name];
  const out: Kodespace = { ...ks, mcp_servers: servers };
  if (Object.keys(servers).length === 0) delete out.mcp_servers;
  return out;
}

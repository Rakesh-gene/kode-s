import * as path from 'node:path';
import type { AgentProfile, Effort, Kodespace, Spec } from './types';
import { EFFORTS, FIXED_ROLE_AGENTS, ROLE_PURPOSE } from './types';
import { DEFAULT_AGENT_TEXT, type RoleAgent } from './defaultAgents';

export { DEFAULT_AGENT_TEXT };

export interface AgentDefaults {
  model: string;
  effort: Effort;
}

/**
 * A new kodespace starts with the planner, coder and diagnoser agents (D5: same defaults for all
 * three), and the assistant for chats.
 */
export function createKodespace(name: string, folderPaths: string[], defaults: AgentDefaults): Kodespace {
  const agent = (role: RoleAgent): AgentProfile => ({ model: defaults.model, effort: defaults.effort, ...DEFAULT_AGENT_TEXT[role] });
  let ks: Kodespace = {
    name: name.trim() || 'kodespace',
    folders: {},
    agents: { planner: agent('planner'), coder: agent('coder'), diagnoser: agent('diagnoser'), assistant: assistantAgent(defaults) },
  };
  for (const p of folderPaths) ks = addFolder(ks, p).kodespace;
  return ks;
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
  return undefined;
}

export function upsertAgent(ks: Kodespace, name: string, agent: AgentProfile, previousName?: string): Kodespace {
  const nameErr = validateAgentName(name);
  if (nameErr) throw new Error(nameErr);
  const err = validateAgent(agent);
  if (err) throw new Error(err);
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

/** Agents that can't be deleted: the role agents and any agent a spec assigns to a task. */
export function agentDeleteBlocker(ks: Kodespace, name: string, specs: Spec[]): string | undefined {
  if (!ks.agents[name]) return `There is no agent named "${name}".`;
  if (FIXED_ROLE_AGENTS.includes(name)) return `"${name}" is used for ${ROLE_PURPOSE[name]}.`;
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
  if (name === 'assistant') return 'chats';
  const uses = specs.reduce((n, s) => n + s.tasks.filter((t) => t.agent === name).length, 0);
  return `used by ${uses} task${uses === 1 ? '' : 's'}`;
}

function clean(agent: AgentProfile): AgentProfile {
  const out: AgentProfile = { model: agent.model.trim(), effort: agent.effort };
  if (agent.description?.trim()) out.description = agent.description.trim();
  if (agent.instructions?.trim()) out.instructions = agent.instructions.trim();
  if (agent.budget_usd !== undefined) out.budget_usd = agent.budget_usd;
  if (agent.timeout_minutes !== undefined) out.timeout_minutes = agent.timeout_minutes;
  return out;
}

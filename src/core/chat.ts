import type { AgentAdapter, AgentEvent, AgentRun, AgentRunResult, AgentRunSpec, ChatAccess, KodesTool } from './agent';
import { gitTool, resolveMcpServers, runGrants, toolsNote } from './agentTools';
import type { CommandRunner } from './commandRunner';
import { describeDecision, describeRequest, describeUsage, runCost, sessionCostSoFar, summarizeInput, type ActivityEntry } from './coordinator';
import { assistantAgent, type AgentDefaults } from './kodespace';
import { chatAccessNote, chatFirstPrompt, chatRole, describeAccess, type FolderConfigInfo } from './prompts';
import type { Redactor } from './redact';
import type { RequestBroker } from './requests';
import type { Store } from './store';
import { EFFORTS, type Effort, type FolderSetup, type Kodespace, type TaskRun } from './types';
import { Emitter, newId, nowIso, tail } from './util';

/** A conversation with Claude about the kodespace folders: no spec, approval or proof. */
export interface Chat {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** The agent that answers (default `assistant`). */
  agent: string;
  /** The model this chat answers with, instead of its agent's. Unset: the agent's. */
  model?: string;
  /** The reasoning effort this chat answers with, instead of its agent's. Unset: the agent's. */
  effort?: Effort;
  /** The folder the chat runs in: its CLAUDE.md loads and its declared commands may run. Default: the first folder. */
  focus?: string;
  access: ChatAccess;
  budgetUsd: number;
  costUsd: number;
  /** The Claude session the next message continues. */
  sessionId?: string;
  /** The access the session was last told about; a change is announced with the next message. */
  toldAccess?: ChatAccess;
  runs: TaskRun[];
}

export interface ChatSettings {
  chatBudgetUsd: number;
  taskTimeoutMinutes: number;
  agentDefaults: AgentDefaults;
}

export interface ChatDeps {
  store: Store;
  /** The adapter in use (tests swap it). */
  adapter: () => AgentAdapter;
  broker: RequestBroker;
  redactor: Redactor;
  settings: () => ChatSettings;
  /** The running feature, if any: while it runs, chats may only read. */
  featureRunning: () => string | undefined;
  /** Project maps of the folders, for the first message of a session. */
  contexts: (aliases: string[]) => Promise<Record<string, string | undefined>>;
  claudeConfig: (folderPath: string) => Promise<FolderConfigInfo | undefined>;
  /** Saves a kodespace that gained the assistant agent. */
  saveKodespace: (ks: Kodespace) => Promise<void>;
  /** The model IDs the runtime offers (cached), or undefined when it can't tell. */
  knownModels?: () => Promise<string[] | undefined>;
  /** The model a run asks for (a gateway's own name for a Claude model). */
  resolveModel?: (model: string) => string;
  /** Runs the git tool for an agent given `git`. Without it, chats get no git tool. */
  runner?: CommandRunner;
  log?: (line: string) => void;
}

/** The agent a chat answers with: its own, or `assistant` when that agent no longer exists. */
export function chatAgentName(ks: Kodespace | undefined, agent: string): string {
  return ks?.agents[agent] ? agent : 'assistant';
}

/** The model and effort a chat answers with: its own choice, else its agent's. */
export function chatModel(ks: Kodespace | undefined, chat: Pick<Chat, 'agent' | 'model' | 'effort'>): { model?: string; effort?: Effort } {
  const profile = ks?.agents[chatAgentName(ks, chat.agent)];
  return { model: chat.model ?? profile?.model, effort: chat.effort ?? profile?.effort };
}

const DEFAULT_TITLE = 'New chat';
/** How much of the earlier conversation seeds a new session when the old one is gone. */
const HISTORY_CHARS = 12000;

interface Running {
  run?: AgentRun;
  /** Can run commands or edit files: blocks features and other such chats. */
  acts: boolean;
  cancelled: boolean;
  timedOut: boolean;
}

/** Runs chats. Each chat runs one message at a time; read-only chats may run alongside anything. */
export class ChatService {
  readonly changed = new Emitter<Chat>();
  readonly deleted = new Emitter<string>();
  readonly activity = new Emitter<{ chatId: string; entry: ActivityEntry }>();
  /** A chat started or stopped answering. */
  readonly runningChanged = new Emitter<string>();

  private cache = new Map<string, Chat>();
  private running = new Map<string, Running>();
  /** "Allow for this chat" memory per chat (exact tool + input), for the life of the window. */
  private remembered = new Map<string, Set<string>>();
  private writes = new Map<string, Promise<void>>();

  constructor(private readonly d: ChatDeps) {
    d.broker.decided.on((pr) => {
      if (pr.ownerKind === 'chat' && pr.decision) this.entry(pr.ownerId, 'request', `${describeDecision(pr.decision, 'chat')}: ${describeRequest(pr.request, pr.roots)}`, pr.label);
    });
  }

  // ---------------------------------------------------------------- queries

  async list(): Promise<Chat[]> {
    const list = await this.d.store.listChats<Chat>();
    return list.map((c) => this.cache.get(c.id) ?? c);
  }

  async get(id: string): Promise<Chat | undefined> {
    const cached = this.cache.get(id);
    if (cached) return cached;
    const c = await this.d.store.readChat<Chat>(id);
    if (c) this.cache.set(id, c);
    return c;
  }

  async transcript(id: string, limit = 800): Promise<ActivityEntry[]> {
    await this.writes.get(id);
    return (await this.d.store.readChatActivity(id, limit)) as ActivityEntry[];
  }

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  runningIds(): string[] {
    return [...this.running.keys()];
  }

  /** Why no feature may start now: a chat that can run commands or edit files is answering. */
  blocksFeatures(): string | undefined {
    for (const [id, r] of this.running) {
      if (r.acts) return `A chat that can run commands or edit files is answering ("${this.cache.get(id)?.title ?? id}"). Wait for it, or stop it.`;
    }
    return undefined;
  }

  // ---------------------------------------------------------------- lifecycle

  async create(o: { title?: string; agent?: string; model?: string; effort?: Effort; focus?: string; access?: Partial<ChatAccess>; budgetUsd?: number } = {}): Promise<Chat> {
    const model = o.model !== undefined ? checkModel(o.model) : undefined;
    if (o.effort) checkEffort(o.effort);
    const chat: Chat = {
      id: `chat-${newId()}`,
      title: o.title?.trim() || DEFAULT_TITLE,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      agent: o.agent ?? 'assistant',
      ...(model ? { model } : {}),
      ...(o.effort ? { effort: o.effort } : {}),
      ...(o.focus ? { focus: o.focus } : {}),
      access: { commands: !!o.access?.commands, edits: !!o.access?.edits },
      budgetUsd: o.budgetUsd ?? this.d.settings().chatBudgetUsd,
      costUsd: 0,
      runs: [],
    };
    await this.save(chat);
    return chat;
  }

  /** Changes a chat's settings between messages. A new access is announced to Claude with the next message. */
  async update(
    id: string,
    patch: { title?: string; agent?: string; model?: string; effort?: Effort | ''; focus?: string; access?: Partial<ChatAccess>; budgetUsd?: number },
  ): Promise<Chat> {
    const choosing = patch.model !== undefined || patch.effort !== undefined || patch.agent !== undefined;
    // Everything that needs a wait comes first: from the "not while answering" check to the
    // change itself nothing awaits, so another update or a send can't slip in between.
    const ks = choosing ? await this.d.store.readKodespace().catch(() => undefined) : undefined;
    const chat = await this.must(id);
    if (this.running.has(id) && (patch.agent !== undefined || patch.model !== undefined || patch.effort !== undefined || patch.focus !== undefined || patch.access !== undefined)) {
      throw new Error('Claude is answering in this chat. Change its settings when it has finished, or stop it.');
    }
    // Check every value before changing anything, so a rejected change leaves the chat as it was.
    const model = patch.model !== undefined ? checkModel(patch.model) : undefined;
    if (patch.effort) checkEffort(patch.effort);
    if (patch.budgetUsd !== undefined && !(patch.budgetUsd > 0)) throw new Error('The budget must be more than $0.');
    const before = choosing ? chatModel(ks, chat) : undefined;
    if (patch.title !== undefined) chat.title = patch.title.trim() || chat.title;
    // A new model or effort continues the session: the conversation carries over.
    if (patch.model !== undefined) {
      if (model) chat.model = model;
      else delete chat.model;
    }
    if (patch.effort !== undefined) {
      if (patch.effort) chat.effort = patch.effort;
      else delete chat.effort;
    }
    if (patch.agent !== undefined) chat.agent = patch.agent;
    if (patch.focus !== undefined) {
      // The working folder decides which CLAUDE.md is loaded, so a new one starts a new session.
      if (patch.focus !== chat.focus) delete chat.sessionId;
      chat.focus = patch.focus;
    }
    if (patch.access) chat.access = { commands: patch.access.commands ?? chat.access.commands, edits: patch.access.edits ?? chat.access.edits };
    if (patch.budgetUsd !== undefined) chat.budgetUsd = patch.budgetUsd;
    const after = before ? chatModel(ks, chat) : undefined;
    await this.save(chat);
    if (patch.access) this.entry(id, 'status', `This chat may now ${describeAccess(chat.access)}.`);
    if (before && after && (before.model !== after.model || before.effort !== after.effort)) {
      this.entry(id, 'status', `This chat now answers with ${after.model ?? "its agent's model"} at ${after.effort ?? "its agent's"} effort.`);
    }
    return chat;
  }

  async delete(id: string): Promise<void> {
    if (this.running.has(id)) throw new Error('Claude is answering in this chat. Stop it first.');
    this.cache.delete(id);
    this.remembered.delete(id);
    await this.writes.get(id);
    this.writes.delete(id);
    await this.d.store.deleteChat(id);
    this.deleted.fire(id);
  }

  /** Stops the chat's current answer. */
  async cancel(id: string): Promise<void> {
    const r = this.running.get(id);
    if (!r) return;
    r.cancelled = true;
    await r.run?.cancel('Stopped by you');
  }

  /** Stops every chat (window closing). */
  async cancelAll(): Promise<void> {
    await Promise.all(this.runningIds().map((id) => this.cancel(id).catch(() => undefined)));
  }

  /** Throws when a chat is answering, so the open kodespace must not change. */
  assertIdle(): void {
    if (this.running.size) throw new Error('A chat is answering. Stop it before switching kodespaces.');
  }

  /** Forgets everything read from the previous kodespace. */
  reset(): void {
    this.assertIdle();
    this.cache.clear();
    this.remembered.clear();
  }

  // ---------------------------------------------------------------- a message

  /**
   * Sends a message and waits for Claude's answer. Problems with the chat itself (busy, budget,
   * a feature running) throw; a failed or stopped answer is recorded in the transcript.
   */
  async send(id: string, message: string): Promise<void> {
    const text = message.trim();
    if (!text) throw new Error('Type a message first.');
    let chat = await this.must(id);
    if (this.running.has(id)) throw new Error('Claude is still answering in this chat. Wait, or press Stop.');
    const acts = chat.access.commands || chat.access.edits;
    if (acts) {
      if (this.d.featureRunning()) throw new Error('A feature is running. While it runs, chats can only read: turn off commands and edits for this chat, or wait.');
      const other = [...this.running.values()].some((r) => r.acts);
      if (other) throw new Error('Another chat that can run commands or edit files is answering. Wait for it, or turn off commands and edits here.');
    }
    const remaining = chat.budgetUsd - chat.costUsd;
    if (remaining <= 0.0001) throw new Error(`This chat's budget of $${chat.budgetUsd.toFixed(2)} is spent. Raise the budget to continue.`);

    const ks = await this.kodespace();
    const aliases = Object.keys(ks.folders);
    if (!aliases.length) throw new Error('The kodespace has no folders. Add a folder first.');
    const focus = chat.focus && ks.folders[chat.focus] ? chat.focus : aliases[0];
    const agentName = chatAgentName(ks, chat.agent);
    const { model, effort } = chatModel(ks, chat);
    // A model the runtime does not offer would fail at start; say so instead (as features do).
    const known = await this.d.knownModels?.().catch(() => undefined);
    if (model && known?.length && !known.includes(this.d.resolveModel?.(model) ?? model)) {
      throw new Error(
        chat.model
          ? `This chat's model "${model}" is not offered by the runtime (${known.join(', ')}). Choose another model in the chat header, or the agent's.`
          : `The agent "${agentName}" uses the model "${model}", which the runtime does not offer (${known.join(', ')}). Edit the agent, or choose a model for this chat.`,
      );
    }
    // A model or effort chosen since the last answer: if the continued session then fails, the
    // choice is the likely cause, not an expired session, so the session is kept.
    const last = [...chat.runs].reverse().find((r) => r.status === 'completed');
    const choiceChanged = !!last && (last.model !== model || last.effort !== effort);
    const setups: Record<string, FolderSetup | undefined> = {};
    for (const a of aliases) setups[a] = await this.d.store.readSetup(a);

    const state: Running = { acts, cancelled: false, timedOut: false };
    this.running.set(id, state);
    this.runningChanged.fire(id);
    try {
      this.entry(id, 'user', text);
      if (chat.title === DEFAULT_TITLE) chat.title = titleFrom(text);
      const firstPrompt = async (history?: string) =>
        chatFirstPrompt({ ks, setups, focus, message: text, history, contexts: await this.d.contexts(aliases).catch(() => ({})), configs: await this.configs(ks) });
      const accessChanged = !!chat.sessionId && !sameAccess(chat.toldAccess, chat.access);
      const prompt = chat.sessionId ? `${accessChanged ? `${chatAccessNote(chat.access)}\n\n` : ''}${text}` : await firstPrompt();
      const resumed = !!chat.sessionId;
      let result = await this.turn(chat, state, { ks, setups, focus, agentName, prompt, resumeSessionId: chat.sessionId });
      const failedAtStart = resumed && result.status === 'failed' && !result.finalMessage && !state.cancelled;
      if (failedAtStart && choiceChanged) {
        this.entry(
          id,
          'error',
          `Kode-S could not answer with ${model} at ${effort} effort: ${this.d.redactor.redact(result.error ?? 'unknown error')}. The conversation is kept: choose another model or effort (or the agent's) and send again.`,
        );
      } else if (failedAtStart) {
        // The session is gone (for example after a long break): start a new one from the transcript.
        this.entry(id, 'status', 'The earlier session could not be continued; starting a new one with the conversation so far.');
        chat = await this.must(id);
        delete chat.sessionId;
        result = await this.turn(chat, state, { ks, setups, focus, agentName, prompt: await firstPrompt(await this.history(id, text)) });
      }
    } finally {
      this.running.delete(id);
      this.runningChanged.fire(id);
      this.write(id, () => this.d.store.trimChatActivity(id));
      // An answered message is stored: its transcript is on disk for any reader, another window included.
      await this.writes.get(id);
    }
  }

  // ================================================================ internals

  private async turn(
    chat: Chat,
    state: Running,
    o: { ks: Kodespace; setups: Record<string, FolderSetup | undefined>; focus: string; agentName: string; prompt: string; resumeSessionId?: string },
  ): Promise<AgentRunResult> {
    const agent = o.ks.agents[o.agentName];
    // The chat's own choice overrides its agent's for this chat only.
    const model = chat.model ?? agent.model;
    const effort = chat.effort ?? agent.effort;
    const folder = o.ks.folders[o.focus];
    const priorSessionCost = sessionCostSoFar(chat.runs, o.resumeSessionId);
    const timeoutMinutes = agent.timeout_minutes ?? this.d.settings().taskTimeoutMinutes;
    // The tools the agent was given. Commands are the chat's own choice (Allow commands).
    const grants = runGrants(agent.tools, 'chat');
    const mcp = resolveMcpServers(o.ks, agent.mcp ?? []);
    if (mcp.problems.length) throw new Error(`${mcp.problems.join(' ')} Set it, or edit the agent "${o.agentName}".`);
    const tools: KodesTool[] = [];
    if (grants.git && this.d.runner) tools.push(gitTool(Object.fromEntries(Object.entries(o.ks.folders).map(([a, f]) => [a, f.path])), this.d.runner, new AbortController().signal, o.focus));
    const note = toolsNote({ git: tools.length > 0, web: grants.web, mcp: agent.mcp });
    const spec: AgentRunSpec = {
      folder: folder.path,
      otherFolders: Object.entries(o.ks.folders)
        .filter(([a]) => a !== o.focus)
        .map(([, f]) => f.path),
      prompt: o.prompt,
      mode: 'chat',
      chatAccess: { ...chat.access },
      allowedCommands: chat.access.commands ? Object.values(o.setups[o.focus]?.commands ?? {}).map((c) => c.run) : [],
      agent: { name: o.agentName, model, effort, instructions: agent.instructions },
      maxBudgetUsd: Math.min(agent.budget_usd ?? Number.POSITIVE_INFINITY, chat.budgetUsd - chat.costUsd) + priorSessionCost,
      timeoutMinutes,
      resumeSessionId: o.resumeSessionId,
      role: [chatRole(chat.access), note].filter(Boolean).join('\n\n'),
      ...(tools.length ? { tools } : {}),
      ...(grants.web ? { web: true } : {}),
      ...(Object.keys(mcp.servers).length ? { mcpServers: mcp.servers } : {}),
    };
    const label = `chat · ${o.focus} · ${o.agentName} (${model}, ${effort})`;
    const record: TaskRun = { kind: 'chat', agent: o.agentName, folder: o.focus, model, effort, status: 'running', costUsd: 0, startedAt: nowIso(), sessionId: o.resumeSessionId };
    chat.runs.push(record);
    chat.toldAccess = { ...chat.access };
    await this.save(chat);

    const run = this.d.adapter().start(spec);
    state.run = run;
    if (state.cancelled) void run.cancel('Stopped by you');
    run.sessionId.then(
      async (sid) => {
        record.sessionId = sid;
        const cur = await this.must(chat.id);
        cur.sessionId = sid;
        await this.save(cur);
      },
      () => undefined,
    );
    let remembered = this.remembered.get(chat.id);
    if (!remembered) this.remembered.set(chat.id, (remembered = new Set()));
    const roots = Object.fromEntries(Object.entries(o.ks.folders).map(([a, f]) => [a, f.path]));
    const hosted = this.d.broker.host(run, {
      ownerId: chat.id,
      ownerKind: 'chat',
      folder: folder.path,
      folderAlias: o.focus,
      roots,
      agent: o.agentName,
      label,
      remembered,
      onPending: (pr) => this.entry(chat.id, 'request', `Waiting for you: ${describeRequest(pr.request, roots)}`, label),
      onStop: () => {
        state.cancelled = true;
      },
    });
    let activeMs = 0;
    let lastTick = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      if (hosted.pendingCount() === 0) activeMs += now - lastTick;
      lastTick = now;
      if (activeMs > timeoutMinutes * 60_000 && !state.timedOut) {
        state.timedOut = true;
        void run.cancel(`Active-time limit of ${timeoutMinutes} minutes reached`);
      }
    }, 1000);

    const baseCost = chat.costUsd;
    let lastText = '';
    const pump = (async () => {
      for await (const ev of run.events) {
        if (ev.type === 'text' && !ev.partial) lastText = ev.text;
        this.onEvent(chat.id, ev, label, baseCost, priorSessionCost, roots);
      }
    })();

    let result: AgentRunResult;
    try {
      result = await run.result;
    } catch (err) {
      result = { status: 'failed', finalMessage: '', costUsd: 0, error: (err as Error).message };
    } finally {
      clearInterval(timer);
    }
    await Promise.race([pump, new Promise((r) => setTimeout(r, 2000))]);
    await hosted.finish();
    state.run = undefined;

    if (state.timedOut && result.status === 'cancelled') {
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
    const cur = await this.must(chat.id);
    cur.costUsd = Math.round((cur.costUsd + result.costUsd) * 1e6) / 1e6;
    await this.save(cur);

    // The answer itself was already shown as Claude wrote it; show the final message only if it differs.
    if (result.finalMessage && result.finalMessage.trim() !== lastText.trim()) this.entry(chat.id, 'text', result.finalMessage, label);
    this.entry(chat.id, 'cost', `$${result.costUsd.toFixed(4)}${result.usage ? ` · ${describeUsage(result.usage)}` : ''}${result.status === 'completed' ? '' : ` · ${record.status}`}`, label);
    if (result.status === 'budget') this.entry(chat.id, 'error', `This answer reached the chat's budget. Raise the budget to continue.`, label);
    else if (record.status === 'cancelled') this.entry(chat.id, 'status', 'Stopped.', label);
    else if (result.status === 'failed' && (result.finalMessage || !o.resumeSessionId)) this.entry(chat.id, 'error', `Kode-S could not answer: ${this.d.redactor.redact(result.error ?? 'unknown error')}`, label);
    return result;
  }

  private onEvent(chatId: string, ev: AgentEvent, label: string, baseCost: number, priorSessionCost: number, roots: Record<string, string>): void {
    switch (ev.type) {
      case 'text':
        this.entry(chatId, 'text', ev.text, label, !!ev.partial);
        break;
      case 'tool':
        this.entry(chatId, 'tool', `${ev.name} ${summarizeInput(ev.input, roots)}`, label);
        break;
      case 'tool-result':
        this.entry(chatId, 'tool-result', `${ev.isError ? '✗ ' : ''}${tail(ev.output, 1500)}`, label);
        break;
      case 'skill':
        this.entry(chatId, 'skill', `Skill: ${ev.name}`, label);
        break;
      case 'usage': {
        const c = this.cache.get(chatId);
        if (c) this.changed.fire({ ...c, costUsd: Math.round((baseCost + runCost(ev.costUsd, priorSessionCost)) * 1e6) / 1e6 });
        break;
      }
      case 'status':
        this.entry(chatId, 'status', ev.text, label);
        break;
    }
  }

  /** The kodespace, with the assistant agent added (and saved) if it was made before chats existed. */
  private async kodespace(): Promise<Kodespace> {
    const ks = await this.d.store.readKodespace();
    if (!ks) throw new Error('Open or create a kodespace first.');
    if (!ks.agents.assistant) {
      const withAssistant = { ...ks, agents: { ...ks.agents, assistant: assistantAgent(this.d.settings().agentDefaults) } };
      await this.d.saveKodespace(withAssistant);
      return withAssistant;
    }
    return ks;
  }

  private async configs(ks: Kodespace): Promise<Record<string, FolderConfigInfo | undefined>> {
    const out: Record<string, FolderConfigInfo | undefined> = {};
    for (const [alias, f] of Object.entries(ks.folders)) out[alias] = await this.d.claudeConfig(f.path).catch(() => undefined);
    return out;
  }

  /** The conversation so far, newest last, within a size limit, without the message being sent. */
  private async history(id: string, current: string): Promise<string> {
    const entries = (await this.transcript(id, 400)).filter((e) => e.kind === 'user' || (e.kind === 'text' && !e.partial));
    if (entries.length && entries[entries.length - 1].kind === 'user' && entries[entries.length - 1].text.trim() === current) entries.pop();
    const lines: string[] = [];
    let size = 0;
    for (const e of [...entries].reverse()) {
      const line = `${e.kind === 'user' ? 'User' : 'You'}: ${e.text.length > 1500 ? `${e.text.slice(0, 1500)}…` : e.text}`;
      if (size + line.length > HISTORY_CHARS) break;
      lines.unshift(line);
      size += line.length;
    }
    return lines.join('\n\n');
  }

  private async must(id: string): Promise<Chat> {
    const c = await this.get(id);
    if (!c) throw new Error(`Unknown chat ${id}.`);
    return c;
  }

  private async save(chat: Chat): Promise<void> {
    chat.updatedAt = nowIso();
    this.cache.set(chat.id, chat);
    await this.d.store.writeChat(chat);
    this.changed.fire(chat);
  }

  private entry(chatId: string, kind: ActivityEntry['kind'], text: string, label?: string, partial = false): void {
    const e: ActivityEntry = { at: nowIso(), kind, text: this.d.redactor.redact(text), label, partial: partial || undefined };
    this.activity.fire({ chatId, entry: e });
    if (!partial) this.write(chatId, () => this.d.store.appendChatActivity(chatId, e));
  }

  /** Transcript writes run one after another per chat, so lines keep their order. */
  private write(chatId: string, op: () => Promise<void>): void {
    const next = (this.writes.get(chatId) ?? Promise.resolve()).then(op).catch(() => undefined);
    this.writes.set(chatId, next);
  }
}

/** A chat's title from its first message: the first line, shortened. */
export function titleFrom(message: string): string {
  const line = message.trim().split('\n')[0].replace(/\s+/g, ' ');
  return line.length > 60 ? `${line.slice(0, 57)}…` : line || DEFAULT_TITLE;
}

/** A chat's model choice: trimmed; '' means the agent's. */
function checkModel(model: string): string {
  const m = model.trim();
  if (m.length > 100) throw new Error('The model name is too long (at most 100 characters).');
  return m;
}

function checkEffort(effort: string): asserts effort is Effort {
  if (!EFFORTS.includes(effort as Effort)) throw new Error(`Effort must be one of ${EFFORTS.join(', ')}.`);
}

function sameAccess(a: ChatAccess | undefined, b: ChatAccess): boolean {
  return !!a && a.commands === b.commands && a.edits === b.edits;
}

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Decision } from '../core/agent';
import { chatAgentName, type Chat, type ChatService } from '../core/chat';
import type { ActivityEntry } from '../core/coordinator';
import type { RequestBroker } from '../core/requests';
import { EFFORTS, type Effort, type Kodespace } from '../core/types';
import { describeAccess } from '../core/prompts';
import { handleCommon, PANEL_CSS, requestView, TRANSCRIPT_JS, validCommon, validDecision, type CommonMsg } from './chatView';
import { recordTraffic } from './featurePanel';
import type { ModelChoice } from './kodespaceService';
import { csp, nonce } from './ui';

type InMsg =
  | { type: 'ready' }
  | { type: 'send'; text: string }
  | { type: 'stop' }
  | { type: 'toFeature' }
  | { type: 'decide'; requestId: string; decision: Decision }
  | { type: 'previewDiff'; requestId: string }
  | { type: 'openFile'; path: string; line?: number }
  | { type: 'settings'; agent?: string; model?: string; effort?: Effort | ''; focus?: string; commands?: boolean; edits?: boolean; budgetUsd?: number }
  | CommonMsg;

const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

function validate(m: unknown): InMsg | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const o = m as Record<string, unknown>;
  switch (o.type) {
    case 'ready':
    case 'stop':
    case 'toFeature':
      return { type: o.type };
    case 'send':
      return str(o.text, 20000) ? { type: 'send', text: o.text } : undefined;
    case 'decide': {
      const decision = validDecision(o.decision);
      return str(o.requestId, 100) && decision ? { type: 'decide', requestId: o.requestId, decision } : undefined;
    }
    case 'previewDiff':
      return str(o.requestId, 100) ? { type: 'previewDiff', requestId: o.requestId } : undefined;
    case 'openFile': {
      if (!str(o.path, 1000)) return undefined;
      const line = o.line === undefined || o.line === null ? undefined : Number(o.line);
      if (line !== undefined && !(Number.isInteger(line) && line > 0)) return undefined;
      return { type: 'openFile', path: o.path, line };
    }
    case 'settings': {
      const out: InMsg = { type: 'settings' };
      if (o.agent !== undefined) { if (!str(o.agent, 100)) return undefined; out.agent = o.agent; }
      // '' chooses the agent's model or effort again.
      if (o.model !== undefined) { if (!str(o.model, 100)) return undefined; out.model = o.model; }
      if (o.effort !== undefined) { if (o.effort !== '' && !EFFORTS.includes(o.effort as Effort)) return undefined; out.effort = o.effort as Effort | ''; }
      if (o.focus !== undefined) { if (!str(o.focus, 100)) return undefined; out.focus = o.focus; }
      if (o.commands !== undefined) { if (typeof o.commands !== 'boolean') return undefined; out.commands = o.commands; }
      if (o.edits !== undefined) { if (typeof o.edits !== 'boolean') return undefined; out.edits = o.edits; }
      if (o.budgetUsd !== undefined) { const b = Number(o.budgetUsd); if (!(b > 0 && b < 100000)) return undefined; out.budgetUsd = b; }
      return out;
    }
    case 'copy':
    case 'openUrl':
      return validCommon(o);
    default:
      return undefined;
  }
}

export interface ChatPanelDeps {
  chats: ChatService;
  broker: RequestBroker;
  ks: () => Kodespace | undefined;
  /** The running feature, if any (while it runs, a chat may only read). */
  featureRunning: () => string | undefined;
  defaultBudgetUsd: () => number;
  /** Connected and a kodespace is open; otherwise it tells the user and returns false. */
  ensureReady: () => Promise<boolean>;
  previewRequest: (requestId: string) => Promise<void>;
  /** Asks the runtime for its models (cached, shared and time-limited by the caller), for the Model picker. */
  modelChoices: () => Promise<ModelChoice[] | undefined>;
  /** The models already known, without asking the runtime. */
  cachedModels: () => ModelChoice[] | undefined;
  /** Opens New Feature with this description, for the user to edit and send. */
  toFeature: (description: string) => void;
  /** Called when a chat could not take the message (busy, budget, a feature running…). */
  onError: (message: string) => void;
}

/** What a new chat starts with: a message to edit and send, and its working folder. */
export interface ChatPreset {
  text?: string;
  focus?: string;
}

const DRAFT = '__draft__';

/**
 * A chat with Claude about the kodespace folders: messages, the answers as Claude writes them,
 * its questions and permission requests inline, and the chat's settings (agent, model, reasoning
 * effort, working folder, whether it may run commands or edit files, budget).
 */
export class ChatPanel {
  private static panels = new Map<string, ChatPanel>();
  private readonly disposables: vscode.Disposable[] = [];
  private chatId: string | undefined;
  /** A draft's settings until its first message creates the chat. */
  private draft: { agent: string; model?: string; effort?: Effort; focus?: string; commands: boolean; edits: boolean; budgetUsd?: number } = { agent: 'assistant', commands: false, edits: false };
  private prefill: string | undefined;
  private closed = false;
  /** Whether this page has asked for the model list (once: the answer, or a failure, is cached). */
  private modelsAsked = false;
  /** Increases with every refresh, so a refresh that finishes after a newer one posts nothing. */
  private refreshSeq = 0;
  /** The latest cost reported for this chat, including the answer under way. */
  private lastCost: number | undefined;

  /** Opens (or reveals) a saved chat. */
  static show(chatId: string, deps: ChatPanelDeps): ChatPanel {
    const existing = ChatPanel.panels.get(chatId);
    if (existing) {
      existing.panel.reveal();
      return existing;
    }
    const p = new ChatPanel(ChatPanel.createPanel(), deps, chatId);
    ChatPanel.panels.set(chatId, p);
    return p;
  }

  /** Opens a new chat; it is saved when the first message is sent. A preset fills in the message. */
  static showDraft(deps: ChatPanelDeps, preset: ChatPreset = {}): ChatPanel {
    let p = ChatPanel.panels.get(DRAFT);
    if (p) p.panel.reveal();
    else {
      p = new ChatPanel(ChatPanel.createPanel(), deps, undefined);
      ChatPanel.panels.set(DRAFT, p);
    }
    if (preset.focus) p.draft.focus = preset.focus;
    if (preset.text) {
      p.prefill = preset.text;
      p.post({ type: 'prefill', text: preset.text });
    }
    void p.refresh();
    return p;
  }

  static get(chatId: string): ChatPanel | undefined {
    return ChatPanel.panels.get(chatId);
  }

  static draftPanel(): ChatPanel | undefined {
    return ChatPanel.panels.get(DRAFT);
  }

  static closeAll(): void {
    for (const p of [...new Set(ChatPanel.panels.values())]) p.panel.dispose();
  }

  static refreshAll(): void {
    for (const p of ChatPanel.panels.values()) void p.refresh();
  }

  private static createPanel(): vscode.WebviewPanel {
    return vscode.window.createWebviewPanel('kodeS.chat', 'Kode-S: New chat', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
  }

  private constructor(
    readonly panel: vscode.WebviewPanel,
    private readonly deps: ChatPanelDeps,
    chatId: string | undefined,
  ) {
    panel.iconPath = new vscode.ThemeIcon('comment-discussion');
    panel.webview.html = chatHtml(panel.webview, nonce());
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((m) => void this.receive(m), null, this.disposables);
    const on = (sub: { dispose(): void }) => this.disposables.push(sub as vscode.Disposable);
    on(deps.chats.changed.on((c) => c.id === this.chatId && void this.refresh(c.costUsd)));
    on(deps.chats.activity.on((e) => e.chatId === this.chatId && this.post({ type: 'activity', entry: e.entry })));
    on(deps.chats.runningChanged.on(() => void this.refresh()));
    on(deps.chats.deleted.on((id) => id === this.chatId && this.panel.dispose()));
    on(deps.broker.changed.on(() => void this.refresh()));
    this.chatId = chatId;
  }

  get id(): string | undefined {
    return this.chatId;
  }

  get html(): string {
    return this.panel.webview.html;
  }

  private post(msg: unknown): void {
    try {
      void this.panel.webview.postMessage(msg);
    } catch {
      return;
    }
    recordTraffic(msg);
  }

  async refresh(liveCost?: number): Promise<void> {
    if (this.closed) return;
    const seq = ++this.refreshSeq;
    if (liveCost !== undefined) this.lastCost = liveCost;
    // The model list is never waited for: the page shows what is known now and is refreshed when
    // the list arrives (asking the runtime can take seconds, or fail).
    if (!this.modelsAsked) {
      this.modelsAsked = true;
      void this.deps.modelChoices().then(
        (m) => m && void this.refresh(),
        () => undefined,
      );
    }
    const chat = this.chatId ? await this.deps.chats.get(this.chatId) : undefined;
    // A newer refresh has started meanwhile: it posts the newer state.
    if (this.closed || seq !== this.refreshSeq) return;
    if (this.chatId && !chat) return;
    // Everything below is read after the wait, so it is current when posted.
    const ks = this.deps.ks();
    const folders = Object.keys(ks?.folders ?? {});
    const agents = Object.keys(ks?.agents ?? {}).filter((n) => n !== 'planner' && n !== 'diagnoser');
    if (!agents.includes('assistant')) agents.unshift('assistant');
    const known = this.deps.cachedModels();
    // null: the runtime's list is not known (the page offers a text box instead of a list).
    const models = known ? known.map((m) => ({ id: m.id, name: m.name, supportsEffort: m.supportsEffort !== false })) : null;
    const base = { type: 'state', folders, agents, models, efforts: EFFORTS, featureRunning: !!this.deps.featureRunning() };
    // The chat's own model and effort (null: the agent's), and those of the agent it answers with
    // (the assistant when its own agent was deleted), for the pickers' first option.
    const choice = (agent: string, model: string | undefined, effort: Effort | undefined) => {
      const profile = ks?.agents[chatAgentName(ks, agent)];
      return { model: model ?? null, effort: effort ?? null, agentModel: profile?.model ?? null, agentEffort: profile?.effort ?? null };
    };
    if (!this.chatId) {
      const d = this.draft;
      this.post({
        ...base,
        draft: true,
        chat: { title: 'Ask Kode-S', agent: d.agent, ...choice(d.agent, d.model, d.effort), focus: d.focus ?? folders[0], access: { commands: d.commands, edits: d.edits }, budgetUsd: d.budgetUsd ?? this.deps.defaultBudgetUsd(), costUsd: 0 },
        accessText: describeAccess({ commands: d.commands, edits: d.edits }),
        busy: false,
        requests: [],
        prefill: this.prefill,
      });
      return;
    }
    if (!chat) return;
    this.panel.title = `Kode-S: ${chat.title}`;
    this.post({
      ...base,
      draft: false,
      chat: { id: chat.id, title: chat.title, agent: chat.agent, ...choice(chat.agent, chat.model, chat.effort), focus: chat.focus ?? folders[0], access: chat.access, budgetUsd: chat.budgetUsd, costUsd: this.lastCost ?? chat.costUsd },
      accessText: describeAccess(chat.access),
      busy: this.deps.chats.isRunning(chat.id),
      requests: this.deps.broker.pending().filter((r) => r.ownerId === chat.id).map(requestView),
    });
  }

  private async sendTranscript(): Promise<void> {
    const entries = this.chatId ? await this.deps.chats.transcript(this.chatId) : [];
    this.post({ type: 'activityAll', entries });
  }

  /** Handles a message from the page. Public so integration tests can drive the same validated path. */
  async receive(raw: unknown): Promise<void> {
    const m = validate(raw);
    if (!m) return;
    try {
      switch (m.type) {
        case 'ready':
          await this.refresh();
          await this.sendTranscript();
          return;
        case 'send':
          await this.send(m.text);
          break;
        case 'stop':
          if (this.chatId) await this.deps.chats.cancel(this.chatId);
          break;
        case 'settings':
          await this.settings(m);
          break;
        case 'decide': {
          // Only this chat's pending requests can be decided from its page.
          const pending = this.deps.broker.pending().find((r) => r.request.id === m.requestId && r.ownerId === this.chatId);
          if (pending) this.deps.broker.decide(m.requestId, m.decision);
          break;
        }
        case 'previewDiff':
          if (this.deps.broker.pending().some((r) => r.request.id === m.requestId && r.ownerId === this.chatId)) await this.deps.previewRequest(m.requestId);
          break;
        case 'openFile':
          await this.openFile(m.path, m.line);
          break;
        case 'toFeature':
          if (this.chatId) this.deps.toFeature(await featureDescription(this.deps.chats, this.chatId));
          break;
        case 'copy':
        case 'openUrl':
          // Nothing in the chat changes, so the page is not refreshed.
          await handleCommon(m);
          return;
      }
    } catch (err) {
      this.deps.onError((err as Error).message);
    }
    await this.refresh();
  }

  private async send(text: string): Promise<void> {
    if (!text.trim()) return;
    if (!(await this.deps.ensureReady())) return;
    if (!this.chatId) {
      const d = this.draft;
      const chat = await this.deps.chats.create({ agent: d.agent, model: d.model, effort: d.effort, focus: d.focus, access: { commands: d.commands, edits: d.edits }, budgetUsd: d.budgetUsd });
      ChatPanel.panels.delete(DRAFT);
      ChatPanel.panels.set(chat.id, this);
      this.chatId = chat.id;
      this.prefill = undefined;
      await this.sendTranscript();
    }
    const id = this.chatId;
    // The answer takes a while: the page follows it through activity messages, not this call.
    void this.deps.chats.send(id, text).catch((err: Error) => this.deps.onError(err.message));
  }

  private async settings(m: Extract<InMsg, { type: 'settings' }>): Promise<void> {
    const access = m.commands !== undefined || m.edits !== undefined ? { ...(m.commands !== undefined ? { commands: m.commands } : {}), ...(m.edits !== undefined ? { edits: m.edits } : {}) } : undefined;
    if (!this.chatId) {
      const d = this.draft;
      if (m.agent !== undefined) d.agent = m.agent;
      if (m.model !== undefined) {
        if (m.model.trim()) d.model = m.model.trim();
        else delete d.model;
      }
      if (m.effort !== undefined) {
        if (m.effort) d.effort = m.effort;
        else delete d.effort;
      }
      if (m.focus !== undefined) d.focus = m.focus;
      if (m.commands !== undefined) d.commands = m.commands;
      if (m.edits !== undefined) d.edits = m.edits;
      if (m.budgetUsd !== undefined) d.budgetUsd = m.budgetUsd;
      return;
    }
    await this.deps.chats.update(this.chatId, { agent: m.agent, model: m.model, effort: m.effort, focus: m.focus, access, budgetUsd: m.budgetUsd });
  }

  /** Opens a file Claude referred to, if it is in a kodespace folder (relative to a folder, or `alias/…`). */
  private async openFile(ref: string, line?: number): Promise<void> {
    const ks = this.deps.ks();
    if (!ks) return;
    const folders = Object.entries(ks.folders);
    const chat = this.chatId ? await this.deps.chats.get(this.chatId) : undefined;
    const focus = chat?.focus ?? this.draft.focus;
    // The working folder first, then the others; "alias/rest" also names a folder.
    const ordered = [...folders.filter(([a]) => a === focus), ...folders.filter(([a]) => a !== focus)];
    const rel = ref.replace(/\\/g, '/');
    const candidates: string[] = [];
    for (const [alias, f] of ordered) {
      if (rel.startsWith(`${alias}/`)) candidates.push(path.join(f.path, ...rel.slice(alias.length + 1).split('/')));
      candidates.push(path.isAbsolute(ref) ? ref : path.join(f.path, ...rel.split('/')));
    }
    const inside = (p: string) => folders.some(([, f]) => { const r = path.relative(f.path, p); return !!r && !r.startsWith('..') && !path.isAbsolute(r); });
    for (const c of candidates) {
      if (!inside(c)) continue;
      const stat = await fs.stat(c).catch(() => undefined);
      if (!stat?.isFile()) continue;
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(c));
      const pos = line ? new vscode.Position(Math.max(0, line - 1), 0) : undefined;
      await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside, selection: pos ? new vscode.Range(pos, pos) : undefined });
      return;
    }
    void vscode.window.showInformationMessage(`"${ref}" is not a file in the kodespace folders.`);
  }

  private dispose(): void {
    this.closed = true;
    for (const [k, v] of ChatPanel.panels) if (v === this) ChatPanel.panels.delete(k);
    for (const d of this.disposables.splice(0)) d.dispose();
  }
}

/** A feature description drawn from a chat: what the user asked, and Claude's last answer. */
export async function featureDescription(chats: ChatService, chatId: string): Promise<string> {
  const chat = (await chats.get(chatId)) as Chat;
  const entries: ActivityEntry[] = await chats.transcript(chatId, 400);
  const asks = entries.filter((e) => e.kind === 'user').map((e) => `- ${e.text.trim().replace(/\n+/g, ' ')}`);
  const last = [...entries].reverse().find((e) => e.kind === 'text' && !e.partial)?.text.trim();
  return [
    `From the chat "${chat.title}":`,
    '',
    'What I asked:',
    ...asks.slice(-10),
    ...(last ? ['', "Claude's last answer:", last.length > 3000 ? `${last.slice(0, 3000)}…` : last] : []),
    '',
    'Build this as a feature: ',
  ].join('\n');
}

/** The chat page. Exported so its script can be compiled in tests. */
export function chatHtml(webview: vscode.Webview, n: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp(webview, n)}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${n}">
${PANEL_CSS}
  header { padding: 8px 16px; }
  .titlebar { display: flex; align-items: center; gap: 10px; max-width: 920px; margin: 0 auto; }
  .titles { min-width: 0; }
  .titlebar h1 { margin: 0; font-size: 1.1em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta { display: flex; align-items: center; gap: 8px; font-size: .85em; opacity: .8; }
  .costbar { display: inline-block; width: 60px; height: 4px; border-radius: 2px; background: var(--vscode-panel-border); overflow: hidden; }
  .costbar i { display: block; height: 100%; width: 0; background: var(--vscode-progressBar-background, var(--vscode-focusBorder)); }
  .costbar.high i { background: var(--vscode-editorWarning-foreground); }
  .budget { font-size: .85em; opacity: .85; white-space: nowrap; } .budget input { width: 4.5em; padding: 2px 4px; }
  .note { max-width: 920px; margin: 4px auto 0; font-size: .88em; color: var(--vscode-editorWarning-foreground); }
  .note:empty { display: none; }
  footer { position: relative; border-top: none; padding: 6px 16px 10px; }
  .composer { max-width: 920px; margin: 0 auto; border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 10px; background: var(--vscode-input-background); padding: 6px 8px 6px 12px; }
  .composer:focus-within { border-color: var(--vscode-focusBorder); }
  .composer textarea { display: block; width: 100%; border: none; background: transparent; resize: none; min-height: 1.6em; max-height: 16em; padding: 4px 0; outline: none; line-height: 1.5; }
  .composer textarea:focus-visible { outline: none; }
  .bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 4px; }
  .chip, .toggle { display: inline-flex; align-items: center; gap: 4px; border-radius: 12px; border: 1px solid var(--vscode-panel-border); font-size: .82em; white-space: nowrap; }
  .chip { padding: 0 2px 0 8px; } .chip:hover, .toggle:hover { background: var(--vscode-list-hoverBackground); }
  .chip-k { opacity: .65; }
  .chip select, .chip input { border: none; background: transparent; color: inherit; padding: 3px 2px; font-size: 1em; max-width: 15em; }
  .chip select option { background: var(--vscode-dropdown-background); color: var(--vscode-dropdown-foreground); }
  .toggle { padding: 2px 8px; cursor: pointer; } .toggle input { margin: 0; }
  .toggle.on { border-color: var(--vscode-focusBorder); }
  .round { width: 28px; height: 28px; border-radius: 50%; padding: 0; display: inline-flex; align-items: center; justify-content: center; flex: none; }
  .round.stop .ico { width: 12px; height: 12px; vertical-align: 0; }
  .hint { max-width: 920px; margin: 5px auto 0; font-size: .78em; opacity: .55; text-align: center; }
  .jump { position: absolute; top: -38px; left: 50%; transform: translateX(-50%); border-radius: 14px; padding: 4px 12px; display: inline-flex; align-items: center; gap: 4px; font-size: .85em; box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0,0,0,.3)); }
  .hero { text-align: center; margin: 48px auto 24px; max-width: 600px; }
  .hero-icon { width: 44px; height: 44px; margin: 0 auto 10px; border-radius: 50%; display: flex; align-items: center; justify-content: center; background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .hero-icon .ico { width: 22px; height: 22px; vertical-align: 0; }
  .hero h2 { font-size: 1.3em; margin: 0 0 6px; }
  .suggestions { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 8px; margin: 20px 0 16px; text-align: left; }
  .suggestion { background: var(--vscode-editorWidget-background); color: var(--vscode-foreground); border: 1px solid var(--vscode-panel-border); border-radius: 8px; padding: 10px 12px; text-align: left; line-height: 1.4; }
  .suggestion:hover { background: var(--vscode-list-hoverBackground); border-color: var(--vscode-focusBorder); }
  .small { font-size: .85em; }
</style></head>
<body>
<header>
  <div class="titlebar">
    <span class="avatar" id="logo"></span>
    <div class="titles"><h1 id="title">Ask Kode-S</h1><div class="meta" id="meta"></div></div>
    <span class="spacer"></span>
    <label class="budget" title="This chat's budget, in US dollars. A chat stops when it is spent; raise it here to continue.">Budget $ <input id="budget" class="w6" type="number" min="0.5" step="0.5"></label>
    <button id="toFeature" class="secondary" title="Start a feature from this chat: plan, approve, implement and prove it">Turn into feature…</button>
  </div>
  <div class="note" id="note"></div>
</header>
<main id="main"><div id="chat"></div><div id="live"></div><div id="pending"></div></main>
<footer>
  <button id="jump" class="jump secondary" hidden>Jump to latest</button>
  <div class="composer">
    <textarea id="input" rows="1" placeholder="Ask about your folders: how something works, where it is, what a change would involve…"></textarea>
    <div class="bar">
      <label class="chip" title="The agent that answers"><span class="chip-k">Agent</span><select id="agent"></select></label>
      <label class="chip" title="The model that answers in this chat"><span class="chip-k">Model</span><select id="model"></select><input id="modelText" class="w12" type="text" hidden title="The runtime did not list its models: type a model ID, or leave it empty for the agent's"></label>
      <label class="chip" title="How much the model thinks before answering. Higher is slower and costs more."><span class="chip-k">Reasoning</span><select id="effort"></select></label>
      <label class="chip" title="The folder Kode-S works in: its CLAUDE.md is loaded and its declared commands may run. All folders are readable."><span class="chip-k">Folder</span><select id="focus"></select></label>
      <label class="toggle" id="commandsBox" title="Kode-S may run commands. The working folder's declared commands run without asking; anything else asks you."><input type="checkbox" id="commands"> Commands</label>
      <label class="toggle" id="editsBox" title="Kode-S may edit files in the kodespace folders. You approve every edit, with a diff."><input type="checkbox" id="edits"> Edits</label>
      <span class="spacer"></span>
      <button id="stop" class="round stop" hidden title="Stop the answer (Esc)" aria-label="Stop the answer"></button>
      <button id="sendBtn" class="round" title="Send (Enter)" aria-label="Send"></button>
    </div>
  </div>
  <div class="hint" id="hint">Enter to send · Shift+Enter for a new line</div>
</footer>
<script nonce="${n}">
(function () {
  const vscode = acquireVsCodeApi();
  let state = null; let entries = []; let live = ''; let liveLabel = ''; let prefilled = false;
  const SCOPE = 'chat';
${TRANSCRIPT_JS}
  const T = Transcript($('chat'), $('live'));
  $('logo').append(icon('sparkle'));
  $('sendBtn').append(icon('send'));
  $('stop').append(icon('stop'));
  $('jump').prepend(icon('down'));

  // ---- composer
  const input = $('input');
  function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 280) + 'px'; }
  function submit() {
    if (!state || state.busy) return;
    const text = input.value;
    if (!text.trim()) return;
    send('send', { text });
    input.value = ''; autosize();
  }
  $('sendBtn').addEventListener('click', submit);
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
    else if (e.key === 'ArrowUp' && !input.value) {
      // The last message again, to edit and resend.
      const lastUser = [...entries].reverse().find((x) => x.kind === 'user');
      if (lastUser) { e.preventDefault(); input.value = lastUser.text; autosize(); }
    }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state && state.busy) send('stop'); });
  $('stop').addEventListener('click', () => send('stop'));
  $('toFeature').addEventListener('click', () => send('toFeature'));
  $('agent').addEventListener('change', () => send('settings', { agent: $('agent').value }));
  $('model').addEventListener('change', () => send('settings', { model: $('model').value }));
  $('modelText').addEventListener('change', () => send('settings', { model: $('modelText').value.trim() }));
  $('effort').addEventListener('change', () => send('settings', { effort: $('effort').value }));
  $('focus').addEventListener('change', () => send('settings', { focus: $('focus').value }));
  $('commands').addEventListener('change', () => send('settings', { commands: $('commands').checked }));
  $('edits').addEventListener('change', () => send('settings', { edits: $('edits').checked }));
  $('budget').addEventListener('change', () => { const v = Number($('budget').value); if (v > 0) send('settings', { budgetUsd: v }); });

  function options(select, values, current) {
    if (select.dataset.values !== values.join('|')) {
      select.textContent = '';
      for (const v of values) select.append(el('option', { value: v }, v));
      select.dataset.values = values.join('|');
    }
    select.value = current;
  }
  // Like options(), with [value, label] pairs.
  function labelledOptions(select, pairs, current) {
    const key = pairs.map((p) => p[0] + '=' + p[1]).join('|');
    if (select.dataset.values !== key) {
      select.textContent = '';
      for (const p of pairs) select.append(el('option', { value: p[0] }, p[1]));
      select.dataset.values = key;
    }
    select.value = current;
  }
  function agentsChoice(value) { return "Agent's" + (value ? ' (' + value + ')' : ''); }

  function renderHeader() {
    const c = state.chat;
    $('title').textContent = state.draft ? 'Ask Kode-S' : c.title;
    const pct = c.budgetUsd > 0 ? Math.min(100, (c.costUsd / c.budgetUsd) * 100) : 0;
    const bar = el('span', { class: 'costbar' + (pct >= 80 ? ' high' : ''), title: money(c.costUsd) + ' of ' + money(c.budgetUsd) + ' spent' }, el('i'));
    bar.firstChild.style.width = pct + '%';
    $('meta').replaceChildren(el('span', {}, 'May ' + state.accessText), bar, el('span', {}, money(c.costUsd) + ' of ' + money(c.budgetUsd)));
    options($('agent'), state.agents, c.agent);
    // When the runtime's models are not known, the model is typed (empty: the agent's).
    const listed = Array.isArray(state.models);
    $('model').hidden = !listed; $('modelText').hidden = listed;
    if (listed) {
      // The chat's own model is offered even if the runtime does not list it.
      const modelIds = state.models.map((m) => m.id);
      if (c.model && !modelIds.includes(c.model)) modelIds.push(c.model);
      labelledOptions($('model'), [['', agentsChoice(c.agentModel)]].concat(modelIds.map((id) => [id, id])), c.model || '');
    } else {
      $('modelText').placeholder = agentsChoice(c.agentModel);
      if (document.activeElement !== $('modelText')) $('modelText').value = c.model || '';
    }
    labelledOptions($('effort'), [['', agentsChoice(c.agentEffort)]].concat((state.efforts || []).map((e) => [e, e])), c.effort || '');
    // Some models have no reasoning effort setting: then the picker is off.
    const inUse = listed && state.models.find((m) => m.id === (c.model || c.agentModel));
    const noEffort = !!inUse && inUse.supportsEffort === false;
    $('effort').title = noEffort ? (c.model || c.agentModel) + ' has no reasoning effort setting.' : 'How much the model thinks before answering. Higher is slower and costs more.';
    options($('focus'), state.folders, c.focus);
    $('commands').checked = !!c.access.commands; $('edits').checked = !!c.access.edits;
    $('commandsBox').classList.toggle('on', !!c.access.commands); $('editsBox').classList.toggle('on', !!c.access.edits);
    if (document.activeElement !== $('budget')) $('budget').value = c.budgetUsd;
    // Settings change between messages, not during an answer.
    for (const id of ['agent', 'model', 'modelText', 'effort', 'focus', 'commands', 'edits']) $(id).disabled = state.busy;
    if (noEffort) $('effort').disabled = true;
    $('stop').hidden = !state.busy; $('sendBtn').hidden = state.busy;
    $('toFeature').hidden = state.draft;
    $('note').textContent = state.featureRunning && (c.access.commands || c.access.edits)
      ? 'A feature is running: until it finishes, this chat can only read. Turn off commands and edits, or wait.'
      : '';
    $('hint').textContent = state.busy ? 'Kode-S is answering · Esc or Stop ends the answer' : 'Enter to send · Shift+Enter for a new line · ↑ for your last message';
  }

  // ---- transcript
  const SUGGESTIONS = [
    'How does sign-in work, from the page to the database?',
    'Where is the order total calculated, and which tests cover it?',
    'What would it take to add a wishlist?',
    'Explain the folder structure of this project.',
  ];
  function renderChat() {
    T.clear();
    if (state && (state.draft || !entries.length)) {
      $('chat').append(el('div', { class: 'hero' },
        el('div', { class: 'hero-icon' }, icon('sparkle')),
        el('h2', {}, 'Ask Kode-S about your folders'),
        el('p', { class: 'muted' }, 'Kode-S reads the kodespace folders to answer. Nothing is planned, approved or proven in a chat.'),
        el('div', { class: 'suggestions' }, SUGGESTIONS.map((s) => el('button', { class: 'suggestion', onclick: () => { input.value = s; autosize(); input.focus(); } }, s))),
        el('p', { class: 'muted small' }, 'Kode-S only reads, unless you turn on Commands or Edits below. You approve every edit, and every command that is not declared. File references in answers open in the editor.')));
    }
    for (const e of entries) T.add(e);
    renderLive();
    scrollDown(false);
  }
  function renderLive() { T.live(state && state.busy ? live : '', liveLabel); }
  function addEntry(e) {
    if (e.partial) {
      if (e.kind === 'text') { live += e.text; liveLabel = e.label || ''; renderLive(); scrollDown(false); }
      return;
    }
    if (e.kind === 'text') live = '';
    const wasEmpty = !entries.length;
    entries.push(e); if (entries.length > 3000) entries = entries.slice(-3000);
    if (wasEmpty) { renderChat(); return; }
    T.add(e);
    renderLive();
    scrollDown(false);
  }
  let follow = true;
  const main = $('main');
  main.addEventListener('scroll', () => { follow = main.scrollTop + main.clientHeight >= main.scrollHeight - 40; $('jump').hidden = follow; });
  $('jump').addEventListener('click', () => scrollDown(true));
  function scrollDown(force) {
    // After the page has laid out what was just added (the live answer is drawn on the next frame).
    requestAnimationFrame(() => { if (force || follow) { main.scrollTop = main.scrollHeight; follow = true; $('jump').hidden = true; } else $('jump').hidden = false; });
  }
  function renderPending() {
    const root = $('pending'); root.textContent = '';
    for (const r of (state && state.requests) || []) root.append(r.kind === 'question' ? questionCard(r) : permissionCard(r));
    scrollDown(false);
  }

  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'state') {
      const wasDraft = state && state.draft;
      state = m;
      if (!state.busy) live = '';
      if (state.prefill && !prefilled && !input.value) { input.value = state.prefill; prefilled = true; autosize(); }
      T.setRunning(state.busy, (state.requests || []).length > 0);
      renderHeader();
      if (wasDraft && !state.draft) renderChat();
      renderLive();
      renderPending();
    } else if (m.type === 'prefill') {
      input.value = m.text; prefilled = true; autosize(); input.focus();
    } else if (m.type === 'activityAll') {
      entries = m.entries || []; live = ''; renderChat(); scrollDown(true);
    } else if (m.type === 'activity') {
      addEntry(m.entry);
    }
  });
  send('ready');
  input.focus();
})();
</script>
</body></html>`;
}

import * as vscode from 'vscode';
import type { Decision } from '../core/agent';
import { summarizeInput, type ActivityEntry, type Coordinator, type PendingRequest } from '../core/coordinator';
import type { Feature, Kodespace } from '../core/types';
import { ACTIVE_STATUSES } from '../core/types';
import { STATUS_TEXT, progressText } from './trees';
import { csp, nonce } from './ui';

/** Every message sent to a webview goes through here, so tests can check what webviews saw. */
export const webviewTraffic: string[] = [];
export function recordTraffic(msg: unknown): void {
  webviewTraffic.push(JSON.stringify(msg));
  if (webviewTraffic.length > 2000) webviewTraffic.splice(0, webviewTraffic.length - 2000);
}

type InMsg =
  | { type: 'ready' }
  | { type: 'approve' }
  | { type: 'implement' }
  | { type: 'cancel' }
  | { type: 'replan' }
  | { type: 'editSpec' }
  | { type: 'openSpec' }
  | { type: 'exportOpenSpec' }
  | { type: 'raiseBudget' }
  | { type: 'fix' }
  | { type: 'withoutProof' }
  | { type: 'addProof' }
  | { type: 'send'; text: string; budgetUsd?: number; withoutProof?: boolean }
  | { type: 'decide'; requestId: string; decision: Decision }
  | { type: 'previewDiff'; requestId: string }
  | { type: 'setAgent'; taskId: string; agent: string }
  | { type: 'openReport'; path: string };

const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

function validDecision(d: unknown): Decision | undefined {
  if (!d || typeof d !== 'object') return undefined;
  const o = d as Record<string, unknown>;
  switch (o.type) {
    case 'allow-once':
    case 'allow-task':
    case 'stop':
      return { type: o.type };
    case 'deny':
      return o.message === undefined || o.message === '' ? { type: 'deny' } : str(o.message, 2000) ? { type: 'deny', message: o.message } : undefined;
    case 'answer': {
      if (!o.answers || typeof o.answers !== 'object' || Array.isArray(o.answers)) return undefined;
      const entries = Object.entries(o.answers as Record<string, unknown>);
      if (entries.length === 0 || entries.length > 20 || !entries.every(([k, v]) => str(k, 2000) && str(v, 4000) && v.trim() !== '')) return undefined;
      return { type: 'answer', answers: Object.fromEntries(entries) as Record<string, string> };
    }
    default:
      return undefined;
  }
}

function validate(m: unknown): InMsg | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const o = m as Record<string, unknown>;
  switch (o.type) {
    case 'ready':
    case 'approve':
    case 'implement':
    case 'cancel':
    case 'replan':
    case 'editSpec':
    case 'openSpec':
    case 'exportOpenSpec':
    case 'raiseBudget':
    case 'fix':
    case 'withoutProof':
    case 'addProof':
      return { type: o.type };
    case 'send': {
      if (!str(o.text, 20000)) return undefined;
      const budget = o.budgetUsd === undefined || o.budgetUsd === null || o.budgetUsd === '' ? undefined : Number(o.budgetUsd);
      if (budget !== undefined && !(budget > 0 && budget < 100000)) return undefined;
      if (o.withoutProof !== undefined && typeof o.withoutProof !== 'boolean') return undefined;
      return { type: 'send', text: o.text, budgetUsd: budget, ...(o.withoutProof ? { withoutProof: true } : {}) };
    }
    case 'decide': {
      const decision = validDecision(o.decision);
      return str(o.requestId, 100) && decision ? { type: 'decide', requestId: o.requestId, decision } : undefined;
    }
    case 'previewDiff':
      return str(o.requestId, 100) ? { type: 'previewDiff', requestId: o.requestId } : undefined;
    case 'setAgent':
      return str(o.taskId, 100) && str(o.agent, 100) ? { type: 'setAgent', taskId: o.taskId, agent: o.agent } : undefined;
    case 'openReport':
      return str(o.path, 2000) ? { type: 'openReport', path: o.path } : undefined;
    default:
      return undefined;
  }
}

export interface FeatureActions {
  /** Creates a feature from the chat's first message and starts planning. Returns its id. */
  create(description: string, budgetUsd?: number, opts?: { withoutProof?: boolean }): Promise<string | undefined>;
  /** Implement without proof from now on (no commands needed; nothing is verified). */
  withoutProof(id: string): Promise<void>;
  /** Turn proof back on for a feature implemented without it, and re-plan. */
  addProof(id: string): Promise<void>;
  approve(id: string): Promise<void>;
  implement(id: string): Promise<void>;
  cancel(id: string): Promise<void>;
  /** Re-plan; with `feedback` it runs at once, without it the user is asked. */
  replan(id: string, feedback?: string): Promise<void>;
  /** One targeted fix of the last proof's failures, guided by the optional note. */
  fix(id: string, note?: string): Promise<void>;
  editSpec(id: string): Promise<void>;
  /** Opens the spec's OpenSpec change (proposal, design, tasks, delta specs) kept in Kode-S storage. */
  openSpec(id: string): Promise<void>;
  /** Writes the OpenSpec change into openspec/changes/<change>/ of a folder the user picks. */
  exportOpenSpec(id: string): Promise<void>;
  raiseBudget(id: string): Promise<void>;
  previewRequest(requestId: string): Promise<void>;
}

export interface PanelDeps {
  co: Coordinator;
  ks: () => Kodespace | undefined;
  actions: FeatureActions;
  reportsRoot: vscode.Uri;
  readActivity: (featureId: string) => Promise<ActivityEntry[]>;
  defaultBudgetUsd: () => number;
  /** Kodespace folders with no commands set up, which can't be proven (the draft suggests Without proof). */
  foldersNotSetUp?: () => Promise<string[]>;
}

/** What the message box at the bottom of the chat does in the feature's current state. */
export type ComposerMode = 'describe' | 'feedback' | 'fix' | 'disabled';

export function composerFor(f: Feature | undefined, busy: boolean, canFix: boolean): { mode: ComposerMode; placeholder: string; button: string } {
  if (!f) return { mode: 'describe', placeholder: 'Describe the feature you want. Claude plans it read-only and may ask questions first.', button: 'Plan feature' };
  if (busy || ACTIVE_STATUSES.includes(f.status)) return { mode: 'disabled', placeholder: 'Claude is working. Answer any request above; Cancel stops the run.', button: 'Send' };
  if (canFix) return { mode: 'fix', placeholder: 'Describe what is wrong (optional) and press Fix. Only the failing tests are fixed; nothing else is redone.', button: 'Fix' };
  if (f.status === 'awaiting-approval' || ((f.status === 'blocked' || f.status === 'failed' || f.status === 'cancelled') && !f.approval)) {
    return { mode: 'feedback', placeholder: 'Ask for changes to the spec sheet. Claude re-plans with your feedback.', button: 'Request changes' };
  }
  if (f.status === 'blocked' || f.status === 'failed' || f.status === 'cancelled') {
    return { mode: 'feedback', placeholder: 'Describe what should change, and Claude re-plans (the approval is removed). Or use Continue above.', button: 'Re-plan' };
  }
  if (f.status === 'implemented') {
    return { mode: 'feedback', placeholder: 'Describe what should change, and Claude re-plans (the approval is removed). Or use Add proof above.', button: 'Re-plan' };
  }
  return { mode: 'disabled', placeholder: f.status === 'approved' ? 'Approved. Click Implement to start the work.' : 'Nothing to send in this state.', button: 'Send' };
}

function requestView(r: PendingRequest): Record<string, unknown> {
  const base = { id: r.request.id, kind: r.request.kind, folder: r.folderAlias, agent: r.agent, label: r.label };
  if (r.request.kind === 'question') return { ...base, questions: r.request.questions };
  const input = r.request.input;
  return {
    ...base,
    toolName: r.request.toolName,
    summary: summarizeInput(input),
    input: JSON.stringify(input, null, 2).slice(0, 20000),
    reason: r.request.reason,
    isEdit: ['Edit', 'Write', 'MultiEdit'].includes(r.request.toolName) && typeof input.file_path === 'string',
  };
}

const DRAFT = '__draft__';

/**
 * The feature chat: the conversation with Claude for one feature (description, questions,
 * the spec sheet to approve, live activity while it works, proof results and fixes).
 */
export class FeaturePanel {
  private static panels = new Map<string, FeaturePanel>();
  private readonly disposables: vscode.Disposable[] = [];
  private featureDisposables: vscode.Disposable[] = [];
  private featureId: string | undefined;

  /** Opens (or reveals) the chat for a feature. */
  static show(featureId: string, deps: PanelDeps): FeaturePanel {
    const existing = FeaturePanel.panels.get(featureId);
    if (existing) {
      existing.panel.reveal();
      void existing.refresh();
      return existing;
    }
    const p = new FeaturePanel(FeaturePanel.createPanel(), deps, featureId);
    FeaturePanel.panels.set(featureId, p);
    return p;
  }

  /** Opens a new, empty chat. The feature is created when the user sends the description. */
  static showDraft(deps: PanelDeps): FeaturePanel {
    const existing = FeaturePanel.panels.get(DRAFT);
    if (existing) {
      existing.panel.reveal();
      return existing;
    }
    const p = new FeaturePanel(FeaturePanel.createPanel(), deps, undefined);
    FeaturePanel.panels.set(DRAFT, p);
    return p;
  }

  private static createPanel(): vscode.WebviewPanel {
    return vscode.window.createWebviewPanel('kodeS.feature', 'Kode-S: New feature', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [],
    });
  }

  static get(featureId: string): FeaturePanel | undefined {
    return FeaturePanel.panels.get(featureId);
  }

  static draft(): FeaturePanel | undefined {
    return FeaturePanel.panels.get(DRAFT);
  }

  /** Closes every feature tab (another kodespace was opened). */
  static closeAll(): void {
    for (const p of [...new Set(FeaturePanel.panels.values())]) p.panel.dispose();
  }

  static refreshAll(): void {
    for (const p of FeaturePanel.panels.values()) void p.refresh();
  }

  private constructor(
    readonly panel: vscode.WebviewPanel,
    private readonly deps: PanelDeps,
    featureId: string | undefined,
  ) {
    const n = nonce();
    panel.webview.html = html(panel.webview, n);
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((m) => void this.receive(m), null, this.disposables);
    this.disposables.push(
      { dispose: deps.co.requestsChanged.on(() => void this.refresh()).dispose },
      // Busy or not decides the buttons and the message box; any feature's run also affects the draft.
      { dispose: deps.co.runningChanged.on(() => void this.refresh()).dispose },
    );
    if (featureId) this.bind(featureId);
  }

  get id(): string | undefined {
    return this.featureId;
  }

  private bind(featureId: string): void {
    this.featureId = featureId;
    for (const d of this.featureDisposables.splice(0)) d.dispose();
    this.featureDisposables.push(
      { dispose: this.deps.co.featureChanged.on((f) => f.id === featureId && void this.refresh(f.costUsd)).dispose },
      { dispose: this.deps.co.activity.on((e) => e.featureId === featureId && this.post({ type: 'activity', entry: e.entry })).dispose },
    );
  }

  private post(msg: unknown): void {
    // Slow work (a project map, command output) can finish after the panel was closed.
    try {
      void this.panel.webview.postMessage(msg);
    } catch {
      return;
    }
    recordTraffic(msg);
  }

  async refresh(liveCost?: number): Promise<void> {
    const co = this.deps.co;
    if (!this.featureId) {
      const notSetUp = (await this.deps.foldersNotSetUp?.().catch(() => [])) ?? [];
      this.post({ type: 'state', draft: true, feature: null, spec: null, composer: composerFor(undefined, false, false), defaultBudgetUsd: this.deps.defaultBudgetUsd(), busyElsewhere: !!co.activeFeatureId, notSetUp });
      return;
    }
    const f = await co.getFeature(this.featureId);
    if (!f) return;
    const { spec, error } = await co.readSpec(this.featureId);
    // The panel may have closed while the feature was read.
    if (this.closed) return;
    const ks = this.deps.ks();
    this.panel.title = `Kode-S: ${spec?.title || f.description.slice(0, 40)}`;
    const agents: Record<string, { model: string; effort: string; description?: string }> = {};
    for (const [name, a] of Object.entries(ks?.agents ?? {})) agents[name] = { model: a.model, effort: a.effort, description: a.description };
    const busy = co.activeFeatureId === f.id;
    const canFix = await co.canFix(f.id);
    this.post({
      type: 'state',
      draft: false,
      feature: { ...f, costUsd: liveCost ?? f.costUsd },
      statusText: STATUS_TEXT[f.status],
      progress: progressText(f, spec),
      spec: spec ?? null,
      specError: error ?? null,
      agents,
      busy,
      busyElsewhere: !!co.activeFeatureId && !busy,
      canFix,
      composer: composerFor(f, busy, canFix),
      requests: co.pendingRequests().filter((r) => r.featureId === f.id).map(requestView),
    });
  }

  private async sendActivity(): Promise<void> {
    const entries = this.featureId ? await this.deps.readActivity(this.featureId) : [];
    this.post({ type: 'activityAll', entries });
  }

  /** Handles a message from the page. Public so integration tests can drive the same validated path. */
  async receive(raw: unknown): Promise<void> {
    const m = validate(raw);
    if (!m) return;
    const a = this.deps.actions;
    try {
      if (m.type === 'ready') {
        await this.refresh();
        await this.sendActivity();
        return;
      }
      if (!this.featureId) {
        if (m.type !== 'send' || !m.text.trim()) return;
        const id = await a.create(m.text, m.budgetUsd, { withoutProof: m.withoutProof });
        if (!id) return;
        FeaturePanel.panels.delete(DRAFT);
        const other = FeaturePanel.panels.get(id);
        if (other && other !== this) other.panel.dispose();
        FeaturePanel.panels.set(id, this);
        this.bind(id);
        await this.sendActivity();
        await this.refresh();
        return;
      }
      const id = this.featureId;
      switch (m.type) {
        case 'approve':
          await a.approve(id);
          break;
        case 'implement':
          await a.implement(id);
          break;
        case 'cancel':
          await a.cancel(id);
          break;
        case 'replan':
          await a.replan(id);
          break;
        case 'fix':
          await a.fix(id);
          break;
        case 'withoutProof':
          await a.withoutProof(id);
          break;
        case 'addProof':
          await a.addProof(id);
          break;
        case 'editSpec':
          await a.editSpec(id);
          break;
        case 'openSpec':
          await a.openSpec(id);
          break;
        case 'exportOpenSpec':
          await a.exportOpenSpec(id);
          break;
        case 'raiseBudget':
          await a.raiseBudget(id);
          break;
        case 'send': {
          const f = await this.deps.co.getFeature(id);
          const mode = composerFor(f, this.deps.co.activeFeatureId === id, await this.deps.co.canFix(id)).mode;
          if (mode === 'fix') await a.fix(id, m.text);
          else if (mode === 'feedback' && m.text.trim()) await a.replan(id, m.text.trim());
          break;
        }
        case 'decide': {
          // Only this feature's pending requests can be decided from its chat.
          const pending = this.deps.co.pendingRequests().find((r) => r.request.id === m.requestId && r.featureId === id);
          if (pending) this.deps.co.decide(m.requestId, m.decision);
          break;
        }
        case 'previewDiff':
          if (this.deps.co.pendingRequests().some((r) => r.request.id === m.requestId && r.featureId === id)) await a.previewRequest(m.requestId);
          break;
        case 'setAgent':
          await this.deps.co.setTaskAgent(id, m.taskId, m.agent);
          break;
        case 'openReport': {
          // Only reports Kode-S stored itself can be opened from the page.
          const target = vscode.Uri.file(m.path);
          if (target.fsPath.toLowerCase().startsWith(this.deps.reportsRoot.fsPath.toLowerCase())) await vscode.window.showTextDocument(target, { preview: true });
          break;
        }
      }
    } catch (err) {
      void vscode.window.showErrorMessage((err as Error).message);
    }
    await this.refresh();
  }

  private closed = false;

  dispose(): void {
    this.closed = true;
    for (const [k, v] of FeaturePanel.panels) if (v === this) FeaturePanel.panels.delete(k);
    for (const d of [...this.featureDisposables.splice(0), ...this.disposables.splice(0)]) d.dispose();
  }
}

/** The page's HTML (exported so its script can be exercised in a browser harness). */
export function html(webview: vscode.Webview, n: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp(webview, n)}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${n}">
  html, body { height: 100%; }
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0; margin: 0; display: flex; flex-direction: column; }
  header { padding: 10px 16px 0; border-bottom: 1px solid var(--vscode-panel-border); background: var(--vscode-editor-background); }
  h1 { font-size: 1.25em; margin: 0 0 2px; } h2 { font-size: 1.05em; margin: 16px 0 6px; } h3 { font-size: 1em; margin: 12px 0 4px; }
  .meta { opacity: .85; font-size: .92em; } .reason { margin-top: 4px; color: var(--vscode-editorWarning-foreground); white-space: pre-wrap; }
  .steps { display: flex; gap: 4px; margin: 8px 0 6px; flex-wrap: wrap; }
  .step { font-size: .85em; padding: 2px 8px; border-radius: 10px; border: 1px solid var(--vscode-panel-border); opacity: .6; }
  .step.done { opacity: .9; } .step.done::before { content: '✓ '; }
  .step.now { opacity: 1; border-color: var(--vscode-focusBorder); font-weight: 600; }
  .step.err { opacity: 1; border-color: var(--vscode-testing-iconFailed); color: var(--vscode-testing-iconFailed); }
  .actions { margin: 6px 0; display: flex; gap: 6px; flex-wrap: wrap; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 5px 12px; cursor: pointer; border-radius: 2px; font: inherit; }
  button:hover { background: var(--vscode-button-hoverBackground, var(--vscode-button-background)); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-button-secondaryBackground)); }
  button.opt:hover { background: var(--vscode-list-hoverBackground, transparent); }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.opt { background: transparent; color: var(--vscode-foreground); border: 1px solid var(--vscode-panel-border); text-align: left; }
  button.opt.sel { border-color: var(--vscode-focusBorder); background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  button:disabled { opacity: .5; cursor: default; }
  .tabs { display: flex; gap: 2px; } .tab { background: transparent; color: var(--vscode-foreground); border-bottom: 2px solid transparent; border-radius: 0; }
  .tab.active { border-bottom-color: var(--vscode-focusBorder); font-weight: 600; }
  main { flex: 1; overflow: auto; padding: 8px 16px; }
  section[hidden] { display: none; }
  table { border-collapse: collapse; width: 100%; } td, th { text-align: left; padding: 4px 6px; border-bottom: 1px solid var(--vscode-panel-border); vertical-align: top; }
  code, pre { font-family: var(--vscode-editor-font-family); font-size: .95em; } pre { white-space: pre-wrap; word-break: break-word; background: var(--vscode-textCodeBlock-background); padding: 6px; margin: 4px 0; max-height: 320px; overflow: auto; }
  .ok { color: var(--vscode-testing-iconPassed); } .bad { color: var(--vscode-testing-iconFailed); } .muted { opacity: .7; }
  .pill { padding: 0 6px; border-radius: 8px; border: 1px solid var(--vscode-panel-border); font-size: .85em; margin-left: 4px; }
  .files { margin-top: 4px; font-size: .92em; }
  select, input, textarea { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); font: inherit; padding: 4px; }
  /* chat */
  .msg { margin: 8px 0; display: flex; } .msg.user { justify-content: flex-end; }
  .bubble { max-width: 85%; padding: 8px 10px; border-radius: 8px; white-space: pre-wrap; word-break: break-word; }
  .user .bubble { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .claude .bubble { background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border); }
  .who { font-size: .8em; opacity: .7; margin-bottom: 2px; }
  .sys { text-align: center; font-size: .88em; opacity: .85; margin: 6px 0; }
  .sys.req { color: var(--vscode-editorWarning-foreground); } .sys.err { color: var(--vscode-testing-iconFailed); }
  .tool { font-family: var(--vscode-editor-font-family); font-size: .85em; opacity: .75; margin: 1px 0 1px 12px; white-space: pre-wrap; word-break: break-word; max-height: 6.5em; overflow: hidden; }
  .tool .k { opacity: .7; margin-right: 6px; }
  .card { border: 1px solid var(--vscode-focusBorder); border-radius: 6px; padding: 10px 12px; margin: 10px 0; background: var(--vscode-editorWidget-background); }
  .card.c-warn { border-color: var(--vscode-editorWarning-foreground); } .card.c-bad { border-color: var(--vscode-testing-iconFailed); } .card.c-good { border-color: var(--vscode-testing-iconPassed); }
  .card h3 { margin-top: 0; } .opts { display: flex; flex-direction: column; gap: 4px; margin: 6px 0; }
  .row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-top: 6px; }
  details > summary { cursor: pointer; opacity: .8; }
  footer { border-top: 1px solid var(--vscode-panel-border); padding: 8px 16px 10px; background: var(--vscode-editor-background); }
  footer textarea { width: 100%; box-sizing: border-box; min-height: 3.2em; max-height: 12em; resize: vertical; }
  footer .row { justify-content: space-between; } footer .hint { font-size: .85em; opacity: .7; }
  .welcome { max-width: 640px; margin: 24px auto; line-height: 1.5; }
  .welcome ol { padding-left: 1.2em; }
  .right { margin-left: auto; align-self: center; } .flat { margin: 0; } .w6 { width: 6em; } .full { width: 100%; box-sizing: border-box; } .grow { flex: 1; min-width: 200px; }
</style></head>
<body>
<header>
  <h1 id="title">New feature</h1>
  <div class="meta" id="meta"></div>
  <div class="steps" id="steps"></div>
  <div class="reason" id="reason"></div>
  <div class="actions" id="actions"></div>
  <div class="tabs"><button class="tab active" data-tab="chat">Chat</button><button class="tab" data-tab="spec">Spec sheet</button><button class="tab" data-tab="result">Result</button>
    <label class="muted right"><input type="checkbox" id="showSteps" checked> Tool steps</label></div>
</header>
<main id="main">
  <section id="tab-chat"><div id="chat"></div><div id="live"></div><div id="pending"></div><div id="next"></div></section>
  <section id="tab-spec" hidden></section>
  <section id="tab-result" hidden></section>
</main>
<footer>
  <textarea id="input" placeholder=""></textarea>
  <div class="row"><span class="hint" id="hint">Enter to send · Shift+Enter for a new line</span>
    <span class="row flat"><label id="noProofBox" hidden title="Claude plans and implements the feature, but Kode-S runs no build or tests, so nothing is verified. Folders need no commands. You can add proof later."><input type="checkbox" id="noProof"> Without proof</label><span id="budgetBox" hidden>Budget $ <input id="budget" class="w6" type="number" min="0.5" step="0.5"></span><button id="sendBtn">Send</button></span></div>
</footer>
<script nonce="${n}">
(function () {
  const vscode = acquireVsCodeApi();
  let state = null; let entries = []; let live = ''; let liveLabel = '';
  const answers = {}; // requestId -> { question: [labels] }
  const others = {};  // requestId -> { question: text }
  const $ = (id) => document.getElementById(id);
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) { if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v); }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid instanceof Node ? kid : String(kid));
    return e;
  }
  const send = (type, extra) => vscode.postMessage(Object.assign({ type }, extra || {}));
  const money = (n) => '$' + (n || 0).toFixed(2);

  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
  function showTab(name) {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    for (const s of ['chat', 'spec', 'result']) $('tab-' + s).hidden = s !== name;
    vscode.setState({ tab: name });
    if (name === 'chat') scrollDown(true);
  }
  const saved = vscode.getState(); if (saved && saved.tab) showTab(saved.tab);
  $('showSteps').addEventListener('change', renderChat);

  // ---- composer
  function submit() {
    if (!state || state.composer.mode === 'disabled') return;
    const text = $('input').value;
    if (state.composer.mode !== 'fix' && !text.trim()) return;
    const extra = { text };
    if (state.draft) { extra.budgetUsd = $('budget').value; if ($('noProof').checked) extra.withoutProof = true; }
    send('send', extra);
    $('input').value = '';
    if (state.draft) { $('sendBtn').disabled = true; $('hint').textContent = 'Starting…'; }
  }
  $('sendBtn').addEventListener('click', submit);
  let noProofTouched = false;
  $('noProof').addEventListener('change', () => { noProofTouched = true; renderChat(); });
  $('input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });

  function renderComposer() {
    const c = state.composer;
    $('input').placeholder = c.placeholder;
    $('input').disabled = c.mode === 'disabled';
    $('sendBtn').textContent = c.button;
    $('sendBtn').disabled = c.mode === 'disabled' || (state.draft && state.busyElsewhere);
    $('budgetBox').hidden = !state.draft;
    $('noProofBox').hidden = !state.draft;
    if (state.draft && !$('budget').value) $('budget').value = state.defaultBudgetUsd;
    // Folders without commands can't be proven, so the draft starts without proof (until the user changes it).
    if (state.draft && !noProofTouched) $('noProof').checked = (state.notSetUp || []).length > 0;
    $('hint').textContent = state.draft && state.busyElsewhere ? 'Another feature is running. Kode-S runs one feature at a time.' : 'Enter to send · Shift+Enter for a new line';
  }

  // ---- header
  const STAGES = ['Describe', 'Plan', 'Approve spec', 'Implement', 'Prove', 'Done'];
  function stage(f) {
    switch (f.status) {
      case 'planning': return [1, false];
      case 'awaiting-approval': return [2, false];
      case 'approved': case 'implementing': return [3, false];
      case 'verifying': case 'repairing': return [4, false];
      case 'passed': case 'implemented': return [5, false];
      default: return [f.proof ? 4 : f.approval ? 3 : state.spec ? 2 : 1, true];
    }
  }
  const finished = (st) => st === 'passed' || st === 'implemented';
  function renderHeader() {
    const steps = $('steps'); steps.textContent = '';
    if (state.draft) {
      $('title').textContent = 'New feature'; $('meta').textContent = 'Describe it below to start.'; $('reason').textContent = ''; $('actions').textContent = '';
      STAGES.forEach((s, i) => steps.append(el('span', { class: 'step' + (i === 0 ? ' now' : '') }, s)));
      return;
    }
    const f = state.feature, s = state.spec;
    $('title').textContent = (s && s.title) || f.description.split('\\n')[0].slice(0, 120);
    $('meta').textContent = state.statusText + (state.progress !== state.statusText ? ' · ' + state.progress : '') + ' · cost ' + money(f.costUsd) + ' of ' + money(f.budgetUsd) + (f.approval ? ' · spec approved' : '') + (f.skipProof && f.status !== 'implemented' ? ' · without proof' : '');
    const [now, err] = stage(f);
    const done = finished(f.status);
    STAGES.forEach((name, i) => {
      // Without proof the Prove step is skipped, not done.
      if (name === 'Prove' && f.skipProof) { steps.append(el('span', { class: 'step', title: 'Kode-S runs no build or tests for this feature' }, 'No proof')); return; }
      steps.append(el('span', { class: 'step' + (i < now || (i === now && done) ? ' done' : '') + (i === now && !done ? (err ? ' err' : ' now') : '') }, name));
    });
    $('reason').textContent = f.reason || state.specError || '';
    const a = $('actions'); a.textContent = '';
    const st = f.status;
    const btn = (label, type, cls) => a.append(el('button', { class: cls || '', onclick: () => send(type) }, label));
    if (state.busy) { btn('Cancel', 'cancel', 'secondary'); return; }
    // A spec with no tasks is Claude saying there is nothing to build: there is nothing to approve.
    const buildable = s && s.tasks.length > 0;
    if (st === 'awaiting-approval' || ((st === 'blocked' || st === 'stale') && s && !f.approval)) { if (buildable) btn('Approve spec', 'approve'); btn('Edit spec JSON', 'editSpec', 'secondary'); }
    if (st === 'approved') btn('Implement', 'implement');
    if (state.canFix) btn('Fix failures', 'fix');
    if ((st === 'blocked' || st === 'failed' || st === 'cancelled' || st === 'stale') && f.approval) btn('Continue', 'implement', state.canFix ? 'secondary' : '');
    if (f.budgetExhausted) btn('Raise budget and continue', 'raiseBudget');
    if (st === 'implemented') btn('Add proof…', 'addProof');
    if (canGoWithoutProof(f)) btn('Continue without proof', 'withoutProof', 'secondary');
    if (st === 'failed' || st === 'blocked' || st === 'cancelled' || st === 'implemented') btn('Re-plan…', 'replan', 'secondary');
    if (st === 'passed' || st === 'stale' || st === 'approved' || st === 'implemented') btn('Edit spec JSON', 'editSpec', 'secondary');
    // Any unfinished feature can be put aside; Continue and Re-plan still work on a cancelled one.
    if (!finished(st) && st !== 'cancelled') btn('Cancel feature', 'cancel', 'secondary');
  }
  // Proof can be turned off whenever the feature is waiting for you and is not proven yet.
  function canGoWithoutProof(f) {
    return !f.skipProof && !state.busy && ['awaiting-approval', 'approved', 'blocked', 'failed', 'cancelled'].includes(f.status);
  }

  // ---- chat transcript
  const STEP_KINDS = ['tool', 'tool-result', 'skill', 'command', 'output', 'cost'];
  function entryNode(e) {
    if (e.kind === 'user') return el('div', { class: 'msg user' }, el('div', { class: 'bubble' }, e.text));
    if (e.kind === 'text') {
      const long = e.text.length > 900;
      const body = long ? el('details', {}, el('summary', {}, e.text.slice(0, 300).replace(/\\s+/g, ' ') + '…'), el('pre', {}, e.text)) : e.text;
      return el('div', { class: 'msg claude' }, el('div', { class: 'bubble' }, el('div', { class: 'who' }, 'Claude' + (e.label ? ' · ' + e.label : '')), body));
    }
    if (STEP_KINDS.includes(e.kind)) {
      if (!$('showSteps').checked && e.kind !== 'command') return null;
      return el('div', { class: 'tool' }, el('span', { class: 'k' }, e.kind === 'tool' ? '▸' : e.kind === 'tool-result' ? '↳' : e.kind === 'cost' ? '$' : e.kind === 'command' ? '⚑' : '·'), e.text);
    }
    if (e.kind === 'request') return el('div', { class: 'sys req' }, '⚠ ' + e.text);
    if (e.kind === 'error') return el('div', { class: 'sys err' }, e.text);
    return el('div', { class: 'sys' }, '— ' + e.text + ' —');
  }
  function renderChat() {
    const chat = $('chat'); chat.textContent = '';
    if (state && state.draft) {
      const noProof = $('noProof').checked;
      const notSetUp = state.notSetUp || [];
      chat.append(el('div', { class: 'welcome' },
        el('h2', {}, 'What should Claude build?'),
        el('p', {}, 'Describe the feature in the box below, the way you would to a colleague. Then:'),
        el('ol', {},
          el('li', {}, 'Claude reads your folders (read-only) and may ask you questions here.'),
          el('li', {}, noProof
            ? 'It writes a spec sheet: acceptance criteria and tasks per folder.'
            : 'It writes a spec sheet: acceptance criteria, tasks per folder, and the integration tests or UI automation that will prove each criterion.'),
          el('li', {}, 'You approve the spec sheet (or ask for changes). Nothing is changed before that.'),
          el('li', {}, 'Claude implements it; you watch every step here and answer permission requests.'),
          el('li', {}, noProof
            ? 'Without proof, Kode-S runs no build or tests: the feature ends as implemented, not proven. Review the changes yourself, or add proof later.'
            : 'Kode-S runs your build and the named tests. If something fails, only that failure is fixed.')),
        notSetUp.length
          ? el('p', { class: 'card c-warn' }, (notSetUp.length === 1 ? 'The folder ' + notSetUp[0] + ' has' : 'The folders ' + notSetUp.join(', ') + ' have') + ' no build or test commands, so Kode-S can\\'t prove features there. ' +
              (noProof ? '"Without proof" is checked, so you can start anyway. To have the feature proven, set up the folders first and uncheck it.' : 'Planning will stop until they are set up. Check "Without proof" to start anyway.'))
          : null));
      return;
    }
    for (const e of entries) { const n = entryNode(e); if (n) chat.append(n); }
    renderLive();
    scrollDown(false);
  }
  function renderLive() {
    const l = $('live'); l.textContent = '';
    if (live && state && state.busy) l.append(el('div', { class: 'msg claude' }, el('div', { class: 'bubble' }, el('div', { class: 'who' }, 'Claude' + (liveLabel ? ' · ' + liveLabel : '') + ' · typing…'), live.slice(-3000))));
  }
  function addEntry(e) {
    if (e.partial) {
      if (e.kind === 'text') { live += e.text; liveLabel = e.label || ''; renderLive(); scrollDown(false); }
      return;
    }
    if (e.kind === 'text') live = '';
    entries.push(e); if (entries.length > 3000) entries = entries.slice(-3000);
    const n = entryNode(e); if (n) $('chat').append(n);
    renderLive();
    scrollDown(false);
  }
  let follow = true;
  $('main').addEventListener('scroll', () => { const m = $('main'); follow = m.scrollTop + m.clientHeight >= m.scrollHeight - 40; });
  function scrollDown(force) { if (force || follow) { const m = $('main'); m.scrollTop = m.scrollHeight; } }

  // ---- requests (questions and permissions) answered inline
  function renderPending() {
    const root = $('pending'); root.textContent = '';
    for (const r of (state && state.requests) || []) root.append(r.kind === 'question' ? questionCard(r) : permissionCard(r));
    scrollDown(false);
  }
  function questionCard(r) {
    answers[r.id] = answers[r.id] || {}; others[r.id] = others[r.id] || {};
    const card = el('div', { class: 'card c-warn' }, el('h3', {}, 'Claude asks' + (r.label ? ' · ' + r.label : '')));
    const submitBtn = el('button', { onclick: () => {
      const out = {};
      for (const q of r.questions) {
        const picked = (answers[r.id][q.question] || []).map((l) => l === '__other__' ? (others[r.id][q.question] || '').trim() : l).filter(Boolean);
        out[q.question] = picked.join(', ');
      }
      send('decide', { requestId: r.id, decision: { type: 'answer', answers: out } });
    } }, 'Send answers');
    const ready = () => r.questions.every((q) => (answers[r.id][q.question] || []).some((l) => l !== '__other__' || (others[r.id][q.question] || '').trim()));
    const sync = () => { submitBtn.disabled = !ready(); };
    for (const q of r.questions) {
      card.append(el('p', {}, el('b', {}, q.header ? q.header + ': ' : ''), q.question, q.multiSelect ? el('span', { class: 'muted' }, ' (choose one or more)') : ''));
      const opts = el('div', { class: 'opts' });
      const choose = (label, b) => {
        let cur = answers[r.id][q.question] || [];
        if (q.multiSelect) cur = cur.includes(label) ? cur.filter((x) => x !== label) : cur.concat(label);
        else cur = [label];
        answers[r.id][q.question] = cur;
        opts.querySelectorAll('button.opt').forEach((o) => o.classList.toggle('sel', cur.includes(o.dataset.label)));
        otherBox.hidden = !cur.includes('__other__');
        sync();
      };
      for (const o of q.options) {
        const b = el('button', { class: 'opt', 'data-label': o.label }, el('b', {}, o.label), o.description ? el('span', { class: 'muted' }, ' — ' + o.description) : '');
        b.addEventListener('click', () => choose(o.label, b));
        opts.append(b);
      }
      const ob = el('button', { class: 'opt', 'data-label': '__other__' }, 'Other…');
      ob.addEventListener('click', () => choose('__other__', ob));
      opts.append(ob);
      const otherBox = el('input', { type: 'text', placeholder: 'Your answer', hidden: true, class: 'full' });
      otherBox.addEventListener('input', () => { others[r.id][q.question] = otherBox.value; sync(); });
      card.append(opts, otherBox);
      const cur = answers[r.id][q.question] || [];
      opts.querySelectorAll('button.opt').forEach((o) => o.classList.toggle('sel', cur.includes(o.dataset.label)));
      if (cur.includes('__other__')) { otherBox.hidden = false; otherBox.value = others[r.id][q.question] || ''; }
    }
    sync();
    card.append(el('div', { class: 'row' }, submitBtn, el('button', { class: 'secondary', onclick: () => send('decide', { requestId: r.id, decision: { type: 'deny', message: 'The user declined to answer. Continue with your best judgment and state your assumptions.' } }) }, 'Skip')));
    return card;
  }
  function permissionCard(r) {
    const deny = el('input', { type: 'text', placeholder: 'Optional: tell Claude what to do instead', class: 'grow' });
    const decide = (decision) => send('decide', { requestId: r.id, decision });
    return el('div', { class: 'card c-warn' },
      el('h3', {}, 'Permission needed · ' + r.toolName + (r.label ? ' · ' + r.label : '')),
      el('div', {}, el('code', {}, r.summary || r.toolName)),
      el('div', { class: 'muted' }, 'Folder ' + r.folder + ' · agent ' + r.agent + ' · ' + r.reason),
      el('details', {}, el('summary', {}, 'Full input'), el('pre', {}, r.input)),
      el('div', { class: 'row' },
        el('button', { onclick: () => decide({ type: 'allow-once' }) }, 'Allow once'),
        el('button', { class: 'secondary', onclick: () => decide({ type: 'allow-task' }) }, 'Allow for this task'),
        r.isEdit ? el('button', { class: 'secondary', onclick: () => send('previewDiff', { requestId: r.id }) }, 'View diff') : null,
        el('button', { class: 'secondary', onclick: () => decide({ type: 'stop' }) }, 'Stop task')),
      el('div', { class: 'row' }, deny, el('button', { class: 'secondary', onclick: () => decide({ type: 'deny', message: deny.value }) }, 'Deny')));
  }

  // ---- the next-step card at the end of the chat
  function renderNext() {
    const root = $('next'); root.textContent = '';
    if (!state || state.draft) return;
    const f = state.feature, s = state.spec, st = f.status;
    const card = (cls, title, ...kids) => root.append(el('div', { class: 'card' + (cls ? ' c-' + cls : '') }, el('h3', {}, title), ...kids));
    const b = (label, type, cls) => el('button', { class: cls || '', onclick: () => send(type) }, label);
    if (state.busy) {
      if (!(state.requests || []).length) root.append(el('div', { class: 'sys' }, '⏳ ' + state.progress + ' …'));
      return;
    }
    if (st === 'awaiting-approval' && s) {
      card('', '📋 Spec sheet ready for your approval',
        el('p', {}, s.summary || ''),
        el('p', { class: 'muted' }, s.criteria.length + ' acceptance criteria · ' + s.tasks.length + ' task(s) in ' + [...new Set(s.tasks.map((t) => t.folder))].join(', ') + (f.skipProof ? ' · without proof: Kode-S runs no build or tests' : ' · proven by ' + [...new Set(s.proofs.map((p) => p.kind === 'ui' ? 'UI automation' : 'integration tests'))].join(' and '))),
        el('ul', {}, s.criteria.map((c) => el('li', {}, el('b', {}, c.id + ' '), c.text))),
        setupBlock(s, f),
        el('p', {}, 'Nothing changes in your folders until you approve. To change the plan, type your feedback below.'),
        el('div', { class: 'row' }, b('Approve spec', 'approve'), el('button', { class: 'secondary', onclick: () => showTab('spec') }, 'Open spec sheet'), b('Edit spec JSON', 'editSpec', 'secondary')));
    } else if (st === 'approved') {
      card('good', '✓ Spec approved', el('p', {}, f.skipProof
        ? 'Claude will implement the tasks in order. This feature is implemented without proof, so Kode-S runs no build or tests afterwards.'
        : 'Claude will implement the tasks in order, then Kode-S runs your build and the named tests.'), el('div', { class: 'row' }, b('Implement', 'implement')));
    } else if (st === 'passed') {
      card('good', '✓ Passed: every criterion is proven', el('div', { class: 'row' }, el('button', { class: 'secondary', onclick: () => showTab('result') }, 'View proof')));
    } else if (st === 'implemented') {
      card('good', '✓ Implemented, not proven',
        el('p', {}, 'Claude finished every task. This feature was implemented without proof: Kode-S ran no build or tests, so nothing is verified. Review the changes yourself (changed files are marked in the Folders view).'),
        el('p', { class: 'muted' }, 'To have it proven, set up the folders\\' build and test commands and use Add proof: Claude re-plans the proofs and writes any tests still missing, then Kode-S runs them.'),
        el('div', { class: 'row' }, b('Add proof…', 'addProof'), b('Re-plan…', 'replan', 'secondary')));
    } else if (state.canFix) {
      const p = f.proof;
      const failing = [...p.verify.filter((v) => !v.passed).map((v) => v.folder + ': ' + v.command + ' failed (exit ' + v.exitCode + ')'),
        ...p.proofs.filter((x) => !x.passed).flatMap((x) => { const t = x.tests.filter((t) => t.status !== 'passed'); return t.length ? t.map((t) => x.criterion + ': ' + t.id + ' — ' + t.status) : [x.criterion + ': ' + (x.reason || 'failed')]; })];
      card('bad', '✗ Proof failed', el('ul', {}, failing.map((l) => el('li', {}, l))),
        el('p', {}, 'Fix runs one targeted diagnosis and fix for only these failures, then proves again. Add a note below to guide it.'),
        el('div', { class: 'row' }, b('Fix failures', 'fix'), el('button', { class: 'secondary', onclick: () => showTab('result') }, 'View details')));
    } else if (st === 'blocked' || st === 'failed' || st === 'cancelled' || st === 'stale') {
      const nothing = st === 'blocked' && !f.approval && s && s.tasks.length === 0;
      // Planning stopped because folders have no commands: continuing without proof is the way on.
      const needsSetup = !f.skipProof && /^Set up these folders/.test(f.reason || '');
      card('warn', st === 'cancelled' ? 'Cancelled' : st === 'stale' ? 'Needs re-verification' : nothing ? 'Nothing to build' : needsSetup ? 'Folders need commands for proof' : 'Stopped', el('p', {}, f.reason || ''),
        needsSetup ? el('p', { class: 'muted' }, 'Without proof, Claude plans and implements the feature, but Kode-S runs no build or tests, so nothing is verified. You can add proof later.') : null,
        el('div', { class: 'row' }, f.approval ? b('Continue', 'implement') : null, f.budgetExhausted ? b('Raise budget and continue', 'raiseBudget') : null,
          !nothing && canGoWithoutProof(f) ? b('Continue without proof', 'withoutProof', needsSetup ? '' : 'secondary') : null,
          st !== 'cancelled' ? b('Cancel feature', 'cancel', 'secondary') : null));
    }
  }

  // Commands the spec adds to folder setups: always shown before approval, because approving saves them.
  function setupBlock(s, f) {
    const cmds = s.setup || [];
    if (!cmds.length) return null;
    return el('div', { class: 'card c-warn' },
      el('b', {}, f.approval ? 'Commands this spec added to folder setups' : 'Approving also adds these commands to folder setups'),
      el('table', {}, el('tr', {}, el('th', {}, 'Folder'), el('th', {}, 'Command'), el('th', {}, 'Runs'), el('th', {}, 'Report'), el('th', {}, 'Why')),
        cmds.map((c) => el('tr', {}, el('td', {}, c.folder), el('td', {}, el('code', {}, c.name)), el('td', {}, el('code', {}, (c.run || []).join(' '))), el('td', {}, c.report ? el('code', {}, c.report + (c.report_format ? ' (' + c.report_format + ')' : '')) : el('span', { class: 'bad' }, 'none')), el('td', {}, c.reason)))));
  }

  // ---- spec sheet tab
  function renderSpec() {
    const root = $('tab-spec'); root.textContent = '';
    if (state.draft) { root.append(el('p', { class: 'muted' }, 'The spec sheet appears here once Claude has planned the feature.')); return; }
    const s = state.spec, f = state.feature;
    if (!s) { root.append(el('p', { class: 'muted' }, f.status === 'planning' ? 'Claude is reading the code to plan the feature…' : 'No spec yet.')); root.append(el('h2', {}, 'Description'), el('pre', {}, f.description)); return; }
    root.append(f.approval
      ? el('div', { class: 'card c-good' }, el('b', {}, '✓ Approved '), el('span', { class: 'muted' }, isNaN(Date.parse(f.approval.at)) ? '' : new Date(f.approval.at).toLocaleString()))
      : el('div', { class: 'card c-warn' }, el('b', {}, 'Awaiting your approval. '), 'Nothing is implemented until you approve this spec sheet.', el('div', { class: 'row' }, el('button', { onclick: () => send('approve') }, 'Approve spec'))));
    if (s.why) root.append(el('p', {}, el('b', {}, 'Why: '), s.why));
    if (s.summary) root.append(el('p', {}, s.summary));
    root.append(el('div', { class: 'row' },
      el('span', { class: 'muted' }, 'OpenSpec change ', el('code', {}, s.change || '(unnamed)')),
      el('button', { class: 'secondary', onclick: () => send('openSpec') }, 'Open as OpenSpec'),
      el('button', { class: 'secondary', onclick: () => send('exportOpenSpec') }, 'Export as OpenSpec…')));
    root.append(el('h2', {}, 'Acceptance criteria'));
    const steps = (sc) => [...(sc.given || []).map((x, i) => [i ? 'AND' : 'GIVEN', x]), ...(sc.when || []).map((x, i) => [i ? 'AND' : 'WHEN', x]), ...(sc.then || []).map((x, i) => [i ? 'AND' : 'THEN', x])];
    root.append(el('table', {}, s.criteria.map((c) => el('tr', {}, el('td', {}, el('b', {}, c.id)), el('td', {},
      c.name ? el('div', {}, el('b', {}, c.name), c.capability ? el('span', { class: 'pill' }, c.capability) : null) : null,
      el('div', {}, c.text),
      (c.scenarios || []).map((sc) => el('div', { class: 'files' }, el('span', { class: 'muted' }, 'Scenario: ' + sc.name),
        steps(sc).map(([k, x]) => el('div', {}, el('b', {}, k + ' '), x)))))))));
    root.append(el('h2', {}, 'Tasks'));
    const editable = !state.busy && ['awaiting-approval', 'approved', 'blocked', 'failed', 'stale'].includes(f.status);
    root.append(el('table', {}, el('tr', {}, el('th', {}, 'Task'), el('th', {}, 'Folder'), el('th', {}, 'Agent'), el('th', {}, 'Model / effort')),
      s.tasks.map((t) => {
        const ag = state.agents[t.agent];
        const sel = el('select', { disabled: !editable, onchange: (e) => send('setAgent', { taskId: t.id, agent: e.target.value }) },
          Object.keys(state.agents).filter((n) => n !== 'planner' && n !== 'diagnoser' || n === t.agent).map((n) => { const o = el('option', { value: n }, n); if (n === t.agent) o.selected = true; return o; }));
        const files = (t.files || []).length
          ? el('div', { class: 'files' }, el('span', { class: 'muted' }, 'Starts from: '), (t.files || []).map((x) => el('div', {}, el('code', {}, x.path + (x.lines ? ':' + x.lines : '')), x.new ? el('span', { class: 'pill' }, 'new') : null, x.why ? el('span', { class: 'muted' }, ' — ' + x.why) : null)))
          : null;
        return el('tr', {}, el('td', {}, el('b', {}, t.id + ' '), t.title, t.size ? el('span', { class: 'pill' }, t.size) : null, el('div', { class: 'muted' }, t.instructions), files), el('td', {}, t.folder), el('td', {}, sel), el('td', {}, ag ? ag.model + ' · ' + ag.effort : el('span', { class: 'bad' }, 'unknown agent')));
      })));
    root.append(el('h2', {}, 'Proofs'));
    if (f.skipProof) root.append(el('p', { class: 'muted' }, 'None: this feature is implemented without proof. Kode-S runs no build or tests, so nothing is verified.'));
    else root.append(el('table', {}, el('tr', {}, el('th', {}, 'Criterion'), el('th', {}, 'Kind'), el('th', {}, 'Command'), el('th', {}, 'Test IDs that must pass')),
      s.proofs.map((p) => el('tr', {}, el('td', {}, p.criterion), el('td', {}, el('span', { class: 'pill' }, p.kind === 'ui' ? 'UI automation' : 'integration test')), el('td', {}, el('code', {}, p.folder + ':' + p.command)), el('td', {}, p.tests.map((t) => el('div', {}, el('code', {}, t))))))));
    const added = setupBlock(s, f);
    if (added) root.append(el('h2', {}, 'Setup changes'), added);
    const planCost = f.runs.filter((r) => r.kind === 'plan').reduce((a, r) => a + r.costUsd, 0);
    root.append(el('p', { class: 'muted' }, 'Planning cost: ' + money(planCost)));
  }

  // ---- result tab
  function renderResult() {
    const root = $('tab-result'); root.textContent = '';
    if (state.draft) return;
    const f = state.feature, s = state.spec;
    root.append(el('p', {}, el('b', {}, 'Status: '), state.statusText, f.reason ? ' — ' + f.reason : ''));
    const proof = f.proof;
    if (!proof) root.append(el('p', { class: 'muted' }, f.skipProof ? 'Not proven: this feature is implemented without proof, so Kode-S runs no build or tests.' : 'Proof has not run yet.'));
    if (s && proof) {
      root.append(el('h2', {}, 'Criteria'));
      for (const c of s.criteria) {
        const ps = proof.proofs.filter((p) => p.criterion === c.id);
        const ok = ps.length > 0 && ps.every((p) => p.passed);
        root.append(el('h3', {}, el('span', { class: ok ? 'ok' : 'bad' }, ok ? '✓ ' : '✗ '), c.id + ': ' + c.text));
        for (const p of ps) {
          root.append(el('div', {}, el('span', { class: 'pill' }, p.kind === 'ui' ? 'UI automation' : 'integration test'), ' ', el('code', {}, p.folder + ':' + p.command), ' exit ' + p.exitCode, p.reportCopy ? el('button', { class: 'secondary', onclick: () => send('openReport', { path: p.reportCopy }) }, 'Open report') : null));
          root.append(el('table', {}, p.tests.map((t) => el('tr', {}, el('td', { class: t.status === 'passed' ? 'ok' : 'bad' }, t.status), el('td', {}, el('code', {}, t.id)), el('td', {}, t.message ? el('pre', {}, t.message) : '')))));
          if (!p.passed && p.reason) root.append(el('div', { class: 'bad' }, p.reason));
          if (!p.passed && p.outputTail) root.append(el('pre', {}, p.outputTail));
        }
      }
      const failedCmds = proof.verify.filter((v) => !v.passed);
      if (failedCmds.length) { root.append(el('h2', {}, 'Failed commands')); for (const v of failedCmds) root.append(el('div', {}, el('code', {}, v.folder + ':' + v.command), ' exit ' + v.exitCode), el('pre', {}, v.outputTail || '')); }
      if (proof.reason && !proof.passed) root.append(el('p', { class: 'bad' }, proof.reason));
    }
    if (f.repairs.length) {
      root.append(el('h2', {}, 'Repairs and fixes'));
      root.append(el('table', {}, el('tr', {}, el('th', {}, '#'), el('th', {}, 'Diagnosis'), el('th', {}, 'Strategy'), el('th', {}, 'Outcome')),
        f.repairs.map((r) => el('tr', {}, el('td', {}, r.cycle + (r.requested ? ' (Fix)' : '')), el('td', {}, r.diagnosis, r.note ? el('div', { class: 'muted' }, 'Your note: ' + r.note) : null), el('td', {}, r.strategy), el('td', { class: r.outcome === 'passed' ? 'ok' : 'bad' }, r.outcome)))));
    }
    root.append(el('h2', {}, 'Cost per run'));
    const kt = (n) => n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n || 0);
    const tokens = (u) => u ? el('span', { title: 'new input (uncached + written to cache) · read from cache · output · API calls · tool calls' },
      kt(u.inputTokens + u.cacheWriteTokens) + ' new · ' + kt(u.cacheReadTokens) + ' cached · ' + kt(u.outputTokens) + ' out · ' + u.turns + ' calls',
      el('div', { class: 'muted' }, Object.entries(u.toolCalls || {}).sort((a, b) => b[1] - a[1]).map(([n, c]) => n + '×' + c).join(' '))) : el('span', { class: 'muted' }, '—');
    const sum = (key) => f.runs.reduce((a, r) => a + (r.usage ? r.usage[key] : 0), 0);
    const total = f.runs.some((r) => r.usage) ? { inputTokens: sum('inputTokens'), cacheWriteTokens: sum('cacheWriteTokens'), cacheReadTokens: sum('cacheReadTokens'), outputTokens: sum('outputTokens'), turns: sum('turns'), toolCalls: {} } : null;
    root.append(el('table', {}, el('tr', {}, el('th', {}, 'Run'), el('th', {}, 'Folder'), el('th', {}, 'Agent'), el('th', {}, 'Status'), el('th', {}, 'Tokens'), el('th', {}, 'Cost')),
      f.runs.map((r) => el('tr', {}, el('td', {}, r.kind + (r.taskId ? ' ' + r.taskId : '')), el('td', {}, r.folder), el('td', {}, r.agent + ' (' + r.model + ', ' + r.effort + ')'), el('td', {}, r.status + (r.error ? ': ' + r.error : '')), el('td', {}, tokens(r.usage)), el('td', {}, money(r.costUsd)))),
      el('tr', {}, el('td', {}, el('b', {}, 'Total')), el('td'), el('td'), el('td'), el('td', {}, total ? tokens(total) : ''), el('td', {}, el('b', {}, money(f.costUsd))))));
  }

  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'state') {
      const wasDraft = state && state.draft;
      state = m;
      renderHeader(); renderComposer(); renderPending(); renderNext(); renderSpec(); renderResult();
      if (wasDraft !== state.draft || !state.busy) renderChat();
    }
    else if (m.type === 'activityAll') { entries = Array.isArray(m.entries) ? m.entries : []; live = ''; if (state) renderChat(); }
    else if (m.type === 'activity' && m.entry) addEntry(m.entry);
  });
  send('ready');
})();
</script>
</body></html>`;
}

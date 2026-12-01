import * as vscode from 'vscode';
import type { AgentProfile, Effort } from '../core/types';
import { EFFORTS, FIXED_ROLE_AGENTS } from '../core/types';
import { validateAgent, validateAgentName } from '../core/kodespace';
import { recordTraffic } from './featurePanel';
import type { KodespaceService } from './kodespaceService';
import { csp, nonce } from './ui';

const ROLE_AGENTS = FIXED_ROLE_AGENTS;

export interface AgentForm {
  name: string;
  model: string;
  effort: Effort;
  description?: string;
  instructions?: string;
  budgetUsd?: string;
  timeoutMinutes?: string;
}

/** Validates a submitted form; returns the profile or a message per field. */
export function parseAgentForm(form: unknown, previousName: string | undefined, existingNames: string[]): { name: string; profile: AgentProfile } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const o = (form && typeof form === 'object' ? form : {}) as Record<string, unknown>;
  const s = (k: string, max = 20000) => (typeof o[k] === 'string' ? (o[k] as string).slice(0, max) : '');
  const name = s('name', 64).trim();
  const nameErr = validateAgentName(name);
  if (nameErr) errors.name = nameErr;
  else if (name !== previousName && existingNames.includes(name)) errors.name = 'An agent with this name exists.';
  else if (previousName && ROLE_AGENTS.includes(previousName) && name !== previousName) errors.name = `"${previousName}" is a role agent and can't be renamed.`;
  const num = (k: string, label: string, min: number): number | undefined => {
    const v = s(k, 32).trim();
    if (v === '') return undefined;
    const n = Number(v);
    if (!(n >= min)) errors[k] = `${label} must be at least ${min}, or empty.`;
    return n;
  };
  const profile: AgentProfile = {
    model: s('model', 200).trim(),
    effort: s('effort', 20) as Effort,
    description: s('description', 500),
    instructions: s('instructions'),
    budget_usd: num('budgetUsd', 'Budget', 0.01),
    timeout_minutes: num('timeoutMinutes', 'Timeout', 1),
  };
  if (!profile.model) errors.model = 'Choose a model.';
  else if (!EFFORTS.includes(profile.effort)) errors.effort = `Choose one of ${EFFORTS.join(', ')}.`;
  else {
    const err = validateAgent(profile);
    if (err && !errors.budgetUsd && !errors.timeoutMinutes) errors.model = err;
  }
  return Object.keys(errors).length ? { errors } : { name, profile };
}

/** One form for adding or editing an agent: name, model, effort, description, instructions, limits. */
export class AgentPanel {
  private static panels = new Map<string, AgentPanel>();
  private readonly disposables: vscode.Disposable[] = [];

  static show(agentName: string | undefined, ks: KodespaceService): AgentPanel {
    const key = agentName ?? '__new__';
    const existing = AgentPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal();
      return existing;
    }
    const panel = vscode.window.createWebviewPanel('kodeS.agent', agentName ? `Agent: ${agentName}` : 'New agent', vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [],
    });
    const p = new AgentPanel(panel, agentName, ks, key);
    AgentPanel.panels.set(key, p);
    return p;
  }

  static closeAll(): void {
    for (const p of [...AgentPanel.panels.values()]) p.panel.dispose();
  }

  static get(agentName: string | undefined): AgentPanel | undefined {
    return AgentPanel.panels.get(agentName ?? '__new__');
  }

  private constructor(
    readonly panel: vscode.WebviewPanel,
    private agentName: string | undefined,
    private readonly ks: KodespaceService,
    private key: string,
  ) {
    const n = nonce();
    panel.webview.html = html(panel.webview, n);
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((m) => void this.receive(m), null, this.disposables);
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

  private async sendState(refreshModels = false): Promise<void> {
    const ks = this.ks.require();
    const a = this.agentName ? ks.agents[this.agentName] : undefined;
    const d = this.ks.defaults();
    const models = await this.ks.modelChoices(refreshModels);
    this.post({
      type: 'state',
      isNew: !this.agentName,
      role: this.agentName && ROLE_AGENTS.includes(this.agentName) ? this.agentName : null,
      form: {
        name: this.agentName ?? '',
        model: a?.model ?? d.model,
        effort: a?.effort ?? d.effort,
        description: a?.description ?? '',
        instructions: a?.instructions ?? '',
        budgetUsd: a?.budget_usd?.toString() ?? '',
        timeoutMinutes: a?.timeout_minutes?.toString() ?? '',
      },
      models: models ?? null,
      efforts: EFFORTS,
    });
  }

  /** Handles a message from the form. Public so integration tests can drive the same validated path. */
  async receive(raw: unknown): Promise<boolean> {
    if (!raw || typeof raw !== 'object') return false;
    const m = raw as { type?: unknown; form?: unknown };
    try {
      if (m.type === 'ready' || m.type === 'refreshModels') {
        await this.sendState(m.type === 'refreshModels');
        return true;
      }
      if (m.type === 'cancel') {
        this.panel.dispose();
        return true;
      }
      if (m.type !== 'save') return false;
      const ks = this.ks.require();
      const parsed = parseAgentForm(m.form, this.agentName, Object.keys(ks.agents));
      if ('errors' in parsed) {
        this.post({ type: 'errors', errors: parsed.errors });
        return false;
      }
      await this.ks.editAgent(this.agentName, parsed);
      AgentPanel.panels.delete(this.key);
      this.agentName = parsed.name;
      this.key = parsed.name;
      AgentPanel.panels.set(this.key, this);
      this.panel.title = `Agent: ${parsed.name}`;
      this.post({ type: 'saved', name: parsed.name });
      await this.sendState();
      return true;
    } catch (err) {
      this.post({ type: 'errors', errors: { form: (err as Error).message } });
      return false;
    }
  }

  dispose(): void {
    for (const [k, v] of AgentPanel.panels) if (v === this) AgentPanel.panels.delete(k);
    for (const d of this.disposables.splice(0)) d.dispose();
  }
}

/** The page's HTML (exported so its script can be exercised in a browser harness). */
export function html(webview: vscode.Webview, n: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp(webview, n)}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${n}">
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 12px 20px; max-width: 720px; }
  h1 { font-size: 1.3em; } label { display: block; font-weight: 600; margin: 14px 0 4px; }
  .help { font-size: .88em; opacity: .75; margin-top: 2px; } .err { color: var(--vscode-errorForeground); font-size: .9em; margin-top: 2px; }
  input, select, textarea { width: 100%; box-sizing: border-box; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); font: inherit; padding: 5px; }
  textarea { min-height: 7em; resize: vertical; }
  #instructions { min-height: 24em; }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .row { display: flex; gap: 8px; margin-top: 18px; align-items: center; }
  .modelrow { display: flex; gap: 6px; } .modelrow select { flex: 1; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 14px; cursor: pointer; border-radius: 2px; font: inherit; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  .ok { color: var(--vscode-testing-iconPassed); }
</style></head>
<body>
<h1 id="title">Agent</h1>
<div id="roleNote" class="help"></div>
<label for="name">Name</label><input id="name" maxlength="32"><div class="help">Lowercase letters, digits, "-" or "_". Specs assign tasks to agents by this name.</div><div class="err" id="err-name"></div>
<div class="two">
  <div><label for="model">Model</label>
    <div class="modelrow"><select id="model"></select><button class="secondary" id="refresh" title="Ask the runtime again which models it offers">↻</button></div>
    <input id="modelOther" placeholder="Model ID" hidden><div class="help" id="modelHelp"></div><div class="err" id="err-model"></div></div>
  <div><label for="effort">Reasoning effort</label><select id="effort"></select><div class="help">How much the model thinks before acting. Higher is slower and costs more.</div><div class="err" id="err-effort"></div></div>
</div>
<label for="description">Description</label><input id="description" maxlength="500"><div class="help">One line telling the planner what this agent is for, e.g. "frontend UI work".</div>
<label for="instructions">Instructions</label><textarea id="instructions"></textarea><div class="help">Appended to this agent's system prompt. The folders' own CLAUDE.md and .claude/ settings still apply.</div>
<div class="two">
  <div><label for="budgetUsd">Budget per run (USD)</label><input id="budgetUsd" type="number" min="0.01" step="0.5" placeholder="feature budget"><div class="err" id="err-budgetUsd"></div></div>
  <div><label for="timeoutMinutes">Active-time limit per run (minutes)</label><input id="timeoutMinutes" type="number" min="1" placeholder="default setting"><div class="err" id="err-timeoutMinutes"></div></div>
</div>
<div class="err" id="err-form"></div>
<div class="row"><button id="save">Save</button><button class="secondary" id="cancel">Close</button><span id="saved" class="ok"></span></div>
<script nonce="${n}">
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const OTHER = '__other__';
  let state = null;
  function option(value, label, selected) { const o = document.createElement('option'); o.value = value; o.textContent = label; if (selected) o.selected = true; return o; }
  function render() {
    const f = state.form;
    $('title').textContent = state.isNew ? 'New agent' : 'Edit agent: ' + f.name;
    $('roleNote').textContent = state.role ? 'This agent is used for ' + (state.role === 'planner' ? 'planning specs' : 'diagnosing failed proofs') + '. You can change its model and effort; its name is fixed.' : '';
    $('name').value = f.name; $('name').disabled = !!state.role;
    const sel = $('model'); sel.textContent = '';
    const models = state.models || [];
    let known = false;
    for (const m of models) { if (m.id === f.model) known = true; sel.append(option(m.id, m.name && m.name !== m.id ? m.name + ' (' + m.id + ')' : m.id, m.id === f.model)); }
    if (!known && f.model) sel.append(option(f.model, f.model + (models.length ? ' (not offered by the runtime)' : ''), true));
    sel.append(option(OTHER, 'Other model ID…', false));
    $('modelOther').hidden = true;
    $('modelHelp').textContent = models.length ? models.length + ' models offered by the Claude runtime.' : 'The runtime did not list its models (connect to Claude to see them). You can type a model ID.';
    const eff = $('effort'); eff.textContent = '';
    for (const e of state.efforts) eff.append(option(e, e, e === f.effort));
    $('description').value = f.description; $('instructions').value = f.instructions;
    $('budgetUsd').value = f.budgetUsd; $('timeoutMinutes').value = f.timeoutMinutes;
  }
  $('model').addEventListener('change', () => { $('modelOther').hidden = $('model').value !== OTHER; if (!$('modelOther').hidden) $('modelOther').focus(); });
  $('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refreshModels' }));
  $('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  $('save').addEventListener('click', () => {
    document.querySelectorAll('.err').forEach((e) => (e.textContent = ''));
    $('saved').textContent = '';
    const model = $('model').value === OTHER ? $('modelOther').value : $('model').value;
    vscode.postMessage({ type: 'save', form: { name: $('name').value, model, effort: $('effort').value, description: $('description').value, instructions: $('instructions').value, budgetUsd: $('budgetUsd').value, timeoutMinutes: $('timeoutMinutes').value } });
  });
  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (m.type === 'state') { state = m; render(); }
    else if (m.type === 'errors') for (const [k, v] of Object.entries(m.errors)) { const e = $('err-' + k); if (e) e.textContent = v; }
    else if (m.type === 'saved') $('saved').textContent = 'Saved ✓';
  });
  vscode.postMessage({ type: 'ready' });
})();
</script>
</body></html>`;
}

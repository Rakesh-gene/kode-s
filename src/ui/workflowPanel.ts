import * as vscode from 'vscode';
import type { Kodespace, Workflow, WorkflowKind } from '../core/types';
import { REPAIR_CYCLES_LIMIT, WORKFLOW_KINDS } from '../core/types';
import { BUILT_IN_WORKFLOWS, hasWorkflow, KIND_DEFAULTS, resolveWorkflow, validateWorkflow, validateWorkflowName, workflowStages } from '../core/workflows';
import { recordTraffic } from './featurePanel';
import type { KodespaceService } from './kodespaceService';
import { csp, nonce } from './ui';

export interface WorkflowForm {
  name: string;
  kind: WorkflowKind;
  title: string;
  description: string;
  planner: string;
  coder: string;
  diagnoser: string;
  approval: boolean;
  testsFirst: boolean;
  proof: boolean;
  review: boolean;
  /** Empty: the setting kodeS.maxRepairCycles. */
  repairCycles: string;
  instructions: string;
}

/**
 * Validates a submitted form. Only what differs from the defaults of the workflow's kind is kept,
 * so the rest keeps following them.
 */
export function parseWorkflowForm(form: unknown, previousName: string | undefined, ks: Kodespace): { name: string; workflow: Workflow } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const o = (form && typeof form === 'object' ? form : {}) as Record<string, unknown>;
  const s = (k: string, max = 20000) => (typeof o[k] === 'string' ? (o[k] as string).slice(0, max) : '');
  const b = (k: string) => o[k] === true;
  const builtIn = !!previousName && BUILT_IN_WORKFLOWS.includes(previousName);
  const name = builtIn ? previousName! : s('name', 64).trim();
  const nameErr = validateWorkflowName(name);
  if (nameErr) errors.name = nameErr;
  else if (name !== previousName && hasWorkflow(ks, name)) errors.name = 'A workflow with this name exists.';
  const kind = (builtIn ? name : s('kind', 20)) as WorkflowKind;
  if (!WORKFLOW_KINDS.includes(kind)) errors.kind = `Choose one of ${WORKFLOW_KINDS.join(', ')}.`;
  const d = KIND_DEFAULTS[WORKFLOW_KINDS.includes(kind) ? kind : 'feature'];
  const cycles = s('repairCycles', 8).trim();
  let repair: number | undefined;
  if (cycles !== '') {
    repair = Number(cycles);
    if (!Number.isInteger(repair) || repair < 0 || repair > REPAIR_CYCLES_LIMIT) errors.repairCycles = `A whole number from 0 to ${REPAIR_CYCLES_LIMIT}, or empty for the setting.`;
  }
  const wf: Workflow = {};
  if (!builtIn) wf.kind = kind;
  const text = (k: 'title' | 'description' | 'instructions', fallback: string) => {
    const v = s(k).trim();
    if (v && v !== fallback) wf[k] = v;
  };
  text('title', builtIn ? d.title : name);
  text('description', builtIn ? d.description : '');
  text('instructions', '');
  for (const role of ['planner', 'coder', 'diagnoser'] as const) {
    const v = s(role, 64).trim();
    if (v && v !== d[role]) wf[role] = v;
  }
  const flag = (k: 'approval' | 'tests_first' | 'proof' | 'review', v: boolean, fallback: boolean) => {
    if (v !== fallback) wf[k] = v;
  };
  flag('approval', b('approval'), d.approval);
  flag('tests_first', b('testsFirst'), d.testsFirst);
  flag('proof', b('proof'), d.proof);
  flag('review', b('review'), d.review);
  if (repair !== undefined && !errors.repairCycles) wf.repair_cycles = repair;
  if (!errors.kind) {
    const err = validateWorkflow(ks, { ...wf, planner: s('planner', 64).trim() || undefined, coder: s('coder', 64).trim() || undefined, diagnoser: s('diagnoser', 64).trim() || undefined });
    if (err) errors[/planner|coder|diagnoser/.exec(err)?.[0] ?? 'form'] = err;
  }
  return Object.keys(errors).length ? { errors } : { name, workflow: wf };
}

/** One form for adding or editing a workflow: its agents, its stages and its planning rules. */
export class WorkflowPanel {
  private static panels = new Map<string, WorkflowPanel>();
  private readonly disposables: vscode.Disposable[] = [];

  static show(name: string | undefined, ks: KodespaceService): WorkflowPanel {
    const key = name ?? '__new__';
    const existing = WorkflowPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal();
      return existing;
    }
    const panel = vscode.window.createWebviewPanel('kodeS.workflow', name ? `Workflow: ${name}` : 'New workflow', vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] });
    const p = new WorkflowPanel(panel, name, ks, key);
    WorkflowPanel.panels.set(key, p);
    return p;
  }

  static closeAll(): void {
    for (const p of [...WorkflowPanel.panels.values()]) p.panel.dispose();
  }

  static get(name: string | undefined): WorkflowPanel | undefined {
    return WorkflowPanel.panels.get(name ?? '__new__');
  }

  private constructor(
    readonly panel: vscode.WebviewPanel,
    private name: string | undefined,
    private readonly ks: KodespaceService,
    private key: string,
  ) {
    panel.webview.html = html(panel.webview, nonce());
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((m) => void this.receive(m), null, this.disposables);
    this.disposables.push(ks.onDidChange(() => void this.sendState()));
  }

  private post(msg: unknown): void {
    try {
      void this.panel.webview.postMessage(msg);
    } catch {
      return;
    }
    recordTraffic(msg);
  }

  private async sendState(): Promise<void> {
    const ks = this.ks.current;
    if (!ks) return;
    const wf = resolveWorkflow(ks, this.name && hasWorkflow(ks, this.name) ? this.name : 'feature');
    const isNew = !this.name || !hasWorkflow(ks, this.name);
    const form: WorkflowForm = {
      name: isNew ? '' : wf.name,
      kind: wf.kind,
      title: isNew ? '' : wf.title,
      description: isNew ? '' : wf.description,
      planner: wf.planner,
      coder: wf.coder,
      diagnoser: wf.diagnoser,
      approval: wf.approval,
      testsFirst: wf.testsFirst,
      proof: wf.proof,
      review: wf.review,
      repairCycles: wf.repairCycles?.toString() ?? '',
      instructions: isNew ? '' : (wf.instructions ?? ''),
    };
    this.post({
      type: 'state',
      isNew,
      builtIn: !isNew && wf.builtIn,
      form,
      agents: Object.keys(ks.agents),
      kinds: WORKFLOW_KINDS,
      defaults: KIND_DEFAULTS,
      stages: workflowStages(wf).map((s) => ({ label: s.label, state: s.state, title: s.title })),
    });
  }

  /** Handles a message from the form. Public so integration tests can drive the same validated path. */
  async receive(raw: unknown): Promise<boolean> {
    if (!raw || typeof raw !== 'object') return false;
    const m = raw as { type?: unknown; form?: unknown };
    try {
      if (m.type === 'ready') {
        await this.sendState();
        return true;
      }
      if (m.type === 'cancel') {
        this.panel.dispose();
        return true;
      }
      if (m.type === 'reset' && this.name && BUILT_IN_WORKFLOWS.includes(this.name)) {
        await this.ks.resetWorkflow(this.name);
        this.post({ type: 'saved', text: 'Reset to the defaults ✓' });
        return true;
      }
      if (m.type === 'delete' && this.name && !BUILT_IN_WORKFLOWS.includes(this.name)) {
        if (await this.ks.deleteWorkflow(this.name)) this.panel.dispose();
        return true;
      }
      if (m.type !== 'save') return false;
      const ks = this.ks.require();
      const previous = this.name && hasWorkflow(ks, this.name) ? this.name : undefined;
      const parsed = parseWorkflowForm(m.form, previous, ks);
      if ('errors' in parsed) {
        this.post({ type: 'errors', errors: parsed.errors });
        return false;
      }
      await this.ks.editWorkflow(previous, parsed);
      WorkflowPanel.panels.delete(this.key);
      this.name = parsed.name;
      this.key = parsed.name;
      WorkflowPanel.panels.set(this.key, this);
      this.panel.title = `Workflow: ${parsed.name}`;
      this.post({ type: 'saved', text: 'Saved ✓' });
      await this.sendState();
      return true;
    } catch (err) {
      this.post({ type: 'errors', errors: { form: (err as Error).message } });
      return false;
    }
  }

  dispose(): void {
    for (const [k, v] of WorkflowPanel.panels) if (v === this) WorkflowPanel.panels.delete(k);
    for (const d of this.disposables.splice(0)) d.dispose();
  }
}

function html(webview: vscode.Webview, n: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp(webview, n)}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${n}">
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 12px 20px; max-width: 760px; }
  h1 { font-size: 1.3em; } h2 { font-size: 1.05em; margin-top: 22px; } label { display: block; font-weight: 600; margin: 14px 0 4px; }
  .help { font-size: .88em; opacity: .75; margin-top: 2px; } .err { color: var(--vscode-errorForeground); font-size: .9em; margin-top: 2px; }
  input:not([type=checkbox]), select, textarea { width: 100%; box-sizing: border-box; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); font: inherit; padding: 5px; }
  textarea { min-height: 10em; resize: vertical; }
  .three { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 12px; } .two { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .check { display: flex; gap: 8px; align-items: flex-start; font-weight: 400; margin: 10px 0 0; } .check b { font-weight: 600; }
  .row { display: flex; gap: 8px; margin-top: 18px; align-items: center; }
  .steps { display: flex; flex-wrap: wrap; gap: 4px; margin: 8px 0; } .step { padding: 2px 8px; border-radius: 10px; border: 1px solid var(--vscode-panel-border); font-size: .9em; }
  .step.auto, .step.skip { opacity: .6; font-style: italic; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 14px; cursor: pointer; border-radius: 2px; font: inherit; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  .ok { color: var(--vscode-testing-iconPassed); }
</style></head>
<body>
<h1 id="title">Workflow</h1>
<div class="help" id="intro"></div>
<div class="steps" id="steps"></div>
<div class="two">
  <div><label for="name">Name</label><input id="name" maxlength="32"><div class="help">Lowercase letters, digits, "-" or "_".</div><div class="err" id="err-name"></div></div>
  <div><label for="kind">Kind of work</label><select id="kind"></select><div class="help" id="kindHelp"></div><div class="err" id="err-kind"></div></div>
</div>
<div class="two">
  <div><label for="titleText">Title</label><input id="titleText" maxlength="60"><div class="help">Shown when you choose what to start, for example "Hotfix".</div></div>
  <div><label for="description">Description</label><input id="description" maxlength="300"><div class="help">One line on when to use it.</div></div>
</div>
<h2>Agents</h2>
<div class="three">
  <div><label for="planner">Plans</label><select id="planner"></select><div class="help" id="plannerHelp"></div><div class="err" id="err-planner"></div></div>
  <div><label for="coder">Implements (default)</label><select id="coder"></select><div class="help">The planner gives tasks to it unless another agent fits better.</div><div class="err" id="err-coder"></div></div>
  <div><label for="diagnoser">Diagnoses failures</label><select id="diagnoser"></select><div class="help">Finds why a proof failed before a fix.</div><div class="err" id="err-diagnoser"></div></div>
</div>
<div class="help">The tools each agent may use are set in the agent's own form (Agents view).</div>
<h2>Stages</h2>
<label class="check"><input type="checkbox" id="approval"><span><b>You approve the spec</b><br><span class="help">Off: the spec is approved and implemented as soon as Kode-S accepts it, unless it adds commands to a folder setup.</span></span></label>
<label class="check"><input type="checkbox" id="testsFirst"><span><b id="testsFirstLabel">Tests first</b><br><span class="help" id="testsFirstHelp"></span></span></label>
<label class="check"><input type="checkbox" id="proof"><span><b>Proven by tests</b><br><span class="help">Off: work of this kind starts without proof; Kode-S runs no build or tests. It can be turned on per item.</span></span></label>
<label class="check"><input type="checkbox" id="review"><span><b>You accept the finished work</b><br><span class="help">Off: it is done as soon as it passes (or is implemented, without proof).</span></span></label>
<div class="two">
  <div><label for="repairCycles">Automatic repair cycles</label><input id="repairCycles" type="number" min="0" max="10" placeholder="the setting kodeS.maxRepairCycles"><div class="err" id="err-repairCycles"></div></div>
</div>
<label for="instructions">Planning rules for this kind of work</label><textarea id="instructions" placeholder="For example: every bug fix adds a regression test next to the existing tests of that module."></textarea><div class="help">Added to the planner's prompt for work of this kind.</div>
<div class="err" id="err-form"></div>
<div class="row"><button id="save">Save</button><button class="secondary" id="reset" hidden>Reset to defaults</button><button class="secondary" id="del" hidden>Delete</button><button class="secondary" id="cancel">Close</button><span id="saved" class="ok"></span></div>
<script nonce="${n}">
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  let state = null;
  function option(value, label, selected) { const o = document.createElement('option'); o.value = value; o.textContent = label; if (selected) o.selected = true; return o; }
  function kindText(kind) { return kind === 'bug' ? 'Something is broken: the planner investigates the cause.' : 'New or changed behaviour: the planner plans it.'; }
  function renderKind() {
    const kind = $('kind').value;
    $('kindHelp').textContent = kindText(kind);
    $('plannerHelp').textContent = kind === 'bug' ? 'Investigates the bug and writes the fix plan (read-only).' : 'Writes the spec (read-only).';
    $('testsFirstLabel').textContent = kind === 'bug' ? 'Reproduce the bug first' : 'Tests first';
    $('testsFirstHelp').textContent = kind === 'bug'
      ? 'A task writes the tests that reproduce the bug, and Kode-S checks they fail before the fix starts.'
      : 'A task writes the required tests, and Kode-S checks they fail before the change starts.';
  }
  function render() {
    const f = state.form;
    $('title').textContent = state.isNew ? 'New workflow' : 'Workflow: ' + (f.title || f.name);
    $('intro').textContent = state.builtIn ? 'A built-in workflow: change how it runs here, or reset it to the defaults. Its name and kind are fixed.' : 'How this kind of work runs: which agent does each stage, and which stages run.';
    const steps = $('steps'); steps.textContent = '';
    for (const s of state.stages || []) { const e = document.createElement('span'); e.className = 'step ' + s.state; e.textContent = s.label + (s.state === 'auto' ? ' (auto)' : ''); if (s.title) e.title = s.title; steps.append(e); }
    $('name').value = f.name; $('name').disabled = state.builtIn;
    const kind = $('kind'); kind.textContent = '';
    for (const k of state.kinds) kind.append(option(k, k === 'bug' ? 'Bug fix' : 'Feature', k === f.kind));
    kind.disabled = state.builtIn;
    for (const role of ['planner', 'coder', 'diagnoser']) {
      const sel = $(role); sel.textContent = '';
      const names = state.agents.includes(f[role]) ? state.agents : [f[role], ...state.agents];
      for (const a of names) sel.append(option(a, a + (state.agents.includes(a) ? '' : ' (missing)'), a === f[role]));
    }
    $('titleText').value = f.title; $('description').value = f.description;
    $('approval').checked = f.approval; $('testsFirst').checked = f.testsFirst; $('proof').checked = f.proof; $('review').checked = f.review;
    $('repairCycles').value = f.repairCycles; $('instructions').value = f.instructions;
    $('reset').hidden = !state.builtIn; $('del').hidden = state.builtIn || state.isNew;
    renderKind();
  }
  $('kind').addEventListener('change', () => {
    // A new kind starts from that kind's defaults.
    const d = state.defaults[$('kind').value];
    if (d) { for (const role of ['planner', 'coder', 'diagnoser']) $(role).value = d[role]; $('testsFirst').checked = d.testsFirst; }
    renderKind();
  });
  $('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  $('reset').addEventListener('click', () => vscode.postMessage({ type: 'reset' }));
  $('del').addEventListener('click', () => vscode.postMessage({ type: 'delete' }));
  $('save').addEventListener('click', () => {
    document.querySelectorAll('.err').forEach((e) => (e.textContent = ''));
    $('saved').textContent = '';
    vscode.postMessage({ type: 'save', form: {
      name: $('name').value, kind: $('kind').value, title: $('titleText').value, description: $('description').value,
      planner: $('planner').value, coder: $('coder').value, diagnoser: $('diagnoser').value,
      approval: $('approval').checked, testsFirst: $('testsFirst').checked, proof: $('proof').checked, review: $('review').checked,
      repairCycles: $('repairCycles').value, instructions: $('instructions').value } });
  });
  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (m.type === 'state') { state = m; render(); }
    else if (m.type === 'errors') for (const [k, v] of Object.entries(m.errors)) { const e = $('err-' + k); if (e) e.textContent = v; }
    else if (m.type === 'saved') $('saved').textContent = m.text || 'Saved ✓';
  });
  vscode.postMessage({ type: 'ready' });
})();
</script>
</body></html>`;
}

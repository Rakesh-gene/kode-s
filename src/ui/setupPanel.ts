import * as vscode from 'vscode';
import type { Coordinator } from '../core/coordinator';
import { claudeContextSizes, discoverClaudeConfig, discoverSetup, validateSetup } from '../core/setupDiscovery';
import { REPORT_FORMATS, type FolderSetup, type ReportFormat, type SetupCommand } from '../core/types';
import { recordTraffic } from './featurePanel';
import type { KodespaceService } from './kodespaceService';
import type { Log } from './ui';
import { csp, nonce } from './ui';

/** Splits an argument line: spaces separate, double quotes group, backslash escapes a quote. */
export function splitArgs(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && line[i + 1] === '"') {
      cur += '"';
      i++;
      has = true;
    } else if (c === '"') {
      inQ = !inQ;
      has = true;
    } else if (!inQ && /\s/.test(c)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}

export function joinArgs(args: string[]): string {
  return args.map((a) => (a === '' || /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
}

interface Row {
  enabled: boolean;
  name: string;
  line: string;
  report: string;
  format: ReportFormat;
  timeout: string;
  env: string;
}

/** Turns the form rows into a setup. Exported for tests. */
export function rowsToSetup(rows: Row[], deps: { check: string; install: string } | undefined, verify: string[]): FolderSetup {
  const commands: Record<string, SetupCommand> = {};
  for (const r of rows) {
    if (!r.enabled || !r.name.trim()) continue;
    const cmd: SetupCommand = { run: splitArgs(r.line) };
    if (r.report.trim()) {
      cmd.report = r.report.trim();
      if (r.format !== 'auto') cmd.report_format = r.format;
    }
    if (r.timeout.trim()) cmd.timeout_seconds = Number(r.timeout);
    const env: Record<string, string> = {};
    for (const pair of r.env.split(/[;\n]/)) {
      const i = pair.indexOf('=');
      if (i > 0) env[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
    }
    if (Object.keys(env).length) cmd.env = env;
    commands[r.name.trim()] = cmd;
  }
  const setup: FolderSetup = { commands, verify: verify.filter((v) => commands[v]) };
  if (deps && commands[deps.check] && commands[deps.install]) setup.dependencies = deps;
  return setup;
}

export class SetupPanel {
  private static panels = new Map<string, SetupPanel>();
  private tryAbort: AbortController | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  static show(alias: string, ks: KodespaceService, co: Coordinator, log: Log): SetupPanel {
    const existing = SetupPanel.panels.get(alias);
    if (existing) {
      existing.panel.reveal();
      return existing;
    }
    const panel = vscode.window.createWebviewPanel('kodeS.setup', `Set up ${alias}`, vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
    const p = new SetupPanel(panel, alias, ks, co, log);
    SetupPanel.panels.set(alias, p);
    return p;
  }

  static closeAll(): void {
    for (const p of [...SetupPanel.panels.values()]) p.panel.dispose();
  }

  static get(alias: string): SetupPanel | undefined {
    return SetupPanel.panels.get(alias);
  }

  /** Handles a message from the page. Public so integration tests can drive the same path. */
  receive(raw: unknown): Promise<void> {
    return this.onMessage(raw);
  }

  private constructor(
    readonly panel: vscode.WebviewPanel,
    private readonly alias: string,
    private readonly ks: KodespaceService,
    private readonly co: Coordinator,
    private readonly log: Log,
  ) {
    panel.webview.html = html(panel.webview, nonce(), alias);
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((m) => void this.onMessage(m), null, this.disposables);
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

  private folderPath(): string {
    const f = this.ks.current?.folders[this.alias];
    if (!f) throw new Error(`The folder "${this.alias}" is no longer in the kodespace.`);
    return f.path;
  }

  /** Sends the saved setup, or a fresh suggestion when none is saved (or when asked). */
  private async sendState(rediscover = false): Promise<void> {
    const folder = this.folderPath();
    const saved = rediscover ? undefined : await this.ks.readSetup(this.alias);
    const suggestion = await discoverSetup(folder);
    const setup = saved ?? suggestion.setup;
    const claude = await discoverClaudeConfig(folder);
    const rows: Row[] = Object.entries(setup.commands).map(([name, c]) => ({
      enabled: true,
      name,
      line: joinArgs(c.run),
      report: c.report ?? '',
      format: c.report_format ?? 'auto',
      timeout: c.timeout_seconds?.toString() ?? '',
      env: Object.entries(c.env ?? {})
        .map(([k, v]) => `${k}=${v}`)
        .join('; '),
    }));
    this.post({ type: 'state', alias: this.alias, folder, saved: !!saved, kind: suggestion.kind, notes: suggestion.notes, rows, deps: setup.dependencies ?? null, verify: setup.verify, claude });
    void this.sendContext();
  }

  /** The project map, test inventory and context sizes: sent separately so a slow map never delays the form. */
  private async sendContext(): Promise<void> {
    try {
      const folder = this.folderPath();
      const setup = await this.ks.readSetup(this.alias);
      const [map, sizes] = await Promise.all([this.co.projectMap(this.alias, folder, setup), claudeContextSizes(folder)]);
      const inv = await this.co.folderInventory(this.alias, setup, map);
      this.post({
        type: 'context',
        map: map
          ? { files: map.fileCount, hidden: map.hiddenCount, endpoints: map.endpoints.length, pages: map.pages.length, symbolFiles: map.symbols.length, testsFromSource: map.tests.length, builtAt: map.builtAt }
          : null,
        inventory: Object.values(inv.commands).map((c) => ({ command: c.command, count: c.ids.length, passed: c.passed, failed: c.failed, source: c.source, at: c.at })),
        reportCommands: Object.entries(setup?.commands ?? {}).filter(([, c]) => c.report).map(([n]) => n),
        sizes,
      });
    } catch (err) {
      this.post({ type: 'context', error: (err as Error).message });
    }
  }

  private async collect(): Promise<void> {
    this.tryAbort?.abort();
    const ac = new AbortController();
    this.tryAbort = ac;
    this.post({ type: 'tryStart' });
    this.log.line(`--- Collect test inventory in ${this.alias}`);
    try {
      await this.co.collectTestInventory(
        this.alias,
        (text) => {
          this.log.append(text);
          this.post({ type: 'output', text });
        },
        ac.signal,
      );
    } finally {
      this.post({ type: 'collectDone' });
      await this.sendContext();
    }
  }

  private async onMessage(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object') return;
    const m = raw as { type?: string; rows?: unknown; deps?: unknown; verify?: unknown };
    try {
      switch (m.type) {
        case 'ready':
          await this.sendState();
          break;
        case 'rediscover':
          await this.sendState(true);
          break;
        case 'save':
        case 'try': {
          const setup = this.parseForm(m);
          const errors = validateSetup(setup);
          if (errors.length) {
            this.post({ type: 'errors', errors });
            return;
          }
          await this.ks.writeSetup(this.alias, setup);
          await this.co.specChangedAll();
          this.post({ type: 'saved' });
          if (m.type === 'try') await this.tryCommands(setup);
          break;
        }
        case 'cancelTry':
          this.tryAbort?.abort();
          break;
        case 'collect':
          await this.collect();
          break;
      }
    } catch (err) {
      this.post({ type: 'errors', errors: [(err as Error).message] });
    }
  }

  private parseForm(m: { rows?: unknown; deps?: unknown; verify?: unknown }): FolderSetup {
    const rows = Array.isArray(m.rows) ? (m.rows as Record<string, unknown>[]).slice(0, 100) : [];
    const clean: Row[] = rows.map((r) => ({
      enabled: r.enabled === true,
      name: String(r.name ?? '').slice(0, 64),
      line: String(r.line ?? '').slice(0, 4000),
      report: String(r.report ?? '').slice(0, 500),
      format: ((REPORT_FORMATS as readonly string[]).includes(String(r.format)) ? r.format : 'auto') as ReportFormat,
      timeout: String(r.timeout ?? '').slice(0, 10),
      env: String(r.env ?? '').slice(0, 2000),
    }));
    const d = m.deps as { check?: unknown; install?: unknown } | null;
    const deps = d && typeof d.check === 'string' && typeof d.install === 'string' && d.check && d.install ? { check: d.check, install: d.install } : undefined;
    const verify = Array.isArray(m.verify) ? (m.verify as unknown[]).filter((v): v is string => typeof v === 'string') : [];
    return rowsToSetup(clean, deps, verify);
  }

  private async tryCommands(setup: FolderSetup): Promise<void> {
    this.tryAbort?.abort();
    const ac = new AbortController();
    this.tryAbort = ac;
    this.post({ type: 'tryStart' });
    this.log.line(`--- Try commands in ${this.alias}`);
    const r = await this.co.tryCommands(
      this.folderPath(),
      setup,
      (text) => {
        this.log.append(text);
        this.post({ type: 'output', text });
      },
      ac.signal,
    );
    this.post({ type: 'tryDone', installs: r.installs, outcomes: r.outcomes.map((o) => ({ command: o.command, passed: o.passed, exitCode: o.exitCode })) });
  }

  dispose(): void {
    this.tryAbort?.abort();
    SetupPanel.panels.delete(this.alias);
    for (const d of this.disposables.splice(0)) d.dispose();
  }
}

/** The page's HTML (exported so its script can be exercised in a browser harness). */
export function html(webview: vscode.Webview, n: string, alias: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp(webview, n)}">
<style nonce="${n}">
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 8px 16px 24px; }
  h1 { font-size: 1.3em; } h2 { font-size: 1.05em; margin-top: 18px; }
  .banner { border-left: 3px solid var(--vscode-focusBorder); padding: 6px 10px; background: var(--vscode-textBlockQuote-background); margin: 8px 0; }
  table { border-collapse: collapse; width: 100%; } td, th { padding: 3px 4px; text-align: left; vertical-align: top; }
  input[type=text], select { width: 100%; box-sizing: border-box; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); padding: 3px; font-family: var(--vscode-editor-font-family); }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 5px 12px; cursor: pointer; margin-right: 6px; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  pre { white-space: pre-wrap; background: var(--vscode-textCodeBlock-background); padding: 6px; max-height: 400px; overflow: auto; }
  .errors { color: var(--vscode-errorForeground); } .muted { opacity: .75; } .ok { color: var(--vscode-testing-iconPassed); } .bad { color: var(--vscode-testing-iconFailed); }
  .warn { color: var(--vscode-editorWarning-foreground); } select.auto { width: auto; }
  .w12 { width: 12%; } .w16 { width: 16%; } .w10 { width: 10%; } .w7 { width: 7%; } .w14 { width: 14%; }
  table.ctx td, table.ctx th { border-bottom: 1px solid var(--vscode-panel-border); }
</style></head><body>
<h1>Set up <span id="alias"></span></h1>
<div class="muted" id="folder"></div>
<div class="banner">At least one test command must write a <b>test report</b> for Kode-S to prove features here (a feature can also be implemented without proof). Kode-S proves each acceptance criterion by reading the report, not console text: <b>integration tests</b> (JUnit XML from pytest, Maven/Gradle, Go, Rust, PHPUnit, CTest, Swift and more; Vitest/Jest, Mocha, RSpec or Dart JSON; TRX) for behaviour checked through code, and <b>UI automation</b> (Playwright JSON, Cypress JUnit) for behaviour a user sees and clicks. A report path can be a folder of XML files. Nothing runs until you click <b>Try commands</b>.</div>
<div id="notes"></div>
<div id="claude" class="muted"></div>
<h2>Commands</h2>
<table id="cmds"><thead><tr><th></th><th class="w12">Name</th><th>Program and arguments</th><th class="w16">Report path</th><th class="w10">Format</th><th class="w7">Timeout s</th><th class="w14">Environment</th></tr></thead><tbody></tbody></table>
<button class="secondary" id="add">Add command</button> <button class="secondary" id="rediscover">Suggest again</button>
<h2>Dependencies</h2>
<div>Check <select id="check" class="auto"></select> — if it fails, install with <select id="install" class="auto"></select> and check again.</div>
<h2>Verify</h2>
<div id="verify"></div>
<p><button id="save">Save</button><button class="secondary" id="try">Save and try commands</button><button class="secondary" id="cancel" hidden>Stop</button></p>
<div class="errors" id="errors"></div>
<div id="results"></div>
<pre id="out" hidden></pre>
<h2>Project context</h2>
<div class="muted">Kode-S indexes this folder locally (no model calls) and gives the index to Claude, so it doesn't spend tokens rediscovering endpoints, routes, files and existing tests.</div>
<div id="ctxMap">Indexing…</div>
<h3>Tests that exist today</h3>
<div id="ctxInv"></div>
<p><button class="secondary" id="collect">Collect test inventory</button><span class="muted"> Runs each command that writes a report once (your build and tests may take a while) and records the exact test IDs.</span></p>
<h3>Context loaded from the folder's Claude configuration</h3>
<div id="ctxSizes"></div>
<script nonce="${n}">
(function(){
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  let rows = [], deps = null, verify = [];
  $('alias').textContent = ${JSON.stringify(alias)};
  function input(value, oninput, attrs) { const i = document.createElement('input'); i.type = 'text'; i.value = value; i.addEventListener('input', () => oninput(i.value)); Object.assign(i, attrs || {}); return i; }
  function names() { return rows.filter(r => r.enabled && r.name.trim()).map(r => r.name.trim()); }
  function render() {
    const tb = document.querySelector('#cmds tbody'); tb.textContent = '';
    rows.forEach((r) => {
      const tr = document.createElement('tr');
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = r.enabled; cb.addEventListener('change', () => { r.enabled = cb.checked; renderSide(); });
      const fmt = document.createElement('select'); for (const f of ${JSON.stringify(REPORT_FORMATS)}) { const o = document.createElement('option'); o.value = f; o.textContent = f; if (f === r.format) o.selected = true; fmt.append(o); }
      fmt.addEventListener('change', () => r.format = fmt.value);
      const cells = [cb, input(r.name, v => { r.name = v; renderSide(); }), input(r.line, v => r.line = v), input(r.report, v => r.report = v, { placeholder: 'reports/tests.json' }), fmt, input(r.timeout, v => r.timeout = v), input(r.env, v => r.env = v, { placeholder: 'NAME=value; …' })];
      for (const c of cells) { const td = document.createElement('td'); td.append(c); tr.append(td); }
      tb.append(tr);
    });
    renderSide();
  }
  function renderSide() {
    const ns = names();
    for (const id of ['check', 'install']) {
      const sel = $(id); const cur = deps ? deps[id] : ''; sel.textContent = '';
      const none = document.createElement('option'); none.value = ''; none.textContent = '(none)'; sel.append(none);
      for (const n of ns) { const o = document.createElement('option'); o.value = n; o.textContent = n; if (n === cur) o.selected = true; sel.append(o); }
    }
    const v = $('verify'); v.textContent = '';
    for (const n of ns) { const l = document.createElement('label'); const c = document.createElement('input'); c.type = 'checkbox'; c.checked = verify.includes(n); c.addEventListener('change', () => { verify = c.checked ? [...verify, n] : verify.filter(x => x !== n); }); l.append(c, ' ' + n + '  '); v.append(l); }
  }
  ['check', 'install'].forEach(id => $(id).addEventListener('change', () => { deps = { check: $('check').value, install: $('install').value }; }));
  function form(type) { $('errors').textContent = ''; vscode.postMessage({ type, rows, deps: deps && deps.check && deps.install ? deps : null, verify }); }
  $('add').addEventListener('click', () => { rows.push({ enabled: true, name: '', line: '', report: '', format: 'auto', timeout: '', env: '' }); render(); });
  $('rediscover').addEventListener('click', () => vscode.postMessage({ type: 'rediscover' }));
  $('save').addEventListener('click', () => form('save'));
  $('try').addEventListener('click', () => form('try'));
  $('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancelTry' }));
  $('collect').addEventListener('click', () => { $('collect').disabled = true; vscode.postMessage({ type: 'collect' }); });
  function cell(tr, text, cls) { const td = document.createElement('td'); td.textContent = text; if (cls) td.className = cls; tr.append(td); }
  function table(head, rows) {
    const t = document.createElement('table'); t.className = 'ctx';
    const h = document.createElement('tr'); for (const x of head) { const th = document.createElement('th'); th.textContent = x; h.append(th); } t.append(h);
    for (const r of rows) t.append(r); return t;
  }
  function renderContext(m) {
    if (m.error) { $('ctxMap').textContent = 'The project map could not be built: ' + m.error; return; }
    $('ctxMap').textContent = m.map ? m.map.files + ' files indexed (' + m.map.hidden + ' generated, secret or denied files left out) · ' + m.map.endpoints + ' HTTP endpoints · ' + m.map.pages + ' UI routes · signatures from ' + m.map.symbolFiles + ' files · ' + m.map.testsFromSource + ' tests found in source · built ' + new Date(m.map.builtAt).toLocaleString() : 'No project map yet.';
    const inv = $('ctxInv'); inv.textContent = '';
    const rows = m.reportCommands.map((c) => {
      const x = m.inventory.find((i) => i.command === c); const tr = document.createElement('tr');
      cell(tr, c); cell(tr, x ? x.count + ' tests (' + x.passed + ' passed, ' + x.failed + ' failed)' : 'unknown', x ? '' : 'muted'); cell(tr, x ? (x.source === 'report' ? 'last proof report' : 'collected') + ', ' + new Date(x.at).toLocaleString() : 'run a proof or Collect test inventory');
      return tr;
    });
    inv.append(rows.length ? table(['Command', 'Tests', 'Source'], rows) : document.createTextNode('No command writes a test report yet.'));
    const sz = $('ctxSizes'); sz.textContent = '';
    const srows = m.sizes.map((s) => { const tr = document.createElement('tr'); cell(tr, s.name); cell(tr, '~' + s.alwaysTokens); cell(tr, s.onUseTokens ? '~' + s.onUseTokens : '—'); cell(tr, s.warning || 'ok', s.warning ? 'warn' : 'ok'); return tr; });
    sz.append(srows.length ? table(['File', 'Tokens every run', 'Tokens when used', ''], srows) : document.createTextNode('No CLAUDE.md or skills in this folder.'));
  }
  window.addEventListener('message', (ev) => {
    const m = ev.data; if (!m || typeof m !== 'object') return;
    if (m.type === 'state') {
      rows = m.rows; deps = m.deps; verify = m.verify;
      $('folder').textContent = m.folder + ' · ' + (m.saved ? 'saved setup' : 'suggested from ' + m.kind + ' project files (not saved yet)');
      $('notes').textContent = ''; for (const n of m.notes) { const d = document.createElement('div'); d.className = 'banner'; d.textContent = n; $('notes').append(d); }
      const c = m.claude; $('claude').textContent = c.hasConfig ? 'This folder has its own Claude configuration' + (c.skills.length ? ' · skills: ' + c.skills.join(', ') : '') + (c.commands.length ? ' · commands: ' + c.commands.join(', ') : '') + (c.subagents.length ? ' · subagents: ' + c.subagents.join(', ') : '') : '';
      render();
    } else if (m.type === 'errors') { $('errors').textContent = m.errors.join('\\n'); }
    else if (m.type === 'saved') { $('errors').textContent = ''; $('folder').textContent = $('folder').textContent.replace(/ · .*$/, ' · saved setup'); }
    else if (m.type === 'tryStart') { $('out').hidden = false; $('out').textContent = ''; $('results').textContent = ''; $('cancel').hidden = false; }
    else if (m.type === 'output') { const o = $('out'); o.textContent += m.text; if (o.textContent.length > 200000) o.textContent = o.textContent.slice(-200000); o.scrollTop = o.scrollHeight; }
    else if (m.type === 'context') renderContext(m);
    else if (m.type === 'collectDone') { $('collect').disabled = false; $('cancel').hidden = true; }
    else if (m.type === 'tryDone') {
      $('cancel').hidden = true;
      const r = $('results'); r.textContent = 'Installs: ' + m.installs + ' · ';
      for (const o of m.outcomes) { const s = document.createElement('span'); s.className = o.passed ? 'ok' : 'bad'; s.textContent = (o.passed ? '✓ ' : '✗ ') + o.command + '  '; r.append(s); }
    }
  });
  vscode.postMessage({ type: 'ready' });
})();
</script></body></html>`;
}

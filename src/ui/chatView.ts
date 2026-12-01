import type { Decision } from '../core/agent';
import { summarizeInput } from '../core/coordinator';
import type { PendingRequest } from '../core/requests';

const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

/** A decision sent from a page, checked before it reaches the broker. */
export function validDecision(d: unknown): Decision | undefined {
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

/** A pending request as a page shows it (questions, or a permission with its input). */
export function requestView(r: PendingRequest): Record<string, unknown> {
  const base = { id: r.request.id, kind: r.request.kind, folder: r.folderAlias, agent: r.agent, label: r.label };
  if (r.request.kind === 'question') return { ...base, questions: r.request.questions };
  const input = r.request.input;
  return {
    ...base,
    toolName: r.request.toolName,
    summary: summarizeInput(input, r.roots),
    input: JSON.stringify(input, null, 2).slice(0, 20000),
    reason: r.request.reason,
    isEdit: ['Edit', 'Write', 'MultiEdit'].includes(r.request.toolName) && typeof input.file_path === 'string',
  };
}
/**
 * Page code shared by the feature chat and the chat panel: the base styles, the transcript
 * entries, and the cards that answer Claude's questions and permission requests inline.
 * The JavaScript is inserted into each page's script, which defines `vscode` and `SCOPE`
 * ('task' or 'chat') before it and has an element with the id `showSteps`.
 */

export const PANEL_CSS = `  html, body { height: 100%; }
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
  a.fileref { color: var(--vscode-textLink-foreground); text-decoration: none; } a.fileref:hover { text-decoration: underline; }
`;

export const TRANSCRIPT_JS = `  const answers = {}; // requestId -> { question: [labels] }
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

  // In chats, file references (src/a.ts, src/a.ts:12, a.ts:12-20) open in the editor.
  const FILE_REF = /((?:[A-Za-z0-9_@.+-]+\\/)+[A-Za-z0-9_@.+-]*[A-Za-z0-9_@+-]\\.[A-Za-z][A-Za-z0-9]*|[A-Za-z0-9_@.+-]+\\.[A-Za-z][A-Za-z0-9]*(?=:\\d))(?::(\\d+)(?:-\\d+)?)?/g;
  function linkify(text) {
    if (SCOPE !== 'chat') return text;
    const out = []; let last = 0; let m;
    FILE_REF.lastIndex = 0;
    while ((m = FILE_REF.exec(text))) {
      if (/:\\/\\/\\S*$/.test(text.slice(Math.max(0, m.index - 200), m.index))) continue; // part of a URL
      if (m.index > last) out.push(text.slice(last, m.index));
      const p = m[1], line = m[2] ? Number(m[2]) : undefined;
      out.push(el('a', { href: '#', class: 'fileref', title: 'Open ' + p + (line ? ' at line ' + line : ''), onclick: (ev) => { ev.preventDefault(); send('openFile', { path: p, line: line }); } }, m[0]));
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }
  const STEP_KINDS = ['tool', 'tool-result', 'skill', 'command', 'output', 'cost'];
  function entryNode(e) {
    if (e.kind === 'user') return el('div', { class: 'msg user' }, el('div', { class: 'bubble' }, e.text));
    if (e.kind === 'text') {
      // In a chat the answer is the result, so it is never folded away.
      const long = SCOPE !== 'chat' && e.text.length > 900;
      const body = long ? el('details', {}, el('summary', {}, e.text.slice(0, 300).replace(/\\s+/g, ' ') + '…'), el('pre', {}, e.text)) : linkify(e.text);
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
        el('button', { class: 'secondary', onclick: () => decide({ type: 'allow-task' }) }, 'Allow for this ' + SCOPE),
        r.isEdit ? el('button', { class: 'secondary', onclick: () => send('previewDiff', { requestId: r.id }) }, 'View diff') : null,
        el('button', { class: 'secondary', onclick: () => decide({ type: 'stop' }) }, SCOPE === 'chat' ? 'Stop answer' : 'Stop task')),
      el('div', { class: 'row' }, deny, el('button', { class: 'secondary', onclick: () => decide({ type: 'deny', message: deny.value }) }, 'Deny')));
  }
`;

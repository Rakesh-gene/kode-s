import * as vscode from 'vscode';
import type { Decision } from '../core/agent';
import { summarizeInput } from '../core/coordinator';
import type { PendingRequest } from '../core/requests';
import { MARKDOWN_JS } from './webviewMarkdown';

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

/** Page actions both chat pages handle the same way: copying text, and opening a web link. */
export type CommonMsg = { type: 'copy'; text: string } | { type: 'openUrl'; url: string };

export function validCommon(o: Record<string, unknown>): CommonMsg | undefined {
  if (o.type === 'copy' && str(o.text, 200000)) return { type: 'copy', text: o.text };
  if (o.type === 'openUrl' && str(o.url, 4000) && /^https?:\/\//i.test(o.url)) return { type: 'openUrl', url: o.url };
  return undefined;
}

export async function handleCommon(m: CommonMsg): Promise<void> {
  if (m.type === 'copy') await vscode.env.clipboard.writeText(m.text);
  else await vscode.env.openExternal(vscode.Uri.parse(m.url, true));
}

/**
 * Page code shared by the feature chat and the chat panel: the styles, the transcript (user
 * messages; each answer of Claude as one block with markdown, highlighted code and grouped tool
 * steps), and the cards that answer Claude's questions and permission requests inline.
 * The JavaScript is inserted into each page's script, which defines `vscode` and `SCOPE`
 * ('task' or 'chat') before it. An element with the id `showSteps`, if the page has one, shows
 * or hides tool steps.
 */
export const PANEL_CSS = `  html, body { height: 100%; }
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0; margin: 0; display: flex; flex-direction: column; }
  header { padding: 10px 16px 0; border-bottom: 1px solid var(--vscode-panel-border); background: var(--vscode-editor-background); }
  h1 { font-size: 1.25em; margin: 0 0 2px; } h2 { font-size: 1.05em; margin: 16px 0 6px; } h3 { font-size: 1em; margin: 12px 0 4px; }
  .meta { opacity: .85; font-size: .92em; } .reason { margin-top: 4px; color: var(--vscode-editorWarning-foreground); white-space: pre-wrap; }
  .steps { display: flex; gap: 4px; margin: 8px 0 6px; flex-wrap: wrap; }
  .steps .step { font-size: .85em; padding: 2px 8px; border-radius: 10px; border: 1px solid var(--vscode-panel-border); opacity: .6; }
  .steps .step.done { opacity: .9; } .steps .step.done::before { content: '✓ '; }
  .steps .step.now { opacity: 1; border-color: var(--vscode-focusBorder); font-weight: 600; }
  .steps .step.err { opacity: 1; border-color: var(--vscode-testing-iconFailed); color: var(--vscode-testing-iconFailed); }
  .actions { margin: 6px 0; display: flex; gap: 6px; flex-wrap: wrap; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 5px 12px; cursor: pointer; border-radius: 4px; font: inherit; }
  button:hover { background: var(--vscode-button-hoverBackground, var(--vscode-button-background)); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-button-secondaryBackground)); }
  button.opt:hover { background: var(--vscode-list-hoverBackground, transparent); }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.opt { background: transparent; color: var(--vscode-foreground); border: 1px solid var(--vscode-panel-border); text-align: left; }
  button.opt.sel { border-color: var(--vscode-focusBorder); background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  button:disabled { opacity: .5; cursor: default; }
  button:focus-visible, select:focus-visible, input:focus-visible, textarea:focus-visible, summary:focus-visible, a:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  .tabs { display: flex; gap: 2px; } .tab { background: transparent; color: var(--vscode-foreground); border-bottom: 2px solid transparent; border-radius: 0; }
  .tab:hover { background: var(--vscode-list-hoverBackground, transparent); }
  .tab.active { border-bottom-color: var(--vscode-focusBorder); font-weight: 600; }
  main { flex: 1; overflow: auto; padding: 8px 16px 16px; position: relative; }
  section[hidden] { display: none; }
  table { border-collapse: collapse; width: 100%; } td, th { text-align: left; padding: 4px 6px; border-bottom: 1px solid var(--vscode-panel-border); vertical-align: top; }
  code, pre { font-family: var(--vscode-editor-font-family); font-size: .95em; } pre { white-space: pre-wrap; word-break: break-word; background: var(--vscode-textCodeBlock-background); padding: 6px; margin: 4px 0; max-height: 320px; overflow: auto; }
  .ok { color: var(--vscode-testing-iconPassed); } .bad { color: var(--vscode-testing-iconFailed); } .muted { opacity: .7; }
  .pill { padding: 0 6px; border-radius: 8px; border: 1px solid var(--vscode-panel-border); font-size: .85em; margin-left: 4px; }
  .files { margin-top: 4px; font-size: .92em; }
  select, input, textarea { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); font: inherit; padding: 4px; border-radius: 4px; }
  .ico { width: 16px; height: 16px; fill: currentColor; flex: none; vertical-align: -3px; }
  [hidden] { display: none !important; }
  .spacer { flex: 1; }

  /* ---- transcript */
  #chat { max-width: 920px; margin: 0 auto; }
  #live, #pending, #next { max-width: 920px; margin: 0 auto; }
  .msg { margin: 18px 0 6px; display: flex; } .msg.user { justify-content: flex-end; }
  .bubble { max-width: 80%; padding: 8px 12px; border-radius: 12px; white-space: pre-wrap; word-break: break-word; line-height: 1.5; }
  .user .bubble { background: var(--vscode-chat-requestBackground, var(--vscode-input-background)); border: 1px solid var(--vscode-chat-requestBorder, var(--vscode-input-border, var(--vscode-panel-border))); border-bottom-right-radius: 4px; }
  .turn { margin: 14px 0 6px; }
  .turn.cont { margin-top: 0; }
  .turn-head { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; font-size: .9em; }
  .avatar { width: 22px; height: 22px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; background: var(--vscode-button-background); color: var(--vscode-button-foreground); flex: none; }
  .avatar .ico { width: 13px; height: 13px; vertical-align: 0; }
  .who { font-weight: 600; }
  .turn-label { opacity: .75; } .turn-label::before { content: '·'; margin-right: 8px; opacity: .6; }
  .turn-time { opacity: .55; font-size: .92em; margin-left: auto; }
  .turn-body { padding-left: 30px; }
  .turn-foot { padding-left: 30px; display: flex; align-items: center; gap: 8px; min-height: 22px; font-size: .85em; }
  .turn-meta { opacity: .55; }
  .turn:not(.done) > .turn-foot { display: none; }
  .turn-actions { opacity: 0; transition: opacity .15s; display: inline-flex; gap: 2px; }
  .turn:hover .turn-actions, .turn:focus-within .turn-actions, .turn.done:last-child .turn-actions { opacity: 1; }
  .icon-btn { background: transparent; color: var(--vscode-foreground); padding: 3px; border-radius: 4px; display: inline-flex; align-items: center; gap: 4px; line-height: 1; opacity: .8; }
  .icon-btn:hover { background: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground)); opacity: 1; }
  .icon-btn.copied { color: var(--vscode-testing-iconPassed); opacity: 1; }
  .divider { display: flex; align-items: center; gap: 10px; margin: 12px 0; font-size: .85em; opacity: .75; }
  .divider::before, .divider::after { content: ''; flex: 1; border-top: 1px solid var(--vscode-panel-border); }
  .notice { display: flex; gap: 6px; align-items: flex-start; margin: 6px 0; font-size: .9em; line-height: 1.45; }
  .notice .ico { margin-top: 1px; }
  .notice.req { color: var(--vscode-editorWarning-foreground); }
  .notice.err { color: var(--vscode-errorForeground, var(--vscode-testing-iconFailed)); background: var(--vscode-inputValidation-errorBackground, transparent); border: 1px solid var(--vscode-inputValidation-errorBorder, var(--vscode-testing-iconFailed)); border-radius: 6px; padding: 6px 8px; }
  .notice.muted { opacity: .7; }
  .notice.cmd { font-family: var(--vscode-editor-font-family); font-size: .88em; opacity: .9; }
  .notice.cmd.ok .ico { color: var(--vscode-testing-iconPassed); } .notice.cmd.bad { color: var(--vscode-testing-iconFailed); }
  a.fileref, a.ext { color: var(--vscode-textLink-foreground); text-decoration: none; cursor: pointer; } a.fileref:hover, a.ext:hover { text-decoration: underline; color: var(--vscode-textLink-activeForeground, var(--vscode-textLink-foreground)); }
  a.fileref code { color: var(--vscode-textLink-foreground); }

  /* markdown */
  .md { line-height: 1.6; word-wrap: break-word; }
  .md > :first-child { margin-top: 0; } .md > :last-child { margin-bottom: 0; }
  .md p { margin: 0 0 10px; }
  .md h3, .md h4, .md h5, .md h6 { margin: 16px 0 6px; line-height: 1.3; }
  .md .md-h1 { font-size: 1.3em; } .md .md-h2 { font-size: 1.15em; } .md .md-h3 { font-size: 1.05em; } .md .md-h4, .md .md-h5, .md .md-h6 { font-size: 1em; }
  .md ul, .md ol { margin: 0 0 10px; padding-left: 1.6em; } .md li { margin: 3px 0; } .md li > p { margin: 0 0 4px; } .md li > ul, .md li > ol { margin: 2px 0 0; }
  .md li.task { list-style: none; margin-left: -1.3em; } .md li.task input { margin: 0 6px 0 0; vertical-align: -2px; }
  .md blockquote { margin: 0 0 10px; padding: 2px 12px; border-left: 3px solid var(--vscode-textBlockQuote-border, var(--vscode-focusBorder)); background: var(--vscode-textBlockQuote-background, transparent); }
  .md hr { border: none; border-top: 1px solid var(--vscode-panel-border); margin: 14px 0; }
  .md code { background: var(--vscode-textCodeBlock-background); padding: 1px 5px; border-radius: 4px; font-size: .92em; }
  .md del { opacity: .7; }
  .table-wrap { overflow-x: auto; margin: 0 0 10px; }
  .md-table { width: auto; min-width: 50%; border: 1px solid var(--vscode-panel-border); }
  .md-table th { background: var(--vscode-editorWidget-background); font-weight: 600; } .md-table td, .md-table th { border: 1px solid var(--vscode-panel-border); padding: 5px 10px; }
  .al-center { text-align: center !important; } .al-right { text-align: right !important; }
  .md.clamp { max-height: 18em; overflow: hidden; -webkit-mask-image: linear-gradient(to bottom, #000 70%, transparent); mask-image: linear-gradient(to bottom, #000 70%, transparent); }
  .link-btn { background: transparent; color: var(--vscode-textLink-foreground); padding: 2px 0; }
  .link-btn:hover { background: transparent; text-decoration: underline; }
  .code-block { margin: 6px 0 12px; border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border)); border-radius: 6px; overflow: hidden; background: var(--vscode-textCodeBlock-background); }
  .code-head { display: flex; align-items: center; gap: 6px; padding: 2px 4px 2px 10px; font-size: .82em; border-bottom: 1px solid var(--vscode-widget-border, var(--vscode-panel-border)); background: var(--vscode-editorWidget-background); }
  .code-lang { opacity: .75; } .code-head .icon-btn { margin-left: auto; }
  .code-block pre { margin: 0; padding: 10px 12px; max-height: 480px; background: transparent; white-space: pre; overflow: auto; line-height: 1.45; }
  /* VS Code's own webview styles colour every code element; code blocks keep the editor's colours. */
  .code-block pre code { background: none; padding: 0; font-size: .95em; color: var(--vscode-editor-foreground, var(--vscode-foreground)); border-radius: 0; }
  .hl-kw { color: var(--vscode-debugTokenExpression-boolean, #569cd6); } .hl-str { color: var(--vscode-debugTokenExpression-string, #ce9178); }
  .hl-num { color: var(--vscode-debugTokenExpression-number, #b5cea8); } .hl-lit { color: var(--vscode-debugTokenExpression-boolean, #569cd6); }
  .hl-com { color: var(--vscode-descriptionForeground, #6a9955); font-style: italic; } .hl-fn { color: var(--vscode-symbolIcon-functionForeground, #dcdcaa); }
  .hl-type { color: var(--vscode-symbolIcon-classForeground, #4ec9b0); } .hl-prop { color: var(--vscode-debugTokenExpression-name, #9cdcfe); } .hl-var { color: var(--vscode-debugTokenExpression-name, #9cdcfe); }
  .hl-add { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); } .hl-del { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); } .hl-meta { color: var(--vscode-descriptionForeground); }
  .caret { display: inline-block; width: 7px; height: 1.05em; margin-left: 2px; vertical-align: -2px; background: var(--vscode-editorCursor-foreground, var(--vscode-foreground)); animation: blink 1s steps(1) infinite; }
  @keyframes blink { 50% { opacity: 0; } }

  /* tool steps */
  .steps-group { margin: 4px 0 10px; font-size: .9em; }
  .steps-group > summary { list-style: none; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; padding: 3px 8px 3px 6px; border-radius: 12px; opacity: .85; border: 1px solid transparent; }
  .steps-group > summary::-webkit-details-marker { display: none; }
  .steps-group > summary:hover { background: var(--vscode-list-hoverBackground); opacity: 1; }
  .steps-group[open] > summary { border-color: var(--vscode-panel-border); }
  .chev { transition: transform .15s; opacity: .7; } details[open] > summary .chev { transform: rotate(90deg); }
  .sg-icon { display: inline-flex; width: 16px; height: 16px; align-items: center; justify-content: center; }
  .spinner { display: none; width: 11px; height: 11px; border: 2px solid var(--vscode-progressBar-background, var(--vscode-focusBorder)); border-right-color: transparent; border-radius: 50%; animation: spin .8s linear infinite; }
  .steps-group.running .sg-icon .ico { display: none; } .steps-group.running .spinner { display: inline-block; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .sg-rows { margin: 4px 0 0 10px; padding-left: 12px; border-left: 1px solid var(--vscode-panel-border); }
  .tstep { margin: 2px 0; }
  .tstep > summary { list-style: none; display: flex; align-items: baseline; gap: 6px; padding: 2px 4px; border-radius: 4px; cursor: default; }
  .tstep > summary::-webkit-details-marker { display: none; }
  .tstep.has-out > summary { cursor: pointer; } .tstep.has-out > summary:hover { background: var(--vscode-list-hoverBackground); }
  .tstep .ico { vertical-align: -3px; opacity: .8; }
  .step-verb { opacity: .85; white-space: nowrap; }
  .step-detail { font-family: var(--vscode-editor-font-family); font-size: .95em; opacity: .9; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .tstep.err > summary { color: var(--vscode-testing-iconFailed); }
  .step-out { display: none; max-height: 240px; margin: 2px 0 6px 22px; font-size: .9em; }
  .tstep.has-out[open] .step-out { display: block; }

  /* thinking */
  .thinking { display: flex; align-items: center; gap: 8px; margin: 12px 0 6px; opacity: .75; font-size: .9em; }
  .dots { display: inline-flex; gap: 3px; } .dots i { width: 5px; height: 5px; border-radius: 50%; background: currentColor; animation: pulse 1.2s infinite ease-in-out; }
  .dots i:nth-child(2) { animation-delay: .15s; } .dots i:nth-child(3) { animation-delay: .3s; }
  @keyframes pulse { 0%, 80%, 100% { opacity: .25; transform: scale(.8); } 40% { opacity: 1; transform: scale(1); } }

  /* cards */
  .card { border: 1px solid var(--vscode-focusBorder); border-left-width: 3px; border-radius: 6px; padding: 10px 12px; margin: 10px 0; background: var(--vscode-editorWidget-background); }
  .card.c-warn { border-color: var(--vscode-editorWarning-foreground); } .card.c-bad { border-color: var(--vscode-testing-iconFailed); } .card.c-good { border-color: var(--vscode-testing-iconPassed); }
  .card h3 { margin-top: 0; } .opts { display: flex; flex-direction: column; gap: 4px; margin: 6px 0; }
  .row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-top: 6px; }
  details > summary { cursor: pointer; }
  footer { border-top: 1px solid var(--vscode-panel-border); padding: 8px 16px 10px; background: var(--vscode-editor-background); }
  footer textarea { width: 100%; box-sizing: border-box; min-height: 3.2em; max-height: 12em; resize: vertical; }
  footer .row { justify-content: space-between; } footer .hint { font-size: .85em; opacity: .7; }
  .welcome { max-width: 640px; margin: 24px auto; line-height: 1.5; }
  .welcome ol { padding-left: 1.2em; }
  .right { margin-left: auto; align-self: center; } .flat { margin: 0; } .w6 { width: 6em; } .full { width: 100%; box-sizing: border-box; } .grow { flex: 1; min-width: 200px; }
`;

export const TRANSCRIPT_JS =
  String.raw`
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

  // ---- icons, drawn here (the page loads nothing else)
  const ICONS = {
    sparkle: 'M8 .5c.5 3.6 2.4 5.6 6.5 6.4v.4C10.4 8.1 8.5 10.1 8 13.7h-.4C7.1 10.1 5.2 8.1 1.1 7.3v-.4C5.2 6.1 7.1 4.1 7.6.5zM13 11.2c.2 1.5 1 2.3 2.5 2.6v.3c-1.5.3-2.3 1.1-2.5 2.6h-.3c-.2-1.5-1-2.3-2.5-2.6v-.3c1.5-.3 2.3-1.1 2.5-2.6z',
    copy: 'M5.5 1h7A2.5 2.5 0 0 1 15 3.5v7a2.5 2.5 0 0 1-2.5 2.5h-7A2.5 2.5 0 0 1 3 10.5v-7A2.5 2.5 0 0 1 5.5 1zm0 1.4c-.6 0-1.1.5-1.1 1.1v7c0 .6.5 1.1 1.1 1.1h7c.6 0 1.1-.5 1.1-1.1v-7c0-.6-.5-1.1-1.1-1.1zM1 5.6h1.4v6.9c0 .6.5 1.1 1.1 1.1h6.9V15H3.5A2.5 2.5 0 0 1 1 12.5z',
    check: 'M6.1 13 1.6 8.5l1-1 3.5 3.5 7.3-7.3 1 1z',
    send: 'M8 1.6 13.9 7.5l-1 1L8.7 4.3V14.4H7.3V4.3L3.1 8.5l-1-1z',
    stop: 'M4 3h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z',
    file: 'M4 1h5.6L13 4.4V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1zm.4 1.4v11.2h7.2V5.3H8.7V2.4z',
    search: 'M6.8 1.5a5.3 5.3 0 0 1 4.2 8.5l3.6 3.6-1 1-3.6-3.6a5.3 5.3 0 1 1-3.2-9.5zm0 1.4a3.9 3.9 0 1 0 0 7.8 3.9 3.9 0 0 0 0-7.8z',
    terminal: 'M2 2h12a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm.4 1.4v9.2h11.2V3.4zm1.7 2 2.6 2.6-2.6 2.6-.9-.9L4.9 8 3.2 6.3zM7.6 10h4.2v1.3H7.6z',
    edit: 'M11.6 1.2a1 1 0 0 1 1.4 0l1.8 1.8a1 1 0 0 1 0 1.4l-8.6 8.6-3.9 1.2 1.2-3.9zm.7 1.7L4.6 10.6l-.5 1.5 1.5-.5 7.7-7.7z',
    globe: 'M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1zm0 1.4c-.7 0-1.7 1.6-2 4.1h4c-.3-2.5-1.3-4.1-2-4.1zm-3.4 4.1c.1-1.4.4-2.6.9-3.5A5.6 5.6 0 0 0 2.5 6.5zm-2.1 1.4a5.6 5.6 0 0 0 3 3.5c-.5-.9-.8-2.1-.9-3.5zm3.5 0c.3 2.5 1.3 4.1 2 4.1s1.7-1.6 2-4.1zm5.4 0c-.1 1.4-.4 2.6-.9 3.5a5.6 5.6 0 0 0 3-3.5zm2.1-1.4a5.6 5.6 0 0 0-3-3.5c.5.9.8 2.1.9 3.5z',
    tool: 'M10.7 1a4.3 4.3 0 0 1 1.4.2L9.6 3.7l.5 2.2 2.2.5 2.5-2.5a4.3 4.3 0 0 1-5.6 5.4l-4.7 4.8a1.5 1.5 0 0 1-2.1-2.1l4.8-4.7A4.3 4.3 0 0 1 10.7 1z',
    list: 'M2 3h1.6v1.6H2zm3.2.2H14v1.3H5.2zM2 7.2h1.6v1.6H2zm3.2.2H14v1.3H5.2zM2 11.4h1.6V13H2zm3.2.2H14v1.3H5.2z',
    bolt: 'M9.2 1 3 9h4.2l-1 6L13 7H8.6z',
    shield: 'M8 1 2.5 3v4.3c0 3.4 2.3 6.3 5.5 7.7 3.2-1.4 5.5-4.3 5.5-7.7V3zm0 1.5 4.1 1.5v3.3c0 2.6-1.7 4.9-4.1 6.1-2.4-1.2-4.1-3.5-4.1-6.1V4z',
    error: 'M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1zm2.4 3.6L8 7 5.6 4.6l-1 1L7 8l-2.4 2.4 1 1L8 9l2.4 2.4 1-1L9 8l2.4-2.4z',
    chevron: 'M6 3.3 10.7 8 6 12.7l-1-1L8.7 8 5 4.3z',
    down: 'M8 14.4 2.1 8.5l1-1 4.2 4.2V1.6h1.4v10.1l4.2-4.2 1 1z',
  };
  function icon(name, cls) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 16 16');
    s.setAttribute('class', 'ico' + (cls ? ' ' + cls : ''));
    s.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', ICONS[name] || ICONS.tool);
    p.setAttribute('fill-rule', 'evenodd');
    s.append(p);
    return s;
  }
  function copyButton(getText, title, withLabel) {
    const face = () => [icon('copy'), withLabel ? 'Copy' : null];
    const b = el('button', { class: 'icon-btn', title: title, 'aria-label': title }, face());
    b.addEventListener('click', (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      send('copy', { text: String(getText()).slice(0, 200000) });
      b.classList.add('copied'); b.replaceChildren(icon('check'), withLabel ? 'Copied' : '');
      setTimeout(() => { b.classList.remove('copied'); b.replaceChildren(...face().filter(Boolean)); }, 1500);
    });
    return b;
  }

  // ---- file references (src/a.ts, src/a.ts:12, a.ts:12-20) open in the editor, in chats
  const FILE_REF = /((?:[A-Za-z0-9_@.+-]+\/)+[A-Za-z0-9_@.+-]*[A-Za-z0-9_@+-]\.[A-Za-z][A-Za-z0-9]*|[A-Za-z0-9_@.+-]+\.[A-Za-z][A-Za-z0-9]*(?=:\d))(?::(\d+)(?:-\d+)?)?/g;
  const FILE_REF_WHOLE = new RegExp('^(?:' + FILE_REF.source + ')$');
  function fileLink(p, line, kids) {
    return el('a', { href: '#', class: 'fileref', title: 'Open ' + p + (line ? ' at line ' + line : ''), onclick: (ev) => { ev.preventDefault(); send('openFile', { path: p, line: line }); } }, kids);
  }
  function linkify(text) {
    if (SCOPE !== 'chat') return [text];
    const out = []; let last = 0; let m;
    const re = new RegExp(FILE_REF.source, 'g');
    while ((m = re.exec(text))) {
      if (/:\/\/\S*$/.test(text.slice(Math.max(0, m.index - 200), m.index))) continue; // part of a URL
      if (m.index > last) out.push(text.slice(last, m.index));
      out.push(fileLink(m[1], m[2] ? Number(m[2]) : undefined, m[0]));
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }
` +
  MARKDOWN_JS +
  String.raw`
  // ---- markdown into elements
  const LANG_NAMES = { js: 'JavaScript', javascript: 'JavaScript', jsx: 'JSX', ts: 'TypeScript', typescript: 'TypeScript', tsx: 'TSX', py: 'Python', python: 'Python', sh: 'Shell', bash: 'Bash', zsh: 'Shell', shell: 'Shell', console: 'Console', ps1: 'PowerShell', powershell: 'PowerShell', json: 'JSON', yaml: 'YAML', yml: 'YAML', go: 'Go', rs: 'Rust', rust: 'Rust', java: 'Java', kotlin: 'Kotlin', kt: 'Kotlin', cs: 'C#', csharp: 'C#', c: 'C', cpp: 'C++', 'c++': 'C++', rb: 'Ruby', ruby: 'Ruby', php: 'PHP', sql: 'SQL', html: 'HTML', xml: 'XML', css: 'CSS', scss: 'SCSS', diff: 'Diff', toml: 'TOML', dockerfile: 'Dockerfile', md: 'Markdown', markdown: 'Markdown', swift: 'Swift' };
  function textInto(parent, v, plain) {
    const parts = v.split('\n');
    parts.forEach((p, k) => { if (k) parent.append(el('br')); if (p) parent.append(...(plain ? [p] : linkify(p))); });
  }
  function codeSpan(v, plain) {
    const c = el('code', {}, v);
    if (SCOPE === 'chat' && !plain) { const m = FILE_REF_WHOLE.exec(v.trim()); if (m) return fileLink(m[1], m[2] ? Number(m[2]) : undefined, c); }
    return c;
  }
  function linkNode(href, kids) {
    if (/^https?:\/\//i.test(href)) return el('a', { href: '#', class: 'ext', title: href, onclick: (ev) => { ev.preventDefault(); send('openUrl', { url: href }); } }, kids);
    if (SCOPE === 'chat' && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('#')) {
      const m = /^(.*?)(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?:-\d+)?)?$/.exec(href.replace(/^\.\//, ''));
      if (m && m[1]) { let p = m[1]; try { p = decodeURIComponent(p); } catch (e) { /* keep */ } return fileLink(p, m[2] || m[3] ? Number(m[2] || m[3]) : undefined, kids); }
    }
    return el('span', {}, kids);
  }
  function inlineInto(parent, tokens, plain) {
    for (const t of tokens) {
      if (t.t === 'text') textInto(parent, t.v, plain);
      else if (t.t === 'code') parent.append(codeSpan(t.v, plain));
      else if (t.t === 'b') parent.append(inlineInto(el('strong'), t.kids, plain));
      else if (t.t === 'i') parent.append(inlineInto(el('em'), t.kids, plain));
      else if (t.t === 's') parent.append(inlineInto(el('del'), t.kids, plain));
      else if (t.t === 'link') parent.append(plain ? inlineInto(el('span'), t.kids, true) : linkNode(t.href, inlineInto(el('span'), t.kids, true)));
      else if (t.t === 'url') parent.append(plain ? t.v : linkNode(t.v, t.v));
    }
    return parent;
  }
  function codeBlock(code, lang, open) {
    const c = el('code');
    for (const [cls, v] of hlTokens(code, lang)) c.append(cls ? el('span', { class: 'hl-' + cls }, v) : v);
    const head = el('div', { class: 'code-head' }, el('span', { class: 'code-lang' }, LANG_NAMES[lang] || lang || 'Text'), copyButton(() => code, 'Copy code', true));
    return el('div', { class: 'code-block' + (open ? ' open' : '') }, head, el('pre', {}, c));
  }
  function tableNode(b) {
    const cell = (tag, text, i) => inlineInto(el(tag, b.align[i] ? { class: 'al-' + b.align[i] } : {}), mdInline(text || ''));
    return el('div', { class: 'table-wrap' }, el('table', { class: 'md-table' },
      el('thead', {}, el('tr', {}, b.head.map((h, i) => cell('th', h, i)))),
      el('tbody', {}, b.rows.map((r) => el('tr', {}, b.head.map((_, i) => cell('td', r[i], i)))))));
  }
  function listNodes(items) {
    const frag = document.createDocumentFragment();
    let list = null, ordered = null;
    for (const it of items) {
      if (!list || ordered !== it.ordered) {
        list = el(it.ordered ? 'ol' : 'ul', it.ordered && it.start > 1 ? { start: String(it.start) } : {});
        ordered = it.ordered; frag.append(list);
      }
      const li = el('li');
      const lines = it.lines.slice();
      const task = /^\[([ xX])\]\s+/.exec(lines[0] || '');
      if (task) { li.classList.add('task'); li.append(el('input', { type: 'checkbox', disabled: true, checked: task[1] !== ' ' })); lines[0] = lines[0].slice(task[0].length); }
      const blocks = mdBlocks(lines.join('\n'));
      if (blocks.length === 1 && blocks[0].t === 'p') inlineInto(li, mdInline(blocks[0].text));
      else for (const x of blocks) li.append(blockNode(x));
      if (it.children.length) li.append(listNodes(it.children));
      list.append(li);
    }
    return frag;
  }
  function blockNode(b) {
    switch (b.t) {
      case 'p': return inlineInto(el('p'), mdInline(b.text));
      case 'h': return inlineInto(el('h' + Math.min(6, b.level + 2), { class: 'md-h' + b.level }), mdInline(b.text));
      case 'hr': return el('hr');
      case 'quote': { const q = el('blockquote'); for (const x of b.blocks) q.append(blockNode(x)); return q; }
      case 'code': return codeBlock(b.text, b.lang, b.open);
      case 'table': return tableNode(b);
      case 'list': return listNodes(b.items);
      default: return document.createTextNode('');
    }
  }
  /** Claude's text as markdown; a streaming answer gets a cursor at its end. */
  function answerNode(text, streaming) {
    const md = el('div', { class: 'md' });
    for (const b of mdBlocks(text)) md.append(blockNode(b));
    if (streaming) {
      let at = md;
      while (at.lastElementChild && /^(P|UL|OL|LI|BLOCKQUOTE|H[3-6])$/.test(at.lastElementChild.tagName)) at = at.lastElementChild;
      at.append(el('span', { class: 'caret' }));
      return md;
    }
    // In a feature's chat a long answer is folded; in a chat the answer is the result.
    if (SCOPE === 'chat' || text.length <= 1500) return md;
    md.classList.add('clamp');
    const more = el('button', { class: 'link-btn' }, 'Show more');
    more.addEventListener('click', () => { md.classList.toggle('clamp'); more.textContent = md.classList.contains('clamp') ? 'Show more' : 'Show less'; });
    return el('div', {}, md, more);
  }

  // ---- tool steps: one line per run of steps, folded ("Read 3 files, searched 2 times")
  const TOOL_INFO = {
    Read: ['file', 'Read', 'read'], NotebookRead: ['file', 'Read', 'read'],
    Glob: ['search', 'Listed', 'search'], Grep: ['search', 'Searched', 'search'], LS: ['search', 'Listed', 'search'],
    Bash: ['terminal', 'Ran', 'run'], BashOutput: ['terminal', 'Read output', 'run'], KillShell: ['terminal', 'Stopped', 'run'],
    Edit: ['edit', 'Edited', 'edit'], MultiEdit: ['edit', 'Edited', 'edit'], Write: ['edit', 'Wrote', 'edit'], NotebookEdit: ['edit', 'Edited', 'edit'],
    WebFetch: ['globe', 'Fetched', 'web'], WebSearch: ['globe', 'Searched the web for', 'web'],
    TodoWrite: ['list', 'Updated the plan', 'plan'], Task: ['sparkle', 'Delegated', 'agent'], Agent: ['sparkle', 'Delegated', 'agent'],
    AskUserQuestion: ['shield', 'Asked you', 'ask'],
  };
  const CAT_TEXT = { read: ['Read', 'file', 'files'], search: ['Searched', 'time', 'times'], run: ['Ran', 'command', 'commands'], edit: ['Edited', 'file', 'files'], web: ['Fetched', 'page', 'pages'], plan: ['Updated the plan', '', ''], agent: ['Delegated', 'task', 'tasks'], skill: ['Used', 'skill', 'skills'], ask: ['Asked you', '', ''], other: ['Used', 'tool', 'tools'] };
  function toolInfo(text) {
    const sp = text.indexOf(' ');
    const name = sp < 0 ? text : text.slice(0, sp);
    const detail = sp < 0 ? '' : text.slice(sp + 1).trim();
    const known = TOOL_INFO[name];
    if (known) return { icon: known[0], verb: known[1], cat: known[2], detail };
    return { icon: 'tool', verb: name.startsWith('mcp__') ? name.split('__').slice(-1)[0] : name, cat: 'other', detail };
  }
  function groupSummary(counts) {
    const parts = Object.entries(counts).map(([cat, n]) => { const t = CAT_TEXT[cat] || CAT_TEXT.other; return t[1] ? t[0] + ' ' + n + ' ' + (n === 1 ? t[1] : t[2]) : t[0]; });
    return parts.length ? parts.map((p, k) => (k ? p[0].toLowerCase() + p.slice(1) : p)).join(', ') : 'Worked';
  }
  const shorten = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  function timeOf(at) { const d = new Date(at); return isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  function stepsShown() { const s = $('showSteps'); return !s || s.checked; }

  /**
   * The transcript in chatEl, and the answer being written in liveEl. Entries are added in order:
   * a user message, then Claude's answer as one block (its text, tool steps and notes, a cost
   * line at the end). A new label (another task or agent) starts a new block.
   */
  function Transcript(chatEl, liveEl) {
    let turn = null, group = null, running = false, waiting = false, lastCommand = null;
    let liveText = '', liveLabel = '', frame = 0;

    function head(label, at) {
      return el('div', { class: 'turn-head' }, el('span', { class: 'avatar' }, icon('sparkle')), el('span', { class: 'who' }, 'Kode-S'),
        label ? el('span', { class: 'turn-label' }, label) : null, at ? el('span', { class: 'turn-time' }, timeOf(at)) : null);
    }
    function closeGroup() {
      if (!group) return;
      group.node.classList.remove('running');
      group.text.textContent = groupSummary(group.counts);
      group = null;
    }
    function closeTurn() { closeGroup(); turn = null; }
    function ensureTurn(e) {
      if (turn && turn.label !== (e.label || '')) closeTurn();
      if (turn) return turn;
      const t = { label: e.label || '', texts: [] };
      t.body = el('div', { class: 'turn-body' });
      t.meta = el('span', { class: 'turn-meta' });
      t.foot = el('div', { class: 'turn-foot' }, el('span', { class: 'turn-actions' }, copyButton(() => t.texts.join('\n\n'), 'Copy answer')), t.meta);
      t.node = el('div', { class: 'turn' }, head(e.label, e.at), t.body, t.foot);
      chatEl.append(t.node);
      return (turn = t);
    }
    function ensureGroup(e) {
      const t = ensureTurn(e);
      if (group) return group;
      const g = { counts: {}, rows: el('div', { class: 'sg-rows' }), text: el('span', { class: 'sg-text' }, 'Working') };
      g.node = el('details', { class: 'steps-group' + (running ? ' running' : '') },
        el('summary', {}, el('span', { class: 'sg-icon' }, icon('tool'), el('span', { class: 'spinner' })), g.text, icon('chevron', 'chev')), g.rows);
      t.body.append(g.node);
      return (group = g);
    }
    function addStep(e) {
      const g = ensureGroup(e);
      if (e.kind === 'tool-result') {
        const row = g.last;
        if (!row) return;
        const err = e.text.startsWith('✗ ');
        const out = err ? e.text.slice(2) : e.text;
        if (err) row.node.classList.add('err');
        if (out.trim()) { row.node.classList.add('has-out'); row.out.textContent = out; }
        return;
      }
      const info = e.kind === 'skill' ? { icon: 'bolt', verb: 'Used skill', cat: 'skill', detail: e.text.replace(/^Skill:\s*/, '') } : toolInfo(e.text);
      const out = el('pre', { class: 'step-out' });
      const node = el('details', { class: 'tstep' }, el('summary', {}, icon(info.icon), el('span', { class: 'step-verb' }, info.verb), info.detail ? el('span', { class: 'step-detail', title: info.detail }, linkify(info.detail)) : null), out);
      g.rows.append(node);
      g.counts[info.cat] = (g.counts[info.cat] || 0) + 1;
      g.last = { node, out };
      g.text.textContent = running ? info.verb + (info.detail ? ' ' + shorten(info.detail, 70) : '') + '…' : groupSummary(g.counts);
    }
    function note(cls, ico, text) {
      const n = el('div', { class: 'notice ' + cls }, ico ? icon(ico) : null, el('span', {}, linkify(text)));
      (turn ? turn.body : chatEl).append(n);
      return n;
    }
    function add(e) {
      if (e.partial) return;
      switch (e.kind) {
        case 'user':
          closeTurn();
          chatEl.append(el('div', { class: 'msg user' }, el('div', { class: 'bubble' }, e.text)));
          return;
        case 'text': {
          const t = ensureTurn(e);
          closeGroup();
          t.body.append(answerNode(e.text, false));
          t.texts.push(e.text);
          return;
        }
        case 'tool': case 'tool-result': case 'skill':
          if (stepsShown()) addStep(e);
          return;
        case 'output':
          if (stepsShown() && lastCommand) lastCommand.append(el('pre', { class: 'step-out' }, e.text));
          return;
        case 'command': {
          closeTurn();
          const res = /→ (exit 0|passed)|: passed$/.test(e.text) ? ' ok' : /→ (?!exit 0)|: failed/.test(e.text) ? ' bad' : '';
          lastCommand = el('div', { class: 'notice cmd' + res }, icon(res === ' ok' ? 'check' : res === ' bad' ? 'error' : 'terminal'), el('span', {}, e.text));
          chatEl.append(lastCommand);
          return;
        }
        case 'cost':
          if (turn) { turn.meta.textContent = e.text; turn.node.classList.add('done'); closeTurn(); }
          else if (stepsShown()) chatEl.append(el('div', { class: 'notice muted' }, e.text));
          return;
        case 'request': note('req', 'shield', e.text); return;
        case 'error': closeGroup(); note('err', 'error', e.text); return;
        default:
          if (turn) note('muted', null, e.text);
          else chatEl.append(el('div', { class: 'divider' }, el('span', {}, e.text)));
      }
    }
    function drawLive() {
      frame = 0;
      liveEl.textContent = '';
      if (!running) return;
      if (liveText) {
        const cont = !!turn && turn.label === liveLabel;
        liveEl.append(el('div', { class: 'turn live' + (cont ? ' cont' : '') }, cont ? null : head(liveLabel, new Date().toISOString()), el('div', { class: 'turn-body' }, answerNode(liveText, true))));
      } else if (!group && !waiting) {
        liveEl.append(el('div', { class: 'thinking' }, el('span', { class: 'avatar' }, icon('sparkle')), el('span', {}, 'Thinking'), el('span', { class: 'dots' }, el('i'), el('i'), el('i'))));
      }
    }
    return {
      add,
      clear() { chatEl.textContent = ''; liveEl.textContent = ''; turn = null; group = null; lastCommand = null; },
      /** The answer as written so far (redrawn at most once a frame). */
      live(text, label) {
        liveText = text || ''; liveLabel = label || '';
        // Claude is writing again, so the steps before it have finished.
        if (liveText && group) { group.node.classList.remove('running'); group.text.textContent = groupSummary(group.counts); }
        if (!frame) frame = requestAnimationFrame(drawLive);
      },
      /** Whether Claude is answering, and whether it waits for you (then it is not "thinking"). */
      setRunning(r, w) {
        running = !!r; waiting = !!w;
        if (group) { group.node.classList.toggle('running', running); if (!running) group.text.textContent = groupSummary(group.counts); }
        if (!frame) frame = requestAnimationFrame(drawLive);
      },
    };
  }

  function questionCard(r) {
    answers[r.id] = answers[r.id] || {}; others[r.id] = others[r.id] || {};
    const card = el('div', { class: 'card c-warn' }, el('h3', {}, 'Kode-S asks' + (r.label ? ' · ' + r.label : '')));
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
    const deny = el('input', { type: 'text', placeholder: 'Optional: tell Kode-S what to do instead', class: 'grow' });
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

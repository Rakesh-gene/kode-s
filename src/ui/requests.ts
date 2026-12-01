import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Decision } from '../core/agent';
import { summarizeInput, type Coordinator, type PendingRequest } from '../core/coordinator';
import type { Ui } from './ui';

const PREVIEW_SCHEME = 'kodes-preview';

/** Shows proposed file edits as read-only virtual documents for a diff preview. */
class PreviewProvider implements vscode.TextDocumentContentProvider {
  private readonly docs = new Map<string, string>();
  set(key: string, text: string): vscode.Uri {
    this.docs.set(key, text);
    return vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: `/${key}` });
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.docs.get(uri.path.slice(1)) ?? '';
  }
}

/** Notifications point to the decision; only explicit clicks in the modal or form decide. */
export class RequestUi {
  private readonly preview = new PreviewProvider();
  private readonly notified = new Set<string>();

  constructor(
    private readonly co: Coordinator,
    private readonly ui: Ui,
    context: vscode.ExtensionContext,
  ) {
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, this.preview));
    context.subscriptions.push(this.co.requestsChanged.on(() => this.notifyNew()));
  }

  private notifyNew(): void {
    for (const r of this.co.pendingRequests()) {
      if (this.notified.has(r.request.id)) continue;
      this.notified.add(r.request.id);
      const where = r.ownerKind === 'chat' ? `a chat (${r.folderAlias})` : r.folderAlias;
      const text =
        r.request.kind === 'question'
          ? `Claude has ${r.request.questions.length === 1 ? 'a question' : `${r.request.questions.length} questions`} in ${where}`
          : `Claude wants to ${verb(r.request.toolName)} \`${summarizeInput(r.request.input, r.roots).slice(0, 80)}\` in ${where}`;
      void this.ui.info(text, 'Review').then((choice) => {
        if (choice === 'Review') void this.review(r.request.id);
      });
    }
  }

  /** Opens the decision view for a request. Returns the decision, or undefined if it stays pending. */
  async review(requestId?: string): Promise<Decision | undefined> {
    const pending = this.co.pendingRequests();
    const r = requestId ? pending.find((p) => p.request.id === requestId) : pending[0];
    if (!r) {
      if (requestId) void this.ui.info('This request is no longer pending.');
      return undefined;
    }
    const decision = r.request.kind === 'question' ? await this.questionForm(r) : await this.permissionModal(r);
    if (decision) this.co.decide(r.request.id, decision);
    return decision;
  }

  private async permissionModal(r: PendingRequest): Promise<Decision | undefined> {
    if (r.request.kind !== 'permission') return undefined;
    const { toolName, input, reason } = r.request;
    await this.showDiffPreview(r);
    const chat = r.ownerKind === 'chat';
    const detail = [
      `Tool: ${toolName}`,
      `${chat ? 'Chat, working folder' : 'Folder'}: ${r.folderAlias} (${r.folder})`,
      `Agent: ${r.agent}`,
      `Why you are asked: ${reason}`,
      '',
      'Full input:',
      JSON.stringify(input, null, 2),
    ].join('\n');
    const allowScope = chat ? 'Allow for this chat' : 'Allow for this task';
    const stop = chat ? 'Stop answer' : 'Stop task';
    const choice = await this.ui.modal(`Claude wants to use ${toolName}`, detail, 'Allow once', allowScope, 'Deny…', stop);
    switch (choice) {
      case 'Allow once':
        return { type: 'allow-once' };
      case allowScope:
        return { type: 'allow-task' };
      case 'Deny…': {
        const message = await this.ui.inputBox({ title: 'Deny', prompt: 'Optional message to Claude (what to do instead)' });
        if (message === undefined) return undefined; // escaped: still pending
        return { type: 'deny', message: message || undefined };
      }
      case stop:
        return { type: 'stop' };
      default:
        return undefined; // closed: still pending
    }
  }

  private async questionForm(r: PendingRequest): Promise<Decision | undefined> {
    if (r.request.kind !== 'question') return undefined;
    const answers: Record<string, string> = {};
    for (const q of r.request.questions) {
      const items = [
        ...q.options.map((o) => ({ label: o.label, detail: o.description })),
        { label: 'Other…', detail: 'Type a different answer', other: true },
      ];
      const title = q.header ? `${q.header}: ${q.question}` : q.question;
      let picked: { label: string; other?: boolean }[] | undefined;
      if (q.multiSelect) picked = await this.ui.pickMany(items, { title, placeHolder: 'Choose one or more' });
      else {
        const one = await this.ui.pick(items, { title, placeHolder: 'Choose an answer' });
        picked = one ? [one] : undefined;
      }
      if (!picked?.length) return undefined;
      const labels: string[] = [];
      for (const p of picked) {
        if (p.other) {
          const own = await this.ui.inputBox({ title, prompt: 'Your answer' });
          if (!own) return undefined;
          labels.push(own);
        } else labels.push(p.label);
      }
      answers[q.question] = labels.join(', ');
    }
    return { type: 'answer', answers };
  }

  /** Shows a pending edit request's proposed change as a diff (the "View diff" button in the chat). */
  async previewDiff(requestId: string): Promise<void> {
    const r = this.co.pendingRequests().find((p) => p.request.id === requestId);
    if (r) await this.showDiffPreview(r);
  }

  /** For edits, shows the proposed change as a diff before the modal opens. */
  private async showDiffPreview(r: PendingRequest): Promise<void> {
    if (r.request.kind !== 'permission') return;
    const input = r.request.input as { file_path?: string; old_string?: string; new_string?: string; content?: string; replace_all?: boolean };
    if (!input.file_path || !['Edit', 'Write', 'MultiEdit'].includes(r.request.toolName)) return;
    const file = path.resolve(r.folder, input.file_path);
    let before = '';
    try {
      before = await fs.readFile(file, 'utf8');
    } catch {
      /* new file */
    }
    let after = before;
    if (r.request.toolName === 'Write') after = input.content ?? '';
    else if (r.request.toolName === 'Edit' && input.old_string !== undefined) {
      after = input.replace_all ? before.split(input.old_string).join(input.new_string ?? '') : before.replace(input.old_string, input.new_string ?? '');
    } else if (r.request.toolName === 'MultiEdit') {
      for (const e of (r.request.input as { edits?: { old_string: string; new_string: string; replace_all?: boolean }[] }).edits ?? []) {
        after = e.replace_all ? after.split(e.old_string).join(e.new_string) : after.replace(e.old_string, e.new_string);
      }
    }
    const key = `${r.request.id}/${path.basename(file)}`;
    const left = this.preview.set(`${key}.before`, before);
    const right = this.preview.set(`${key}.after`, after);
    await vscode.commands.executeCommand('vscode.diff', left, right, `Proposed: ${path.basename(file)} (${r.folderAlias})`, { preview: true, preserveFocus: true });
  }
}

function verb(tool: string): string {
  if (tool === 'Bash') return 'run';
  if (tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit') return 'edit';
  if (tool === 'WebFetch' || tool === 'WebSearch') return 'access the web:';
  return `use ${tool}:`;
}

import * as vscode from 'vscode';
import { Redactor } from '../core/redact';

/**
 * The window interactions Kode-S uses. Integration tests replace these methods to drive
 * the real commands without clicking through native dialogs.
 */
export class Ui {
  inputBox(options: vscode.InputBoxOptions): Thenable<string | undefined> {
    return vscode.window.showInputBox({ ignoreFocusOut: true, ...options });
  }

  pick<T extends vscode.QuickPickItem>(items: T[], options: vscode.QuickPickOptions): Thenable<T | undefined> {
    return vscode.window.showQuickPick(items, { ignoreFocusOut: true, ...options });
  }

  pickMany<T extends vscode.QuickPickItem>(items: T[], options: vscode.QuickPickOptions): Thenable<T[] | undefined> {
    return vscode.window.showQuickPick(items, { ignoreFocusOut: true, ...options, canPickMany: true });
  }

  info(message: string, ...items: string[]): Thenable<string | undefined> {
    return vscode.window.showInformationMessage(message, ...items);
  }

  warn(message: string, ...items: string[]): Thenable<string | undefined> {
    return vscode.window.showWarningMessage(message, ...items);
  }

  error(message: string, ...items: string[]): Thenable<string | undefined> {
    return vscode.window.showErrorMessage(message, ...items);
  }

  /** A modal dialog. Closing it returns undefined, which must never count as a decision. */
  modal(message: string, detail: string, ...items: string[]): Thenable<string | undefined> {
    return vscode.window.showWarningMessage(message, { modal: true, detail }, ...items);
  }

  openFolders(title: string): Thenable<vscode.Uri[] | undefined> {
    return vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: true, title, openLabel: 'Add' });
  }

  openFile(title: string, filters: Record<string, string[]>): Thenable<vscode.Uri[] | undefined> {
    return vscode.window.showOpenDialog({ canSelectFolders: false, canSelectFiles: true, canSelectMany: false, title, filters });
  }
}

/** The output channel. Every line is redacted, and a copy is kept for diagnostics and tests. */
export class Log {
  private readonly channel: vscode.OutputChannel;
  readonly lines: string[] = [];

  constructor(private readonly redactor: Redactor) {
    this.channel = vscode.window.createOutputChannel('Kode-S');
  }

  append(text: string): void {
    const safe = this.redactor.redact(text);
    this.channel.append(safe);
    this.keep(safe);
  }

  line(text: string): void {
    const safe = this.redactor.redact(text);
    this.channel.appendLine(safe);
    this.keep(safe + '\n');
  }

  show(): void {
    this.channel.show(true);
  }

  dispose(): void {
    this.channel.dispose();
  }

  private keep(text: string): void {
    this.lines.push(text);
    if (this.lines.length > 5000) this.lines.splice(0, this.lines.length - 5000);
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function nonce(): string {
  let s = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}

/** Strict CSP: no remote content, only this page's own nonce'd script and inline styles from the host. */
export function csp(webview: vscode.Webview, n: string): string {
  return `default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'nonce-${n}'; script-src 'nonce-${n}'; font-src ${webview.cspSource};`;
}

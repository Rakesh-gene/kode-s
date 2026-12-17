import * as path from 'node:path';
import * as vscode from 'vscode';
import { describeDecision, describeRequest, summarizeInput, type Coordinator, type PendingRequest } from '../core/coordinator';
import { excludeMatcher, listDirectory, type DirEntry } from '../core/fileList';
import { decorationUri, pathKey, type GitDecorations } from './fileDecorations';
import { agentRole, agentToolsText, mcpServerUsers } from '../core/kodespace';
import { featureWorkflow, resolveWorkflow, workflowNames, workflowSummary } from '../core/workflows';
import { discoverClaudeConfig, setupState } from '../core/setupDiscovery';
import { awaitingReview, type Feature, type FeatureStatus, type Kodespace, type Spec } from '../core/types';
import type { ChatService } from '../core/chat';
import { describeAccess } from '../core/prompts';
import type { KodespaceService } from './kodespaceService';

type Node = vscode.TreeItem & { children?: () => Promise<Node[]> | Node[] };

abstract class Tree implements vscode.TreeDataProvider<Node> {
  protected readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  refresh(): void {
    this.emitter.fire(undefined);
  }
  getTreeItem(n: Node): vscode.TreeItem {
    return n;
  }
  async getChildren(n?: Node): Promise<Node[]> {
    if (!n) return this.roots();
    return n.children ? await n.children() : [];
  }
  protected abstract roots(): Promise<Node[]>;
}

function leaf(label: string, description?: string, icon?: string, tooltip?: string): Node {
  const n: Node = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  n.description = description;
  if (icon) n.iconPath = new vscode.ThemeIcon(icon);
  n.tooltip = tooltip;
  return n;
}

// ---------------------------------------------------------------- Folders

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

type EntryNode = Node & { alias: string; rel: string; fsPath: string };

/**
 * Each kodespace folder, and under it the folder's Claude configuration and its files, listed and
 * decorated the way the Explorer does it (so folders outside the workspace can be browsed too):
 * Git status letters and colors, dimmed ignored entries, folders colored by the changes inside.
 * Directories are read when expanded, and each listed directory is watched (not recursively): a
 * file created or deleted there refreshes it, and any change there refreshes the Git decorations.
 * Changes in collapsed directories reach the decorations through saves, window focus, Kode-S runs
 * and the .git folder (see GitDecorations), as with the Git extension.
 */
export class FoldersTree extends Tree implements vscode.Disposable {
  /** Loaded directory nodes by directory path key, then by alias (nested folders share directories). */
  private readonly dirs = new Map<string, Map<string, Node>>();
  /** One watcher per listed directory, by path key, with the kodespace folders (alias → path) it is in. */
  private readonly watchers = new Map<string, { watcher: vscode.FileSystemWatcher; folders: Map<string, string> }>();
  /** Directory path keys to refresh, or `*` for the whole tree. */
  private readonly queued = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private readonly statusSub: vscode.Disposable | undefined;

  constructor(
    private readonly ks: KodespaceService,
    private readonly decorations?: GitDecorations,
  ) {
    super();
    // A file that gains or loses a Git change gains or loses Open Changes: re-list its directory.
    this.statusSub = decorations?.onDidChangeStatus((paths) => {
      for (const p of paths) this.queued.add(pathKey(path.dirname(p)));
      this.scheduleFlush();
    });
  }

  override refresh(): void {
    this.dirs.clear();
    this.queued.clear();
    // Directories are watched again as they are listed. Stopping now matters: on Windows a watcher
    // keeps its folder from being deleted or renamed, and a hidden tree does not list them again.
    this.disposeWatchers();
    this.decorations?.setFolders(this.folderPaths(), false);
    super.refresh();
  }

  private folderPaths(): string[] {
    return Object.values(this.ks.current?.folders ?? {}).map((f) => f.path);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.statusSub?.dispose();
    this.disposeWatchers();
    this.emitter.dispose();
  }

  private disposeWatchers(): void {
    for (const { watcher } of this.watchers.values()) watcher.dispose();
    this.watchers.clear();
  }

  /** The Explorer's file tooltip: the path, and the Git status when there is one (`… • Modified`). */
  async resolveTreeItem(item: vscode.TreeItem, element: Node): Promise<vscode.TreeItem> {
    const fsPath = (element as Partial<EntryNode>).fsPath;
    if (fsPath && !item.tooltip) {
      const status = (await this.decorations?.decorationOf(fsPath))?.tooltip;
      item.tooltip = status ? `${fsPath} • ${status}` : fsPath;
    }
    return item;
  }

  protected async roots(): Promise<Node[]> {
    const ks = this.ks.current;
    this.decorations?.setFolders(this.folderPaths());
    if (!ks) return [];
    const out: Node[] = [];
    for (const [alias, folder] of Object.entries(ks.folders)) {
      const setup = await this.ks.readSetup(alias);
      const state = setupState(setup);
      const claude = await discoverClaudeConfig(folder.path);
      const repo = await this.decorations?.repoOf(folder.path);
      const n: Node = new vscode.TreeItem(alias, vscode.TreeItemCollapsibleState.Collapsed);
      const stateText = state === 'ready' ? '✓ ready' : state === 'no-report' ? '⚠ no test report' : '✗ not set up';
      n.description = `${stateText}${claude.hasConfig ? ' · .claude' : ''} · ${folder.path}`;
      const gitText = repo
        ? `Changed and ignored files are marked from Git, as in the Explorer (repository: ${repo.root}).`
        : 'Not in a Git repository, so changed files are not marked. Entries its .gitignore lists are dimmed.';
      n.tooltip = new vscode.MarkdownString(
        `**${alias}** — ${folder.path}\n\nSetup: ${stateText}${claude.hasConfig ? `\n\nThis folder has its own Claude configuration (${[claude.claudeMd && 'CLAUDE.md', claude.settings && '.claude settings'].filter(Boolean).join(', ') || '.claude/'}). It applies to runs in this folder.` : ''}\n\n${gitText}`,
      );
      n.iconPath = new vscode.ThemeIcon(state === 'ready' ? 'folder-active' : state === 'no-report' ? 'warning' : 'folder');
      // Like a workspace folder in the Explorer, the folder takes the color of the changes inside it.
      n.resourceUri = decorationUri(folder.path);
      n.contextValue = 'folder';
      n.id = `folder:${alias}`;
      Object.assign(n, { alias, fsPath: folder.path });
      // Clicking the folder expands it to show its files; Set Up is the gear and the first child until it is ready.
      n.children = async () => {
        const kids: Node[] = [];
        if (state !== 'ready') {
          const s = leaf(state === 'no-report' ? 'Add a test report…' : 'Set up commands…', 'needed for proof', 'gear');
          s.id = `setup:${alias}`;
          s.command = { command: 'kodeS.setUpFolder', title: 'Set Up Folder', arguments: [alias] };
          kids.push(s);
        }
        const config = [
          ...claude.skills.map((s) => leaf(s, 'skill', 'sparkle')),
          ...claude.commands.map((c) => leaf(c, 'command', 'terminal')),
          ...claude.subagents.map((a) => leaf(a, 'subagent', 'person')),
        ];
        if (config.length) {
          const g: Node = new vscode.TreeItem('Claude configuration', vscode.TreeItemCollapsibleState.Collapsed);
          g.id = `claude:${alias}`;
          g.iconPath = new vscode.ThemeIcon('sparkle');
          g.description = [
            claude.skills.length && plural(claude.skills.length, 'skill'),
            claude.commands.length && plural(claude.commands.length, 'command'),
            claude.subagents.length && plural(claude.subagents.length, 'subagent'),
          ]
            .filter(Boolean)
            .join(', ');
          g.children = () => config;
          kids.push(g);
        }
        const files = await this.entries(alias, folder.path, '');
        return files.length || kids.length ? [...kids, ...files] : [leaf('Empty folder', undefined, 'info')];
      };
      this.addDir(folder.path, alias, n);
      out.push(n);
    }
    return out;
  }

  private async entries(alias: string, root: string, rel: string): Promise<Node[]> {
    let list: DirEntry[];
    try {
      list = await listDirectory(root, rel, excludeMatcher(vscode.workspace.getConfiguration('files', vscode.Uri.file(root)).get('exclude')));
    } catch (err) {
      return [leaf(`Can't read this folder: ${(err as Error).message}`, undefined, 'warning')];
    }
    this.watch(rel ? path.join(root, ...rel.split('/')) : root, alias, root);
    return Promise.all(list.map(async (e) => {
      const fsPath = path.join(root, ...e.rel.split('/'));
      const n = new vscode.TreeItem(e.name, e.isDir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None) as EntryNode;
      // The icon comes from the file icon theme and the color and letter from GitDecorations.
      n.resourceUri = decorationUri(fsPath);
      n.iconPath = e.isDir ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
      n.id = `file:${alias}:${e.rel}`;
      // A file with a Git change offers Open Changes (its directory is refreshed when that changes).
      n.contextValue = e.isDir ? 'dir' : (await this.decorations?.changeOf(fsPath)) ? 'file-changed' : 'file';
      n.alias = alias;
      n.rel = e.rel;
      n.fsPath = fsPath;
      if (e.isDir) {
        n.children = () => this.entries(alias, root, e.rel);
        this.addDir(fsPath, alias, n);
      } else n.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(fsPath)] };
      return n;
    }));
  }

  private addDir(dir: string, alias: string, n: Node): void {
    const k = pathKey(dir);
    let byAlias = this.dirs.get(k);
    if (!byAlias) this.dirs.set(k, (byAlias = new Map()));
    byAlias.set(alias, n);
  }

  private watch(dir: string, alias: string, root: string): void {
    const k = pathKey(dir);
    const existing = this.watchers.get(k);
    if (existing) {
      existing.folders.set(alias, root);
      return;
    }
    // `*` keeps the watcher to this one directory.
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), '*'));
    const entry = { watcher, folders: new Map([[alias, root]]) };
    watcher.onDidCreate((u) => this.entryChanged(entry.folders, u.fsPath));
    watcher.onDidDelete((u) => this.entryChanged(entry.folders, u.fsPath));
    watcher.onDidChange((u) => this.decorations?.changed(u.fsPath));
    this.watchers.set(k, entry);
  }

  private entryChanged(folders: Map<string, string>, fsPath: string): void {
    this.decorations?.changed(fsPath);
    // The folder's own Claude configuration is shown on the folder node, so that needs a full refresh.
    const claudeConfig = [...folders.values()].some((root) => {
      const rel = path.relative(root, fsPath).split(path.sep);
      return rel[0].toLowerCase() === '.claude' || (rel.length === 1 && rel[0].toLowerCase() === 'claude.md');
    });
    this.queued.add(claudeConfig ? '*' : pathKey(path.dirname(fsPath)));
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 200);
  }

  private flush(): void {
    this.timer = undefined;
    const keys = [...this.queued];
    this.queued.clear();
    if (keys.includes('*')) return this.refresh();
    for (const k of keys) for (const n of this.dirs.get(k)?.values() ?? []) this.emitter.fire(n);
  }
}

// ---------------------------------------------------------------- Agents

export class AgentsTree extends Tree {
  constructor(
    private readonly ks: KodespaceService,
    private readonly specs: () => Promise<Spec[]>,
  ) {
    super();
  }

  protected async roots(): Promise<Node[]> {
    const ks = this.ks.current;
    if (!ks) return [];
    const specs = await this.specs();
    const agents: Node[] = Object.entries(ks.agents).map(([name, a]) => {
      const tools = agentToolsText(a);
      const n = leaf(name, `${a.model} · ${a.effort} · ${agentRole(ks, name, specs)}${tools ? ` · ${tools}` : ''}`, 'hubot', [a.description, tools ? `Tools: ${tools}` : ''].filter(Boolean).join('\n\n'));
      n.contextValue = 'agent';
      n.id = `agent:${name}`;
      (n as Node & { agent: string }).agent = name;
      n.command = { command: 'kodeS.editAgent', title: 'Edit Agent', arguments: [name] };
      return n;
    });
    const servers = Object.entries(ks.mcp_servers ?? {});
    if (!servers.length) return agents;
    const group: Node = new vscode.TreeItem('MCP servers', vscode.TreeItemCollapsibleState.Expanded);
    group.id = 'mcp-servers';
    group.iconPath = new vscode.ThemeIcon('plug');
    group.contextValue = 'mcpServers';
    group.description = String(servers.length);
    group.children = () =>
      servers.map(([name, cfg]) => {
        const users = mcpServerUsers(ks, name);
        const where = cfg.url ?? [cfg.command, ...(cfg.args ?? [])].join(' ');
        const n = leaf(name, `${users.length ? `used by ${users.join(', ')}` : 'not given to an agent'} · ${where}`, 'plug', `${where}\n\nGive it to an agent in the agent's form; its tools then run without asking.`);
        n.id = `mcp:${name}`;
        n.contextValue = 'mcpServer';
        (n as Node & { mcpServer: string }).mcpServer = name;
        return n;
      });
    return [...agents, group];
  }
}

// ---------------------------------------------------------------- Workflows

/** Icon of a workflow by its kind. */
export function workflowIcon(kind: 'feature' | 'bug'): string {
  return kind === 'bug' ? 'bug' : 'lightbulb';
}

export class WorkflowsTree extends Tree {
  constructor(private readonly ks: KodespaceService) {
    super();
  }

  protected async roots(): Promise<Node[]> {
    const ks = this.ks.current;
    if (!ks) return [];
    return workflowNames(ks).map((name) => workflowNode(ks, name));
  }
}

function workflowNode(ks: Kodespace, name: string): Node {
  const wf = resolveWorkflow(ks, name);
  const n = leaf(wf.title, workflowSummary(wf), workflowIcon(wf.kind));
  const lines = [
    `**${wf.title}** (\`${name}\`, ${wf.builtIn ? 'built in' : `a ${wf.kind} workflow`})${wf.description ? `\n\n${wf.description}` : ''}`,
    '',
    `- Plans with **${wf.planner}**, gives tasks to **${wf.coder}**, diagnoses with **${wf.diagnoser}**`,
    `- ${wf.approval ? 'You approve the spec' : 'The spec is approved automatically'}`,
    ...(wf.testsFirst ? [`- ${wf.kind === 'bug' ? 'The bug is reproduced first: its tests must fail before the fix' : 'The tests come first: they must fail before the change'}`] : []),
    `- ${wf.proof ? `Proven by tests${wf.repairCycles !== undefined ? `, with ${wf.repairCycles} automatic repair cycle${wf.repairCycles === 1 ? '' : 's'}` : ''}` : 'Without proof'}`,
    `- ${wf.review ? 'You accept the finished work' : 'Accepted automatically when it is done'}`,
  ];
  n.tooltip = new vscode.MarkdownString(lines.join('\n'));
  n.id = `workflow:${name}`;
  n.contextValue = wf.builtIn ? 'workflow-builtin' : 'workflow';
  (n as Node & { workflow: string }).workflow = name;
  n.command = { command: 'kodeS.editWorkflow', title: 'Edit Workflow', arguments: [name] };
  return n;
}

// ---------------------------------------------------------------- Features

export const STATUS_ICON: Record<FeatureStatus, string> = {
  planning: 'loading~spin',
  'awaiting-approval': 'eye',
  approved: 'check',
  implementing: 'loading~spin',
  verifying: 'beaker',
  repairing: 'tools',
  passed: 'pass-filled',
  implemented: 'check-all',
  failed: 'error',
  blocked: 'debug-pause',
  cancelled: 'circle-slash',
  stale: 'history',
};

export const STATUS_TEXT: Record<FeatureStatus, string> = {
  planning: 'planning',
  'awaiting-approval': 'awaiting approval',
  approved: 'approved',
  implementing: 'implementing',
  verifying: 'verifying',
  repairing: 'repairing',
  passed: 'passed',
  implemented: 'implemented, not proven',
  failed: 'failed',
  blocked: 'blocked',
  cancelled: 'cancelled',
  stale: 'stale',
};

export function progressText(f: Feature, spec: Spec | undefined): string {
  const total = spec?.tasks.length ?? 0;
  const done = spec ? spec.tasks.filter((t) => f.runs.some((r) => r.kind === 'task' && r.taskId === t.id && r.status === 'completed')).length : 0;
  const base = STATUS_TEXT[f.status];
  if (awaitingReview(f)) return `${base}, awaiting your review`;
  // A rework runs after every task is done.
  if (f.status === 'implementing' && total && done >= total && f.reworks?.length) return `reworking (${f.reworks.length})`;
  return f.status === 'implementing' && total ? `${base} ${Math.min(done + 1, total)}/${total}` : base;
}

export class FeaturesTree extends Tree {
  constructor(
    private readonly co: Coordinator,
    private readonly ks: () => Kodespace | undefined = () => undefined,
  ) {
    super();
  }

  protected async roots(): Promise<Node[]> {
    const features = await this.co.listFeatures();
    // A finished feature needs the user until they accept it.
    const groups: [string, (f: Feature) => boolean][] = [
      ['Active', (f) => ['planning', 'approved', 'implementing', 'verifying', 'repairing'].includes(f.status)],
      ['Needs you', (f) => ['awaiting-approval', 'blocked', 'failed', 'stale'].includes(f.status) || awaitingReview(f)],
      ['Done', (f) => ['passed', 'implemented', 'cancelled'].includes(f.status) && !awaitingReview(f)],
    ];
    const out: Node[] = [];
    for (const [label, belongs] of groups) {
      const members = features.filter(belongs);
      if (!members.length) continue;
      const g: Node = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Expanded);
      g.id = `group:${label}`;
      g.description = String(members.length);
      g.children = () => Promise.all(members.map((f) => this.featureNode(f)));
      out.push(g);
    }
    return out;
  }

  private async featureNode(f: Feature): Promise<Node> {
    const { spec } = await this.co.readSpec(f.id);
    const n: Node = new vscode.TreeItem(spec?.title || f.description.split('\n')[0].slice(0, 60), vscode.TreeItemCollapsibleState.Collapsed);
    n.id = `feature:${f.id}:${f.status}`;
    const unproven = f.skipProof && f.status !== 'implemented' ? ' · without proof' : '';
    // Work that is not a plain feature says which workflow it follows (a bug fix, …).
    const wf = f.workflow ? featureWorkflow(this.ks(), f) : undefined;
    n.description = `${wf ? `${wf.title} · ` : ''}${progressText(f, spec)}${unproven} · $${f.costUsd.toFixed(2)}`;
    n.iconPath = new vscode.ThemeIcon(STATUS_ICON[f.status]);
    n.tooltip = new vscode.MarkdownString(`${wf ? `${wf.title}: ` : ''}**${STATUS_TEXT[f.status]}**${f.skipProof ? ' (without proof: Kode-S runs no build or tests)' : ''}${f.reason ? `\n\n${f.reason}` : ''}\n\n${f.description}`);
    // `-fixable` shows Fix only where it can run (an approved feature whose last proof failed).
    // `-review` shows Accept on a finished feature the user has not accepted; `-reworkable` shows Request Rework.
    n.contextValue = `feature-${f.status}${awaitingReview(f) ? '-review' : ''}${(await this.co.canRework(f.id)) ? '-reworkable' : ''}${(await this.co.canFix(f.id)) ? '-fixable' : ''}`;
    n.command = { command: 'kodeS.openFeature', title: 'Open Feature', arguments: [f.id] };
    (n as Node & { featureId: string }).featureId = f.id;
    n.children = () => {
      const kids: Node[] = [];
      for (const t of spec?.tasks ?? []) {
        const runs = f.runs.filter((r) => r.kind === 'task' && r.taskId === t.id);
        const last = runs[runs.length - 1];
        const state = last?.status === 'completed' ? 'done' : last?.status === 'running' ? 'running' : 'pending';
        kids.push(leaf(`${t.id}: ${t.title}`, `${state} · ${t.folder} · ${t.agent}${t.phase === 'test' ? ' · tests first' : ''}`, state === 'done' ? 'pass' : state === 'running' ? 'loading~spin' : 'circle-large-outline'));
      }
      for (const p of spec?.proofs ?? []) {
        const r = f.proof?.proofs.find((x) => x.criterion === p.criterion && x.folder === p.folder && x.command === p.command);
        const state = !r ? 'not run' : r.passed ? 'passed' : 'failed';
        kids.push(leaf(`${p.criterion} (${p.kind === 'ui' ? 'UI automation' : 'integration'})`, `${state} · ${p.folder}:${p.command}`, state === 'passed' ? 'pass' : state === 'failed' ? 'error' : 'circle-large-outline', p.tests.join('\n')));
      }
      return kids;
    };
    return n;
  }
}

// ---------------------------------------------------------------- Requests

export class RequestsTree extends Tree {
  constructor(private readonly co: Coordinator) {
    super();
  }

  protected async roots(): Promise<Node[]> {
    const all = this.co.allRequests();
    const pending = all.filter((r) => r.state === 'pending');
    const history = all.filter((r) => r.state !== 'pending').reverse().slice(0, 50);
    return [...pending.map((r) => this.node(r)), ...history.map((r) => this.node(r))];
  }

  private node(r: PendingRequest): Node {
    const text = r.request.kind === 'question' ? describeRequest(r.request) : summarizeInput(r.request.input, r.roots);
    const what = r.request.kind === 'question' ? 'Question' : r.request.toolName;
    const scope = r.ownerKind === 'chat' ? 'chat' : 'task';
    const state = r.state === 'pending' ? 'waiting for you' : r.state === 'cancelled' ? 'cancelled' : r.decision ? describeDecision(r.decision, scope) : r.state;
    const n = leaf(`${what}: ${text.slice(0, 80)}`, `${r.ownerKind === 'chat' ? 'chat · ' : ''}${r.folderAlias} · ${state}`, r.state === 'pending' ? 'bell-dot' : 'history', text);
    n.id = `request:${r.request.id}:${r.state}`;
    if (r.state === 'pending') n.command = { command: 'kodeS.reviewRequest', title: 'Review', arguments: [r.request.id] };
    return n;
  }
}

// ---------------------------------------------------------------- Chats

/** "5 min ago", "3 h ago", "2 days ago", or the date. */
export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} day${Math.floor(s / 86400) === 1 ? '' : 's'} ago`;
  return new Date(iso).toLocaleDateString();
}

/** The kodespace's saved chats, newest first. */
export class ChatsTree extends Tree {
  constructor(private readonly chats: ChatService) {
    super();
  }

  protected async roots(): Promise<Node[]> {
    return (await this.chats.list()).map((c) => {
      const running = this.chats.isRunning(c.id);
      const access = c.access.edits ? ' · can edit' : c.access.commands ? ' · can run commands' : '';
      const n = leaf(c.title, `${running ? 'answering · ' : ''}$${c.costUsd.toFixed(2)} · ${ago(c.updatedAt)}${access}`, running ? 'loading~spin' : 'comment-discussion');
      n.tooltip = new vscode.MarkdownString(`**${c.title}**\n\nAgent ${c.agent}${c.focus ? ` · working folder ${c.focus}` : ''} · may ${describeAccess(c.access)}\n\n$${c.costUsd.toFixed(2)} of $${c.budgetUsd.toFixed(2)}`);
      n.id = `chat:${c.id}:${running ? 'running' : 'idle'}`;
      n.contextValue = running ? 'chat-running' : 'chat';
      n.command = { command: 'kodeS.openChat', title: 'Open Chat', arguments: [c.id] };
      (n as Node & { chatId: string }).chatId = c.id;
      return n;
    });
  }
}

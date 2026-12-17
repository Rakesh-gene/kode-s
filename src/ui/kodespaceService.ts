import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import YAML from 'yaml';
import type { AgentAdapter } from '../core/agent';
import {
  addFolder,
  agentDeleteBlocker,
  createKodespace,
  deleteAgent,
  deleteMcpServer,
  duplicateAgentName,
  parseMcpServer,
  removeFolder,
  suggestAlias,
  upsertAgent,
  upsertMcpServer,
  validateAgentName,
  validateAlias,
  validateMcpServerName,
  withRoleAgents,
} from '../core/kodespace';
import { deleteWorkflow, resetWorkflow, upsertWorkflow } from '../core/workflows';
import type { KodespaceRegistry, SavedKodespace } from '../core/kodespaceRegistry';
import type { Store } from '../core/store';
import { withTimeout, writeFileAtomic } from '../core/util';
import type { AgentProfile, Effort, FolderSetup, Kodespace, McpServerConfig, Spec, Workflow } from '../core/types';
import { EFFORTS } from '../core/types';
import type { Ui } from './ui';

export interface ModelChoice {
  id: string;
  name: string;
  /** False when the runtime says the model has no reasoning effort setting. */
  supportsEffort?: boolean;
}

/** How long a failed model lookup is remembered before the runtime is asked again. */
const MODEL_RETRY_MS = 600_000;

export interface KodespaceServiceDeps {
  store: Store;
  registry: KodespaceRegistry;
  ui: Ui;
  /** Per VS Code workspace: remembers which kodespace this window has open. */
  state: vscode.Memento;
  adapter: () => AgentAdapter;
  specs: () => Promise<Spec[]>;
  /** Throws when the open kodespace must not change now (a feature is running). */
  beforeSwitch: () => void;
  /** Runs after the store points at another kodespace (or at none). */
  afterSwitch: () => Promise<void>;
  /** Storage folders used before kodespaces were saved by name; the first holding a kodespace is migrated once. */
  legacyDirs?: string[];
  /** How many unfinished features follow a workflow (it can't be deleted while any does). */
  workflowInUse?: (name: string) => Promise<number>;
}

const STATE_KEY = 'kodeS.kodespaceId';

/** Compares paths the way the file system does (case-insensitively on Windows and macOS). */
function pathKey(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'linux' ? r : r.toLowerCase();
}

/**
 * The open kodespace, its folders, agents and setups. Kodespaces are saved by name in global
 * extension storage (KodespaceRegistry), never in the user's folders. Each window opens one.
 */
export class KodespaceService {
  private ks: Kodespace | undefined;
  private id: string | undefined;
  private models: ModelChoice[] | undefined;
  /** When the last lookup ended (a failure is remembered for MODEL_RETRY_MS), and the one under way. */
  private modelsTriedAt = 0;
  private modelsLoading: Promise<ModelChoice[] | undefined> | undefined;
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly store: Store;
  private readonly registry: KodespaceRegistry;
  private readonly ui: Ui;
  private readonly adapter: () => AgentAdapter;
  private readonly specs: () => Promise<Spec[]>;

  constructor(private readonly d: KodespaceServiceDeps) {
    this.store = d.store;
    this.registry = d.registry;
    this.ui = d.ui;
    this.adapter = d.adapter;
    this.specs = d.specs;
  }

  get current(): Kodespace | undefined {
    return this.ks;
  }

  /** The open kodespace's ID (its folder name in storage). */
  get currentId(): string | undefined {
    return this.id;
  }

  /** Where the open kodespace is saved, or where all kodespaces are saved when none is open. */
  get storageDir(): string {
    return this.id ? this.registry.dir(this.id) : this.registry.root;
  }

  /** Opens the kodespace this window had open last time (moving an old per-workspace one first). */
  async load(): Promise<void> {
    let id = this.d.state.get<string>(STATE_KEY);
    // Every old one is kept (each becomes a saved kodespace); the window opens the first.
    for (const dir of this.d.legacyDirs ?? []) {
      const adopted = await this.registry.adopt(dir).catch(() => undefined);
      if (adopted && !id) {
        id = adopted;
        await this.d.state.update(STATE_KEY, id);
      }
    }
    if (id && (await this.registry.exists(id))) {
      if (this.registry.heldBy(id) === undefined) return this.switchTo(id);
      const held = id;
      void this.ui.warn('The kodespace this window had open is open in another VS Code window.', 'Open Anyway').then((c) => c && this.openId(held, true).catch((err: Error) => this.ui.error(err.message)));
    }
    // Keep the remembered ID, so the window opens it next time once the other window lets go.
    await this.switchTo(undefined, false);
  }

  /** Points the store at a kodespace (or at none) and tells the rest of the extension. */
  private async switchTo(id: string | undefined, remember = true): Promise<void> {
    if (this.id && this.id !== id) this.d.beforeSwitch();
    if (this.id && this.id !== id) this.registry.unlock(this.id);
    this.id = id;
    // With none open, the store points at an empty folder; nothing is written there because
    // every command that writes needs an open kodespace.
    this.store.use(id ? this.registry.dir(id) : path.join(this.registry.root, '.none'));
    if (id) {
      this.registry.lock(id);
      await this.registry.markOpened(id);
    }
    if (remember) await this.d.state.update(STATE_KEY, id);
    let ks = id ? await this.store.readKodespace() : undefined;
    // A kodespace made before bug fixes gets the investigator the bug workflow plans with.
    if (ks) {
      const full = withRoleAgents(ks, this.defaults());
      if (full !== ks) await this.store.writeKodespace(full);
      ks = full;
    }
    this.ks = ks;
    await vscode.commands.executeCommand('setContext', 'kodeS.hasKodespace', !!this.ks);
    await this.d.afterSwitch();
    this.changed.fire();
  }

  /** Releases this window's hold on the open kodespace (VS Code is closing). */
  release(): void {
    if (this.id) this.registry.unlock(this.id);
  }

  async save(ks: Kodespace): Promise<void> {
    await this.store.writeKodespace(ks);
    this.ks = ks;
    await vscode.commands.executeCommand('setContext', 'kodeS.hasKodespace', true);
    this.changed.fire();
  }

  defaults(): { model: string; effort: Effort } {
    const c = vscode.workspace.getConfiguration('kodeS');
    return { model: c.get<string>('defaultModel', 'claude-opus-5-5'), effort: c.get<Effort>('defaultEffort', 'high') };
  }

  async readSetup(alias: string): Promise<FolderSetup | undefined> {
    return this.store.readSetup(alias);
  }

  async writeSetup(alias: string, setup: FolderSetup): Promise<void> {
    await this.store.writeSetup(alias, setup);
    this.changed.fire();
  }

  // ---- kodespace and folders

  /** Creates a new kodespace and opens it here. The one open before stays saved in Open Kodespace. */
  async create(preset?: { name: string; folders: string[] }): Promise<boolean> {
    if (this.id) this.d.beforeSwitch();
    let name = preset?.name;
    let folders = preset?.folders;
    if (!name) {
      name = await this.ui.inputBox({ title: 'Create kodespace', prompt: 'A name for this set of folders', value: vscode.workspace.name ?? 'kodespace' });
      if (!name) return false;
    }
    if (!folders) {
      const open = vscode.workspace.workspaceFolders ?? [];
      if (open.length) {
        const picked = await this.ui.pickMany(
          open.map((f) => ({ label: f.name, description: f.uri.fsPath, picked: true, path: f.uri.fsPath })),
          { title: 'Folders in this kodespace', placeHolder: 'Choose the open folders a feature may touch. You can add other folders later.' },
        );
        if (!picked) return false;
        folders = picked.map((p) => p.path);
      } else folders = [];
    }
    await this.saveAsNew(createKodespace(name, folders, this.defaults()));
    return true;
  }

  private async saveAsNew(ks: Kodespace): Promise<string> {
    const id = this.registry.newId(ks.name);
    await writeFileAtomic(path.join(this.registry.dir(id), 'kodespace.yaml'), YAML.stringify(ks));
    await this.switchTo(id);
    return id;
  }

  /** The saved kodespaces, most recently opened first. */
  list(): Promise<SavedKodespace[]> {
    return this.registry.list();
  }

  /**
   * Opens a saved kodespace by ID, imports a kodespace YAML file by path, or, with no argument,
   * lets the user choose from the saved kodespaces.
   */
  async open(target?: string): Promise<boolean> {
    if (!target) return this.choose();
    if (await this.registry.exists(target)) return this.openId(target);
    if (/\.ya?ml$/i.test(target)) return this.importFile(target);
    throw new Error(`No saved kodespace "${target}".`);
  }

  private async openId(id: string, confirmed = false): Promise<boolean> {
    if (id === this.id) return true;
    this.d.beforeSwitch();
    if (!confirmed && this.registry.heldBy(id) !== undefined) {
      const name = (await this.list()).find((k) => k.id === id)?.name ?? id;
      const ok = await this.ui.modal(`"${name}" is open in another VS Code window.`, 'Opening it here too can interrupt a feature that window is running. Close it there first.', 'Open Anyway');
      if (ok !== 'Open Anyway') return false;
    }
    await this.switchTo(id);
    return true;
  }

  /** Imports a kodespace definition from a YAML file (for example a teammate's kodespace.yaml) as a new kodespace. */
  async importFile(file?: string): Promise<boolean> {
    let target = file;
    if (!target) {
      const picked = await this.ui.openFile('Import kodespace', { Kodespace: ['yaml', 'yml'] });
      if (!picked?.length) return false;
      target = picked[0].fsPath;
    }
    const data = YAML.parse(await fs.readFile(target, 'utf8')) as Kodespace;
    if (!data || typeof data !== 'object' || !data.folders) throw new Error('This file is not a kodespace definition.');
    if (this.id) this.d.beforeSwitch();
    await this.saveAsNew({
      name: data.name ?? path.basename(target, path.extname(target)),
      folders: data.folders,
      agents: data.agents ?? createKodespace('x', [], this.defaults()).agents,
      ...(data.workflows ? { workflows: data.workflows } : {}),
      ...(data.mcp_servers ? { mcp_servers: data.mcp_servers } : {}),
    });
    return true;
  }

  /** The Open Kodespace list: saved kodespaces (with a delete button), then Create and Import. */
  private async choose(): Promise<boolean> {
    type Item = vscode.QuickPickItem & { id?: string; action?: 'create' | 'import' | 'reveal' };
    const del: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Delete kodespace…' };
    const items = async (): Promise<Item[]> => {
      const saved = await this.list();
      const out: Item[] = saved.map((k) => ({
        id: k.id,
        label: k.name,
        description: [
          `${k.folders.length} folder${k.folders.length === 1 ? '' : 's'}`,
          k.id === this.id ? 'open in this window' : this.registry.heldBy(k.id) !== undefined ? 'open in another window' : undefined,
        ]
          .filter(Boolean)
          .join(' · '),
        detail: k.folders.length ? k.folders.join('  ·  ') : 'No folders yet',
        buttons: [del],
      }));
      if (out.length) out.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
      out.push({ label: '$(add) Create Kodespace…', action: 'create', alwaysShow: true });
      out.push({ label: '$(file) Import from File…', description: 'a kodespace.yaml', action: 'import', alwaysShow: true });
      out.push({ label: '$(folder-opened) Show Where Kodespaces Are Saved', action: 'reveal', alwaysShow: true });
      return out;
    };
    const qp = vscode.window.createQuickPick<Item>();
    qp.title = 'Open Kodespace';
    qp.placeholder = 'Choose a kodespace to open in this window';
    qp.ignoreFocusOut = true;
    qp.matchOnDetail = true;
    qp.items = await items();
    const picked = await new Promise<Item | undefined>((resolve) => {
      qp.onDidAccept(() => resolve(qp.selectedItems[0]));
      qp.onDidHide(() => resolve(undefined));
      qp.onDidTriggerItemButton(async (e) => {
        if (!e.item.id) return;
        qp.hide();
        await this.deleteKodespace(e.item.id).catch((err: Error) => this.ui.error(err.message));
        resolve(undefined);
      });
      qp.show();
    });
    qp.dispose();
    if (!picked) return false;
    if (picked.action === 'create') return this.create();
    if (picked.action === 'import') return this.importFile();
    if (picked.action === 'reveal') return !!(await this.reveal());
    return picked.id ? this.openId(picked.id) : false;
  }

  /** Closes the open kodespace in this window. It stays saved. */
  async close(): Promise<boolean> {
    if (!this.id) return false;
    this.d.beforeSwitch();
    await this.switchTo(undefined);
    return true;
  }

  /** Deletes a saved kodespace: its definition, folder setups and features. Files in its folders are not touched. */
  async deleteKodespace(id?: string, confirm = true): Promise<boolean> {
    const saved = await this.list();
    const target = id ?? (await this.ui.pick(saved.map((k) => ({ label: k.name, description: k.folders.join(', '), id: k.id })), { placeHolder: 'Kodespace to delete' }))?.id;
    if (!target) return false;
    const name = saved.find((k) => k.id === target)?.name ?? target;
    if (this.registry.heldBy(target) !== undefined) throw new Error(`"${name}" is open in another VS Code window. Close it there first.`);
    if (target === this.id) this.d.beforeSwitch();
    if (confirm) {
      const ok = await this.ui.modal(`Delete the kodespace "${name}"?`, 'Its features, specs, folder setups and history are deleted. Files in its folders are not touched.', 'Delete');
      if (ok !== 'Delete') return false;
    }
    if (target === this.id) await this.switchTo(undefined);
    await this.registry.remove(target);
    return true;
  }

  /**
   * Shows where kodespaces are saved in the OS file manager: the open kodespace's file selected in
   * its folder, or, with none open, the folder holding every kodespace.
   */
  async reveal(): Promise<string> {
    const target = this.id ? this.store.kodespaceFile : this.registry.root;
    await fs.mkdir(this.registry.root, { recursive: true });
    if (!this.id) {
      // revealFileInOS selects the item in its parent, so open a child to land inside the folder.
      const first = (await this.list())[0];
      if (first) {
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(first.dir));
        return this.registry.root;
      }
    }
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(target));
    return target;
  }

  /**
   * Adds folders by path, or asks: the window's open workspace folders that are not in the
   * kodespace yet are offered first, with Browse… for any other local folder.
   */
  async addFolders(paths?: string[]): Promise<string[]> {
    const ks = this.require();
    let targets = paths;
    if (!targets) {
      const inKodespace = new Set(Object.values(ks.folders).map((f) => pathKey(f.path)));
      const open = (vscode.workspace.workspaceFolders ?? []).filter((f) => !inKodespace.has(pathKey(f.uri.fsPath)));
      let browse = open.length === 0;
      targets = [];
      if (open.length) {
        const picked = await this.ui.pickMany<vscode.QuickPickItem & { path?: string }>(
          [
            ...open.map((f) => ({ label: `$(root-folder) ${f.name}`, description: f.uri.fsPath, path: f.uri.fsPath })),
            { label: '$(folder-opened) Browse for another folder…', alwaysShow: true },
          ],
          { title: 'Add folders to the kodespace', placeHolder: 'Check folders open in this window, or Browse for any local folder' },
        );
        if (!picked?.length) return [];
        targets = picked.flatMap((p) => (p.path ? [p.path] : []));
        browse = picked.some((p) => !p.path);
      }
      if (browse) {
        const chosen = await this.ui.openFolders('Add folders to the kodespace');
        targets.push(...(chosen ?? []).map((u) => u.fsPath));
      }
      if (!targets.length) return [];
    }
    let next = ks;
    const aliases: string[] = [];
    for (const p of targets) {
      const suggested = suggestAlias(next, p);
      const alias = paths
        ? suggested
        : await this.ui.inputBox({ title: `Alias for ${p}`, prompt: 'A short name specs use for this folder', value: suggested, validateInput: (v) => validateAlias(v) ?? (next.folders[v] ? 'This alias is already used.' : undefined) });
      if (!alias) continue;
      const r = addFolder(next, p, alias);
      next = r.kodespace;
      aliases.push(r.alias);
    }
    await this.save(next);
    return aliases;
  }

  async addWorkspaceFolders(): Promise<string[]> {
    return this.addFolders((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath));
  }

  /** Removes the folder from the kodespace only. Nothing on disk is deleted. */
  async removeFolder(alias: string, confirm = true): Promise<boolean> {
    const ks = this.require();
    if (confirm) {
      const ok = await this.ui.warn(`Remove "${alias}" from the kodespace? No files are deleted.`, 'Remove');
      if (ok !== 'Remove') return false;
    }
    await this.save(removeFolder(ks, alias));
    await this.store.deleteSetup(alias);
    return true;
  }

  // ---- agents

  /**
   * The models the runtime reports. A list is cached until refreshed on demand; a failure is
   * remembered for ten minutes, so pages that ask often don't start the runtime each time.
   * Callers at the same time share one lookup, which gives up after 30 seconds.
   */
  /** Forgets the model list, after the credentials changed (a gateway lists its own models). */
  forgetModels(): void {
    this.models = undefined;
    this.modelsTriedAt = 0;
  }

  async modelChoices(refresh = false): Promise<ModelChoice[] | undefined> {
    if (!refresh && this.models) return this.models;
    if (!refresh && this.modelsTriedAt && Date.now() - this.modelsTriedAt < MODEL_RETRY_MS) return undefined;
    if (this.modelsLoading) return this.modelsLoading;
    const a = this.adapter();
    if (!a.listModels) return undefined;
    const loading = (async () => {
      try {
        this.models = (await withTimeout(a.listModels!(), 30_000, 'Listing the models')).map((m) => ({ id: m.id, name: m.name, ...(m.supportsEffort === false ? { supportsEffort: false } : {}) }));
      } catch {
        this.models = undefined;
      }
      this.modelsTriedAt = Date.now();
      return this.models;
    })().finally(() => {
      if (this.modelsLoading === loading) this.modelsLoading = undefined;
    });
    this.modelsLoading = loading;
    return loading;
  }

  /** The models already known, without asking the runtime (undefined when none are known yet). */
  cachedModelChoices(): ModelChoice[] | undefined {
    return this.models;
  }

  async editAgent(name?: string, preset?: { name: string; profile: AgentProfile }): Promise<boolean> {
    let ks = this.require();
    if (preset) {
      await this.save(upsertAgent(ks, preset.name, preset.profile, name));
      return true;
    }
    const existing = name ? ks.agents[name] : undefined;
    const newName = await this.ui.inputBox({
      title: existing ? `Edit agent ${name}` : 'Add agent',
      prompt: 'Agent name',
      value: name ?? '',
      validateInput: (v) => validateAgentName(v) ?? (v !== name && ks.agents[v] ? 'An agent with this name exists.' : undefined),
    });
    if (!newName) return false;
    const description = await this.ui.inputBox({ title: 'Description', prompt: 'One line telling the planner what this agent is for (optional)', value: existing?.description ?? '' });
    if (description === undefined) return false;

    const models = await this.modelChoices();
    let model: string | undefined;
    if (models?.length) {
      const pick = await this.ui.pick(
        models.map((m) => ({ label: m.id, description: m.name, picked: m.id === (existing?.model ?? this.defaults().model) })),
        { title: 'Model', placeHolder: `Current: ${existing?.model ?? this.defaults().model}` },
      );
      model = pick?.label;
    } else {
      model = await this.ui.inputBox({ title: 'Model', prompt: 'The runtime did not report its models (check credentials). Enter a model ID.', value: existing?.model ?? this.defaults().model });
    }
    if (!model) return false;

    const effort = await this.ui.pick(
      EFFORTS.map((e) => ({ label: e, picked: e === (existing?.effort ?? this.defaults().effort) })),
      { title: 'Effort', placeHolder: `Current: ${existing?.effort ?? this.defaults().effort}` },
    );
    if (!effort) return false;
    const instructions = await this.ui.inputBox({ title: 'Instructions', prompt: 'Text appended to this agent’s system prompt (optional)', value: existing?.instructions ?? '' });
    if (instructions === undefined) return false;
    const budget = await this.ui.inputBox({ title: 'Budget per run (USD)', prompt: 'Optional cost limit per run. Leave empty for the feature budget.', value: existing?.budget_usd?.toString() ?? '', validateInput: (v) => (v === '' || Number(v) > 0 ? undefined : 'Enter a positive number or leave empty.') });
    if (budget === undefined) return false;
    const timeout = await this.ui.inputBox({ title: 'Active-time limit per run (minutes)', prompt: 'Optional. Leave empty for the default setting.', value: existing?.timeout_minutes?.toString() ?? '', validateInput: (v) => (v === '' || Number(v) >= 1 ? undefined : 'Enter at least 1 or leave empty.') });
    if (timeout === undefined) return false;

    ks = this.require();
    await this.save(
      upsertAgent(
        ks,
        newName,
        {
          model,
          effort: effort.label as Effort,
          description,
          instructions,
          budget_usd: budget === '' ? undefined : Number(budget),
          timeout_minutes: timeout === '' ? undefined : Number(timeout),
          tools: existing?.tools,
          mcp: existing?.mcp,
        },
        name,
      ),
    );
    return true;
  }

  async duplicateAgent(name: string): Promise<string> {
    const ks = this.require();
    const copy = duplicateAgentName(ks, name);
    await this.save(upsertAgent(ks, copy, { ...ks.agents[name] }));
    return copy;
  }

  async deleteAgent(name: string, confirm = true): Promise<boolean> {
    const ks = this.require();
    const specs = await this.specs();
    const blocker = agentDeleteBlocker(ks, name, specs);
    if (blocker) {
      await this.ui.error(`Can't delete: ${blocker}`);
      return false;
    }
    if (confirm && (await this.ui.warn(`Delete the agent "${name}"?`, 'Delete')) !== 'Delete') return false;
    await this.save(deleteAgent(ks, name, specs));
    return true;
  }

  // ---- workflows

  /** Adds or changes a workflow (`name` is its name before the change, if any). */
  async editWorkflow(name: string | undefined, preset: { name: string; workflow: Workflow }): Promise<boolean> {
    await this.save(upsertWorkflow(this.require(), preset.name, preset.workflow, name));
    return true;
  }

  /** Puts a built-in workflow back to its defaults. */
  async resetWorkflow(name: string): Promise<void> {
    await this.save(resetWorkflow(this.require(), name));
  }

  async deleteWorkflow(name: string, confirm = true): Promise<boolean> {
    const ks = this.require();
    const inUse = (await this.d.workflowInUse?.(name)) ?? 0;
    let next: Kodespace;
    try {
      next = deleteWorkflow(ks, name, inUse);
    } catch (err) {
      await this.ui.error(`Can't delete: ${(err as Error).message}`);
      return false;
    }
    if (confirm && (await this.ui.warn(`Delete the workflow "${name}"?`, 'Delete')) !== 'Delete') return false;
    await this.save(next);
    return true;
  }

  // ---- MCP servers

  /**
   * Adds an MCP server agents can be given: one found in a folder's .mcp.json, or one the user
   * pastes as JSON. A preset saves directly (tests and scripts).
   */
  async addMcpServer(preset?: { name: string; server: McpServerConfig }): Promise<string | undefined> {
    const ks = this.require();
    if (preset) {
      await this.save(upsertMcpServer(ks, preset.name, preset.server));
      return preset.name;
    }
    type Item = vscode.QuickPickItem & { name?: string; server?: McpServerConfig };
    const found: Item[] = [];
    for (const [alias, f] of Object.entries(ks.folders)) {
      let json: { mcpServers?: Record<string, unknown> } | undefined;
      try {
        json = JSON.parse(await fs.readFile(path.join(f.path, '.mcp.json'), 'utf8')) as { mcpServers?: Record<string, unknown> };
      } catch {
        continue;
      }
      for (const [name, cfg] of Object.entries(json?.mcpServers ?? {})) {
        try {
          found.push({ label: name, description: `${alias}/.mcp.json`, name, server: parseMcpServer(cfg) });
        } catch {
          // Not a server Kode-S can run; it is not offered.
        }
      }
    }
    const paste: Item = { label: '$(json) Paste a server as JSON…' };
    const pick = found.length ? await this.ui.pick([...found, paste], { placeHolder: 'MCP server to add (from the folders’ .mcp.json, or your own)' }) : paste;
    if (!pick) return undefined;
    let server = pick.server;
    if (!server) {
      const text = await this.ui.inputBox({
        title: 'Add MCP server',
        prompt: 'The server as JSON, as in .mcp.json: {"command": "npx", "args": ["-y", "…"]}, or {"type": "http", "url": "https://…"}. Write secrets as ${env:NAME}.',
        validateInput: (v) => {
          try {
            parseMcpServer(JSON.parse(v));
            return undefined;
          } catch (err) {
            return (err as Error).message;
          }
        },
      });
      if (!text) return undefined;
      server = parseMcpServer(JSON.parse(text));
    }
    const name = await this.ui.inputBox({
      title: 'MCP server name',
      prompt: 'The name agents know it by (its tools are named mcp__<name>__<tool>).',
      value: pick.name ?? '',
      validateInput: (v) => validateMcpServerName(v) ?? (this.require().mcp_servers?.[v] ? 'An MCP server with this name exists.' : undefined),
    });
    if (!name) return undefined;
    await this.save(upsertMcpServer(this.require(), name, server));
    return name;
  }

  async removeMcpServer(name: string, confirm = true): Promise<boolean> {
    const ks = this.require();
    let next: Kodespace;
    try {
      next = deleteMcpServer(ks, name);
    } catch (err) {
      await this.ui.error(`Can't remove: ${(err as Error).message}`);
      return false;
    }
    if (confirm && (await this.ui.warn(`Remove the MCP server "${name}" from the kodespace?`, 'Remove')) !== 'Remove') return false;
    await this.save(next);
    return true;
  }

  require(): Kodespace {
    if (!this.ks) throw new Error('No kodespace is open. Run "Kode-S: Open Kodespace" or "Kode-S: Create Kodespace".');
    return this.ks;
  }
}

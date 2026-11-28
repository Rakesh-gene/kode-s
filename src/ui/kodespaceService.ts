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
  duplicateAgentName,
  removeFolder,
  suggestAlias,
  upsertAgent,
  validateAgentName,
  validateAlias,
} from '../core/kodespace';
import type { Store } from '../core/store';
import type { AgentProfile, Effort, FolderSetup, Kodespace, Spec } from '../core/types';
import { EFFORTS } from '../core/types';
import type { Ui } from './ui';

export interface ModelChoice {
  id: string;
  name: string;
}

/** The open kodespace, its folders, agents and setups. Writes go to extension storage only. */
export class KodespaceService {
  private ks: Kodespace | undefined;
  private models: ModelChoice[] | undefined;
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(
    private readonly store: Store,
    private readonly ui: Ui,
    private readonly adapter: () => AgentAdapter,
    private readonly specs: () => Promise<Spec[]>,
  ) {}

  get current(): Kodespace | undefined {
    return this.ks;
  }

  async load(): Promise<void> {
    this.ks = await this.store.readKodespace();
    await vscode.commands.executeCommand('setContext', 'kodeS.hasKodespace', !!this.ks);
    this.changed.fire();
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

  async create(preset?: { name: string; folders: string[] }): Promise<boolean> {
    if (this.ks) {
      const ok = await this.ui.warn(`Replace the open kodespace "${this.ks.name}"? Its folders' files are not touched.`, 'Replace');
      if (ok !== 'Replace' && !preset) return false;
    }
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
    await this.save(createKodespace(name, folders, this.defaults()));
    return true;
  }

  /** Opens a kodespace definition from a YAML file (for example one exported from another window). */
  async open(file?: string): Promise<boolean> {
    let target = file;
    if (!target) {
      const picked = await this.ui.openFile('Open kodespace', { Kodespace: ['yaml', 'yml'] });
      if (!picked?.length) return false;
      target = picked[0].fsPath;
    }
    const data = YAML.parse(await fs.readFile(target, 'utf8')) as Kodespace;
    if (!data || typeof data !== 'object' || !data.folders) throw new Error('This file is not a kodespace definition.');
    await this.save({ name: data.name ?? path.basename(target), folders: data.folders, agents: data.agents ?? createKodespace('x', [], this.defaults()).agents });
    return true;
  }

  async addFolders(paths?: string[]): Promise<string[]> {
    const ks = this.require();
    let targets = paths;
    if (!targets) {
      const picked = await this.ui.openFolders('Add folders to the kodespace');
      if (!picked?.length) return [];
      targets = picked.map((u) => u.fsPath);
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

  /** The models the runtime reports. Cached; refreshed on demand. */
  async modelChoices(refresh = false): Promise<ModelChoice[] | undefined> {
    if (this.models && !refresh) return this.models;
    const a = this.adapter();
    if (!a.listModels) return undefined;
    try {
      this.models = (await a.listModels()).map((m) => ({ id: m.id, name: m.name }));
    } catch {
      this.models = undefined;
    }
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

  require(): Kodespace {
    if (!this.ks) throw new Error('No kodespace is open. Run "Kode-S: Create Kodespace".');
    return this.ks;
  }
}

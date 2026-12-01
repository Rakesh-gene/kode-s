import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ensureRuntime, installedRuntime, type RuntimeManifest } from './core/runtime';
import type { AgentAdapter } from './core/agent';
import { ClaudeAdapter } from './core/claudeAdapter';
import { CommandRunner } from './core/commandRunner';
import { Coordinator, type ActivityEntry } from './core/coordinator';
import { ProofChecker } from './core/proofChecker';
import { Redactor } from './core/redact';
import { Store, writeOpenSpecChange } from './core/store';
import type { AgentProfile, Feature, Spec } from './core/types';
import { ACTIVE_STATUSES } from './core/types';
import { AgentPanel } from './ui/agentPanel';
import { CredentialService } from './ui/credentials';
import { FeaturePanel, webviewTraffic, type FeatureActions } from './ui/featurePanel';
import { GitDecorations, ORIGINAL_SCHEME, toFileUri } from './ui/fileDecorations';
import { KodespaceService } from './ui/kodespaceService';
import { KodespaceRegistry } from './core/kodespaceRegistry';
import { RequestUi } from './ui/requests';
import { SetupPanel } from './ui/setupPanel';
import { AgentsTree, FeaturesTree, FoldersTree, RequestsTree, progressText } from './ui/trees';
import { Log, Ui } from './ui/ui';

/** What activate() returns. Integration tests use it to script the agent and inspect state. */
export interface KodeSApi {
  coordinator: Coordinator;
  store: Store;
  credentials: CredentialService;
  kodespace: KodespaceService;
  requests: RequestUi;
  ui: Ui;
  log: Log;
  storageDir: string;
  webviewTraffic: string[];
  claudeAdapter: ClaudeAdapter;
  trees: { folders: FoldersTree; agents: AgentsTree; features: FeaturesTree; requests: RequestsTree };
  decorations: GitDecorations;
  statusText(): { main: string; bell: string | undefined };
  setAdapter(adapter: AgentAdapter): void;
  /** Open webview panels: their real HTML and the same validated message handler the page uses. */
  panels: {
    draftFeature(): PanelHandle | undefined;
    feature(id: string): PanelHandle | undefined;
    agent(name?: string): PanelHandle | undefined;
    setup(alias: string): PanelHandle | undefined;
  };
}

export interface PanelHandle {
  html: string;
  id?: string;
  receive(message: unknown): Promise<unknown>;
  dispose(): void;
}

let coordinatorRef: Coordinator | undefined;
let kodespaceRef: KodespaceService | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<KodeSApi> {
  // Kodespaces are saved by name in global storage, so any window can open any of them
  // (src/core/kodespaceRegistry.ts). Before 0.2.1 a window kept its one kodespace in its
  // workspace storage; that folder is moved into the registry once. Pre-release builds were
  // published as kode-s.kode-s, whose folder sits next to this extension's.
  const legacyDir = (context.storageUri ?? vscode.Uri.joinPath(context.globalStorageUri, 'no-workspace')).fsPath;
  const legacyDirs = [legacyDir, path.join(path.dirname(context.storageUri?.fsPath ?? context.globalStorageUri.fsPath), 'kode-s.kode-s', ...(context.storageUri ? [] : ['no-workspace']))];
  const kodespacesUri = vscode.Uri.joinPath(context.globalStorageUri, 'kodespaces');
  await vscode.workspace.fs.createDirectory(kodespacesUri);
  const kodespacesDir = kodespacesUri.fsPath;
  const registry = new KodespaceRegistry(kodespacesDir);

  const redactor = new Redactor();
  const ui = new Ui();
  const log = new Log(redactor);
  context.subscriptions.push(log);
  const store = new Store(path.join(kodespacesDir, '.none'));
  const credentials = new CredentialService(context.secrets, redactor);
  await credentials.load();

  const config = () => vscode.workspace.getConfiguration('kodeS');
  const claudeAdapter = new ClaudeAdapter({
    // The agent is denied every kodespace's storage, not only the open one.
    storageDir: kodespacesDir,
    credentialEnv: () => credentials.env(),
    claudeExecutable: () => config().get<string>('claudeExecutable') || runtime(),
    log: (l) => log.line(l),
  });

  // The Claude runtime: next to the extension in a development build, otherwise downloaded once
  // (pinned version and hash, see src/core/runtime.ts) into global storage, shared by all windows.
  let manifest: RuntimeManifest | undefined;
  let downloading: Promise<string> | undefined;
  const runtime = async (): Promise<string> => {
    manifest ??= JSON.parse(await fs.promises.readFile(path.join(context.extensionPath, 'dist', 'runtime.json'), 'utf8')) as RuntimeManifest;
    const opts = { manifest, storageDir: context.globalStorageUri.fsPath, extensionDir: context.extensionPath };
    const ready = await installedRuntime(opts);
    if (ready) return ready;
    downloading ??= Promise.resolve(
      vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Kode-S: downloading the Claude runtime (once)', cancellable: true },
        (progress, token) => {
          const abort = new AbortController();
          token.onCancellationRequested(() => abort.abort());
          let shown = 0;
          const mb = (n: number) => Math.round(n / 1048576);
          return ensureRuntime({
            ...opts,
            signal: abort.signal,
            onProgress: (received, total) => {
              if (!total) return;
              const pct = (received / total) * 100;
              if (pct - shown < 1 && received < total) return;
              progress.report({ increment: pct - shown, message: `${mb(received)} of ${mb(total)} MB` });
              shown = pct;
            },
          });
        },
      ),
    )
      .then((p) => {
        log.line(`Claude runtime ready: ${p}`);
        return p;
      })
      .catch((err: Error) => {
        downloading = undefined;
        const why = err.name === 'AbortError' ? 'the download was cancelled.' : /[.!?]$/.test(err.message) ? err.message : `${err.message}.`;
        throw new Error(`Kode-S could not download the Claude runtime: ${why} It is fetched once from registry.npmjs.org (VS Code's proxy settings apply), or set kodeS.claudeExecutable to an installed claude.`);
      });
    return downloading;
  };
  const runner = new CommandRunner();
  const coordinator = new Coordinator({
    store,
    adapter: claudeAdapter,
    runner,
    proof: new ProofChecker(runner),
    redactor,
    settings: () => ({ featureBudgetUsd: config().get<number>('featureBudgetUsd', 10), taskTimeoutMinutes: config().get<number>('taskTimeoutMinutes', 60) }),
    log: (l) => log.line(l),
  });
  coordinatorRef = coordinator;

  const allSpecs = async (): Promise<Spec[]> => {
    const out: Spec[] = [];
    for (const f of await coordinator.listFeatures()) {
      if (f.status === 'cancelled') continue;
      const { spec } = await coordinator.readSpec(f.id);
      if (spec) out.push(spec);
    }
    return out;
  };
  // Set once the views exist; a switch before that (the first load) has nothing to refresh.
  let onSwitched = (): void => undefined;
  const kodespace = new KodespaceService({
    store,
    registry,
    ui,
    state: context.workspaceState,
    adapter: () => coordinator.adapter,
    specs: allSpecs,
    legacyDirs,
    beforeSwitch: () => coordinator.assertIdle(),
    afterSwitch: async () => {
      FeaturePanel.closeAll();
      SetupPanel.closeAll();
      AgentPanel.closeAll();
      // recover() marks features left mid-work as interrupted, as at start-up.
      await coordinator.reset();
      log.line(`Kodespace storage: ${kodespace.storageDir}`);
      onSwitched();
    },
  });
  kodespaceRef = kodespace;
  await kodespace.load();

  // ---- views
  // The Git the Git extension found (or `git.path`), so the tree agrees with the Explorer.
  const gitPath = (): string => {
    const ext = vscode.extensions.getExtension<{ getAPI(v: 1): { git: { path: string } } }>('vscode.git');
    try {
      if (ext?.isActive) return ext.exports.getAPI(1).git.path;
    } catch {
      // The Git extension is disabled.
    }
    const configured = vscode.workspace.getConfiguration('git').get<string | string[] | null>('path');
    return (Array.isArray(configured) ? configured[0] : configured) || 'git';
  };
  const decorations = new GitDecorations(gitPath);
  context.subscriptions.push(
    vscode.window.registerFileDecorationProvider(decorations),
    vscode.workspace.registerTextDocumentContentProvider(ORIGINAL_SCHEME, decorations),
    decorations,
  );
  const foldersTree = new FoldersTree(kodespace, decorations);
  const agentsTree = new AgentsTree(kodespace, allSpecs);
  const featuresTree = new FeaturesTree(coordinator);
  const requestsTree = new RequestsTree(coordinator);
  const foldersView = vscode.window.createTreeView('kodeS.folders', { treeDataProvider: foldersTree });
  const agentsView = vscode.window.createTreeView('kodeS.agents', { treeDataProvider: agentsTree });
  const featuresView = vscode.window.createTreeView('kodeS.features', { treeDataProvider: featuresTree });
  const requestsView = vscode.window.createTreeView('kodeS.requests', { treeDataProvider: requestsTree });
  context.subscriptions.push(foldersTree, foldersView, agentsView, featuresView, requestsView);
  const requests = new RequestUi(coordinator, ui, context);

  const setTitle = () => {
    const name = kodespace.current?.name;
    foldersView.title = name ? `Folders · ${name}` : 'Folders';
  };
  setTitle();

  // ---- status bar
  const main = vscode.window.createStatusBarItem('kodeS.status', vscode.StatusBarAlignment.Left, 50);
  const bell = vscode.window.createStatusBarItem('kodeS.requests', vscode.StatusBarAlignment.Left, 49);
  bell.command = 'kodeS.reviewRequest';
  context.subscriptions.push(main, bell);
  let liveCost: { id: string; cost: number } | undefined;
  const updateStatus = async () => {
    await vscode.commands.executeCommand('setContext', 'kodeS.connected', credentials.isConnected());
    if (!credentials.isConnected()) {
      main.text = '$(key) Kode-S: not connected';
      main.tooltip = credentials.missingReason();
      main.command = 'kodeS.connect';
    } else {
      const activeId = coordinator.activeFeatureId;
      const f = activeId ? await coordinator.getFeature(activeId) : undefined;
      if (f) {
        const { spec } = await coordinator.readSpec(f.id);
        const cost = liveCost?.id === f.id ? liveCost.cost : f.costUsd;
        main.text = `$(beaker) Kode-S: ${progressText(f, spec)} · $${cost.toFixed(2)}`;
        main.command = { command: 'kodeS.openFeature', title: 'Open', arguments: [f.id] };
      } else {
        main.text = '$(beaker) Kode-S';
        main.command = 'workbench.view.extension.kodeS';
      }
      main.tooltip = 'Kode-S';
    }
    main.show();
    const pending = coordinator.pendingRequests().length;
    requestsView.badge = pending ? { value: pending, tooltip: `${pending} request${pending === 1 ? '' : 's'} waiting for you` } : undefined;
    if (pending) {
      bell.text = `$(bell) ${pending} request${pending === 1 ? '' : 's'}`;
      bell.show();
    } else bell.hide();
  };
  void updateStatus();

  // ---- events
  context.subscriptions.push(
    credentials.onDidChange(() => void updateStatus()),
    kodespace.onDidChange(() => {
      setTitle();
      foldersTree.refresh();
      agentsTree.refresh();
      void coordinator.specChangedAll();
      FeaturePanel.refreshAll();
    }),
    { dispose: coordinator.featureChanged.on((f) => {
        liveCost = { id: f.id, cost: f.costUsd };
        featuresTree.refresh();
        agentsTree.refresh();
        void updateStatus();
        notifyStatus(f);
        decorations.refreshAll();
      }).dispose },
    // Claude's edits and commands can change files in folders the tree is not watching (collapsed ones).
    { dispose: coordinator.activity.on((e) => e.entry.kind === 'tool-result' && decorations.refreshAll()).dispose },
    vscode.workspace.onDidSaveTextDocument((doc) => decorations.changed(doc.uri.fsPath)),
    vscode.window.onDidChangeWindowState((w) => w.focused && decorations.refreshAll()),
    { dispose: coordinator.runningChanged.on(() => {
        featuresTree.refresh();
        void updateStatus();
      }).dispose },
    { dispose: coordinator.setupsChanged.on(() => {
        foldersTree.refresh();
        FeaturePanel.refreshAll();
      }).dispose },
    { dispose: coordinator.requestsChanged.on(() => {
        requestsTree.refresh();
        void updateStatus();
      }).dispose },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('kodeS')) void updateStatus();
      if (e.affectsConfiguration('files.exclude')) foldersTree.refresh();
    }),
  );

  // Notify on states that need the user. Notifications only open the place where the user decides.
  const lastStatus = new Map<string, string>();
  onSwitched = () => {
    lastStatus.clear();
    liveCost = undefined;
    featuresTree.refresh();
    requestsTree.refresh();
    void updateStatus();
  };
  function notifyStatus(f: Feature): void {
    const prev = lastStatus.get(f.id);
    lastStatus.set(f.id, f.status);
    if (prev === undefined || prev === f.status) return;
    const open = (msg: string, warn = false) =>
      void (warn ? ui.warn(msg, 'Open') : ui.info(msg, 'Open')).then((c) => c === 'Open' && vscode.commands.executeCommand('kodeS.openFeature', f.id));
    void coordinator.readSpec(f.id).then(({ spec }) => {
      const title = spec?.title ?? f.description.slice(0, 50);
      if (f.status === 'awaiting-approval' && prev === 'planning') open(`Spec ready: ${title}`);
      else if (f.status === 'passed') open(`Passed: ${title}`);
      else if (f.status === 'failed') open(`Failed: ${title} — ${f.reason ?? ''}`, true);
      else if (f.status === 'blocked') open(`Blocked: ${title} — ${f.reason ?? ''}`, true);
      else if (f.status === 'stale') open(`Stale: ${title} — ${f.reason ?? ''}`, true);
    });
  }

  // Spec edits in the editor re-check approval.
  const specWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(kodespacesUri, '*/features/*/spec.json'));
  const inOpenKodespace = (file: string) => !!kodespace.currentId && file.toLowerCase().startsWith((store.root + path.sep).toLowerCase());
  const onSpec = (uri: vscode.Uri) => {
    if (!inOpenKodespace(uri.fsPath)) return;
    const id = path.basename(path.dirname(uri.fsPath));
    void coordinator.specChanged(id).then(() => FeaturePanel.get(id)?.refresh());
  };
  specWatcher.onDidChange(onSpec);
  specWatcher.onDidCreate(onSpec);
  context.subscriptions.push(
    specWatcher,
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (inOpenKodespace(doc.uri.fsPath) && doc.uri.fsPath.endsWith('spec.json')) onSpec(doc.uri);
      else scheduleStaleCheck();
    }),
  );

  // A passed feature whose source changes becomes stale.
  let staleTimer: NodeJS.Timeout | undefined;
  function scheduleStaleCheck(): void {
    if (staleTimer) clearTimeout(staleTimer);
    staleTimer = setTimeout(async () => {
      if (coordinator.activeFeatureId) return;
      for (const f of await coordinator.listFeatures()) if (f.status === 'passed') await coordinator.checkStale(f.id);
    }, 2000);
  }
  context.subscriptions.push(vscode.workspace.onDidCreateFiles(scheduleStaleCheck), vscode.workspace.onDidDeleteFiles(scheduleStaleCheck));

  // ---- feature actions
  const run = (p: Promise<void>) =>
    p.catch((err) => {
      log.line(`Error: ${(err as Error).message}`);
      void ui.error((err as Error).message);
    });

  const ensureReady = async (): Promise<boolean> => {
    if (!credentials.isConnected()) {
      const c = await ui.warn(credentials.missingReason() ?? 'Connect to Claude first.', 'Connect to Claude');
      if (c) await vscode.commands.executeCommand('kodeS.connect');
      return false;
    }
    if (!kodespace.current) {
      const c = await ui.warn('Open or create a kodespace first.', 'Open Kodespace', 'Create Kodespace');
      if (c) await vscode.commands.executeCommand(c === 'Open Kodespace' ? 'kodeS.openKodespace' : 'kodeS.createKodespace');
      return false;
    }
    return true;
  };

  const actions: FeatureActions = {
    create: async (description, budgetUsd, opts) => {
      if (!(await ensureReady())) return undefined;
      const f = await coordinator.createFeature(description, budgetUsd, { skipProof: opts?.withoutProof });
      void run(coordinator.plan(f.id));
      return f.id;
    },
    withoutProof: async (id) => {
      if (!(await ensureReady())) return;
      // With no spec yet (planning stopped for folder setup), plan now; otherwise the spec waits for approval.
      if ((await coordinator.withoutProof(id)) === 'plan') void run(coordinator.plan(id));
    },
    addProof: async (id) => {
      if (!(await ensureReady())) return;
      if (!FeaturePanel.get(id)) openFeature(id);
      void run(coordinator.addProof(id));
    },
    approve: async (id) => {
      await coordinator.approve(id);
    },
    implement: async (id) => {
      if (!(await ensureReady())) return;
      // The chat is where the work is followed, so make sure it is open.
      if (!FeaturePanel.get(id)) openFeature(id);
      void run(coordinator.implement(id));
    },
    cancel: (id) => coordinator.cancel(id),
    replan: async (id, given) => {
      if (!(await ensureReady())) return;
      const feedback = given ?? (await ui.inputBox({ title: 'Re-plan with feedback', prompt: 'What should change in the plan?' }));
      if (!feedback) return;
      void run(coordinator.plan(id, feedback));
    },
    fix: async (id, note) => {
      if (!(await ensureReady())) return;
      if (!FeaturePanel.get(id)) openFeature(id);
      void run(coordinator.fix(id, note));
    },
    previewRequest: (requestId) => requests.previewDiff(requestId),
    editSpec: async (id) => {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(store.specFile(id)));
      await vscode.window.showTextDocument(doc, { preview: false });
    },
    openSpec: async (id) => {
      const dir = await coordinator.writeOpenSpec(id);
      if (!dir) return void ui.info('This feature has no spec yet.');
      await vscode.window.showTextDocument(vscode.Uri.file(path.join(dir, 'proposal.md')), { preview: false });
    },
    exportOpenSpec: async (id) => {
      await vscode.commands.executeCommand('kodeS.exportOpenSpec', id);
    },
    raiseBudget: async (id) => {
      const f = await coordinator.getFeature(id);
      if (!f) return;
      const value = await ui.inputBox({
        title: 'Raise budget',
        prompt: `Spent $${f.costUsd.toFixed(2)} of $${f.budgetUsd.toFixed(2)}. New feature budget in USD:`,
        value: String(Math.ceil(f.budgetUsd * 2)),
        validateInput: (v) => (Number(v) > f.costUsd ? undefined : `Enter more than ${f.costUsd.toFixed(2)}.`),
      });
      if (!value) return;
      await coordinator.raiseBudget(id, Number(value));
      await actions.implement(id);
    },
  };

  const panelDeps = {
    co: coordinator,
    ks: () => kodespace.current,
    actions,
    reportsRoot: kodespacesUri,
    readActivity: async (fid: string) => (await store.readActivity(fid, 800)) as ActivityEntry[],
    defaultBudgetUsd: () => config().get<number>('featureBudgetUsd', 10),
    foldersNotSetUp: async () => {
      const out: string[] = [];
      for (const alias of Object.keys(kodespace.current?.folders ?? {})) if (!(await store.readSetup(alias))) out.push(alias);
      return out;
    },
  };
  const openFeature = (id: string) => FeaturePanel.show(id, panelDeps);

  const pickFeature = async (filter: (f: Feature) => boolean, placeHolder: string): Promise<string | undefined> => {
    const fs = (await coordinator.listFeatures()).filter(filter);
    if (fs.length === 0) {
      void ui.info('No feature matches.');
      return undefined;
    }
    if (fs.length === 1) return fs[0].id;
    const items = await Promise.all(fs.map(async (f) => ({ label: (await coordinator.readSpec(f.id)).spec?.title ?? f.description.slice(0, 60), description: f.status, id: f.id })));
    return (await ui.pick(items, { placeHolder }))?.id;
  };
  const featureArg = (arg: unknown): string | undefined => (typeof arg === 'string' ? arg : (arg as { featureId?: string } | undefined)?.featureId);
  const aliasArg = (arg: unknown): string | undefined => (typeof arg === 'string' ? arg : (arg as { alias?: string } | undefined)?.alias);
  const agentArg = (arg: unknown): string | undefined => (typeof arg === 'string' ? arg : (arg as { agent?: string } | undefined)?.agent);
  // Folders tree nodes carry their path; a URI may use the tree's decoration scheme.
  const pathArg = (arg: unknown): string | undefined => {
    if (arg instanceof vscode.Uri) return toFileUri(arg).fsPath;
    const n = arg as { fsPath?: string; alias?: string } | undefined;
    return n?.fsPath ?? (n?.alias ? kodespace.current?.folders[n.alias]?.path : undefined);
  };
  const uriArg = (arg: unknown): vscode.Uri | undefined => {
    const p = pathArg(arg);
    return p === undefined ? undefined : vscode.Uri.file(p);
  };

  // ---- commands
  const reg = (id: string, fn: (...args: unknown[]) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: unknown[]) => {
        try {
          return await fn(...args);
        } catch (err) {
          log.line(`${id} failed: ${(err as Error).message}`);
          void ui.error((err as Error).message);
          return undefined;
        }
      }),
    );

  reg('kodeS.connect', async (preset?: unknown) => {
    const ok = await credentials.connect(ui, preset as { apiKey?: string } | undefined);
    if (ok && !(preset as { skipCheck?: boolean } | undefined)?.skipCheck) {
      const r = await claudeAdapter.checkSetup(kodespace.defaults().model);
      if (r.ok) void ui.info(`Connected. ${r.message}`);
      else void ui.warn(`Credentials saved, but the check failed: ${r.message}`, 'Check Setup');
    }
    return ok;
  });
  reg('kodeS.changeCredentials', () => vscode.commands.executeCommand('kodeS.connect'));
  reg('kodeS.removeApiKey', async (opts?: unknown) => {
    if ((opts as { confirm?: boolean } | undefined)?.confirm !== false) {
      if ((await ui.warn('Remove the Anthropic API key from secret storage?', 'Remove')) !== 'Remove') return false;
    }
    await credentials.removeApiKey();
    void ui.info('The API key was removed.');
    return true;
  });
  reg('kodeS.checkSetup', async () => {
    const r = await claudeAdapter.checkSetup(kodespace.defaults().model);
    log.line(`Check Setup: ${r.kind} — ${r.message}`);
    if (r.ok) void ui.info(r.message);
    else void ui.error(r.message, ...(r.kind === 'no-credentials' || r.kind === 'invalid-key' ? ['Connect to Claude'] : [])).then((c) => c && vscode.commands.executeCommand('kodeS.connect'));
    return r;
  });

  reg('kodeS.createKodespace', (preset?: unknown) => kodespace.create(preset as { name: string; folders: string[] } | undefined));
  // An argument is a saved kodespace's ID or a kodespace YAML file to import; none shows the list.
  reg('kodeS.openKodespace', (target?: unknown) => kodespace.open(typeof target === 'string' ? target : undefined));
  reg('kodeS.importKodespace', (file?: unknown) => kodespace.importFile(typeof file === 'string' ? file : undefined));
  reg('kodeS.closeKodespace', () => kodespace.close());
  reg('kodeS.deleteKodespace', (id?: unknown, confirm?: unknown) => kodespace.deleteKodespace(typeof id === 'string' ? id : undefined, confirm !== false));
  reg('kodeS.revealKodespace', () => kodespace.reveal());
  reg('kodeS.addFolder', (paths?: unknown) => {
    kodespace.require();
    return kodespace.addFolders(Array.isArray(paths) ? (paths as string[]) : undefined);
  });
  reg('kodeS.addWorkspaceFolders', () => kodespace.addWorkspaceFolders());
  reg('kodeS.removeFolder', async (arg?: unknown, confirm?: unknown) => {
    const alias = aliasArg(arg) ?? (await ui.pick(Object.keys(kodespace.require().folders).map((a) => ({ label: a })), { placeHolder: 'Folder to remove' }))?.label;
    return alias ? kodespace.removeFolder(alias, confirm !== false) : false;
  });
  reg('kodeS.refreshFolders', () => foldersTree.refresh());
  // Like Open Changes in Source Control: the last commit against the file on disk.
  reg('kodeS.openChanges', async (arg?: unknown) => {
    const p = pathArg(arg);
    if (!p) return false;
    const opened = await decorations.openChanges(p);
    if (!opened) void ui.info(`${path.basename(p)} has no changes in Git.`);
    return opened;
  });
  reg('kodeS.openToSide', (arg?: unknown) => {
    const uri = uriArg(arg);
    return uri && vscode.commands.executeCommand('vscode.open', uri, { viewColumn: vscode.ViewColumn.Beside, preview: false });
  });
  const reveal = (arg?: unknown) => {
    const uri = uriArg(arg);
    return uri && vscode.commands.executeCommand('revealFileInOS', uri);
  };
  reg('kodeS.revealInOS', reveal);
  reg('kodeS.revealInFinder', reveal);
  reg('kodeS.copyPath', async (arg?: unknown) => {
    const p = pathArg(arg);
    if (p) await vscode.env.clipboard.writeText(p);
    return p;
  });
  reg('kodeS.setUpFolder', async (arg?: unknown) => {
    const alias = aliasArg(arg) ?? (await ui.pick(Object.keys(kodespace.require().folders).map((a) => ({ label: a })), { placeHolder: 'Folder to set up' }))?.label;
    if (alias) SetupPanel.show(alias, kodespace, coordinator, log);
  });
  // Without a preset, agents are added and edited in one form (name, model, effort, …).
  // A preset ({ name, profile }) saves directly (tests and scripts). Anything else, such as the tree
  // row a view action may pass, is not a preset.
  const isAgentPreset = (p: unknown): p is { name: string; profile: AgentProfile } =>
    !!p && typeof (p as { name?: unknown }).name === 'string' && typeof (p as { profile?: { model?: unknown } }).profile?.model === 'string';
  reg('kodeS.addAgent', (preset?: unknown) => {
    kodespace.require();
    if (isAgentPreset(preset)) return kodespace.editAgent(undefined, preset);
    AgentPanel.show(undefined, kodespace);
    return true;
  });
  reg('kodeS.editAgent', async (arg?: unknown, preset?: unknown) => {
    const name = agentArg(arg) ?? (await ui.pick(Object.keys(kodespace.require().agents).map((a) => ({ label: a })), { placeHolder: 'Agent to edit' }))?.label;
    if (!name) return false;
    if (isAgentPreset(preset)) return kodespace.editAgent(name, preset);
    AgentPanel.show(name, kodespace);
    return true;
  });
  reg('kodeS.duplicateAgent', (arg?: unknown) => {
    const name = agentArg(arg);
    return name ? kodespace.duplicateAgent(name) : undefined;
  });
  reg('kodeS.deleteAgent', (arg?: unknown, confirm?: unknown) => {
    const name = agentArg(arg);
    return name ? kodespace.deleteAgent(name, confirm !== false) : false;
  });

  // New Feature opens the feature chat; the description typed there creates the feature.
  // A preset ({ description, budgetUsd, withoutProof }) creates it directly (used by tests and scripts).
  reg('kodeS.newFeature', async (preset?: unknown) => {
    if (!(await ensureReady())) return undefined;
    const p = preset as { description?: string; budgetUsd?: number; withoutProof?: boolean } | undefined;
    if (!p?.description) {
      FeaturePanel.showDraft(panelDeps);
      return undefined;
    }
    const id = await actions.create(p.description, p.budgetUsd, { withoutProof: p.withoutProof === true });
    if (id) openFeature(id);
    return id;
  });
  reg('kodeS.showActivity', async (arg?: unknown) => {
    const id = featureArg(arg) ?? coordinator.activeFeatureId ?? (await pickFeature(() => true, 'Feature whose activity to show'));
    if (id) openFeature(id);
    return id;
  });
  reg('kodeS.fix', async (arg?: unknown) => {
    const candidates = new Set<string>();
    for (const f of await coordinator.listFeatures()) if (await coordinator.canFix(f.id)) candidates.add(f.id);
    const id = featureArg(arg) ?? (await pickFeature((f) => candidates.has(f.id), 'Feature to fix'));
    if (!id) return;
    if (!(await coordinator.canFix(id))) {
      void ui.info('Fix applies to an approved feature whose last proof failed. Use Continue for unfinished tasks.');
      return;
    }
    const note = await ui.inputBox({ title: 'Fix failures', prompt: 'Optional: describe what is wrong. Only the failing tests are fixed.' });
    if (note === undefined) return;
    await actions.fix(id, note);
  });
  reg('kodeS.openFeature', async (arg?: unknown) => {
    const id = featureArg(arg) ?? (await pickFeature(() => true, 'Feature to open'));
    if (id) openFeature(id);
    return id;
  });
  // Writes the spec as an OpenSpec change into a kodespace folder, at the user's request only
  // (Kode-S never writes into source folders on its own). A preset { folder, overwrite } skips the questions.
  reg('kodeS.exportOpenSpec', async (arg?: unknown, preset?: unknown) => {
    const p = preset as { folder?: string; overwrite?: boolean } | undefined;
    const id = featureArg(arg) ?? (await pickFeature(() => true, 'Feature to export as OpenSpec'));
    if (!id) return undefined;
    const change = await coordinator.openSpec(id);
    if (!change) {
      void ui.info('This feature has no spec yet.');
      return undefined;
    }
    const folders = kodespace.require().folders;
    const aliases = Object.keys(folders);
    const alias =
      p?.folder ??
      (aliases.length === 1
        ? aliases[0]
        : (await ui.pick(aliases.map((a) => ({ label: a, description: folders[a].path })), { placeHolder: `Folder to write openspec/changes/${change.change}/ into` }))?.label);
    if (!alias || !folders[alias]) return undefined;
    const target = path.join(folders[alias].path, 'openspec', 'changes', change.change);
    if (fs.existsSync(target) && p?.overwrite !== true) {
      const ok = await ui.modal(`openspec/changes/${change.change} already exists in ${alias}.`, 'Its files are replaced with this spec.', 'Replace');
      if (ok !== 'Replace') return undefined;
    }
    await fs.promises.rm(target, { recursive: true, force: true });
    await writeOpenSpecChange(target, change);
    log.line(`OpenSpec change written: ${target}`);
    if (!p) await vscode.window.showTextDocument(vscode.Uri.file(path.join(target, 'proposal.md')), { preview: false });
    return target;
  });
  reg('kodeS.approveSpec', async (arg?: unknown) => {
    const id = featureArg(arg) ?? (await pickFeature((f) => f.status === 'awaiting-approval', 'Spec to approve'));
    if (id) await actions.approve(id);
  });
  const implementCmd = async (arg?: unknown) => {
    const id = featureArg(arg) ?? (await pickFeature((f) => ['approved', 'blocked', 'failed', 'cancelled', 'stale'].includes(f.status) && !!f.approval, 'Feature to implement or continue'));
    if (id) await actions.implement(id);
  };
  reg('kodeS.implement', implementCmd);
  reg('kodeS.continue', implementCmd);
  reg('kodeS.cancel', async (arg?: unknown) => {
    const id = featureArg(arg) ?? coordinator.activeFeatureId ?? (await pickFeature((f) => !['passed', 'cancelled'].includes(f.status), 'Feature to cancel'));
    if (id) await coordinator.cancel(id);
  });
  reg('kodeS.replan', async (arg?: unknown) => {
    const id = featureArg(arg) ?? (await pickFeature((f) => !ACTIVE_STATUSES.includes(f.status), 'Feature to re-plan'));
    if (id) await actions.replan(id);
  });
  reg('kodeS.showRequests', () => vscode.commands.executeCommand('kodeS.requests.focus'));
  reg('kodeS.reviewRequest', (arg?: unknown) => requests.review(typeof arg === 'string' ? arg : undefined));
  reg('kodeS.showLog', () => log.show());

  log.line(`Kode-S activated. Kodespaces are saved in ${kodespacesDir}`);

  return {
    coordinator,
    store,
    credentials,
    kodespace,
    requests,
    ui,
    log,
    get storageDir() {
      return store.root;
    },
    webviewTraffic,
    claudeAdapter,
    trees: { folders: foldersTree, agents: agentsTree, features: featuresTree, requests: requestsTree },
    decorations,
    statusText: () => ({ main: main.text, bell: coordinator.pendingRequests().length ? bell.text : undefined }),
    setAdapter: (a) => coordinator.setAdapter(a),
    panels: {
      draftFeature: () => featureHandle(FeaturePanel.draft()),
      feature: (id) => featureHandle(FeaturePanel.get(id)),
      agent: (name) => {
        const p = AgentPanel.get(name);
        return p && { html: p.panel.webview.html, id: name, receive: (m) => p.receive(m), dispose: () => p.panel.dispose() };
      },
      setup: (alias) => {
        const p = SetupPanel.get(alias);
        return p && { html: p.panel.webview.html, id: alias, receive: (m) => p.receive(m), dispose: () => p.panel.dispose() };
      },
    },
  };
}

function featureHandle(p: FeaturePanel | undefined): PanelHandle | undefined {
  return p && { html: p.panel.webview.html, get id() { return p.id; }, receive: (m) => p.receive(m), dispose: () => p.panel.dispose() };
}

export async function deactivate(): Promise<void> {
  // Closing the window stops the agent and every process Kode-S started, then lets other
  // windows open this window's kodespace.
  await coordinatorRef?.dispose();
  kodespaceRef?.release();
}

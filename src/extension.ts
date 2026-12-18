import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ensureRuntime, installedRuntime, installRuntimeFromFile, platformKey, runtimePackageFor, type EnsureRuntimeOptions, type RuntimeManifest } from './core/runtime';
import { chooseProxy, describeChoice, proxyEnv, proxyPassword, readSystemProxy, type NetworkSetup, type SystemProxy } from './core/network';
import type { AgentAdapter } from './core/agent';
import { ClaudeAdapter } from './core/claudeAdapter';
import { CommandRunner } from './core/commandRunner';
import { ChatService } from './core/chat';
import { TASK_BUDGET_CHARS } from './core/context/render';
import { Coordinator, folderClaudeConfig, type ActivityEntry } from './core/coordinator';
import { ProofChecker } from './core/proofChecker';
import { Redactor } from './core/redact';
import { Store, writeOpenSpecChange } from './core/store';
import type { AgentProfile, Feature, McpServerConfig, Spec, Workflow } from './core/types';
import { ACTIVE_STATUSES, awaitingReview } from './core/types';
import { AgentPanel } from './ui/agentPanel';
import { ChatPanel, type ChatPanelDeps } from './ui/chatPanel';
import { CredentialService } from './ui/credentials';
import { FeaturePanel, webviewTraffic, type FeatureActions } from './ui/featurePanel';
import { GitDecorations, ORIGINAL_SCHEME, toFileUri } from './ui/fileDecorations';
import { KodespaceService } from './ui/kodespaceService';
import { KodespaceRegistry } from './core/kodespaceRegistry';
import { RequestUi } from './ui/requests';
import { SetupPanel } from './ui/setupPanel';
import { AgentsTree, ChatsTree, FeaturesTree, FoldersTree, RequestsTree, WorkflowsTree, progressText } from './ui/trees';
import { WorkflowPanel } from './ui/workflowPanel';
import { featureWorkflow, workflowNames } from './core/workflows';
import { Log, Ui } from './ui/ui';

/** What activate() returns. Integration tests use it to script the agent and inspect state. */
export interface KodeSApi {
  coordinator: Coordinator;
  chats: ChatService;
  store: Store;
  credentials: CredentialService;
  kodespace: KodespaceService;
  requests: RequestUi;
  ui: Ui;
  log: Log;
  storageDir: string;
  webviewTraffic: string[];
  claudeAdapter: ClaudeAdapter;
  trees: { folders: FoldersTree; agents: AgentsTree; workflows: WorkflowsTree; features: FeaturesTree; chats: ChatsTree; requests: RequestsTree };
  decorations: GitDecorations;
  statusText(): { main: string; bell: string | undefined; tooltip: string | undefined };
  setAdapter(adapter: AgentAdapter): void;
  /** The proxy the Claude runtime gets, as Check Setup and runs see it. */
  network(): Promise<NetworkSetup>;
  /** The runtime download with the extension's own network modules and the kodeS.runtimeRegistry setting. */
  downloadRuntime(o: Pick<EnsureRuntimeOptions, 'manifest' | 'storageDir' | 'key'>): Promise<string>;
  /** Open webview panels: their real HTML and the same validated message handler the page uses. */
  panels: {
    draftFeature(): PanelHandle | undefined;
    feature(id: string): PanelHandle | undefined;
    draftChat(): PanelHandle | undefined;
    chat(id: string): PanelHandle | undefined;
    agent(name?: string): PanelHandle | undefined;
    workflow(name?: string): PanelHandle | undefined;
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
let chatsRef: ChatService | undefined;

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

  // The proxy the Claude runtime process goes through (src/core/network.ts): kodeS.proxy, then
  // VS Code's http.proxy, then the environment, then the system's fixed proxy. The system's
  // settings are read at most once a minute, and again by Check Setup.
  let systemProxy: { at: number; value: Promise<SystemProxy | undefined> } | undefined;
  let lastNetwork = '';
  const network = async (fresh = false): Promise<NetworkSetup> => {
    if (fresh || !systemProxy || Date.now() - systemProxy.at > 60_000) systemProxy = { at: Date.now(), value: readSystemProxy() };
    const httpConfig = vscode.workspace.getConfiguration('http');
    const s = credentials.settings();
    const gateway = s.provider === 'gateway' ? credentials.env() : undefined;
    const choice = chooseProxy({
      kodeSProxy: config().get<string>('proxy'),
      httpProxy: httpConfig.get<string>('proxy'),
      httpNoProxy: httpConfig.get<string[]>('noProxy'),
      env: process.env,
      system: await systemProxy.value,
      gatewayEnv: gateway,
      // A gateway set up for the Claude Code extension: the runtime gets what that extension gives it.
      sameAsClaudeCode: s.provider === 'gateway' && s.gateway?.source === 'claudeCode',
    });
    redactor.addSecret(proxyPassword(choice.url));
    const target = credentials.target();
    const described = `${target.gatewayFrom ? `gateway ${target.host} (from ${target.gatewayFrom})` : target.host}, ${describeChoice(choice)}`;
    if (described !== lastNetwork) {
      lastNetwork = described;
      log.line(`Claude runtime network: ${described}`);
    }
    return { env: proxyEnv(choice), choice, target };
  };

  const claudeAdapter = new ClaudeAdapter({
    // The agent is denied every kodespace's storage, not only the open one.
    storageDir: kodespacesDir,
    credentialEnv: () => credentials.env(),
    claudeExecutable: () => config().get<string>('claudeExecutable') || runtime(),
    log: (l) => log.line(l),
    network: () => network(),
  });

  // The Claude runtime: next to the extension in a development build, otherwise downloaded once
  // (pinned version and hash, see src/core/runtime.ts) into global storage, shared by all windows.
  let manifest: RuntimeManifest | undefined;
  const loadManifest = async (): Promise<RuntimeManifest> =>
    (manifest ??= JSON.parse(await fs.promises.readFile(path.join(context.extensionPath, 'dist', 'runtime.json'), 'utf8')) as RuntimeManifest);
  let downloading: Promise<string> | undefined;
  const runtime = async (): Promise<string> => {
    const m = await loadManifest();
    const registry = config().get<string>('runtimeRegistry')?.trim() || undefined;
    const opts = { manifest: m, storageDir: context.globalStorageUri.fsPath, extensionDir: context.extensionPath, registry };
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
        const pkg = runtimePackageFor(m);
        const from = registry ? 'your registry mirror (kodeS.runtimeRegistry)' : 'registry.npmjs.org';
        const pack = pkg ? ` run "npm pack ${pkg.name}@${pkg.version}" (it uses your npm settings) and then "Kode-S: Install Claude Runtime from File…",` : '';
        throw new Error(
          `Kode-S could not download the Claude runtime: ${why} It is fetched once from ${from}, through VS Code's proxy settings. If your network blocks it: set kodeS.runtimeRegistry to your company's npm registry,${pack} or set kodeS.claudeExecutable to an installed claude.`,
        );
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
    settings: () => ({
      featureBudgetUsd: config().get<number>('featureBudgetUsd', 10),
      taskTimeoutMinutes: config().get<number>('taskTimeoutMinutes', 60),
      maxRepairCycles: config().get<number>('maxRepairCycles', 3),
      finishChecks: config().get<number>('finishChecks', 2),
    }),
    log: (l) => log.line(l),
    // A chat that can run commands or edit files keeps features from starting until it has answered.
    blockedBy: () => chatsRef?.blocksFeatures(),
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
    // Unfinished work that follows a workflow keeps it from being deleted.
    workflowInUse: async (name) => (await coordinator.listFeatures()).filter((f) => f.workflow === name && f.status !== 'cancelled' && !(f.review === 'accepted' && (f.status === 'passed' || f.status === 'implemented'))).length,
    beforeSwitch: () => {
      coordinator.assertIdle();
      chatsRef?.assertIdle();
    },
    afterSwitch: async () => {
      FeaturePanel.closeAll();
      ChatPanel.closeAll();
      SetupPanel.closeAll();
      AgentPanel.closeAll();
      WorkflowPanel.closeAll();
      // recover() marks features left mid-work as interrupted, as at start-up.
      await coordinator.reset();
      chatsRef?.reset();
      log.line(`Kodespace storage: ${kodespace.storageDir}`);
      onSwitched();
    },
  });
  kodespaceRef = kodespace;
  const chats = new ChatService({
    store,
    adapter: () => coordinator.adapter,
    broker: coordinator.broker,
    redactor,
    settings: () => ({ chatBudgetUsd: config().get<number>('chatBudgetUsd', 2), taskTimeoutMinutes: config().get<number>('taskTimeoutMinutes', 60), agentDefaults: kodespace.defaults() }),
    featureRunning: () => coordinator.activeFeatureId,
    contexts: (aliases) => coordinator.contextTexts(aliases, TASK_BUDGET_CHARS),
    claudeConfig: (p) => folderClaudeConfig(p),
    saveKodespace: (ks) => kodespace.save(ks),
    knownModels: () => coordinator.knownModelIds(),
    resolveModel: (m) => coordinator.resolveModel(m),
    runner,
    log: (l) => log.line(l),
  });
  chatsRef = chats;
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
  const workflowsTree = new WorkflowsTree(kodespace);
  const featuresTree = new FeaturesTree(coordinator, () => kodespace.current);
  const chatsTree = new ChatsTree(chats);
  const requestsTree = new RequestsTree(coordinator);
  const foldersView = vscode.window.createTreeView('kodeS.folders', { treeDataProvider: foldersTree });
  const agentsView = vscode.window.createTreeView('kodeS.agents', { treeDataProvider: agentsTree });
  const workflowsView = vscode.window.createTreeView('kodeS.workflows', { treeDataProvider: workflowsTree });
  const featuresView = vscode.window.createTreeView('kodeS.features', { treeDataProvider: featuresTree });
  const chatsView = vscode.window.createTreeView('kodeS.chats', { treeDataProvider: chatsTree });
  const requestsView = vscode.window.createTreeView('kodeS.requests', { treeDataProvider: requestsTree });
  context.subscriptions.push(foldersTree, foldersView, agentsView, workflowsView, featuresView, chatsView, requestsView);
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
    const connected = credentials.isConnected();
    // The context keys (welcome views, menus) are set alongside: the status bar does not wait for them.
    const contextKeys = Promise.all([
      vscode.commands.executeCommand('setContext', 'kodeS.connected', connected),
      vscode.commands.executeCommand('setContext', 'kodeS.hasApiKey', credentials.hasApiKey()),
    ]);
    if (!connected) {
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
      main.tooltip = `Kode-S · ${credentials.describe()}`;
    }
    main.show();
    const pending = coordinator.pendingRequests().length;
    requestsView.badge = pending ? { value: pending, tooltip: `${pending} request${pending === 1 ? '' : 's'} waiting for you` } : undefined;
    if (pending) {
      bell.text = `$(bell) ${pending} request${pending === 1 ? '' : 's'}`;
      bell.show();
    } else bell.hide();
    await contextKeys;
  };
  void updateStatus();

  // ---- events
  context.subscriptions.push(
    credentials.onDidChange(() => {
      // A gateway lists its own models, so the cached lists are out of date.
      coordinator.forgetModels();
      kodespace.forgetModels();
      void updateStatus();
    }),
    kodespace.onDidChange(() => {
      setTitle();
      foldersTree.refresh();
      agentsTree.refresh();
      workflowsTree.refresh();
      featuresTree.refresh();
      void coordinator.specChangedAll();
      FeaturePanel.refreshAll();
      // A chat's pickers show its agent's model and effort, which may just have changed.
      ChatPanel.refreshAll();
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
        // A chat that may act can't while a feature runs; its page says so.
        ChatPanel.refreshAll();
      }).dispose },
    // The Chats view shows titles, costs and which chats are answering. Live cost updates are frequent: refresh at most twice a second.
    { dispose: chats.changed.on(() => refreshChatsSoon()).dispose },
    { dispose: chats.deleted.on(() => chatsTree.refresh()).dispose },
    { dispose: chats.runningChanged.on(() => chatsTree.refresh()).dispose },
    { dispose: chats.activity.on((e) => e.entry.kind === 'tool-result' && decorations.refreshAll()).dispose },
    { dispose: coordinator.setupsChanged.on(() => {
        foldersTree.refresh();
        FeaturePanel.refreshAll();
      }).dispose },
    { dispose: coordinator.requestsChanged.on(() => {
        requestsTree.refresh();
        void updateStatus();
      }).dispose },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('kodeS.provider') || e.affectsConfiguration('kodeS.gateway') || e.affectsConfiguration('claudeCode.environmentVariables')) {
        coordinator.forgetModels();
        kodespace.forgetModels();
      }
      if (e.affectsConfiguration('kodeS') || e.affectsConfiguration('claudeCode.environmentVariables')) void updateStatus();
      if (e.affectsConfiguration('files.exclude')) foldersTree.refresh();
    }),
  );

  let chatsTimer: NodeJS.Timeout | undefined;
  function refreshChatsSoon(): void {
    if (chatsTimer) return;
    chatsTimer = setTimeout(() => {
      chatsTimer = undefined;
      chatsTree.refresh();
    }, 500);
  }

  // Notify on states that need the user. Notifications only open the place where the user decides.
  const lastStatus = new Map<string, string>();
  onSwitched = () => {
    lastStatus.clear();
    liveCost = undefined;
    featuresTree.refresh();
    chatsTree.refresh();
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
      // A workflow without approval approves the spec itself, unless it adds commands to folder setups.
      if (f.status === 'awaiting-approval' && prev === 'planning' && (featureWorkflow(kodespace.current, f).approval || !!spec?.setup?.length)) open(`Spec ready: ${title}`);
      else if (f.status === 'passed') open(f.review === 'pending' ? `Passed: ${title}. Review it, then accept it or ask for rework.` : `Passed: ${title}`);
      else if (f.status === 'implemented' && f.review === 'pending') open(`Implemented: ${title}. Review it, then accept it or ask for rework.`);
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
      // Without a proof choice, the workflow decides (a workflow without proof starts without it).
      const f = await coordinator.createFeature(description, budgetUsd, { skipProof: opts?.withoutProof, workflow: opts?.workflow });
      void run(coordinator.plan(f.id));
      return f.id;
    },
    continueWithoutReproduction: async (id) => {
      if (!(await ensureReady())) return;
      await coordinator.continueWithoutReproduction(id);
      if (!FeaturePanel.get(id)) openFeature(id);
      void run(coordinator.implement(id));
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
    accept: (id) => coordinator.accept(id),
    rework: async (id, request) => {
      if (!(await ensureReady())) return;
      if (!FeaturePanel.get(id)) openFeature(id);
      void run(coordinator.rework(id, request));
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

  const chatDeps: ChatPanelDeps = {
    chats,
    broker: coordinator.broker,
    ks: () => kodespace.current,
    featureRunning: () => coordinator.activeFeatureId,
    defaultBudgetUsd: () => config().get<number>('chatBudgetUsd', 2),
    ensureReady,
    previewRequest: (id) => requests.previewDiff(id),
    modelChoices: () => kodespace.modelChoices(),
    cachedModels: () => kodespace.cachedModelChoices(),
    toFeature: (description) => FeaturePanel.showDraft(panelDeps, description),
    onError: (message) => {
      log.line(`Chat: ${message}`);
      void ui.error(message);
    },
  };
  const openChat = (id: string) => ChatPanel.show(id, chatDeps);
  const chatArg = (arg: unknown): string | undefined => (typeof arg === 'string' ? arg : (arg as { chatId?: string } | undefined)?.chatId);
  const pickChat = async (placeHolder: string): Promise<string | undefined> => {
    const list = await chats.list();
    if (!list.length) {
      void ui.info('There are no chats in this kodespace yet.');
      return undefined;
    }
    return (await ui.pick(list.map((c) => ({ label: c.title, description: `$${c.costUsd.toFixed(2)}`, id: c.id })), { placeHolder }))?.id;
  };
  /** The kodespace folder a path is in, and the path relative to it. */
  const inFolder = (fsPath: string): { alias: string; rel: string } | undefined => {
    for (const [alias, f] of Object.entries(kodespace.current?.folders ?? {})) {
      const rel = path.relative(f.path, fsPath);
      if (rel === '') return { alias, rel: '' };
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) return { alias, rel: rel.split(path.sep).join('/') };
    }
    return undefined;
  };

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

  // Checks saved credentials with one small call, unless a test preset asks to skip it.
  const checkSaved = async (preset: unknown, what: string) => {
    if ((preset as { skipCheck?: boolean } | undefined)?.skipCheck) return;
    const r = await claudeAdapter.checkSetup(kodespace.defaults().model);
    if (r.ok) void ui.info(`${what} ${r.message}`);
    else void ui.warn(`Credentials saved, but the check failed: ${r.message}`, 'Check Setup');
  };
  reg('kodeS.connect', async (preset?: unknown) => {
    const ok = await credentials.connect(ui, preset as { apiKey?: string } | undefined);
    if (ok) await checkSaved(preset, 'Connected.');
    return ok;
  });
  // Goes straight to the key input (no provider choice) and replaces the saved key. With a
  // company gateway, it replaces the gateway token instead.
  reg('kodeS.updateApiKey', async (preset?: unknown) => {
    const apiKey = (preset as { apiKey?: string } | undefined)?.apiKey;
    const gateway = !apiKey && credentials.settings().provider === 'gateway';
    let ok = true;
    if (apiKey) await credentials.setApiKey(apiKey);
    else ok = gateway ? await credentials.promptGatewayToken(ui) : await credentials.promptApiKey(ui);
    if (ok) await checkSaved(preset, gateway ? 'Gateway token updated.' : 'API key updated.');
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
    await network(true);
    const r = await claudeAdapter.checkSetup(kodespace.defaults().model);
    log.line(`Check Setup: ${r.kind} — ${r.message}`);
    if (r.ok) void ui.info(r.message);
    else {
      // Each failure offers the place to fix it.
      const actions: Record<string, () => Thenable<unknown>> =
        r.kind === 'no-credentials' || r.kind === 'invalid-key'
          ? { 'Connect to Claude': () => vscode.commands.executeCommand('kodeS.connect') }
          : r.kind === 'network'
            ? { 'Proxy Setting': () => vscode.commands.executeCommand('workbench.action.openSettings', 'kodeS.proxy'), 'Show Log': async () => log.show() }
            : r.kind === 'runtime-missing'
              ? { 'Install Runtime from File…': () => vscode.commands.executeCommand('kodeS.installRuntimeFromFile'), 'Registry Mirror Setting': () => vscode.commands.executeCommand('workbench.action.openSettings', 'kodeS.runtimeRegistry') }
              : {};
      void ui.error(r.message, ...Object.keys(actions)).then((c) => c && actions[c]?.());
    }
    return r;
  });
  // For networks that block the runtime download: the user fetches the pinned package with their
  // own npm setup (`npm pack`), and Kode-S installs it after checking it is exactly that package.
  reg('kodeS.installRuntimeFromFile', async (file?: unknown) => {
    const m = await loadManifest();
    const pkg = runtimePackageFor(m);
    if (!pkg) throw new Error(`Kode-S has no Claude runtime for ${platformKey()}. Set kodeS.claudeExecutable to an installed claude.`);
    let target = typeof file === 'string' ? file : undefined;
    if (!target) {
      const picked = await ui.openFile(`Select the file from "npm pack ${pkg.name}@${pkg.version}"`, { 'npm package': ['tgz'] });
      target = picked?.[0]?.fsPath;
    }
    if (!target) return undefined;
    const bin = await installRuntimeFromFile({ manifest: m, storageDir: context.globalStorageUri.fsPath }, target);
    log.line(`Claude runtime installed from ${target}: ${bin}`);
    void ui.info(`The Claude runtime ${pkg.version} is installed.`, 'Check Setup').then((c) => c && vscode.commands.executeCommand('kodeS.checkSetup'));
    return bin;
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
  // A preset ({ description, budgetUsd, withoutProof, workflow }) creates it directly (used by tests and scripts).
  // The Features view's title actions pass the selected row, whose `description` is its status text
  // ("cancelled · $0.42"): that opens the chat. It must never start a feature planned from that text.
  const isWorkPreset = (p: unknown): p is { description: string; budgetUsd?: number; withoutProof?: boolean; workflow?: string } =>
    !!p && typeof p === 'object' && !(p instanceof vscode.TreeItem) && !('featureId' in p) && !('contextValue' in p) && typeof (p as { description?: unknown }).description === 'string';
  const startWork = async (preset: unknown, workflow?: string) => {
    if (!(await ensureReady())) return undefined;
    const p = isWorkPreset(preset) ? preset : undefined;
    if (!p?.description.trim()) {
      FeaturePanel.showDraft(panelDeps, undefined, workflow);
      return undefined;
    }
    const id = await actions.create(p.description, p.budgetUsd, { withoutProof: typeof p.withoutProof === 'boolean' ? p.withoutProof : undefined, workflow: p.workflow ?? workflow });
    if (id) openFeature(id);
    return id;
  };
  reg('kodeS.newFeature', (preset?: unknown) => startWork(preset));
  // New Bug Fix: the same chat, with the bug workflow chosen (the investigator plans the fix).
  reg('kodeS.newBugFix', (preset?: unknown) => startWork(preset, 'bug'));
  reg('kodeS.continueWithoutReproduction', async (arg?: unknown) => {
    const id = featureArg(arg) ?? (await pickFeature((f) => f.status === 'blocked' && !!f.reproduction && !f.reproduction.confirmed && !f.reproduction.waived, 'Feature to continue without a reproduction'));
    if (id) await actions.continueWithoutReproduction(id);
  });

  // ---- workflows: add and edit in one form; a preset ({ name, workflow }) saves directly.
  const workflowArg = (arg: unknown): string | undefined => (typeof arg === 'string' ? arg : (arg as { workflow?: string } | undefined)?.workflow);
  const isWorkflowPreset = (p: unknown): p is { name: string; workflow: Workflow } =>
    !!p && typeof (p as { name?: unknown }).name === 'string' && typeof (p as { workflow?: unknown }).workflow === 'object';
  reg('kodeS.addWorkflow', (preset?: unknown) => {
    kodespace.require();
    if (isWorkflowPreset(preset)) return kodespace.editWorkflow(undefined, preset);
    WorkflowPanel.show(undefined, kodespace);
    return true;
  });
  reg('kodeS.editWorkflow', async (arg?: unknown, preset?: unknown) => {
    const name = workflowArg(arg) ?? (await ui.pick(workflowNames(kodespace.require()).map((w) => ({ label: w })), { placeHolder: 'Workflow to edit' }))?.label;
    if (!name) return false;
    if (isWorkflowPreset(preset)) return kodespace.editWorkflow(name, preset);
    WorkflowPanel.show(name, kodespace);
    return true;
  });
  reg('kodeS.deleteWorkflow', (arg?: unknown, confirm?: unknown) => {
    const name = workflowArg(arg);
    return name ? kodespace.deleteWorkflow(name, confirm !== false) : false;
  });
  reg('kodeS.resetWorkflow', async (arg?: unknown) => {
    const name = workflowArg(arg);
    if (name) await kodespace.resetWorkflow(name);
  });

  // ---- MCP servers agents can be given
  reg('kodeS.addMcpServer', (preset?: unknown) => {
    kodespace.require();
    const p = preset as { name?: unknown; server?: unknown } | undefined;
    if (p && typeof p.name === 'string' && p.server && typeof p.server === 'object') return kodespace.addMcpServer({ name: p.name, server: p.server as McpServerConfig });
    return kodespace.addMcpServer();
  });
  reg('kodeS.removeMcpServer', (arg?: unknown, confirm?: unknown) => {
    const name = typeof arg === 'string' ? arg : (arg as { mcpServer?: string } | undefined)?.mcpServer;
    return name ? kodespace.removeMcpServer(name, confirm !== false) : false;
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
  reg('kodeS.accept', async (arg?: unknown) => {
    const id = featureArg(arg) ?? (await pickFeature((f) => awaitingReview(f), 'Feature to accept'));
    if (id) await actions.accept(id);
  });
  reg('kodeS.rework', async (arg?: unknown) => {
    const candidates = new Set<string>();
    for (const f of await coordinator.listFeatures()) if (await coordinator.canRework(f.id)) candidates.add(f.id);
    const id = featureArg(arg) ?? (await pickFeature((f) => candidates.has(f.id), 'Feature to rework'));
    if (!id) return;
    if (!(await coordinator.canRework(id))) {
      void ui.info('Rework applies to a finished feature: one that passed, or was implemented without proof.');
      return;
    }
    const request = await ui.inputBox({ title: 'Request rework', prompt: 'What should change? Claude continues where it stopped, then Kode-S proves the feature again.' });
    if (!request?.trim()) return;
    await actions.rework(id, request.trim());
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
  // ---- chats
  // Ask Kode-S opens a new chat; it is saved when the first message is sent. A preset
  // ({ message, focus, agent, commands, edits, budgetUsd }) creates it and sends the message (tests, scripts).
  reg('kodeS.newChat', async (preset?: unknown) => {
    if (!(await ensureReady())) return undefined;
    const p = preset as { message?: string; focus?: string; agent?: string; commands?: boolean; edits?: boolean; budgetUsd?: number } | undefined;
    if (!p?.message) {
      ChatPanel.showDraft(chatDeps, { focus: p?.focus });
      return undefined;
    }
    const chat = await chats.create({ focus: p.focus, agent: p.agent, access: { commands: p.commands, edits: p.edits }, budgetUsd: p.budgetUsd });
    openChat(chat.id);
    void chats.send(chat.id, p.message).catch((err: Error) => chatDeps.onError(err.message));
    return chat.id;
  });
  reg('kodeS.openChat', async (arg?: unknown) => {
    const id = chatArg(arg) ?? (await pickChat('Chat to open'));
    if (id) openChat(id);
    return id;
  });
  reg('kodeS.askAbout', async (arg?: unknown) => {
    if (!(await ensureReady())) return;
    const p = pathArg(arg);
    const where = p ? inFolder(p) : undefined;
    if (!where) return void ui.info('Choose a folder or file in the Folders view.');
    const text = where.rel ? `About ${where.alias}/${where.rel}: ` : `About the ${where.alias} folder: `;
    ChatPanel.showDraft(chatDeps, { text, focus: where.alias });
  });
  reg('kodeS.askAboutSelection', async () => {
    if (!(await ensureReady())) return;
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) return void ui.info('Select some code first.');
    const where = inFolder(editor.document.uri.fsPath);
    const ref = where ? `${where.alias}/${where.rel}` : editor.document.uri.fsPath;
    const { start, end } = editor.selection;
    const code = editor.document.getText(editor.selection);
    const lines = start.line === end.line ? `line ${start.line + 1}` : `lines ${start.line + 1}-${end.line + 1}`;
    const text = `About ${ref}, ${lines}:\n\`\`\`${editor.document.languageId}\n${code.length > 8000 ? `${code.slice(0, 8000)}\n…` : code}\n\`\`\`\n\n`;
    ChatPanel.showDraft(chatDeps, { text, focus: where?.alias });
  });
  reg('kodeS.renameChat', async (arg?: unknown) => {
    const id = chatArg(arg) ?? (await pickChat('Chat to rename'));
    const chat = id ? await chats.get(id) : undefined;
    if (!chat) return;
    const title = await ui.inputBox({ title: 'Rename chat', value: chat.title, validateInput: (v) => (v.trim() ? undefined : 'Enter a name.') });
    if (title?.trim()) await chats.update(chat.id, { title });
  });
  reg('kodeS.deleteChat', async (arg?: unknown, confirm?: unknown) => {
    const id = chatArg(arg) ?? (await pickChat('Chat to delete'));
    const chat = id ? await chats.get(id) : undefined;
    if (!chat) return false;
    if (confirm !== false && (await ui.modal(`Delete the chat "${chat.title}"?`, 'Its messages are deleted. Changes Claude made to your files stay.', 'Delete')) !== 'Delete') return false;
    await chats.delete(chat.id);
    return true;
  });
  reg('kodeS.stopChat', async (arg?: unknown) => {
    const id = chatArg(arg) ?? chats.runningIds()[0];
    if (id) await chats.cancel(id);
  });

  reg('kodeS.showRequests', () => vscode.commands.executeCommand('kodeS.requests.focus'));
  reg('kodeS.reviewRequest', (arg?: unknown) => requests.review(typeof arg === 'string' ? arg : undefined));
  reg('kodeS.showLog', () => log.show());

  log.line(`Kode-S activated. Kodespaces are saved in ${kodespacesDir}`);

  return {
    coordinator,
    chats,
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
    trees: { folders: foldersTree, agents: agentsTree, workflows: workflowsTree, features: featuresTree, chats: chatsTree, requests: requestsTree },
    decorations,
    statusText: () => ({ main: main.text, bell: coordinator.pendingRequests().length ? bell.text : undefined, tooltip: typeof main.tooltip === 'string' ? main.tooltip : undefined }),
    setAdapter: (a) => coordinator.setAdapter(a),
    network: () => network(true),
    downloadRuntime: (o) => ensureRuntime({ ...o, registry: config().get<string>('runtimeRegistry')?.trim() || undefined }),
    panels: {
      draftFeature: () => featureHandle(FeaturePanel.draft()),
      feature: (id) => featureHandle(FeaturePanel.get(id)),
      draftChat: () => chatHandle(ChatPanel.draftPanel()),
      chat: (id) => chatHandle(ChatPanel.get(id)),
      agent: (name) => {
        const p = AgentPanel.get(name);
        return p && { html: p.panel.webview.html, id: name, receive: (m) => p.receive(m), dispose: () => p.panel.dispose() };
      },
      workflow: (name) => {
        const p = WorkflowPanel.get(name);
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

function chatHandle(p: ChatPanel | undefined): PanelHandle | undefined {
  return p && { html: p.html, get id() { return p.id; }, receive: (m) => p.receive(m), dispose: () => p.panel.dispose() };
}

export async function deactivate(): Promise<void> {
  // Closing the window stops the agent and every process Kode-S started, then lets other
  // windows open this window's kodespace.
  await chatsRef?.cancelAll();
  await coordinatorRef?.dispose();
  kodespaceRef?.release();
}

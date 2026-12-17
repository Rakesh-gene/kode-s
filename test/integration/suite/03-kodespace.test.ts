import * as assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import * as vscode from 'vscode';
import { getApi, labels, ScriptedAgent, stub, waitFor, type Api } from './support';

const workspace = process.env.KODES_TEST_WORKSPACE!;

/** Git's object files are read-only, which the extension host's rmSync can't delete on Windows. */
function makeWritable(dir: string): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) makeWritable(p);
    else fs.chmodSync(p, 0o666);
  }
}

async function deletable(dir: string): Promise<void> {
  let last = '';
  try {
    await waitFor(() => {
      try {
        if (fs.existsSync(dir)) makeWritable(dir);
        fs.rmSync(dir, { recursive: true, force: true });
        return true;
      } catch (err) {
        last = (err as Error).message;
        return false;
      }
    }, 5000);
  } catch {
    throw new Error(`${dir} could not be deleted after it was removed from the kodespace: ${last}`);
  }
}
const outside = process.env.KODES_TEST_OUTSIDE!;

describe('M2: kodespace, agents, folder setup', () => {
  before(async () => {
    const api = await getApi();
    api.setAdapter(new ScriptedAgent([]));
  });

  it('creates a kodespace from the open workspace folder, stored in extension storage', async () => {
    const api = await getApi();
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.createKodespace', { name: 'calc', folders: [workspace] }), true);
    const ks = api.kodespace.current!;
    assert.strictEqual(ks.name, 'calc');
    assert.deepStrictEqual(Object.keys(ks.agents).sort(), ['assistant', 'coder', 'diagnoser', 'investigator', 'planner']);
    assert.ok(fs.existsSync(path.join(api.storageDir, 'kodespace.yaml')));
    assert.ok(!fs.existsSync(path.join(workspace, 'kodespace.yaml')));
  });

  it('the Folders tree lists the folder with its setup state, .claude badge and skills', async () => {
    const api = await getApi();
    const roots = await api.trees.folders.getChildren();
    assert.strictEqual(roots.length, 1);
    assert.strictEqual(String(roots[0].label), 'calc');
    assert.match(String(roots[0].description), /✗ not set up · \.claude/);
    // Under the folder: the setup step (until ready), its Claude configuration, then its files as the Explorer lists them.
    const kids = await labels(api, 'folders', roots[0]);
    assert.deepStrictEqual(kids, ['Set up commands… — needed for proof', 'Claude configuration — 1 skill', '.claude', 'CLAUDE.md', 'package.json', 'run-tests.js']);
    const config = (await api.trees.folders.getChildren(roots[0]))[1];
    assert.deepStrictEqual(await labels(api, 'folders', config), ['math-style — skill']);
  });

  it('browses a folder outside the workspace: hides files.exclude entries, opens files and shows new ones', async () => {
    const api = await getApi();
    fs.mkdirSync(path.join(outside, '.git'), { recursive: true });
    fs.writeFileSync(path.join(outside, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(outside, 'src'), { recursive: true });
    const appFile = path.join(outside, 'src', 'app.ts');
    fs.writeFileSync(appFile, 'export const app = 1;\n');
    await vscode.commands.executeCommand('kodeS.addFolder', [outside]);
    try {
      const root = (await api.trees.folders.getChildren()).find((n) => String(n.label) === 'outside')!;
      // .git is hidden by VS Code's default files.exclude, like in the Explorer.
      assert.deepStrictEqual(await labels(api, 'folders', root), ['Set up commands… — needed for proof', 'src', 'keep.txt']);
      const src = (await api.trees.folders.getChildren(root)).find((n) => String(n.label) === 'src')!;
      assert.strictEqual(src.contextValue, 'dir');
      const [app] = (await api.trees.folders.getChildren(src)) as (vscode.TreeItem & { label?: unknown })[];
      assert.strictEqual(String(app.label), 'app.ts');
      assert.strictEqual(app.contextValue, 'file');

      // Clicking a file opens it in an editor.
      const click = app.command!;
      await vscode.commands.executeCommand(click.command, ...(click.arguments ?? []));
      await waitFor(() => vscode.window.activeTextEditor?.document.uri.fsPath.toLowerCase() === appFile.toLowerCase(), 5000, 'app.ts open');
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      assert.strictEqual(String(await vscode.commands.executeCommand('kodeS.copyPath', app)).toLowerCase(), appFile.toLowerCase());
      assert.strictEqual(String(await vscode.commands.executeCommand('kodeS.copyPath', root)).toLowerCase(), outside.toLowerCase());

      // A file created outside VS Code (as an agent does) refreshes the expanded directory.
      const tree = api.trees.folders as unknown as vscode.TreeDataProvider<vscode.TreeItem>;
      const refreshed: (string | undefined)[] = [];
      const sub = tree.onDidChangeTreeData!((n) => refreshed.push(Array.isArray(n) ? undefined : n?.id));
      try {
        fs.writeFileSync(path.join(outside, 'src', 'new.ts'), '');
        await waitFor(() => refreshed.includes('file:outside:src'), 15000, 'src refreshed');
      } finally {
        sub.dispose();
      }
      assert.deepStrictEqual(await labels(api, 'folders', src), ['app.ts', 'new.ts']);
    } finally {
      await vscode.commands.executeCommand('kodeS.removeFolder', 'outside', false);
      fs.rmSync(path.join(outside, '.git'), { recursive: true, force: true });
      fs.rmSync(path.join(outside, 'src'), { recursive: true, force: true });
    }
  });

  it('marks files like the Explorer: Git letters and colors, dimmed ignored entries, live updates', async () => {
    const api = (await getApi()) as Api & { decorations: vscode.FileDecorationProvider & { onDidChangeFileDecorations: vscode.Event<vscode.Uri | vscode.Uri[] | undefined> } };
    const repo = path.join(process.env.KODES_TEST_TMP!, 'gitrepo');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: repo, stdio: 'ignore' });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    git('init', '-q', '.');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n*.log\n');
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'same.ts'), '');
    git('add', '.');
    git('commit', '-qm', 'init');
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const a = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'new.ts'), '');
    fs.mkdirSync(path.join(repo, 'dist'));
    fs.writeFileSync(path.join(repo, 'dist', 'out.js'), '');
    fs.writeFileSync(path.join(repo, 'debug.log'), '');
    const [alias] = (await vscode.commands.executeCommand('kodeS.addFolder', [repo])) as string[];
    const deco = async (rel: string) => {
      const d = await api.decorations.provideFileDecoration(vscode.Uri.file(path.join(repo, rel)).with({ scheme: 'kodes-file' }), new vscode.CancellationTokenSource().token);
      return d ? { badge: d.badge, color: (d.color as vscode.ThemeColor | undefined)?.id, tooltip: d.tooltip, propagate: d.propagate } : undefined;
    };
    try {
      const root = (await api.trees.folders.getChildren()).find((n) => String(n.label) === alias)! as vscode.TreeItem;
      assert.match(String((root.tooltip as vscode.MarkdownString).value), /marked from Git, as in the Explorer/);
      const kids = (await api.trees.folders.getChildren(root)) as vscode.TreeItem[];
      // Only Kode-S decorates the tree's items, so the Explorer never shows a second badge for workspace files.
      const src = kids.find((k) => k.label === 'src')!;
      assert.strictEqual(src.resourceUri!.scheme, 'kodes-file');
      assert.strictEqual(root.resourceUri!.scheme, 'kodes-file');

      assert.deepStrictEqual(await deco('src/app.ts'), { badge: 'M', color: 'gitDecoration.modifiedResourceForeground', tooltip: 'Modified', propagate: true });
      assert.deepStrictEqual(await deco('src/new.ts'), { badge: 'U', color: 'gitDecoration.untrackedResourceForeground', tooltip: 'Untracked', propagate: true });
      assert.strictEqual(await deco('src/same.ts'), undefined);
      assert.strictEqual(await deco('.gitignore'), undefined);
      const ignored = { badge: undefined, color: 'gitDecoration.ignoredResourceForeground', tooltip: 'Ignored', propagate: false };
      assert.deepStrictEqual(await deco('dist'), ignored);
      assert.deepStrictEqual(await deco('dist/out.js'), ignored);
      assert.deepStrictEqual(await deco('debug.log'), ignored);

      // Hovering a file shows the Explorer's tooltip: path • status.
      const app = ((await api.trees.folders.getChildren(src)) as vscode.TreeItem[]).find((k) => k.label === 'app.ts')!;
      const resolved = await (api.trees.folders as unknown as Required<vscode.TreeDataProvider<vscode.TreeItem>>).resolveTreeItem(app, app, new vscode.CancellationTokenSource().token);
      assert.match(String(resolved!.tooltip), /app\.ts • Modified$/);

      // Changed files offer Open Changes: VS Code's diff editor, last commit ↔ the file on disk.
      const srcKids = async () => (await api.trees.folders.getChildren(src)) as vscode.TreeItem[];
      const kind = async (name: string) => (await srcKids()).find((k) => k.label === name)?.contextValue;
      assert.strictEqual(await kind('app.ts'), 'file-changed');
      assert.strictEqual(await kind('new.ts'), 'file-changed');
      assert.strictEqual(await kind('same.ts'), 'file');
      const openDiff = async (name: string) => {
        assert.strictEqual(await vscode.commands.executeCommand('kodeS.openChanges', (await srcKids()).find((k) => k.label === name)), true);
        await waitFor(() => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff, 10000, `${name} diff open`);
        const tab = vscode.window.tabGroups.activeTabGroup.activeTab!;
        const input = tab.input as vscode.TabInputTextDiff;
        assert.strictEqual(input.original.scheme, 'kodes-git');
        assert.strictEqual(input.modified.fsPath.toLowerCase(), path.join(repo, 'src', name).toLowerCase());
        const original = (await vscode.workspace.openTextDocument(input.original)).getText();
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        return { label: tab.label, original };
      };
      assert.deepStrictEqual(await openDiff('app.ts'), { label: 'app.ts (HEAD ↔ Working Tree)', original: 'export const a = 1;\n' });
      // A new file compares with nothing, so all of it shows as added.
      assert.strictEqual((await openDiff('new.ts')).original, '');
      // An unchanged file has nothing to compare.
      const info = stub(api, 'info', () => undefined);
      try {
        assert.strictEqual(await vscode.commands.executeCommand('kodeS.openChanges', (await srcKids()).find((k) => k.label === 'same.ts')), false);
      } finally {
        info.restore();
      }

      // Staging (only .git changes) and an edit both update the letters, and the change is announced
      // for the file, so VS Code recolors its folders.
      const announced: string[] = [];
      const sub = api.decorations.onDidChangeFileDecorations((u) => {
        for (const x of [u ?? []].flat()) announced.push(x.path.toLowerCase());
      });
      const relisted: (string | undefined)[] = [];
      const treeSub = (api.trees.folders as unknown as vscode.TreeDataProvider<vscode.TreeItem>).onDidChangeTreeData!((n) => relisted.push(Array.isArray(n) ? undefined : n?.id));
      try {
        git('add', 'src/new.ts');
        await waitFor(async () => (await deco('src/new.ts'))?.badge === 'A', 15000, 'new.ts shown as added');
        assert.ok(announced.some((p) => p.endsWith('/src/new.ts')));
        fs.writeFileSync(path.join(repo, 'src', 'same.ts'), 'changed\n');
        await waitFor(async () => (await deco('src/same.ts'))?.badge === 'M', 15000, 'same.ts shown as modified');
        // The file just changed gains Open Changes: its directory is listed again.
        await waitFor(() => relisted.includes(src.id), 5000, 'src listed again');
        assert.strictEqual(await kind('same.ts'), 'file-changed');
      } finally {
        sub.dispose();
        treeSub.dispose();
      }
    } finally {
      await vscode.commands.executeCommand('kodeS.removeFolder', alias, false);
      // Removing the folder stops its watchers, so it can be deleted (Windows refuses while one is open).
      await deletable(repo);
    }
  });

  it('in a folder outside Git, dims what its .gitignore lists and marks no changes', async () => {
    const api = (await getApi()) as Api & { decorations: vscode.FileDecorationProvider };
    const plain = path.join(process.env.KODES_TEST_TMP!, 'plain');
    fs.mkdirSync(path.join(plain, 'out'), { recursive: true });
    fs.mkdirSync(path.join(plain, 'src'), { recursive: true });
    fs.writeFileSync(path.join(plain, '.gitignore'), 'out/\n*.tmp\n');
    fs.writeFileSync(path.join(plain, 'out', 'a.js'), '');
    fs.writeFileSync(path.join(plain, 'src', 'a.ts'), '');
    fs.writeFileSync(path.join(plain, 'x.tmp'), '');
    const [alias] = (await vscode.commands.executeCommand('kodeS.addFolder', [plain])) as string[];
    const color = async (rel: string) =>
      ((await api.decorations.provideFileDecoration(vscode.Uri.file(path.join(plain, rel)).with({ scheme: 'kodes-file' }), new vscode.CancellationTokenSource().token))?.color as vscode.ThemeColor | undefined)?.id;
    try {
      const root = (await api.trees.folders.getChildren()).find((n) => String(n.label) === alias)! as vscode.TreeItem;
      assert.match(String((root.tooltip as vscode.MarkdownString).value), /Not in a Git repository/);
      assert.strictEqual(await color('out'), 'gitDecoration.ignoredResourceForeground');
      assert.strictEqual(await color('out/a.js'), 'gitDecoration.ignoredResourceForeground');
      assert.strictEqual(await color('x.tmp'), 'gitDecoration.ignoredResourceForeground');
      assert.strictEqual(await color('src'), undefined);
      assert.strictEqual(await color('src/a.ts'), undefined);
    } finally {
      await vscode.commands.executeCommand('kodeS.removeFolder', alias, false);
      await deletable(plain);
    }
  });

  it('adds an outside folder and removes it without deleting anything', async () => {
    const api = await getApi();
    const aliases = (await vscode.commands.executeCommand('kodeS.addFolder', [outside])) as string[];
    assert.deepStrictEqual(aliases, ['outside']);
    assert.strictEqual(Object.keys(api.kodespace.current!.folders).length, 2);
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.removeFolder', 'outside', false), true);
    assert.strictEqual(Object.keys(api.kodespace.current!.folders).length, 1);
    assert.strictEqual(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
  });

  it('adds, edits and lists agents with models from the runtime', async () => {
    const api = (await getApi()) as Api & { panels: { agent(name?: string): { receive(m: unknown): Promise<unknown>; dispose(): void } | undefined } };
    // Add Agent opens one form: name, model, effort, description, instructions and limits together.
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.addAgent'), true);
    const form = api.panels.agent()!;
    const before = api.webviewTraffic.length;
    await form.receive({ type: 'ready' });
    // The model list offered came from the runtime (the scripted agent's listModels).
    const state = JSON.parse(api.webviewTraffic.slice(before).find((m) => m.includes('"efforts"'))!);
    assert.deepStrictEqual((state.models as { id: string }[]).map((m) => m.id), ['claude-opus-5-5', 'claude-sonnet-5-5']);
    assert.strictEqual(
      await form.receive({ type: 'save', form: { name: 'ui-coder', model: 'claude-sonnet-5-5', effort: 'medium', description: 'Frontend work', instructions: 'Follow docs/ui.md', budgetUsd: '', timeoutMinutes: '' } }),
      true,
    );
    form.dispose();
    const a = api.kodespace.current!.agents['ui-coder'];
    assert.deepStrictEqual({ model: a.model, effort: a.effort }, { model: 'claude-sonnet-5-5', effort: 'medium' });
    const rows = await labels(api, 'agents');
    assert.ok(rows.some((r) => r.startsWith('ui-coder — claude-sonnet-5-5 · medium')));
    const copy = await vscode.commands.executeCommand('kodeS.duplicateAgent', 'ui-coder');
    assert.strictEqual(copy, 'ui-coder-copy');
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.deleteAgent', 'ui-coder-copy', false), true);
  });

  it('the planner and diagnoser can not be deleted', async () => {
    const api = await getApi();
    const err = stub(api, 'error', () => undefined);
    try {
      assert.strictEqual(await vscode.commands.executeCommand('kodeS.deleteAgent', 'planner', false), false);
      assert.match(String(err.calls[0][0]), /planning/);
    } finally {
      err.restore();
    }
  });

  it('the Folder setup panel suggests npm commands (UI automation of the webview)', async () => {
    const api = await getApi();
    const before = api.webviewTraffic.length;
    await vscode.commands.executeCommand('kodeS.setUpFolder', 'calc');
    await waitFor(() => api.webviewTraffic.slice(before).some((m) => m.includes('"type":"state"') && m.includes('"kind":"npm"')), 20000, 'setup panel state');
    const state = JSON.parse(api.webviewTraffic.slice(before).find((m) => m.includes('"kind":"npm"'))!);
    const names = (state.rows as { name: string }[]).map((r) => r.name);
    assert.ok(names.includes('build') && names.includes('test') && names.includes('install'));
    assert.strictEqual(state.claude.skills[0], 'math-style');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  });

  it('saves a reviewed setup outside the folder; the tree shows it ready', async () => {
    const api = await getApi();
    const node = process.execPath;
    await (api.kodespace as unknown as { writeSetup(a: string, s: unknown): Promise<void> }).writeSetup('calc', {
      commands: {
        build: { run: [node, '-e', 'process.exit(0)'] },
        test: { run: [node, 'run-tests.js'], report: 'reports/tests.json', timeout_seconds: 60 },
      },
      verify: ['build', 'test'],
    });
    assert.ok(fs.existsSync(path.join(api.storageDir, 'setup', 'calc.yaml')));
    assert.ok(!fs.readdirSync(workspace).some((f) => f.endsWith('.yaml')));
    await waitFor(async () => String((await api.trees.folders.getChildren())[0].description).startsWith('✓ ready'), 5000, 'ready state');
  });

  it('the setup panel shows the project map, the context sizes, and collects the test inventory', async () => {
    const api = (await getApi()) as Api & { panels: { setup(alias: string): { html: string; receive(m: unknown): Promise<unknown>; dispose(): void } | undefined } };
    const before = api.webviewTraffic.length;
    await vscode.commands.executeCommand('kodeS.setUpFolder', 'calc');
    const panel = api.panels.setup('calc')!;
    // The page script compiles and uses no inline style attributes (the CSP blocks them).
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(panel.html)![1];
    assert.doesNotThrow(() => new vm.Script(script));
    assert.ok(!/ style="/.test(panel.html.replace(/<style[\s\S]*?<\/style>/, '')));
    await panel.receive({ type: 'ready' });
    const context = () => api.webviewTraffic.slice(before).map((m) => JSON.parse(m)).filter((m) => m.type === 'context');
    await waitFor(() => context().length > 0, 20000, 'project context');
    const first = context()[0];
    assert.ok(first.map.files >= 2, `files indexed: ${first.map.files}`);
    assert.deepStrictEqual(first.reportCommands, ['test']);
    assert.ok(first.sizes.some((s: { name: string }) => s.name === 'CLAUDE.md'));
    assert.ok(first.sizes.some((s: { name: string }) => s.name === 'skill: math-style'));

    await panel.receive({ type: 'collect' });
    await waitFor(() => context().some((m) => m.inventory?.some((i: { command: string; source: string }) => i.command === 'test' && i.source === 'collected')), 30000, 'collected inventory');
    panel.dispose();
  });

  it('saves kodespaces by name: another one can be created, the first reopened with its setup, and one deleted', async () => {
    const api = await getApi();
    const calcId = api.kodespace.currentId!;
    const calcDir = api.storageDir;
    assert.ok(calcId && calcDir.endsWith(calcId));

    // Creating another kodespace keeps the first one saved.
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.createKodespace', { name: 'scratch', folders: [] }), true);
    const scratchId = api.kodespace.currentId!;
    assert.notStrictEqual(scratchId, calcId);
    assert.strictEqual(api.kodespace.current!.name, 'scratch');
    assert.strictEqual((await api.trees.folders.getChildren()).filter((n) => n.contextValue === 'folder').length, 0);
    const saved = await api.kodespace.list();
    assert.deepStrictEqual(saved.map((k) => k.name).sort(), ['calc', 'scratch']);
    assert.ok(saved.every((k) => k.dir.startsWith(path.dirname(calcDir))));

    // Add Folder offers the window's open folders first, with Browse… for any other folder.
    const pick = stub(api, 'pickMany', (items: unknown) => (items as { path?: string }[]).filter(() => true));
    const browse = stub(api, 'openFolders', () => [vscode.Uri.file(outside)]);
    const alias = stub(api, 'inputBox', (o: unknown) => (o as { value: string }).value);
    try {
      const added = (await vscode.commands.executeCommand('kodeS.addFolder')) as string[];
      // VS Code spells the drive letter in lower case; compare paths the way Windows does.
      const key = (p: string) => path.resolve(p).toLowerCase();
      const offered = (pick.calls[0][0] as { label: string; path?: string }[]).map((i) => (i.path ? key(i.path) : i.label));
      assert.deepStrictEqual(offered, [key(workspace), '$(folder-opened) Browse for another folder…']);
      assert.strictEqual(browse.calls.length, 1);
      assert.strictEqual(added.length, 2);
      assert.deepStrictEqual(Object.values(api.kodespace.current!.folders).map((f) => key(f.path)).sort(), [workspace, outside].map(key).sort());
      // With every open folder already added, Add Folder goes straight to the folder dialog.
      pick.calls.length = 0;
      browse.calls.length = 0;
      await vscode.commands.executeCommand('kodeS.addFolder');
      assert.strictEqual(pick.calls.length, 0);
      assert.strictEqual(browse.calls.length, 1);
    } finally {
      pick.restore();
      browse.restore();
      alias.restore();
    }

    // Reopening the first brings back its folders, setup and storage.
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.openKodespace', calcId), true);
    assert.strictEqual(api.kodespace.current!.name, 'calc');
    assert.strictEqual(api.storageDir, calcDir);
    await waitFor(async () => String((await api.trees.folders.getChildren())[0]?.description).startsWith('✓ ready'), 5000, 'calc reopened ready');

    // Deleting removes only that kodespace's own data.
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.deleteKodespace', scratchId, false), true);
    assert.deepStrictEqual((await api.kodespace.list()).map((k) => k.name), ['calc']);
    assert.ok(fs.existsSync(path.join(calcDir, 'setup', 'calc.yaml')));

    // Close leaves it saved; Open brings it back.
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.closeKodespace'), true);
    assert.strictEqual(api.kodespace.current, undefined);
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.openKodespace', calcId), true);
    assert.strictEqual(api.kodespace.current!.name, 'calc');
  });
});

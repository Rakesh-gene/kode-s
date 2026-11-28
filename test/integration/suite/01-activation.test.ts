import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { getApi } from './support';

describe('M0: skeleton', () => {
  it('activates in the Extension Development Host and returns its API', async () => {
    const api = await getApi();
    assert.ok(api.coordinator);
    assert.ok(api.storageDir.length > 0);
    assert.ok(api.log.lines.some((l) => l.includes('Kode-S activated')));
  });

  it('registers every command from the manifest', async () => {
    const all = await vscode.commands.getCommands(true);
    const pkg = vscode.extensions.getExtension('RakeshRajaiah.kode-s')!.packageJSON as { contributes: { commands: { command: string }[] } };
    for (const c of pkg.contributes.commands) assert.ok(all.includes(c.command), `missing command ${c.command}`);
  });

  it('declares untrusted workspaces as unsupported', () => {
    const pkg = vscode.extensions.getExtension('RakeshRajaiah.kode-s')!.packageJSON as { capabilities: { untrustedWorkspaces: { supported: boolean } } };
    assert.strictEqual(pkg.capabilities.untrustedWorkspaces.supported, false);
  });

  it('shows "not connected" in the status bar until credentials are set', async () => {
    const api = await getApi();
    assert.strictEqual(api.credentials.isConnected(), false);
    assert.match(api.statusText().main, /not connected/);
  });

  it('opens the Kode-S views', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.kodeS');
    await vscode.commands.executeCommand('kodeS.folders.focus');
    await vscode.commands.executeCommand('kodeS.showLog');
  });
});

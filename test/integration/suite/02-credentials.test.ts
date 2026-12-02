import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { getApi, stub, waitFor } from './support';

export const TEST_KEY = 'sk-ant-api03-INTEGRATIONTESTKEY0123456789abcdefXYZ';

describe('M1: credentials', () => {
  it('Check Setup without credentials reports a distinct, actionable message', async () => {
    const api = await getApi();
    const err = stub(api, 'error', () => undefined);
    try {
      const r = (await vscode.commands.executeCommand('kodeS.checkSetup')) as { kind: string; message: string };
      assert.strictEqual(r.kind, 'no-credentials');
      assert.match(r.message, /Connect to Claude/);
    } finally {
      err.restore();
    }
  });

  it('the masked input stores the key only in secret storage', async () => {
    const api = await getApi();
    const pick = stub(api, 'pick', (items) => (items as { label: string }[]).find((i) => i.label === 'API key'));
    const input = stub(api, 'inputBox', () => TEST_KEY);
    const warn = stub(api, 'warn', () => undefined);
    const info = stub(api, 'info', () => undefined);
    try {
      const ok = await vscode.commands.executeCommand('kodeS.connect');
      assert.strictEqual(ok, true);
      const opts = input.calls[0][0] as { password?: boolean };
      assert.strictEqual(opts.password, true, 'the key input must be masked');
      assert.ok(api.credentials.hasApiKey());
      assert.ok(api.credentials.isConnected());
      // The key is not a setting.
      assert.ok(!JSON.stringify(vscode.workspace.getConfiguration('kodeS')).includes(TEST_KEY));
      await waitFor(() => !/not connected/.test(api.statusText().main), 5000, 'status bar update');
    } finally {
      pick.restore();
      input.restore();
      warn.restore();
      info.restore();
    }
  });

  it('the key survives a reload (it is read back from secret storage)', async () => {
    const api = await getApi();
    await api.credentials.load();
    assert.ok(api.credentials.hasApiKey());
    assert.strictEqual(api.credentials.env()?.ANTHROPIC_API_KEY, TEST_KEY);
  });

  it('Update API Key replaces the saved key without asking for the provider again', async () => {
    const api = await getApi();
    const NEW_KEY = 'sk-ant-api03-UPDATEDINTEGRATIONKEY9876543210zyxw';
    const pick = stub(api, 'pick', () => undefined);
    let input = stub(api, 'inputBox', () => NEW_KEY);
    try {
      assert.strictEqual(await vscode.commands.executeCommand('kodeS.updateApiKey', { skipCheck: true }), true);
      assert.strictEqual(pick.calls.length, 0, 'Update API Key must go straight to the key');
      const opts = input.calls[0][0] as { password?: boolean; title?: string };
      assert.strictEqual(opts.password, true, 'the key input must be masked');
      assert.match(opts.title ?? '', /Update/);
      assert.strictEqual(api.credentials.env()?.ANTHROPIC_API_KEY, NEW_KEY);
      // Escape keeps the saved key.
      input.restore();
      input = stub(api, 'inputBox', () => undefined);
      assert.strictEqual(await vscode.commands.executeCommand('kodeS.updateApiKey', { skipCheck: true }), false);
      assert.strictEqual(api.credentials.env()?.ANTHROPIC_API_KEY, NEW_KEY);
    } finally {
      pick.restore();
      input.restore();
      await vscode.commands.executeCommand('kodeS.updateApiKey', { apiKey: TEST_KEY, skipCheck: true });
    }
    assert.strictEqual(api.credentials.env()?.ANTHROPIC_API_KEY, TEST_KEY);
  });

  it('Settings and the Folders menu offer Update API Key', () => {
    const pkg = vscode.extensions.getExtension('RakeshRajaiah.kode-s')!.packageJSON as {
      contributes: { configuration: { properties: Record<string, { markdownDescription?: string }> }; menus: Record<string, { command: string; when: string }[]> };
    };
    assert.match(pkg.contributes.configuration.properties['kodeS.provider'].markdownDescription ?? '', /\(command:kodeS\.updateApiKey\)/);
    const item = pkg.contributes.menus['view/title'].find((m) => m.command === 'kodeS.updateApiKey');
    assert.ok(item && /view == kodeS\.folders/.test(item.when) && /kodeS\.hasApiKey/.test(item.when));
  });

  it('the key can be removed, and set again', async () => {
    const api = await getApi();
    const info = stub(api, 'info', () => undefined);
    try {
      assert.strictEqual(await vscode.commands.executeCommand('kodeS.removeApiKey', { confirm: false }), true);
      assert.strictEqual(api.credentials.hasApiKey(), false);
      assert.strictEqual(api.credentials.isConnected(), false);
      assert.strictEqual(await vscode.commands.executeCommand('kodeS.connect', { apiKey: TEST_KEY, skipCheck: true }), true);
      assert.ok(api.credentials.isConnected());
    } finally {
      info.restore();
    }
  });
});

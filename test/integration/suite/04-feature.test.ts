import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getApi, labels, ScriptedAgent, stub, waitFor, type Api, type Script } from './support';

const TEST_ID = 'multiply multiplies two numbers';
const SPEC = {
  title: 'Multiply',
  change: 'add-multiply',
  why: 'The calculator has no multiplication, so users have to repeat additions to get a product.',
  criteria: [{ id: 'C1', name: 'Multiply returns the product', capability: 'calculator', text: 'multiply(a, b) SHALL return a*b.', scenarios: [{ name: 'Two numbers', when: ['multiply(3, 4) is called'], then: ['it returns 12'] }] }],
  tasks: [{ id: 'T1', folder: 'calc', agent: 'coder', title: 'Add multiply', instructions: 'Add multiply and its test.' }],
  proofs: [{ criterion: 'C1', folder: 'calc', command: 'test', kind: 'integration', tests: [TEST_ID] }],
};

/** The Features view group that lists the feature. */
async function groupOf(api: Api, featureId: string): Promise<string | undefined> {
  for (const g of await api.trees.features.getChildren()) {
    const kids = await api.trees.features.getChildren(g);
    if (kids.some((k) => (k as { featureId?: string }).featureId === featureId)) return String(g.label);
  }
  return undefined;
}

const plan: Script = async (ctl) => {
  const d = await ctl.ask({ kind: 'question', questions: [{ question: 'Integers only?', options: [{ label: 'Yes' }, { label: 'No' }] }] });
  return { finalMessage: `Answer was ${JSON.stringify(d.answers)}\n\`\`\`json\n${JSON.stringify(SPEC)}\n\`\`\``, costUsd: 0.12 };
};
const impl =
  (value: string, askPermission = false): Script =>
  async (ctl) => {
    if (askPermission) {
      const d = await ctl.ask({ kind: 'permission', toolName: 'Bash', input: { command: 'npx eslint --fix .' }, reason: 'not a declared command' });
      if (d.type !== 'allow-once') throw new Error(`expected allow-once, got ${d.type}`);
    }
    fs.writeFileSync(path.join(ctl.spec.folder, 'impl.json'), JSON.stringify({ multiply: value }));
    return { finalMessage: `HANDOFF: multiply is ${value}`, costUsd: 0.3 };
  };

async function waitStatus(api: Api, id: string, status: string, timeout = 60000): Promise<void> {
  await waitFor(async () => (await api.coordinator.getFeature(id))?.status === status && api.coordinator.activeFeatureId === undefined, timeout, `status ${status}`);
}

describe('M5–M7: a feature from description to passed, through the UI', () => {
  let api: Api;
  let restore: (() => void)[] = [];

  beforeEach(async () => {
    api = await getApi();
    // Notifications are answered "Review"/"Open"; the question form and the modal are clicked by the stubs below.
    const info = stub(api, 'info', (_msg, ...items) => ((items as string[]).includes('Review') ? 'Review' : undefined));
    const warn = stub(api, 'warn', () => undefined);
    const pick = stub(api, 'pick', (items) => (items as { label: string }[]).find((i) => i.label === 'Yes'));
    const modal = stub(api, 'modal', () => 'Allow once');
    restore = [info.restore, warn.restore, pick.restore, modal.restore];
  });
  afterEach(async function () {
    restore.forEach((r) => r());
    if (this.currentTest?.state === 'failed') {
      console.log('--- Kode-S log tail:\n' + api.log.lines.slice(-40).join(''));
      console.log('--- active:', api.coordinator.activeFeatureId, 'pending:', JSON.stringify(api.coordinator.pendingRequests()));
    }
  });

  it('plans with a question, shows the spec, approves, implements with a permission request, proves and passes', async () => {
    const agent = new ScriptedAgent([plan, impl('correct', true)]);
    api.setAdapter(agent);

    const before = api.webviewTraffic.length;
    const id = (await vscode.commands.executeCommand('kodeS.newFeature', { description: 'Add a multiply(a, b) function', budgetUsd: 5 })) as string;
    assert.ok(id);
    await waitStatus(api, id, 'awaiting-approval');
    assert.match(String(agent.runs.length), /1/);
    assert.strictEqual(agent.runs[0].mode, 'read-only');

    // The Spec tab received the spec with the proof kind.
    await waitFor(() => api.webviewTraffic.slice(before).some((m) => m.includes('"type":"state"') && m.includes('"title":"Multiply"')), 10000, 'spec in webview');
    const state = JSON.parse(api.webviewTraffic.slice(before).reverse().find((m) => m.includes('"title":"Multiply"'))!);
    assert.strictEqual(state.spec.proofs[0].kind, 'integration');
    assert.strictEqual(state.feature.status, 'awaiting-approval');

    // The Features tree lists it under "Needs you".
    assert.ok((await labels(api, 'features')).some((l) => l.startsWith('Needs you')));

    await vscode.commands.executeCommand('kodeS.approveSpec', id);
    assert.strictEqual((await api.coordinator.getFeature(id))!.status, 'approved');
    assert.strictEqual(agent.runs.length, 1, 'approving does not start work');

    // The first modal is closed without a choice: the request must stay pending.
    let modalCalls = 0;
    api.ui.modal = () => Promise.resolve(modalCalls++ === 0 ? undefined : 'Allow once');
    await vscode.commands.executeCommand('kodeS.implement', id);
    await waitFor(() => modalCalls === 1 && api.coordinator.pendingRequests().length === 1, 20000, 'closed modal');
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(api.coordinator.pendingRequests().length, 1, 'a closed modal decides nothing');
    assert.match(api.statusText().bell ?? '', /1 request/);
    // The user reopens it from the status bar / Requests view and allows it.
    await vscode.commands.executeCommand('kodeS.reviewRequest');
    await waitStatus(api, id, 'passed');
    const f = (await api.coordinator.getFeature(id))!;
    assert.strictEqual(f.proof?.passed, true);
    assert.strictEqual(f.proof?.proofs[0].kind, 'integration');
    assert.ok(Math.abs(f.costUsd - 0.42) < 1e-6, `cost ${f.costUsd}`);
    assert.ok(Math.abs(f.costUsd - f.runs.reduce((s, r) => s + r.costUsd, 0)) < 1e-6);

    // The permission request went through notification → Review → modal → Allow once.
    const decided = api.coordinator.allRequests().filter((r) => r.decision?.type === 'allow-once');
    assert.strictEqual(decided.length, 1);
    assert.strictEqual(api.coordinator.pendingRequests().length, 0);
    assert.ok((await labels(api, 'requests')).some((l) => l.includes('Bash') && l.includes('Allowed once')));
    // It waits for your review under Needs you until you accept it; then it is done.
    assert.strictEqual(f.review, 'pending');
    assert.strictEqual(await groupOf(api, id), 'Needs you');
    await vscode.commands.executeCommand('kodeS.accept', id);
    assert.strictEqual((await api.coordinator.getFeature(id))!.review, 'accepted');
    assert.strictEqual(await groupOf(api, id), 'Done');
    assert.ok((await labels(api, 'features')).some((l) => l.startsWith('Done')));
  });

  it('repairs a failing proof to a pass', async () => {
    const diagnose: Script = async () => ({ finalMessage: JSON.stringify({ diagnosis: 'returns the sum', strategy: 'compute the product', folder: 'calc', instructions: 'use *' }), costUsd: 0.05 });
    const agent = new ScriptedAgent([plan, impl('wrong'), diagnose, impl('correct')]);
    api.setAdapter(agent);
    const id = (await vscode.commands.executeCommand('kodeS.newFeature', { description: 'Multiply again', budgetUsd: 5 })) as string;
    await waitStatus(api, id, 'awaiting-approval');
    await vscode.commands.executeCommand('kodeS.approveSpec', id);
    await vscode.commands.executeCommand('kodeS.implement', id);
    await waitStatus(api, id, 'passed');
    assert.deepStrictEqual(agent.runs.map((r) => `${r.agent.name}:${r.mode}`), ['planner:read-only', 'coder:write', 'diagnoser:read-only', 'coder:write']);
  });

  it('cancel stops a running feature', async () => {
    const slow: Script = (ctl) => new Promise((resolve) => ctl.signal.addEventListener('abort', () => resolve({ finalMessage: '' })));
    api.setAdapter(new ScriptedAgent([slow]));
    const id = (await vscode.commands.executeCommand('kodeS.newFeature', { description: 'Something slow', budgetUsd: 5 })) as string;
    await waitFor(() => api.coordinator.activeFeatureId === id, 10000, 'planning to start');
    await vscode.commands.executeCommand('kodeS.cancel', id);
    await waitStatus(api, id, 'cancelled');
  });
});

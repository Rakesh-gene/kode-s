import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import * as vscode from 'vscode';
import { getApi, labels, ScriptedAgent, stub, waitFor, type Api, type Script } from './support';

interface Handle {
  html: string;
  id?: string;
  receive(m: unknown): Promise<unknown>;
  dispose(): void;
}
type PanelApi = Api & {
  panels: { draftFeature(): Handle | undefined; feature(id: string): Handle | undefined; agent(name?: string): Handle | undefined; workflow(name?: string): Handle | undefined };
  kodespace: {
    current?: {
      agents: Record<string, { model: string; effort: string; description?: string; instructions?: string; tools?: string[]; mcp?: string[] }>;
      workflows?: Record<string, Record<string, unknown>>;
      mcp_servers?: Record<string, Record<string, unknown>>;
    };
  };
};

const TEST_ID = 'multiply multiplies two numbers';
const SPEC = {
  title: 'Multiply via chat',
  summary: 'Add multiply(a, b).',
  change: 'add-multiply',
  why: 'The calculator has no multiplication, so users have to repeat additions to get a product.',
  criteria: [{ id: 'C1', name: 'Multiply returns the product', capability: 'calculator', text: 'multiply(a, b) SHALL return a*b.', scenarios: [{ name: 'Two numbers', when: ['multiply(3, 4) is called'], then: ['it returns 12'] }] }],
  tasks: [{ id: 'T1', folder: 'calc', agent: 'coder', title: 'Add multiply', instructions: 'Add multiply and its test.' }],
  proofs: [{ criterion: 'C1', folder: 'calc', command: 'test', kind: 'integration', tests: [TEST_ID] }],
};

const plan =
  (ask: boolean): Script =>
  async (ctl) => {
    let note = '';
    if (ask) {
      const d = await ctl.ask({ kind: 'question', questions: [{ question: 'Integers only?', options: [{ label: 'Yes' }, { label: 'No' }] }] });
      note = `Answer was ${JSON.stringify(d.answers)}\n`;
    }
    return { finalMessage: `${note}\`\`\`json\n${JSON.stringify(SPEC)}\n\`\`\``, costUsd: 0.1 };
  };
const impl =
  (value: string, askPermission = false): Script =>
  async (ctl) => {
    if (askPermission) {
      const d = await ctl.ask({ kind: 'permission', toolName: 'Bash', input: { command: 'npx eslint --fix .' }, reason: 'not a declared command' });
      if (d.type !== 'allow-once') throw new Error(`expected allow-once, got ${d.type}`);
    }
    fs.writeFileSync(path.join(ctl.spec.folder, 'impl.json'), JSON.stringify({ multiply: value }));
    return { finalMessage: `HANDOFF: multiply is ${value}`, costUsd: 0.2 };
  };
const diagnose =
  (strategy: string): Script =>
  async () => ({ finalMessage: JSON.stringify({ diagnosis: 'multiply is wrong', strategy, folder: 'calc', instructions: 'use *' }), costUsd: 0.05 });

/** The latest `state` message the chat page received for this feature. */
function lastState(api: Api, id: string): Record<string, any> | undefined {
  for (let i = api.webviewTraffic.length - 1; i >= 0; i--) {
    const m = JSON.parse(api.webviewTraffic[i]);
    if (m.type === 'state' && m.feature?.id === id) return m;
  }
  return undefined;
}

/** Extracts the page script and compiles it, so a syntax error can't ship as a blank panel. */
function compilePageScript(html: string): void {
  const m = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, 'page has a nonce script');
  assert.doesNotThrow(() => new vm.Script(m![1]), 'page script compiles');
  assert.ok(!/ style="/.test(html.replace(/<style[\s\S]*?<\/style>/, '')), 'no inline style attributes (blocked by the CSP)');
}

async function idle(api: Api, id: string, status: string, timeout = 60000): Promise<void> {
  await waitFor(async () => (await api.coordinator.getFeature(id))?.status === status && api.coordinator.activeFeatureId === undefined, timeout, `status ${status}`);
}

describe('Feature chat: describe → questions → spec sheet → approve → implement → fix, all in the chat', () => {
  let api: PanelApi;
  let restore: (() => void)[] = [];

  beforeEach(async () => {
    api = (await getApi()) as PanelApi;
    await waitFor(() => api.coordinator.activeFeatureId === undefined, 30000, 'idle');
    // Decisions must come from the chat: the quick-pick form and the modal must not be used.
    const info = stub(api, 'info', () => undefined);
    const warn = stub(api, 'warn', () => undefined);
    const pick = stub(api, 'pick', () => {
      throw new Error('the quick pick must not be used');
    });
    const modal = stub(api, 'modal', () => {
      throw new Error('the modal must not be used');
    });
    restore = [info.restore, warn.restore, pick.restore, modal.restore];
  });
  afterEach(async function () {
    restore.forEach((r) => r());
    if (this.currentTest?.state === 'failed') console.log('--- Kode-S log tail:\n' + api.log.lines.slice(-40).join(''));
  });

  it('New Feature opens a chat; the description, answers, approval and permission are all given there', async () => {
    const agent = new ScriptedAgent([plan(true), impl('correct', true)]);
    api.setAdapter(agent);

    assert.strictEqual(await vscode.commands.executeCommand('kodeS.newFeature'), undefined, 'no feature before the description is sent');
    const chat = api.panels.draftFeature();
    assert.ok(chat, 'a draft chat is open');
    compilePageScript(chat.html);
    await chat.receive({ type: 'ready' });
    const draft = api.webviewTraffic.map((t) => JSON.parse(t)).reverse().find((m) => m.type === 'state' && m.draft);
    assert.strictEqual(draft.composer.mode, 'describe');

    await chat.receive({ type: 'send', text: 'Add a multiply(a, b) function', budgetUsd: 4 });
    const id = chat.id!;
    assert.ok(id, 'sending the description created the feature');
    assert.strictEqual(api.panels.feature(id)?.html, chat.html, 'the chat is now the feature panel');
    assert.strictEqual(api.panels.draftFeature(), undefined);

    // Claude's question appears in the chat and is answered there.
    await waitFor(() => (lastState(api, id)?.requests ?? []).some((r: { kind: string }) => r.kind === 'question'), 20000, 'question in chat');
    const q = lastState(api, id)!.requests[0];
    assert.strictEqual(q.questions[0].question, 'Integers only?');
    await chat.receive({ type: 'decide', requestId: q.id, decision: { type: 'answer', answers: { 'Integers only?': 'Yes' } } });

    // The spec sheet waits for approval; the message box now asks for changes.
    await idle(api, id, 'awaiting-approval');
    // The state sent after the run ended (one sent while it was running shows the spec, but busy).
    await waitFor(() => lastState(api, id)?.spec?.title === SPEC.title && lastState(api, id)?.busy === false, 10000, 'spec sheet in chat');
    let s = lastState(api, id)!;
    assert.strictEqual(s.composer.mode, 'feedback');
    assert.strictEqual(s.feature.budgetUsd, 4);
    assert.strictEqual(agent.runs.length, 1, 'nothing is implemented before approval');

    await chat.receive({ type: 'approve' });
    assert.strictEqual((await api.coordinator.getFeature(id))!.status, 'approved');
    assert.strictEqual(agent.runs.length, 1, 'approving does not start work');

    await chat.receive({ type: 'implement' });
    await waitFor(() => (lastState(api, id)?.requests ?? []).some((r: { kind: string }) => r.kind === 'permission'), 20000, 'permission in chat');
    s = lastState(api, id)!;
    assert.strictEqual(s.composer.mode, 'disabled', 'the message box is off while Claude works');
    const p = s.requests.find((r: { kind: string }) => r.kind === 'permission');
    assert.strictEqual(p.toolName, 'Bash');
    assert.match(p.summary, /eslint/);
    // A malformed decision is ignored; the request stays pending.
    await chat.receive({ type: 'decide', requestId: p.id, decision: { type: 'answer', answers: { x: 'y' } } });
    assert.strictEqual(api.coordinator.pendingRequests().length, 1);
    await chat.receive({ type: 'decide', requestId: p.id, decision: { type: 'allow-once' } });

    await idle(api, id, 'passed');
    // The transcript the chat shows includes the user's message, Claude's activity and the decisions.
    // (The first entries arrive in the chat's initial `activityAll` batch, later ones live.)
    const activity = api.webviewTraffic
      .map((t) => JSON.parse(t))
      .flatMap((m) => (m.type === 'activity' ? [m.entry] : m.type === 'activityAll' ? m.entries : []));
    assert.ok(activity.some((e) => e.kind === 'user' && e.text === 'Add a multiply(a, b) function'));
    assert.ok(activity.some((e) => e.kind === 'request' && /Allowed once/.test(e.text)));
    assert.ok(activity.some((e) => e.kind === 'command' && /C1 .*passed/.test(e.text)));
    chat.dispose();
  });

  it('a failure is fixed from the chat: only a diagnosis and a fix run, guided by the note', async () => {
    const agent = new ScriptedAgent([
      plan(false),
      impl('wrong'),
      diagnose('swap the operands'),
      impl('wrong'),
      diagnose('use a lookup table'),
      impl('wrong'),
      diagnose('rewrite with bigint'),
      impl('wrong'),
      diagnose('multiply with the star operator'),
      impl('correct'),
    ]);
    api.setAdapter(agent);
    const id = (await vscode.commands.executeCommand('kodeS.newFeature', { description: 'Multiply, fixed from chat', budgetUsd: 5 })) as string;
    const chat = api.panels.feature(id)!;
    await idle(api, id, 'awaiting-approval');
    await chat.receive({ type: 'approve' });
    await chat.receive({ type: 'implement' });
    await idle(api, id, 'failed');
    await waitFor(() => lastState(api, id)?.composer?.mode === 'fix', 10000, 'fix mode');
    assert.strictEqual(lastState(api, id)!.canFix, true);

    const before = agent.runs.length;
    await chat.receive({ type: 'send', text: 'multiply must use * not +' });
    await idle(api, id, 'passed');
    assert.deepStrictEqual(agent.runs.slice(before).map((r) => `${r.agent.name}:${r.mode}`), ['diagnoser:read-only', 'coder:write']);
    assert.ok(agent.runs.slice(before).every((r) => r.prompt.includes('multiply must use * not +') && r.prompt.includes('Failures to fix (only these)')));
    chat.dispose();
  });

  it('the spec sheet opens the spec as an OpenSpec change and exports it into a folder on request', async () => {
    api.setAdapter(new ScriptedAgent([plan(false)]));
    const id = (await vscode.commands.executeCommand('kodeS.newFeature', { description: 'Multiply for OpenSpec', budgetUsd: 2 })) as string;
    const chat = api.panels.feature(id)!;
    await idle(api, id, 'awaiting-approval');
    assert.match(chat.html, /send\('openSpec'\)/);
    assert.match(chat.html, /send\('exportOpenSpec'\)/);

    // Open as OpenSpec: the copy Kode-S keeps in its storage, never in the folder.
    await chat.receive({ type: 'openSpec' });
    await waitFor(() => /[\\/]openspec[\\/]changes[\\/]add-multiply[\\/]proposal\.md$/.test(vscode.window.activeTextEditor?.document.uri.fsPath ?? ''), 10000, 'proposal.md open');
    assert.ok(vscode.window.activeTextEditor!.document.uri.fsPath.startsWith(api.storageDir));
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');

    // Export: written into openspec/changes/<change>/ of the folder chosen.
    const workspace = process.env.KODES_TEST_WORKSPACE!;
    const target = (await vscode.commands.executeCommand('kodeS.exportOpenSpec', id, { folder: 'calc', overwrite: true })) as string;
    try {
      assert.strictEqual(target, path.join(workspace, 'openspec', 'changes', 'add-multiply'));
      const read = (rel: string) => fs.readFileSync(path.join(target, ...rel.split('/')), 'utf8');
      assert.deepStrictEqual(fs.readdirSync(target).sort(), ['design.md', 'proposal.md', 'specs', 'tasks.md']);
      assert.match(read('proposal.md'), /^# Proposal: Multiply via chat\n\n## Why\nThe calculator has no multiplication.*\n\n## What Changes\n/);
      assert.strictEqual(
        read('specs/calculator/spec.md'),
        '# Delta for Calculator\n\n## ADDED Requirements\n\n### Requirement: Multiply returns the product\nmultiply(a, b) SHALL return a*b.\n\n#### Scenario: Two numbers\n- **WHEN** multiply(3, 4) is called\n- **THEN** it returns 12\n',
      );
      assert.match(read('tasks.md'), /- \[ \] 1\.1 Add multiply \(`calc`, agent `coder`\)/);
    } finally {
      fs.rmSync(path.join(workspace, 'openspec'), { recursive: true, force: true });
    }
    await vscode.commands.executeCommand('kodeS.cancel', id);
    chat.dispose();
  });

  it('nothing to build stops after one planning run; Cancel feature (chat or tree) moves it to Done', async () => {
    const nothing: Script = async () => ({
      finalMessage: '```json\n' + JSON.stringify({ ...SPEC, title: 'Multiply exists already', summary: 'multiply already exists and is tested', tasks: [] }) + '\n```',
      costUsd: 0.05,
    });
    const agent = new ScriptedAgent([nothing]);
    api.setAdapter(agent);
    const id = (await vscode.commands.executeCommand('kodeS.newFeature', { description: 'Multiply once more', budgetUsd: 2 })) as string;
    const chat = api.panels.feature(id)!;
    await idle(api, id, 'blocked');
    assert.strictEqual(agent.runs.length, 1, 'no paid correction runs');
    const reason = 'Claude found nothing to build. multiply already exists and is tested. Cancel the feature, or re-plan with feedback.';
    assert.strictEqual((await api.coordinator.getFeature(id))!.reason, reason);
    // The spec.json watcher re-checks the spec Kode-S just wrote; that must keep the reason.
    await (api.coordinator as unknown as { specChanged(id: string): Promise<void> }).specChanged(id);
    await new Promise((r) => setTimeout(r, 1500));
    assert.strictEqual((await api.coordinator.getFeature(id))!.reason, reason);

    // The chat page offers Cancel feature and no Approve spec for a spec without tasks.
    compilePageScript(chat.html);
    assert.match(chat.html, /btn\('Cancel feature', 'cancel', 'secondary'\)/);
    assert.match(chat.html, /if \(buildable\) btn\('Approve spec', 'approve'\)/);

    // The tree lists it under Needs you, where Cancel Feature applies and Fix does not.
    const featureNode = async (group: string) => {
      const g = (await api.trees.features.getChildren()).find((n) => String(n.label) === group);
      return g && (await api.trees.features.getChildren(g)).find((n) => String(n.label) === 'Multiply exists already');
    };
    const node = (await featureNode('Needs you'))!;
    assert.strictEqual(node.contextValue, 'feature-blocked');
    const menus = (vscode.extensions.getExtension('RakeshRajaiah.kode-s')!.packageJSON.contributes.menus['view/item/context'] as { command: string; when: string; group: string }[]).filter((m) =>
      m.when.startsWith('view == kodeS.features'),
    );
    const shows = (command: string, group: string, contextValue: string) =>
      menus.some((m) => m.command === command && m.group.startsWith(group) && new RegExp(/viewItem =~ \/(.*)\/$/.exec(m.when)![1]).test(contextValue));
    for (const cv of ['feature-blocked', 'feature-awaiting-approval', 'feature-approved', 'feature-implementing', 'feature-failed-fixable', 'feature-stale']) {
      assert.ok(shows('kodeS.cancel', 'inline', cv) && shows('kodeS.cancel', '2_state', cv), `Cancel Feature on ${cv}`);
    }
    for (const cv of ['feature-passed', 'feature-passed-review-reworkable', 'feature-implemented-reworkable', 'feature-cancelled']) assert.ok(!shows('kodeS.cancel', 'inline', cv), `no Cancel Feature on ${cv}`);
    assert.ok(shows('kodeS.fix', 'inline', 'feature-failed-fixable') && !shows('kodeS.fix', 'inline', 'feature-blocked'), 'Fix only where it can run');
    // Accept only on a finished feature waiting for review; Request Rework on any finished feature.
    assert.ok(shows('kodeS.accept', 'inline', 'feature-passed-review-reworkable') && shows('kodeS.accept', 'inline', 'feature-implemented-review-reworkable'), 'Accept on review');
    assert.ok(!shows('kodeS.accept', 'inline', 'feature-passed-reworkable') && !shows('kodeS.accept', 'inline', 'feature-failed-fixable'), 'no Accept once accepted or unfinished');
    assert.ok(shows('kodeS.rework', '2_state', 'feature-passed-reworkable') && !shows('kodeS.rework', '2_state', 'feature-failed-fixable'), 'Rework only when finished');

    // Cancel from the chat: the feature is put aside under Done.
    await chat.receive({ type: 'cancel' });
    await idle(api, id, 'cancelled');
    assert.strictEqual((await api.coordinator.getFeature(id))!.reason, 'Cancelled by you.');
    assert.strictEqual((await featureNode('Done'))?.contextValue, 'feature-cancelled');
    assert.strictEqual(await featureNode('Needs you'), undefined);
    chat.dispose();
  });
});

describe('Agent editor: one form for name, model and effort', () => {
  let api: PanelApi;
  before(async () => {
    api = (await getApi()) as PanelApi;
    api.setAdapter(new ScriptedAgent([]));
  });

  it('adds an agent, renames it and changes model and effort; errors are shown on the field', async () => {
    // A view action may pass the selected tree row; that opens the form, it is not an agent to save.
    await vscode.commands.executeCommand('kodeS.addAgent', { agent: 'coder', label: 'coder' });
    assert.ok(api.panels.agent(), 'Add Agent with a tree row opens the form');
    api.panels.agent()!.dispose();
    await vscode.commands.executeCommand('kodeS.addAgent');
    const form = api.panels.agent()!;
    assert.ok(form, 'the agent form is open');
    compilePageScript(form.html);
    await form.receive({ type: 'ready' });
    const state = api.webviewTraffic.map((t) => JSON.parse(t)).reverse().find((m) => m.type === 'state' && m.efforts);
    assert.deepStrictEqual(state.models.map((m: { id: string }) => m.id), ['claude-opus-5-5', 'claude-sonnet-5-5'], 'the model list comes from the runtime');
    assert.ok(state.efforts.includes('max'));

    assert.strictEqual(await form.receive({ type: 'save', form: { name: 'Bad Name', model: 'claude-opus-5-5', effort: 'high' } }), false);
    const errors = api.webviewTraffic.map((t) => JSON.parse(t)).reverse().find((m) => m.type === 'errors');
    assert.ok(errors.errors.name, 'the name error is shown on the field');

    assert.strictEqual(await form.receive({ type: 'save', form: { name: 'reviewer', model: 'claude-sonnet-5-5', effort: 'low', description: 'Reviews code' } }), true);
    assert.deepStrictEqual(api.kodespace.current!.agents.reviewer, { model: 'claude-sonnet-5-5', effort: 'low', description: 'Reviews code' });

    // The same form renames the agent and changes its model and effort.
    assert.strictEqual(await form.receive({ type: 'save', form: { name: 'reviewer2', model: 'claude-opus-5-5', effort: 'max', description: 'Reviews code' } }), true);
    assert.strictEqual(api.kodespace.current!.agents.reviewer, undefined);
    assert.deepStrictEqual(api.kodespace.current!.agents.reviewer2, { model: 'claude-opus-5-5', effort: 'max', description: 'Reviews code' });
    form.dispose();
    await vscode.commands.executeCommand('kodeS.deleteAgent', 'reviewer2', false);
  });

  it('the planner keeps its name but its model and effort can change', async () => {
    const original = { ...api.kodespace.current!.agents.planner };
    await vscode.commands.executeCommand('kodeS.editAgent', 'planner');
    const form = api.panels.agent('planner')!;
    assert.strictEqual(await form.receive({ type: 'save', form: { name: 'renamed', model: 'claude-opus-5-5', effort: 'high' } }), false);
    assert.strictEqual(await form.receive({ type: 'save', form: { name: 'planner', model: 'claude-sonnet-5-5', effort: 'medium' } }), true);
    assert.deepStrictEqual(api.kodespace.current!.agents.planner, { model: 'claude-sonnet-5-5', effort: 'medium' });
    assert.strictEqual(
      await form.receive({ type: 'save', form: { name: 'planner', model: original.model, effort: original.effort, description: original.description ?? '', instructions: original.instructions ?? '' } }),
      true,
    );
    assert.deepStrictEqual(api.kodespace.current!.agents.planner, original);
    form.dispose();
  });
});

describe('Without proof: Claude implements the feature and Kode-S runs nothing', () => {
  let api: PanelApi;
  let restore: (() => void)[] = [];

  beforeEach(async () => {
    api = (await getApi()) as PanelApi;
    await waitFor(() => api.coordinator.activeFeatureId === undefined, 30000, 'idle');
    const info = stub(api, 'info', () => undefined);
    const warn = stub(api, 'warn', () => undefined);
    restore = [info.restore, warn.restore];
  });
  afterEach(async function () {
    restore.forEach((r) => r());
    if (this.currentTest?.state === 'failed') console.log('--- Kode-S log tail:\n' + api.log.lines.slice(-40).join(''));
  });

  it('a feature started without proof from the chat ends implemented, not proven, with no proof run', async () => {
    const agent = new ScriptedAgent([plan(false), impl('wrong'), impl('wrong')]);
    api.setAdapter(agent);
    await vscode.commands.executeCommand('kodeS.newFeature');
    const chat = api.panels.draftFeature()!;
    compilePageScript(chat.html);
    await chat.receive({ type: 'ready' });
    await chat.receive({ type: 'send', text: 'Multiply, without proof', budgetUsd: 2, withoutProof: true });
    const id = chat.id!;
    await idle(api, id, 'awaiting-approval');
    await waitFor(() => !!lastState(api, id)?.spec, 10000, 'spec in the chat');
    let state = lastState(api, id)!;
    assert.strictEqual(state.feature.skipProof, true);
    // The planner's proofs are dropped: nothing will be run.
    assert.deepStrictEqual(state.spec.proofs, []);

    await chat.receive({ type: 'approve' });
    await chat.receive({ type: 'implement' });
    await idle(api, id, 'implemented');
    const f = (await api.coordinator.getFeature(id))!;
    assert.strictEqual(f.proof, undefined, 'no proof ran, so the wrong implementation is not caught');
    assert.deepStrictEqual(agent.runs.map((r) => `${r.agent.name}:${r.mode}`), ['planner:read-only', 'coder:write']);
    // Once the run has ended, the chat shows the result and offers Re-plan (it is not left looking busy).
    await waitFor(() => lastState(api, id)?.feature.status === 'implemented' && lastState(api, id)?.busy === false, 10000, 'implemented in the chat');
    state = lastState(api, id)!;
    assert.strictEqual(state.statusText, 'implemented, not proven');
    assert.strictEqual(state.progress, 'implemented, not proven, awaiting your review');
    assert.strictEqual(state.composer.mode, 'rework');
    assert.strictEqual(state.composer.button, 'Request rework');

    // More work continues the feature from the chat, and it comes back for review, still without proof.
    await chat.receive({ type: 'send', text: 'Also handle negative numbers.' });
    await waitFor(() => agent.runs.length === 3, 10000, 'the rework run');
    await idle(api, id, 'implemented');
    const reworked = (await api.coordinator.getFeature(id))!;
    assert.deepStrictEqual(reworked.runs.map((r) => r.kind), ['plan', 'task', 'rework']);
    assert.strictEqual(reworked.review, 'pending');
    assert.strictEqual(reworked.proof, undefined);
    assert.match(agent.runs[2].prompt, /## What the user asks\nAlso handle negative numbers\./);
    await chat.receive({ type: 'accept' });
    assert.strictEqual((await api.coordinator.getFeature(id))!.review, 'accepted');
    chat.dispose();
  });

  it('a passed feature waits for review in its chat: rework continues the session and proves it again; Accept closes it', async () => {
    const agent = new ScriptedAgent([plan(false), impl('correct'), impl('correct')]);
    api.setAdapter(agent);
    const id = (await vscode.commands.executeCommand('kodeS.newFeature', { description: 'Multiply, reviewed', budgetUsd: 5 })) as string;
    const chat = api.panels.feature(id)!;
    compilePageScript(chat.html);
    await idle(api, id, 'awaiting-approval');
    await chat.receive({ type: 'approve' });
    await chat.receive({ type: 'implement' });
    await idle(api, id, 'passed');
    await waitFor(() => lastState(api, id)?.feature.status === 'passed' && lastState(api, id)?.busy === false, 10000, 'passed in the chat');
    let state = lastState(api, id)!;
    assert.strictEqual(state.feature.review, 'pending');
    assert.strictEqual(state.progress, 'passed, awaiting your review');
    assert.strictEqual(state.composer.mode, 'rework');

    await chat.receive({ type: 'send', text: 'Name the test after the feature.' });
    await waitFor(() => agent.runs.length === 3, 10000, 'the rework run');
    await idle(api, id, 'passed');
    const f = (await api.coordinator.getFeature(id))!;
    assert.deepStrictEqual(f.runs.map((r) => r.kind), ['plan', 'task', 'rework']);
    assert.strictEqual(f.review, 'pending');
    assert.strictEqual(agent.runs[2].resumeSessionId, f.runs[1].sessionId, 'the rework continues the task session');
    assert.match(agent.runs[2].prompt, /## What the user asks\nName the test after the feature\./);

    await chat.receive({ type: 'accept' });
    assert.strictEqual((await api.coordinator.getFeature(id))!.review, 'accepted');
    await waitFor(() => lastState(api, id)?.feature.review === 'accepted', 10000, 'accepted in the chat');
    state = lastState(api, id)!;
    assert.strictEqual(state.progress, 'passed');
    assert.strictEqual(state.composer.mode, 'rework', 'more work can still be asked for');
    chat.dispose();
  });

  it('a feature waiting for approval switches to without proof from its chat', async () => {
    api.setAdapter(new ScriptedAgent([plan(false)]));
    const id = (await vscode.commands.executeCommand('kodeS.newFeature', { description: 'Multiply, proof dropped later', budgetUsd: 2 })) as string;
    await idle(api, id, 'awaiting-approval');
    assert.strictEqual((await api.coordinator.readSpec(id)).spec!.proofs.length, 1);
    await vscode.commands.executeCommand('kodeS.approveSpec', id);
    const chat = api.panels.feature(id)!;
    await chat.receive({ type: 'withoutProof' });
    const f = (await api.coordinator.getFeature(id))!;
    assert.strictEqual(f.skipProof, true);
    assert.strictEqual(f.status, 'awaiting-approval');
    assert.strictEqual(f.approval, undefined, 'turning proof off needs a new approval');
    assert.deepStrictEqual((await api.coordinator.readSpec(id)).spec!.proofs, []);
    await chat.receive({ type: 'cancel' });
    chat.dispose();
  });
});

describe('Workflows: a bug fix from the chat, the Workflows view and its form, agent tools', () => {
  let api: PanelApi;
  let restore: (() => void)[] = [];

  beforeEach(async () => {
    api = (await getApi()) as PanelApi;
    await waitFor(() => api.coordinator.activeFeatureId === undefined, 30000, 'idle');
    const info = stub(api, 'info', () => undefined);
    const warn = stub(api, 'warn', () => undefined);
    restore = [info.restore, warn.restore];
  });
  afterEach(async function () {
    restore.forEach((r) => r());
    if (this.currentTest?.state === 'failed') console.log('--- Kode-S log tail:\n' + api.log.lines.slice(-40).join(''));
  });

  it('New Bug Fix: the investigator plans, a test reproduces the bug before the fix, and the fix passes', async () => {
    const BUG = {
      ...SPEC,
      change: 'fix-multiply',
      title: 'Multiply adds instead of multiplying',
      cause: 'multiply() uses + instead of *.',
      tasks: [
        { id: 'T1', folder: 'calc', agent: 'coder', title: 'Reproduce: test multiply', instructions: 'Write the test.', phase: 'test' },
        { id: 'T2', folder: 'calc', agent: 'coder', title: 'Fix multiply', instructions: 'Use *.' },
      ],
    };
    const agent = new ScriptedAgent([async () => ({ finalMessage: `\`\`\`json\n${JSON.stringify(BUG)}\n\`\`\``, costUsd: 0.1 }), impl('wrong'), impl('correct')]);
    api.setAdapter(agent);
    await vscode.commands.executeCommand('kodeS.newBugFix');
    const chat = api.panels.draftFeature()!;
    compilePageScript(chat.html);
    await chat.receive({ type: 'ready' });
    const draft = api.webviewTraffic.map((t) => JSON.parse(t)).reverse().find((m) => m.type === 'state' && m.draft);
    assert.strictEqual(draft.workflow, 'bug', 'New Bug Fix chooses the bug workflow');
    assert.deepStrictEqual(draft.workflows.map((w: { name: string }) => w.name), ['feature', 'bug']);
    assert.deepStrictEqual(draft.workflows[1].stages.map((s: { label: string }) => s.label), ['Describe', 'Investigate', 'Approve spec', 'Reproduce', 'Fix', 'Prove', 'Accept']);
    // New Feature and New Bug Fix choose the type in the draft that is already open.
    const lastDraft = () => api.webviewTraffic.map((t) => JSON.parse(t)).reverse().find((m) => m.type === 'state' && m.draft);
    await vscode.commands.executeCommand('kodeS.newFeature');
    await waitFor(() => lastDraft()?.workflow === 'feature', 10000, 'feature chosen');
    assert.strictEqual(api.panels.draftFeature()?.html, chat.html, 'the same draft');
    await vscode.commands.executeCommand('kodeS.newBugFix');
    await waitFor(() => lastDraft()?.workflow === 'bug', 10000, 'bug chosen again');
    assert.ok(lastDraft().workflowChoice > draft.workflowChoice);

    await chat.receive({ type: 'send', text: 'multiply(2, 3) returns 5', budgetUsd: 2, workflow: 'nope' });
    assert.strictEqual(chat.id, undefined, 'a workflow the kodespace does not have creates nothing');
    await chat.receive({ type: 'send', text: 'multiply(2, 3) returns 5', budgetUsd: 2, workflow: 'bug' });
    const id = chat.id!;
    await idle(api, id, 'awaiting-approval');
    await waitFor(() => !!lastState(api, id)?.spec && lastState(api, id)?.busy === false, 10000, 'spec in the chat');
    let state = lastState(api, id)!;
    assert.strictEqual(state.workflow.kind, 'bug');
    assert.deepStrictEqual(state.stages.map((s: { state: string }) => s.state), ['done', 'done', 'now', 'todo', 'todo', 'todo', 'todo']);
    assert.ok(!state.assignable.includes('investigator') && state.assignable.includes('coder'), 'role agents are not offered for tasks');
    assert.strictEqual(agent.runs[0].agent.name, 'investigator');
    assert.strictEqual(agent.runs[0].mode, 'read-only');
    assert.ok((await labels(api, 'features')).length > 0);

    await chat.receive({ type: 'approve' });
    await chat.receive({ type: 'implement' });
    await idle(api, id, 'passed');
    const f = (await api.coordinator.getFeature(id)) as unknown as { reproduction?: { confirmed: boolean }; review?: string };
    assert.strictEqual(f.reproduction?.confirmed, true, 'the test failed before the fix');
    assert.strictEqual(f.review, 'pending');
    assert.deepStrictEqual(agent.runs.map((r) => r.agent.name), ['investigator', 'coder', 'coder']);
    await waitFor(() => lastState(api, id)?.feature.status === 'passed' && lastState(api, id)?.busy === false, 10000, 'passed in the chat');
    state = lastState(api, id)!;
    assert.deepStrictEqual(state.stages.map((s: { state: string }) => s.state), ['done', 'done', 'done', 'done', 'done', 'done', 'now']);
    await chat.receive({ type: 'accept' });
    chat.dispose();
  });

  it('the Workflows view lists the workflows; the form adds one, a built-in is changed and reset, and an unused one is deleted', async () => {
    assert.deepStrictEqual((await labels(api, 'workflows')).map((l) => l.split(' — ')[0]), ['Feature', 'Bug fix']);
    await vscode.commands.executeCommand('kodeS.addWorkflow');
    const form = api.panels.workflow()!;
    assert.ok(form, 'the workflow form is open');
    compilePageScript(form.html);
    await form.receive({ type: 'ready' });
    const base = { name: 'hotfix', kind: 'bug', title: 'Hotfix', planner: 'investigator', coder: 'coder', diagnoser: 'diagnoser', approval: false, testsFirst: true, proof: true, review: true, repairCycles: '1', instructions: '' };
    assert.strictEqual(await form.receive({ type: 'save', form: { ...base, planner: 'nobody' } }), false);
    const errors = api.webviewTraffic.map((t) => JSON.parse(t)).reverse().find((m) => m.type === 'errors');
    assert.ok(errors.errors.planner, 'the agent error is shown on its field');
    assert.strictEqual(await form.receive({ type: 'save', form: base }), true);
    assert.deepStrictEqual(api.kodespace.current!.workflows!.hotfix, { kind: 'bug', title: 'Hotfix', approval: false, repair_cycles: 1 });
    form.dispose();
    assert.deepStrictEqual((await labels(api, 'workflows')).map((l) => l.split(' — ')[0]), ['Feature', 'Bug fix', 'Hotfix']);

    await vscode.commands.executeCommand('kodeS.editWorkflow', 'bug', { name: 'bug', workflow: { repair_cycles: 2 } });
    assert.deepStrictEqual(api.kodespace.current!.workflows!.bug, { repair_cycles: 2 });
    await vscode.commands.executeCommand('kodeS.resetWorkflow', { workflow: 'bug' });
    assert.strictEqual(api.kodespace.current!.workflows!.bug, undefined);
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.deleteWorkflow', 'hotfix', false), true);
    assert.strictEqual(api.kodespace.current!.workflows, undefined);
  });

  it('agents are given tools and MCP servers in their form; a server in use is not removed', async () => {
    const error = stub(api, 'error', () => undefined);
    restore.push(error.restore);
    await vscode.commands.executeCommand('kodeS.addMcpServer', { name: 'tracker', server: { command: 'node', args: ['tracker.js'] } });
    assert.deepStrictEqual(api.kodespace.current!.mcp_servers, { tracker: { command: 'node', args: ['tracker.js'] } });
    const coder = { ...api.kodespace.current!.agents.coder };
    await vscode.commands.executeCommand('kodeS.editAgent', 'coder');
    const form = api.panels.agent('coder')!;
    compilePageScript(form.html);
    await form.receive({ type: 'ready' });
    const state = api.webviewTraffic.map((t) => JSON.parse(t)).reverse().find((m) => m.type === 'state' && m.efforts);
    assert.deepStrictEqual(state.mcpServers, [{ name: 'tracker', where: 'node tracker.js' }]);
    const fields = { name: 'coder', model: coder.model, effort: coder.effort, description: coder.description ?? '', instructions: coder.instructions ?? '' };
    assert.strictEqual(await form.receive({ type: 'save', form: { ...fields, tools: ['git', 'web'], mcp: ['nope'] } }), false);
    assert.strictEqual(await form.receive({ type: 'save', form: { ...fields, tools: ['git', 'web'], mcp: ['tracker'] } }), true);
    assert.deepStrictEqual(api.kodespace.current!.agents.coder.tools, ['git', 'web']);
    assert.deepStrictEqual(api.kodespace.current!.agents.coder.mcp, ['tracker']);
    assert.ok((await labels(api, 'agents')).some((l) => l.startsWith('coder — ') && l.endsWith(' · git, web, mcp:tracker')));
    assert.ok((await labels(api, 'agents')).some((l) => l.startsWith('MCP servers')));

    assert.strictEqual(await vscode.commands.executeCommand('kodeS.removeMcpServer', 'tracker', false), false);
    assert.match(String(error.calls[0][0]), /"tracker" is used by the agent coder/);
    assert.strictEqual(await form.receive({ type: 'save', form: fields }), true);
    assert.deepStrictEqual(api.kodespace.current!.agents.coder, coder);
    form.dispose();
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.removeMcpServer', { mcpServer: 'tracker' }, false), true);
    assert.strictEqual(api.kodespace.current!.mcp_servers, undefined);
  });
});

describe('After Cancel, + starts a new feature, not the cancelled one', () => {
  let api: PanelApi;
  let restore: (() => void)[] = [];
  beforeEach(async () => {
    api = (await getApi()) as PanelApi;
    await waitFor(() => api.coordinator.activeFeatureId === undefined, 30000, 'idle');
    const info = stub(api, 'info', () => undefined);
    const warn = stub(api, 'warn', () => undefined);
    restore = [info.restore, warn.restore];
  });
  afterEach(async function () {
    restore.forEach((r) => r());
    if (this.currentTest?.state === 'failed') console.log('--- Kode-S log tail:\n' + api.log.lines.slice(-40).join(''));
  });

  /** The Features view's row of a feature, as VS Code passes the selected row to the view's title actions. */
  async function featureRow(id: string): Promise<unknown> {
    const tree = api.trees.features as unknown as { getChildren(n?: unknown): Promise<{ featureId?: string; children?: unknown }[]> };
    for (const group of await tree.getChildren()) {
      if (group.featureId === id) return group;
      for (const row of group.children ? await tree.getChildren(group) : []) if (row.featureId === id) return row;
    }
    return undefined;
  }

  it('Cancel releases the feature; + with its row selected opens an empty chat, and the description typed there is the new feature', async () => {
    const hang: Script = (ctl) => new Promise((resolve) => ctl.signal.addEventListener('abort', () => resolve({ finalMessage: '' })));
    const agent = new ScriptedAgent([plan(false), hang, plan(false)]);
    api.setAdapter(agent);
    await vscode.commands.executeCommand('kodeS.newFeature');
    const chat1 = api.panels.draftFeature()!;
    await chat1.receive({ type: 'ready' });
    await chat1.receive({ type: 'send', text: 'Feature one', budgetUsd: 2 });
    const id1 = chat1.id!;
    await idle(api, id1, 'awaiting-approval');
    await chat1.receive({ type: 'approve' });
    await chat1.receive({ type: 'implement' });
    await waitFor(() => agent.runs.length === 2, 10000, 'the task running');
    await chat1.receive({ type: 'cancel' });
    assert.strictEqual(api.coordinator.activeFeatureId, undefined, 'Cancel returns once the feature is released');
    assert.strictEqual((await api.coordinator.getFeature(id1))!.status, 'cancelled');

    // The view's + passes the selected row (the cancelled feature): it opens the chat, it starts nothing.
    const row = await featureRow(id1);
    assert.ok(row, 'the cancelled feature has a row');
    const count = (await api.coordinator.listFeatures()).length;
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.newFeature', row), undefined);
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.newBugFix', row), undefined);
    assert.strictEqual((await api.coordinator.listFeatures()).length, count, 'no feature was created from the row');
    assert.strictEqual(agent.runs.length, 2, 'nothing was planned');
    const chat2 = api.panels.draftFeature()!;
    assert.ok(chat2 && chat2.html !== chat1.html, 'a new, empty chat');
    assert.strictEqual(chat2.id, undefined);

    await chat2.receive({ type: 'ready' });
    await chat2.receive({ type: 'send', text: 'Feature two', budgetUsd: 2, workflow: 'feature' });
    const id2 = chat2.id!;
    assert.ok(id2 && id2 !== id1, 'the chat is the new feature');
    await idle(api, id2, 'awaiting-approval');
    assert.strictEqual((await api.coordinator.getFeature(id2) as unknown as { description: string }).description, 'Feature two');
    assert.match(agent.runs[2].prompt, /## Feature\nFeature two/);
    assert.strictEqual((await api.coordinator.getFeature(id1))!.status, 'cancelled', 'the cancelled feature stays cancelled');
    await vscode.commands.executeCommand('kodeS.cancel', id2);
    chat1.dispose();
    chat2.dispose();
  });
});

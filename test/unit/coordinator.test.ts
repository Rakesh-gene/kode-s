import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentRunSpec } from '../../src/core/agent';
import { CommandRunner } from '../../src/core/commandRunner';
import { automaticRepairs, changedDoneTasks, Coordinator, repairLimit, repairSession, reviewAfterFinish, type PendingRequest } from '../../src/core/coordinator';
import { checkOpenSpec } from '../../src/core/openspec';
import { addFolder, createKodespace, upsertAgent, upsertMcpServer } from '../../src/core/kodespace';
import { upsertWorkflow } from '../../src/core/workflows';
import { ProofChecker } from '../../src/core/proofChecker';
import { Redactor } from '../../src/core/redact';
import { Store } from '../../src/core/store';
import { awaitingReview, type Feature, type FolderSetup, type Spec, type TaskRun } from '../../src/core/types';
import { withTimeout } from '../../src/core/util';
import { CHANGE, crit, ScriptedAdapter, tempDir, waitFor, write, type Script } from './helpers';

const node = process.execPath;
const TEST_ID = 'multiply multiplies two numbers';

// The folder's test command reads impl.json (written by the "agent") and reports each test's status.
const RUN_TESTS = `
const fs = require('fs');
let impl = {};
try { impl = JSON.parse(fs.readFileSync('impl.json', 'utf8')); } catch {}
const tests = [{ id: ${JSON.stringify(TEST_ID)}, status: impl.multiply === 'correct' ? 'passed' : 'failed' }];
fs.mkdirSync('reports', { recursive: true });
fs.writeFileSync('reports/tests.json', JSON.stringify({ tests }));
process.exit(tests.every(t => t.status === 'passed') ? 0 : 1);
`;

const SPEC: Spec = {
  ...CHANGE,
  title: 'Multiply',
  summary: 'Add multiply(a, b)',
  criteria: [crit('C1', 'multiply(a, b) returns a*b')],
  tasks: [{ id: 'T1', folder: 'app', agent: 'coder', title: 'Add multiply', instructions: 'Implement multiply and its test.' }],
  proofs: [{ criterion: 'C1', folder: 'app', command: 'test', kind: 'integration', tests: [TEST_ID] }],
};

async function harness(scripts: Script[] | ((spec: AgentRunSpec, i: number) => Script), opts: { budget?: number; spec?: Spec; maxRepairCycles?: number; finishChecks?: number } = {}) {
  const storage = await tempDir('kodes-st-');
  const app = await tempDir('kodes-app-');
  await write(path.join(app, 'run-tests.js'), RUN_TESTS);
  await write(path.join(app, 'src.js'), '// source\n');
  const store = new Store(storage);
  const ks = addFolder(createKodespace('k', [], { model: 'claude-opus-5-5', effort: 'high' }), app, 'app').kodespace;
  await store.writeKodespace(ks);
  const setup: FolderSetup = {
    commands: {
      build: { run: [node, '-e', 'process.exit(0)'] },
      test: { run: [node, 'run-tests.js'], report: 'reports/tests.json', timeout_seconds: 60 },
    },
    verify: ['build', 'test'],
  };
  await store.writeSetup('app', setup);
  const adapter = new ScriptedAdapter(scripts);
  const runner = new CommandRunner();
  const co = new Coordinator({
    store,
    adapter,
    runner,
    proof: new ProofChecker(runner),
    redactor: new Redactor({}),
    settings: () => ({ featureBudgetUsd: opts.budget ?? 10, taskTimeoutMinutes: 60, maxRepairCycles: opts.maxRepairCycles, finishChecks: opts.finishChecks }),
  });
  const f = await co.createFeature('Add a multiply(a, b) function', opts.budget);
  return { co, store, app, storage, adapter, f };
}

const planScript =
  (spec: Spec = SPEC, cost = 0.1): Script =>
  async () => ({ finalMessage: `Here is the spec.\n\`\`\`json\n${JSON.stringify(spec)}\n\`\`\``, costUsd: cost });

const implScript =
  (value: 'correct' | 'wrong', cost = 0.2): Script =>
  async ({ spec }) => {
    await write(path.join(spec.folder, 'impl.json'), JSON.stringify({ multiply: value }));
    return { finalMessage: `Implemented.\nHANDOFF: multiply is ${value}`, costUsd: cost };
  };

const diagnoseScript =
  (strategy: string, cost = 0.05): Script =>
  async () => ({ finalMessage: JSON.stringify({ diagnosis: 'multiply returns the sum', strategy, folder: 'app', instructions: 'fix it' }), costUsd: cost });

async function planned(scripts: Script[], opts?: { budget?: number; maxRepairCycles?: number; finishChecks?: number }) {
  const h = await harness(scripts, opts);
  await h.co.plan(h.f.id);
  return h;
}

async function status(co: Coordinator, id: string): Promise<Feature> {
  return (await co.getFeature(id))!;
}

describe('M5: plan and approve', () => {
  it('description → question answered → spec → awaiting approval', async () => {
    let answer: unknown;
    const ask: Script = async (ctl) => {
      const d = await ctl.ask({ kind: 'question', questions: [{ question: 'Integers only?', options: [{ label: 'Yes' }, { label: 'No' }] }] });
      answer = d;
      return planScript()(ctl);
    };
    const h = await harness([ask]);
    h.co.requestsChanged.on((rs) => {
      const p = rs.find((r) => r.state === 'pending');
      if (p) h.co.decide(p.request.id, { type: 'answer', answers: { 'Integers only?': 'Yes' } });
    });
    await h.co.plan(h.f.id);
    expect(answer).toEqual({ type: 'answer', answers: { 'Integers only?': 'Yes' } });
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('awaiting-approval');
    expect((await h.co.readSpec(h.f.id)).spec?.title).toBe('Multiply');
    // Planning ran read-only with the planner agent and no pre-approved commands.
    expect(h.adapter.runs[0]).toMatchObject({ mode: 'read-only', allowedCommands: [], agent: { name: 'planner' } });
    expect(f.costUsd).toBeCloseTo(0.1);
  });

  it('the spec is also kept as an OpenSpec change that passes the OpenSpec rules in strict mode', async () => {
    const h = await planned([planScript()]);
    const dir = path.join(h.store.openSpecDir(h.f.id), 'changes', 'add-feature');
    const files: Record<string, string> = {};
    for (const rel of ['proposal.md', 'design.md', 'tasks.md', 'specs/calculator/spec.md']) files[rel] = await fs.readFile(path.join(dir, ...rel.split('/')), 'utf8');
    expect(checkOpenSpec({ change: 'add-feature', files })).toEqual([]);
    expect(files['specs/calculator/spec.md']).toContain('### Requirement: Requirement C1\nThe system SHALL make sure that multiply(a, b) returns a*b.');
  });

  it('an invalid spec gives a clear blocked reason (after the planner could not correct it)', async () => {
    const bad = { ...SPEC, proofs: [{ ...SPEC.proofs[0], command: 'build' }] };
    const h = await planned([planScript(bad), planScript(bad), planScript(bad)]);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('blocked');
    expect(f.reason).toMatch(/not valid.*declares no test report/);
  });

  it('a spec with no tasks means nothing to build: it stops at once, with the summary, and is not sent back', async () => {
    const nothing = { ...SPEC, title: 'Already done', summary: 'multiply already exists and its test covers it.', tasks: [] };
    const h = await planned([planScript(nothing), planScript()]);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('blocked');
    expect(f.reason).toBe('Claude found nothing to build. multiply already exists and its test covers it. Cancel the feature, or re-plan with feedback.');
    // One planning run: no paid correction rounds.
    expect(h.adapter.runs).toHaveLength(1);
    expect(f.runs.filter((r) => r.kind === 'plan')).toHaveLength(1);
    // The planner was told to answer this way.
    expect(h.adapter.runs[0].prompt).toMatch(/If nothing needs to change.*"tasks" list is empty/);
    // Re-checking the spec (its file watcher, a kodespace or setup change) keeps that reason.
    await h.co.specChanged(h.f.id);
    await h.co.specChangedAll();
    expect((await status(h.co, h.f.id)).reason).toBe(f.reason);
  });

  it('a stopped feature that is not running can be cancelled; it can still be re-planned', async () => {
    const h = await planned([planScript({ ...SPEC, tasks: [] }), planScript()]);
    expect((await status(h.co, h.f.id)).status).toBe('blocked');
    await h.co.cancel(h.f.id);
    expect(await status(h.co, h.f.id)).toMatchObject({ status: 'cancelled', reason: 'Cancelled by you.' });
    await h.co.plan(h.f.id, 'Add it after all');
    expect((await status(h.co, h.f.id)).status).toBe('awaiting-approval');
  });

  it('a response without JSON blocks with a reason (after two corrections)', async () => {
    const noJson: Script = async () => ({ finalMessage: 'I could not decide.' });
    const h = await planned([noJson, noJson, noJson]);
    expect((await status(h.co, h.f.id)).reason).toMatch(/did not return a spec/);
  });

  it('approving does not start work, and editing the spec invalidates approval', async () => {
    const h = await planned([planScript()]);
    await h.co.approve(h.f.id);
    let f = await status(h.co, h.f.id);
    expect(f.status).toBe('approved');
    expect(f.approval?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(h.adapter.runs).toHaveLength(1);

    await h.co.saveSpec(h.f.id, { ...SPEC, title: 'Multiply v2' });
    f = await status(h.co, h.f.id);
    expect(f.status).toBe('awaiting-approval');
    expect(f.approval).toBeUndefined();

    await h.co.implement(h.f.id);
    f = await status(h.co, h.f.id);
    expect(f.status).toBe('awaiting-approval');
    expect(h.adapter.runs).toHaveLength(1);
  });

  it('changing a folder setup after approval stops implementation', async () => {
    const h = await planned([planScript()]);
    await h.co.approve(h.f.id);
    const setup = (await h.store.readSetup('app'))!;
    await h.store.writeSetup('app', { ...setup, verify: ['test'] });
    await h.co.implement(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('awaiting-approval');
    expect(f.reason).toMatch(/changed after approval/);
  });
});

describe('Planning against the code that exists', () => {
  const unprovable: Spec = { ...SPEC, proofs: [{ ...SPEC.proofs[0], command: 'ui' }] };

  it('a spec that cannot be approved goes back to the planner (same session) with the problems, then waits for approval', async () => {
    const h = await harness([planScript(unprovable), planScript()]);
    await h.co.plan(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('awaiting-approval');
    expect(h.adapter.runs).toHaveLength(2);
    expect(h.adapter.runs[1]).toMatchObject({ mode: 'read-only', agent: { name: 'planner' }, resumeSessionId: 'session-0' });
    expect(h.adapter.runs[1].prompt).toMatch(/uses "ui", which is not a command of folder "app" \(commands with a report there: test\)/);
    const activity = (await h.store.readActivity(h.f.id, 500)) as { kind: string; text: string }[];
    expect(activity.some((e) => e.text.startsWith('Spec check:'))).toBe(true);
  });

  it('a missing JSON answer is corrected the same way; after two corrections it blocks with the reasons', async () => {
    const noJson: Script = async () => ({ finalMessage: 'I think we should add a page.', costUsd: 0.01 });
    const ok = await harness([noJson, planScript()]);
    await ok.co.plan(ok.f.id);
    expect((await status(ok.co, ok.f.id)).status).toBe('awaiting-approval');

    const h = await harness([planScript(unprovable), planScript(unprovable), planScript(unprovable)]);
    await h.co.plan(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('blocked');
    expect(f.reason).toMatch(/The spec is not valid: .*not a command of folder "app"/);
    expect(h.adapter.runs).toHaveLength(3);
  });

  it('the planning prompt tells the planner what each folder can prove and about its own CLAUDE.md and skills', async () => {
    const h = await harness([planScript()]);
    await write(path.join(h.app, 'CLAUDE.md'), '# app\n');
    await write(path.join(h.app, '.claude', 'skills', 'app-proof', 'SKILL.md'), '---\nname: app-proof\ndescription: how app proves things\n---\n');
    await h.co.plan(h.f.id);
    const prompt = h.adapter.runs[0].prompt;
    expect(prompt).toMatch(/commands that can prove criteria[\s\S]*"test": `[^`]*run-tests\.js` → reports\/tests\.json/);
    expect(prompt).toMatch(/CLAUDE\.md first/);
    expect(prompt).toMatch(/skills \([^\n]*\n {4}- app-proof: how app proves things/);
  });

  it("each task run is told about its folder's own CLAUDE.md, skills and subagents", async () => {
    const h = await planned([planScript(), implScript('correct')]);
    await write(path.join(h.app, 'CLAUDE.md'), '# app\n');
    await write(path.join(h.app, '.claude', 'skills', 'app-proof', 'SKILL.md'), '---\nname: app-proof\ndescription: how app proves things\n---\n');
    await write(path.join(h.app, '.claude', 'agents', 'reviewer.md'), '---\nname: app-reviewer\ndescription: reviews app changes\n---\n');
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    const task = h.adapter.runs.find((r) => r.prompt.startsWith('Implement task'))!.prompt;
    expect(task).toMatch(/## This folder's own Claude setup/);
    expect(task).toMatch(/\n {4}- app-proof: how app proves things/);
    expect(task).toMatch(/\n {4}- app-reviewer: reviews app changes/);
  });

  it('approving a spec saves the proof command it adds; the proof then runs it', async () => {
    const withUi: Spec = {
      ...SPEC,
      proofs: [{ ...SPEC.proofs[0], command: 'ui', kind: 'ui' }],
      setup: [{ folder: 'app', name: 'ui', run: [node, 'run-tests.js'], report: 'reports/tests.json', timeout_seconds: 60, reason: 'The UI runner exists but is not declared.' }],
    };
    const h = await planned([planScript(withUi), implScript('correct')]);
    expect((await status(h.co, h.f.id)).status).toBe('awaiting-approval');
    expect((await h.store.readSetup('app'))!.commands.ui).toBeUndefined();
    const changed: string[][] = [];
    h.co.setupsChanged.on((a) => changed.push(a));
    await h.co.approve(h.f.id);
    expect((await h.store.readSetup('app'))!.commands.ui).toEqual({ run: [node, 'run-tests.js'], report: 'reports/tests.json', timeout_seconds: 60 });
    expect(changed).toEqual([['app']]);
    await h.co.implement(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    expect(f.proof!.proofs[0]).toMatchObject({ command: 'ui', kind: 'ui', passed: true });
  });
});

describe('Project context: planners and coders start from a local index', () => {
  it('the planning prompt carries the project map; after a proof, the exact test IDs from its report', async () => {
    const h = await planned([planScript(), implScript('correct')]);
    await write(path.join(h.app, 'src', 'math.js'), 'export function add(a, b) { return a + b }\n');
    const first = h.adapter.runs[0].prompt;
    expect(first).toMatch(/#### Project map of app/);
    expect(first).toMatch(/Use it instead of exploring/);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('passed');

    // A second feature: the map now lists the new export and the test the last proof reported.
    const f2 = await h.co.createFeature('Add divide');
    const h2Adapter = new ScriptedAdapter([planScript()]);
    h.co.setAdapter(h2Adapter);
    await h.co.plan(f2.id);
    const prompt = h2Adapter.runs[0].prompt;
    expect(prompt).toMatch(/src\/math\.js:\n {2}add\(a, b\)/);
    expect(prompt).toMatch(new RegExp(`"test" reports 1 test \\(from its last report[^\\n]*1 passed, 0 failed\\):\\n {2}${TEST_ID}`));
  });

  it('task prompts start from the files the planner listed, with the folder map', async () => {
    const withFiles: Spec = { ...SPEC, tasks: [{ ...SPEC.tasks[0], size: 'small', files: [{ path: 'src.js', lines: '1-5', why: 'add multiply here' }, { path: 'src/multiply.test.js', new: true }] }] };
    const h = await planned([planScript(withFiles), implScript('correct')]);
    expect((await status(h.co, h.f.id)).status).toBe('awaiting-approval');
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    const task = h.adapter.runs[1].prompt;
    expect(task).toMatch(/## Start here\nThe planner chose these files[^\n]*\n- src\.js \(lines 1-5\): add multiply here\n- src\/multiply\.test\.js \(new file\)/);
    expect(task).toMatch(/#### Project map of app/);
  });

  it('a task file that does not exist sends the spec back for correction', async () => {
    const wrong: Spec = { ...SPEC, tasks: [{ ...SPEC.tasks[0], files: [{ path: 'src/nope.js' }] }] };
    const h = await harness([planScript(wrong), planScript()]);
    await h.co.plan(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('awaiting-approval');
    expect(h.adapter.runs[1].prompt).toMatch(/lists "src\/nope\.js", which doesn't exist in folder "app"/);
  });

  it('the map is cached until the code changes; Collect test inventory records the exact IDs', async () => {
    const h = await harness([]);
    const setup = (await h.store.readSetup('app'))!;
    const a = await h.co.projectMap('app', h.app, setup);
    const b = await h.co.projectMap('app', h.app, setup);
    expect(b!.builtAt).toBe(a!.builtAt);
    await new Promise((r) => setTimeout(r, 5));
    await write(path.join(h.app, 'src', 'new.js'), 'export const n = 1\n');
    const c = await h.co.projectMap('app', h.app, setup);
    expect(c!.builtAt).not.toBe(a!.builtAt);
    expect(c!.files).toContain('src/new.js');

    const out: string[] = [];
    const inv = await h.co.collectTestInventory('app', (t) => out.push(t));
    expect(inv.test).toMatchObject({ source: 'collected', ids: [TEST_ID], failed: 1 });
    expect(out.join('')).toMatch(/→ test: 1 tests \(0 passed, 1 failed\)/);
    const folderInv = await h.co.folderInventory('app', setup, c);
    expect(folderInv.commands.test.ids).toEqual([TEST_ID]);
  });
});

describe('M6: implement and requests', () => {
  it('implements, proves and passes; cost totals match the runs; a later change makes it stale', async () => {
    const h = await planned([planScript(SPEC, 0.1), implScript('correct', 0.25)]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    expect(f.proof?.passed).toBe(true);
    expect(f.proof?.proofs[0]).toMatchObject({ criterion: 'C1', kind: 'integration', passed: true, tests: [{ id: TEST_ID, status: 'passed' }] });
    expect(f.proof?.proofs[0].reportCopy).toContain(h.storage);
    expect(f.costUsd).toBeCloseTo(f.runs.reduce((s, r) => s + r.costUsd, 0));
    expect(f.costUsd).toBeCloseTo(0.35);
    expect(f.runs.find((r) => r.kind === 'task')?.handoff).toBe('multiply is correct');
    // The write run got the declared commands pre-approved, and the other folders list.
    expect(h.adapter.runs[1]).toMatchObject({ mode: 'write', agent: { name: 'coder', model: 'claude-opus-5-5', effort: 'high' } });
    expect(h.adapter.runs[1].allowedCommands).toContainEqual([node, 'run-tests.js']);

    await write(path.join(h.app, 'src.js'), '// edited later\n');
    expect(await h.co.checkStale(h.f.id)).toBe(true);
    expect((await status(h.co, h.f.id)).status).toBe('stale');
  });

  it('a permission request shows the full input and round-trips; allow-for-task answers only identical calls', async () => {
    const seen: string[] = [];
    const impl: Script = async (ctl) => {
      seen.push(JSON.stringify(await ctl.ask({ kind: 'permission', toolName: 'Bash', input: { command: 'npx prisma generate' }, reason: 'not a declared command' })));
      seen.push(JSON.stringify(await ctl.ask({ kind: 'permission', toolName: 'Bash', input: { command: 'npx prisma generate' }, reason: 'not a declared command' })));
      seen.push(JSON.stringify(await ctl.ask({ kind: 'permission', toolName: 'Bash', input: { command: 'npx prisma migrate' }, reason: 'not a declared command' })));
      return implScript('correct')(ctl);
    };
    const h = await planned([planScript(), impl]);
    await h.co.approve(h.f.id);
    const shown: PendingRequest[] = [];
    h.co.requestsChanged.on(() => {
      for (const p of h.co.pendingRequests()) {
        if (shown.includes(p)) continue;
        shown.push(p);
        // A closed modal decides nothing: the request stays pending until a decision.
        setTimeout(() => {
          const decision = shown.length === 1 ? { type: 'allow-task' as const } : { type: 'deny' as const, message: 'not now' };
          expect(h.co.decide(p.request.id, decision)).toBe(true);
          expect(h.co.decide(p.request.id, { type: 'allow-once' })).toBe(false); // only once
        }, 30);
      }
    });
    await h.co.implement(h.f.id);
    expect(shown).toHaveLength(2);
    expect(shown[0].request).toMatchObject({ kind: 'permission', toolName: 'Bash', input: { command: 'npx prisma generate' }, reason: 'not a declared command' });
    expect(seen).toEqual(['{"type":"allow-task"}', '{"type":"allow-once"}', '{"type":"deny","message":"not now"}']);
    expect(h.co.allRequests().some((r) => r.state === 'remembered')).toBe(true);
    // Kode-S never writes .claude/settings.local.json into the folder.
    await expect(fs.access(path.join(h.app, '.claude', 'settings.local.json'))).rejects.toThrow();
  });

  it('Continue skips finished tasks and resumes an interrupted one by session ID', async () => {
    const two: Spec = {
      ...SPEC,
      tasks: [
        { id: 'T1', folder: 'app', agent: 'coder', title: 'Part 1', instructions: 'one' },
        { id: 'T2', folder: 'app', agent: 'coder', title: 'Part 2', instructions: 'two' },
      ],
    };
    const h = await planned([planScript(two), async () => ({ finalMessage: 'HANDOFF: part one' }), async () => ({ status: 'failed', error: 'connection lost', finalMessage: 'partial' }), implScript('correct')]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    let f = await status(h.co, h.f.id);
    expect(f.status).toBe('blocked');
    expect(f.reason).toMatch(/Task T2 did not finish: connection lost/);

    await h.co.implement(h.f.id);
    f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    expect(h.adapter.runs).toHaveLength(4);
    expect(h.adapter.runs[3].resumeSessionId).toBe('session-2');
    expect(h.adapter.runs.filter((r) => r.prompt.includes('Part 1'))).toHaveLength(1);
  });

  it('a resumed session counts only its own cost: the runtime reports the session total', async () => {
    const h = await planned([planScript(SPEC, 0.1), async () => ({ status: 'budget', costUsd: 0.18, finalMessage: '' }), implScript('correct', 0.25)], { budget: 1 });
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).costUsd).toBeCloseTo(0.28);
    await h.co.raiseBudget(h.f.id, 2);
    await h.co.implement(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    expect(h.adapter.runs[2].resumeSessionId).toBe('session-1');
    // The resumed run's limit covers what the session already spent.
    expect(h.adapter.runs[2].maxBudgetUsd).toBeGreaterThan(h.adapter.runs[1].maxBudgetUsd);
    expect(f.runs.filter((r) => r.kind === 'task').map((r) => r.costUsd)).toEqual([0.18, expect.closeTo(0.07, 6)]);
    expect(f.costUsd).toBeCloseTo(0.1 + 0.25 + f.runs.filter((r) => r.kind !== 'plan' && r.kind !== 'task').reduce((a, r) => a + r.costUsd, 0));
  });

  it('Cancel stops the agent', async () => {
    const slow: Script = async (ctl) => {
      await new Promise((r) => setTimeout(r, 5000));
      return { finalMessage: ctl.signal.aborted ? '' : 'done' };
    };
    const h = await planned([planScript(), slow]);
    await h.co.approve(h.f.id);
    const p = h.co.implement(h.f.id);
    await waitFor(async () => (await status(h.co, h.f.id)).runs.some((r) => r.kind === 'task' && r.status === 'running'));
    await h.co.cancel(h.f.id);
    // Cancel returns once the feature is released, so a new feature can start at once.
    expect(h.co.activeFeatureId).toBeUndefined();
    expect((await status(h.co, h.f.id)).status).toBe('cancelled');
    await expect(h.co.createFeature('Next feature')).resolves.toMatchObject({ status: 'planning' });
    await p;
  });

  it('an unknown model blocks the run before it starts', async () => {
    const h = await harness([planScript()]);
    Object.assign(h.adapter, { listModels: async () => [{ id: 'claude-sonnet-5-5', name: 'Sonnet' }] });
    await h.co.plan(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('blocked');
    expect(f.reason).toMatch(/"claude-opus-5-5", which the runtime does not offer/);
    expect(h.adapter.runs).toHaveLength(0);
  });

  it('one feature runs at a time and a restart blocks interrupted work', async () => {
    const h = await planned([planScript()]);
    const f = await status(h.co, h.f.id);
    f.status = 'implementing';
    f.runs.push({ kind: 'task', taskId: 'T1', agent: 'coder', folder: 'app', model: 'm', effort: 'high', status: 'running', costUsd: 0, startedAt: '' });
    await h.store.writeFeature(f);
    const fresh = new Coordinator({ store: h.store, adapter: h.adapter, runner: new CommandRunner(), proof: new ProofChecker(new CommandRunner()), redactor: new Redactor({}), settings: () => ({ featureBudgetUsd: 10, taskTimeoutMinutes: 60 }) });
    await fresh.recover();
    const after = (await fresh.getFeature(h.f.id))!;
    expect(after.status).toBe('blocked');
    expect(after.reason).toMatch(/Interrupted/);
    expect(after.runs.find((r) => r.kind === 'task')?.status).toBe('interrupted');
  });
});

describe('M7: verify, repair, result', () => {
  it('a failing proof is repaired to a pass', async () => {
    const h = await planned([planScript(), implScript('wrong'), diagnoseScript('compute the product instead of the sum'), implScript('correct')]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    expect(f.repairs).toEqual([{ cycle: 1, diagnosis: 'multiply returns the sum', strategy: 'compute the product instead of the sum', folder: 'app', outcome: 'passed' }]);
    expect(h.adapter.runs[2]).toMatchObject({ mode: 'read-only', agent: { name: 'diagnoser' } });
    expect(h.adapter.runs[2].prompt).toContain(TEST_ID);
    expect(h.adapter.runs[3]).toMatchObject({ mode: 'write', agent: { name: 'coder' } });
  });

  it('three distinct failures leave the feature failed with its reason', async () => {
    const h = await planned([
      planScript(),
      implScript('wrong'),
      diagnoseScript('swap the operands'),
      implScript('wrong'),
      diagnoseScript('use a lookup table for multiplication'),
      implScript('wrong'),
      diagnoseScript('rewrite with bigint arithmetic'),
      implScript('wrong'),
    ]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('failed');
    expect(f.reason).toMatch(/after 3 repair cycles/);
    expect(f.repairs.map((r) => r.outcome)).toEqual(['failed', 'failed', 'failed']);
    expect(f.proof?.passed).toBe(false);
  });

  const failThreeTimes = (): Script[] => [
    planScript(),
    implScript('wrong'),
    diagnoseScript('swap the operands'),
    implScript('wrong'),
    diagnoseScript('use a lookup table for multiplication'),
    implScript('wrong'),
    diagnoseScript('rewrite with bigint arithmetic'),
    implScript('wrong'),
  ];

  it('Fix: after the automatic cycles, one targeted fix guided by the note; nothing else is redone', async () => {
    const h = await planned([...failThreeTimes(), diagnoseScript('multiply with the * operator'), implScript('correct')]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('failed');
    expect(await h.co.canFix(h.f.id)).toBe(true);
    const runsBefore = h.adapter.runs.length;

    await h.co.fix(h.f.id, 'multiply must use the * operator, not +');
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    // Exactly one diagnosis and one fix ran: no task was re-implemented.
    const newRuns = h.adapter.runs.slice(runsBefore);
    expect(newRuns.map((r) => `${r.agent.name}:${r.mode}`)).toEqual(['diagnoser:read-only', 'coder:write']);
    expect(f.runs.filter((r) => r.kind === 'task')).toHaveLength(1);
    // Both prompts name only the failing test and carry the user's note and the scope rule.
    for (const r of newRuns) {
      expect(r.prompt).toContain('Failures to fix (only these)');
      expect(r.prompt).toContain(JSON.stringify(TEST_ID));
      expect(r.prompt).toContain('multiply must use the * operator, not +');
      expect(r.prompt).toMatch(/fix only the failures listed above/i);
      expect(r.prompt).toMatch(/Do not re-implement the feature/);
    }
    expect(f.repairs.at(-1)).toMatchObject({ requested: true, note: 'multiply must use the * operator, not +', outcome: 'passed' });
    const activity = (await h.store.readActivity(h.f.id, 500)) as { kind: string; text: string }[];
    expect(activity.some((e) => e.kind === 'user' && e.text.includes('* operator'))).toBe(true);
  });

  it('a Fix that does not pass proves once and stops: no automatic cycles follow', async () => {
    const h = await planned([...failThreeTimes(), diagnoseScript('multiply with the * operator'), implScript('wrong')]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    const runsBefore = h.adapter.runs.length;
    await h.co.fix(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('failed');
    expect(f.reason).toMatch(/The fix did not make the proof pass/);
    expect(h.adapter.runs.length - runsBefore).toBe(2);
    expect(f.repairs.at(-1)).toMatchObject({ requested: true, outcome: 'failed' });
    expect(await h.co.canFix(h.f.id)).toBe(true);
  });

  it('Fix is refused without a failed proof, and the first automatic repair is scoped too', async () => {
    const h = await planned([planScript(), implScript('wrong'), diagnoseScript('compute the product'), implScript('correct')]);
    await h.co.approve(h.f.id);
    expect(await h.co.canFix(h.f.id)).toBe(false);
    await expect(h.co.fix(h.f.id)).rejects.toThrow(/last proof failed/);
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('passed');
    expect(h.adapter.runs[3].prompt).toMatch(/fix only the failures listed above/i);
    expect(await h.co.canFix(h.f.id)).toBe(false);
  });

  it('the chat transcript records the description and re-plan feedback as user messages', async () => {
    const h = await planned([planScript(), planScript()]);
    await h.co.plan(h.f.id, 'Also handle negative numbers');
    const activity = (await h.store.readActivity(h.f.id, 500)) as { kind: string; text: string }[];
    expect(activity.filter((e) => e.kind === 'user').map((e) => e.text)).toEqual(['Add a multiply(a, b) function', 'Also handle negative numbers']);
  });

  it('a repeated strategy is rejected', async () => {
    const h = await planned([
      planScript(),
      implScript('wrong'),
      diagnoseScript('swap the operands'),
      implScript('wrong'),
      diagnoseScript('Swap the operands!'),
      diagnoseScript('compute the real product'),
      implScript('correct'),
    ]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    expect(f.repairs.map((r) => r.outcome)).toEqual(['failed', 'rejected', 'passed']);
  });

  it('an exhausted budget blocks; Raise budget and continue works', async () => {
    const h = await planned([planScript(SPEC, 0.1), async () => ({ status: 'budget', costUsd: 0.1, finalMessage: '' }), implScript('correct', 0.05)], { budget: 0.2 });
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    let f = await status(h.co, h.f.id);
    expect(f.status).toBe('blocked');
    expect(f.budgetExhausted).toBe(true);
    expect(f.costUsd).toBeCloseTo(0.2);
    // Without more budget, Continue stops before starting an agent.
    await h.co.implement(h.f.id);
    expect(h.adapter.runs).toHaveLength(2);
    expect((await status(h.co, h.f.id)).reason).toMatch(/budget/);

    await expect(h.co.raiseBudget(h.f.id, 0.1)).rejects.toThrow();
    await h.co.raiseBudget(h.f.id, 1);
    await h.co.implement(h.f.id);
    f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    // The per-run limit never exceeds what is left of the feature budget.
    expect(h.adapter.runs[1].maxBudgetUsd).toBeCloseTo(0.1);
    // It resumes the session that hit the limit, whose $0.10 the runtime counts again.
    expect(h.adapter.runs[2].maxBudgetUsd).toBeCloseTo(0.9);
  });

  it('activity is redacted of secrets', async () => {
    const secret = 'sk-ant-api03-SECRETSECRETSECRETSECRET';
    const h = await planned([
      planScript(),
      async (ctl) => {
        ctl.emit({ type: 'text', text: `my key is ${secret}` });
        return implScript('correct')(ctl);
      },
    ]);
    const live: string[] = [];
    h.co.activity.on((e) => live.push(e.entry.text));
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('passed');
    expect(live.some((t) => t.includes('[REDACTED]'))).toBe(true);
    expect(live.join('\n')).not.toContain(secret);
    const storage = h.storage;
    const all = await fs.readdir(storage, { recursive: true });
    for (const file of all) {
      const p = path.join(storage, String(file));
      if ((await fs.stat(p)).isFile()) expect(await fs.readFile(p, 'utf8')).not.toContain(secret);
    }
  });
});

describe('without proof', () => {
  /** A harness whose folder has no commands set up. */
  async function unsetUp(scripts: Script[]) {
    const h = await harness(scripts);
    await fs.rm(h.store.setupFile('app'), { force: true });
    return h;
  }
  const exists = (p: string) => fs.stat(p).then(() => true, () => false);

  it('a folder without commands blocks planning, with continuing without proof as the way on', async () => {
    const h = await unsetUp([planScript()]);
    await h.co.plan(h.f.id);
    let f = await status(h.co, h.f.id);
    expect(f.status).toBe('blocked');
    expect(f.reason).toMatch(/^Set up these folders before planning: app\. Or continue without proof/);
    expect(h.adapter.runs).toHaveLength(0);

    // No spec yet, so the caller plans next.
    expect(await h.co.withoutProof(h.f.id)).toBe('plan');
    f = await status(h.co, h.f.id);
    expect(f.skipProof).toBe(true);
    await h.co.plan(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('awaiting-approval');
  });

  it('plans, implements and ends as implemented, running no build, tests or dependency check', async () => {
    const h = await unsetUp([planScript(), implScript('wrong')]);
    const f0 = await h.co.createFeature('Add multiply without proof', undefined, { skipProof: true });
    await h.co.plan(f0.id);
    let f = await status(h.co, f0.id);
    expect(f.status).toBe('awaiting-approval');
    // The planner was told there is no proof; proofs it wrote anyway are dropped, not sent back.
    const planPrompt = h.adapter.runs[0].prompt;
    expect(planPrompt).toMatch(/## This feature is implemented without proof/);
    expect(planPrompt).not.toMatch(/## How the feature will be proven|## Adding a proof command|not set up/);
    expect(h.adapter.runs[0].role).toMatch(/implemented without proof/);
    const spec = (await h.co.readSpec(f0.id)).spec!;
    expect(spec.proofs).toEqual([]);
    expect(spec.setup).toBeUndefined();

    await h.co.approve(f0.id);
    await h.co.implement(f0.id);
    f = await status(h.co, f0.id);
    expect(f.status).toBe('implemented');
    expect(f.proof).toBeUndefined();
    // Two runs (plan and the task), and no command ran: the test runner never wrote its report.
    expect(h.adapter.runs.map((r) => r.agent.name)).toEqual(['planner', 'coder']);
    expect(await exists(path.join(h.app, 'reports', 'tests.json'))).toBe(false);
    const task = h.adapter.runs[1];
    expect(task.prompt).toMatch(/## Tests \(this feature is implemented without proof\)/);
    expect(task.prompt).not.toMatch(/Tests that must exist and pass/);
    expect(task.role).toMatch(/Kode-S runs no build or tests for it and verifies nothing/);
  });

  it('turning proof off drops the spec\'s proofs and asks for approval again; the approval binds the choice', async () => {
    const h = await planned([planScript(), implScript('wrong')]);
    await h.co.approve(h.f.id);
    expect(await h.co.withoutProof(h.f.id)).toBe('ready');
    let f = await status(h.co, h.f.id);
    expect(f).toMatchObject({ status: 'awaiting-approval', skipProof: true });
    expect(f.approval).toBeUndefined();
    expect((await h.co.readSpec(h.f.id)).spec!.proofs).toEqual([]);

    // Implementing needs the new approval; with it, the wrong implementation is not caught.
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('awaiting-approval');
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    f = await status(h.co, h.f.id);
    expect(f.status).toBe('implemented');
    // Switching again does nothing to an implemented feature.
    await expect(h.co.withoutProof(h.f.id)).rejects.toThrow(/already implemented without proof/);
    expect((await status(h.co, h.f.id)).status).toBe('implemented');
  });

  it('a passed feature is proven and keeps its proof', async () => {
    const h = await planned([planScript(), implScript('correct')]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    await expect(h.co.withoutProof(h.f.id)).rejects.toThrow(/already proven/);
    expect((await status(h.co, h.f.id)).skipProof).toBeUndefined();
  });

  it('Add proof turns proof on and re-plans; tasks already done are kept and not run again', async () => {
    const withTest: Spec = { ...SPEC, tasks: [...SPEC.tasks, { id: 'T2', folder: 'app', agent: 'coder', title: 'Fix and test multiply', instructions: 'Make the test pass.' }] };
    const h = await harness([planScript(), implScript('wrong'), planScript(withTest), implScript('correct')]);
    const f0 = await h.co.createFeature('Add multiply', undefined, { skipProof: true });
    await h.co.plan(f0.id);
    await h.co.approve(f0.id);
    await h.co.implement(f0.id);
    expect((await status(h.co, f0.id)).status).toBe('implemented');

    await h.co.addProof(f0.id);
    let f = await status(h.co, f0.id);
    expect(f.skipProof).toBe(false);
    expect(f.status).toBe('awaiting-approval');
    const replan = h.adapter.runs[2].prompt;
    expect(replan).toMatch(/Prove this feature now/);
    expect(replan).toMatch(/Tasks T1 are already implemented\. Keep them in the spec unchanged, with the same IDs/);
    expect(replan).toMatch(/## How the feature will be proven/);

    await h.co.approve(f0.id);
    await h.co.implement(f0.id);
    f = await status(h.co, f0.id);
    expect(f.status).toBe('passed');
    // T1 was not run again: only T2 ran after the re-plan.
    expect(h.adapter.runs.map((r) => r.prompt.match(/^Implement task (T\d)/)?.[1]).filter(Boolean)).toEqual(['T1', 'T2']);
  });

  it('Add proof needs every folder set up and changes nothing until then', async () => {
    const h = await unsetUp([planScript(), implScript('wrong')]);
    await h.co.plan(h.f.id);
    await h.co.withoutProof(h.f.id);
    await h.co.plan(h.f.id);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    await expect(h.co.addProof(h.f.id)).rejects.toThrow(/Set up these folders before adding proof: app/);
    expect(await status(h.co, h.f.id)).toMatchObject({ status: 'implemented', skipProof: true });
  });
});

describe('repair fixes continue the session that knows the code', () => {
  it('the fix continues the task session of its folder and agent; diagnosis starts fresh', async () => {
    const h = await planned([planScript(), implScript('wrong'), diagnoseScript('compute the product'), implScript('correct')]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    const [, task, diagnose, fix] = h.adapter.runs;
    expect(task.resumeSessionId).toBeUndefined();
    expect(diagnose.resumeSessionId).toBeUndefined();
    // The task ran as the adapter's run 1, so its session is session-1.
    expect(fix).toMatchObject({ mode: 'write', resumeSessionId: 'session-1', agent: { name: 'coder' } });
    expect(fix.prompt).toMatch(/^Kode-S ran the build and the required tests after your work above, and some failed\. Repair 1/);
    expect(fix.prompt).toMatch(/read the files again before you edit them/);
    expect(f.runs.map((r) => `${r.kind}:${r.sessionId}`)).toEqual(['plan:session-0', 'task:session-1', 'diagnose:session-2', 'fix:session-1']);
  });

  it('when that session is gone, the fix starts a new one', async () => {
    const gone: Script = async () => ({ status: 'failed', finalMessage: '', error: 'No conversation found', costUsd: 0 });
    const h = await planned([planScript(), implScript('wrong'), diagnoseScript('compute the product'), gone, implScript('correct')]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('passed');
    const [, , , resumed, fresh] = h.adapter.runs;
    expect(resumed.resumeSessionId).toBe('session-1');
    expect(fresh.resumeSessionId).toBeUndefined();
    expect(fresh.prompt).toMatch(/^Repair 1 for the feature "Multiply" in folder "app"\. The feature is already implemented/);
  });

  it('only a completed run of the same folder and agent is continued', () => {
    const run = (o: Partial<TaskRun>): TaskRun => ({ kind: 'task', agent: 'coder', folder: 'app', model: 'm', effort: 'high', status: 'completed', costUsd: 0, startedAt: '', sessionId: 's', ...o });
    expect(repairSession([run({ sessionId: 'a' }), run({ kind: 'fix', sessionId: 'b' })], 'app', 'coder')).toBe('b');
    expect(repairSession([run({ sessionId: 'a' }), run({ kind: 'fix', sessionId: 'b', status: 'failed' })], 'app', 'coder')).toBe('a');
    expect(repairSession([run({ agent: 'ui-coder' })], 'app', 'coder')).toBeUndefined();
    expect(repairSession([run({ folder: 'web' })], 'app', 'coder')).toBeUndefined();
    expect(repairSession([run({ kind: 'diagnose' }), run({ kind: 'plan' })], 'app', 'coder')).toBeUndefined();
  });
});

describe('the number of automatic repairs is a setting', () => {
  it('stops after the configured number of repairs', async () => {
    const h = await planned([planScript(), implScript('wrong'), diagnoseScript('swap the operands'), implScript('wrong'), diagnoseScript('never reached')], { maxRepairCycles: 1 });
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('failed');
    expect(f.reason).toMatch(/^Proof still fails after 1 repair cycle: /);
    expect(f.repairs.map((r) => r.outcome)).toEqual(['failed']);
    // Plan, task, one diagnosis and one fix: no second cycle.
    expect(h.adapter.runs).toHaveLength(4);
  });

  it('0 turns automatic repair off; Fix still works', async () => {
    const h = await planned([planScript(), implScript('wrong'), diagnoseScript('compute the product'), implScript('correct')], { maxRepairCycles: 0 });
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    let f = await status(h.co, h.f.id);
    expect(f.status).toBe('failed');
    expect(f.reason).toMatch(/^Proof failed: .*Automatic repair is off \(kodeS\.maxRepairCycles is 0\)\. Describe what to fix and use Fix/);
    expect(h.adapter.runs).toHaveLength(2);
    expect(await h.co.canFix(h.f.id)).toBe(true);
    await h.co.fix(h.f.id, 'multiply must multiply');
    f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
  });

  it('values outside 0 to 10 fall back to the default or the maximum', () => {
    expect(repairLimit(undefined)).toBe(3);
    expect(repairLimit(-1)).toBe(3);
    expect(repairLimit(2.5)).toBe(3);
    expect(repairLimit(0)).toBe(0);
    expect(repairLimit(5)).toBe(5);
    expect(repairLimit(50)).toBe(10);
  });
});

describe('looking up the runtime models', () => {
  const coordinatorWith = (listModels: () => Promise<{ id: string; name: string }[]>) =>
    new Coordinator({
      store: new Store(path.join(process.cwd(), 'unused')),
      adapter: { start: () => { throw new Error('not used'); }, listModels },
      runner: new CommandRunner(),
      proof: new ProofChecker(new CommandRunner()),
      redactor: new Redactor({}),
      settings: () => ({ featureBudgetUsd: 10, taskTimeoutMinutes: 60 }),
    });

  it('callers at the same time share one lookup, and the answer is cached', async () => {
    let calls = 0;
    const co = coordinatorWith(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return [{ id: 'claude-opus-5-5', name: 'Opus' }];
    });
    const [a, b] = await Promise.all([co.knownModelIds(), co.knownModelIds()]);
    expect(a).toEqual(['claude-opus-5-5']);
    expect(b).toEqual(['claude-opus-5-5']);
    expect(await co.knownModelIds()).toEqual(['claude-opus-5-5']);
    expect(calls).toBe(1);
  });

  it('a failed lookup is remembered too, so it does not start the runtime again at once', async () => {
    let calls = 0;
    const co = coordinatorWith(async () => {
      calls++;
      throw new Error('no credentials');
    });
    expect(await co.knownModelIds()).toBeUndefined();
    expect(await co.knownModelIds()).toBeUndefined();
    expect(calls).toBe(1);
  });

  it('withTimeout gives up after the time limit', async () => {
    await expect(withTimeout(new Promise(() => undefined), 20, 'Listing the models')).rejects.toThrow('Listing the models took longer than 0 s.');
    await expect(withTimeout(Promise.resolve(5), 1000)).resolves.toBe(5);
  });
});

describe('self-checks: tasks and fixes check their own work before Kode-S proves it', () => {
  const wrongThenRight =
    (results: (string | undefined)[]): Script =>
    async ({ spec, signal }) => {
      await write(path.join(spec.folder, 'impl.json'), JSON.stringify({ multiply: 'wrong' }));
      results.push(await spec.beforeFinish!(signal));
      await write(path.join(spec.folder, 'impl.json'), JSON.stringify({ multiply: 'correct' }));
      results.push(await spec.beforeFinish!(signal));
      return { finalMessage: 'Implemented.\nHANDOFF: multiply is correct' };
    };

  it('the finish check sends a task with a failing test back; it fixes it in the same run and the proof passes without a repair', async () => {
    const sent: (string | undefined)[] = [];
    const h = await planned([planScript(), wrongThenRight(sent)]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    expect(f.repairs).toEqual([]);
    expect(h.adapter.runs.map((r) => r.agent.name)).toEqual(['planner', 'coder']);
    expect(sent[0]).toMatch(/^Kode-S ran this folder's checks before letting you finish \(check 1 of 2\)/);
    expect(sent[0]).toContain(`- failed: ${TEST_ID}`);
    expect(sent[0]).not.toMatch(/last time/);
    expect(sent[1]).toBeUndefined();
    const activity = (await h.store.readActivity(h.f.id, 500)) as { kind: string; text: string }[];
    expect(activity.some((e) => e.text === 'Checks fail in app: Claude was sent back to fix them (1 of 2)')).toBe(true);
    expect(activity.some((e) => e.text === 'Checks pass in app')).toBe(true);
    // The task was told about the tool and the finish check.
    const task = h.adapter.runs[1];
    expect(task.prompt).toMatch(/## Check your work as you go\n- Run this folder's commands with the mcp__kodes__check tool \("build", "test"\)/);
    expect(task.prompt).toMatch(/When you finish, Kode-S runs this folder's build and required tests itself/);
    expect(task.beforeFinishTimeoutSeconds).toBe(60 + 900 + 60);
  });

  it('past kodeS.finishChecks the run may finish, and proof and repair decide as before', async () => {
    const sent: (string | undefined)[] = [];
    const stubborn: Script = async ({ spec, signal }) => {
      await write(path.join(spec.folder, 'impl.json'), JSON.stringify({ multiply: 'wrong' }));
      sent.push(await spec.beforeFinish!(signal));
      sent.push(await spec.beforeFinish!(signal));
      return { finalMessage: 'HANDOFF: tried' };
    };
    const h = await planned([planScript(), stubborn, diagnoseScript('compute the product'), implScript('correct')], { finishChecks: 1 });
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    expect(sent[0]).toMatch(/check 1 of 1[\s\S]*This is the last time Kode-S sends you back/);
    expect(sent[1]).toBeUndefined();
    expect(f.repairs.map((r) => r.outcome)).toEqual(['passed']);
    // The fix gets the same tools and finish check as a task.
    const fix = h.adapter.runs[3];
    expect(fix.tools?.map((t) => t.name)).toEqual(['check']);
    expect(fix.beforeFinish).toBeTypeOf('function');
    expect(fix.prompt).toContain('## Check your work as you go');
  });

  it('the check tool runs declared commands without asking; 0 finish checks keeps the tool; the shell guard refuses shell edits', async () => {
    const seen: { text: string; isError?: boolean }[] = [];
    let guard: AgentRunSpec['guardCommand'];
    const usesTool: Script = async ({ spec, signal }) => {
      expect(spec.beforeFinish).toBeUndefined();
      const check = spec.tools!.find((t) => t.name === 'check')!;
      await write(path.join(spec.folder, 'impl.json'), JSON.stringify({ multiply: 'wrong' }));
      seen.push(await check.run({ command: 'test' }, signal));
      await write(path.join(spec.folder, 'impl.json'), JSON.stringify({ multiply: 'correct' }));
      seen.push(await check.run({ command: 'test' }, signal));
      seen.push(await check.run({ command: 'build' }, signal));
      guard = spec.guardCommand;
      return { finalMessage: 'HANDOFF: done' };
    };
    const h = await planned([planScript(), usesTool], { finishChecks: 0 });
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('passed');
    expect(seen[0]).toEqual({ text: expect.stringMatching(new RegExp(`FAILED \\(exit 1\\)\\n- failed: ${TEST_ID}`)), isError: false });
    expect(seen[1].text).toMatch(new RegExp(`PASSED \\(exit 0\\)\\n- passed: ${TEST_ID}`));
    expect(seen[2].text).toMatch(/^build \(`.*`\): PASSED \(exit 0\)$/);
    expect(h.co.broker.all()).toEqual([]);
    expect(h.adapter.runs[1].prompt).not.toMatch(/When you finish, Kode-S runs/);
    expect(guard!("sed -i 's/+/*/' src.js")).toMatch(/Edit or Write tool/);
    expect(guard!(`${node} run-tests.js 2>&1 | tail -3`)).toMatch(/mcp__kodes__check tool instead \(command "test"\)/);
    expect(guard!('git diff --stat')).toBeUndefined();
    const activity = (await h.store.readActivity(h.f.id, 500)) as { kind: string; text: string }[];
    expect(activity.filter((e) => e.kind === 'command' && e.text.includes('(check'))).toHaveLength(6);
  });

  it('a task followed by another in the same folder only builds when it finishes; the last one runs the required tests', async () => {
    const twoTasks: Spec = { ...SPEC, tasks: [SPEC.tasks[0], { ...SPEC.tasks[0], id: 'T2', title: 'Test multiply' }] };
    const finished: (string | undefined)[] = [];
    const task: Script = async ({ spec, signal }) => {
      await write(path.join(spec.folder, 'impl.json'), JSON.stringify({ multiply: 'correct' }));
      finished.push(await spec.beforeFinish!(signal));
      return { finalMessage: 'HANDOFF: done' };
    };
    const h = await planned([planScript(twoTasks), task, task]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('passed');
    expect(finished).toEqual([undefined, undefined]);
    expect(h.adapter.runs[1].prompt).toMatch(/runs this folder's build itself \(a later task in this folder completes its required tests\)/);
    expect(h.adapter.runs[2].prompt).toMatch(/runs this folder's build and required tests itself/);
    const activity = (await h.store.readActivity(h.f.id, 500)) as { kind: string; text: string }[];
    const checks = activity.filter((e) => e.kind === 'command' && e.text.includes('$') && e.text.includes('(check'));
    // T1: build, then the test command for its exit code; T2: build, then the required test.
    expect(checks.map((e) => e.text.replace(/^.*\(check/, '(check'))).toEqual(['(check)', '(check)', '(check)', '(check: 1 test)']);
    expect(activity.filter((e) => e.text.startsWith('Checking app before the run finishes')).map((e) => e.text)).toEqual([
      'Checking app before the run finishes: build',
      'Checking app before the run finishes: build and required tests',
    ]);
  });

  it('without proof a task gets the check tool for its declared commands, and no finish check', async () => {
    const h = await harness([planScript(), implScript('correct')]);
    const f0 = await h.co.createFeature('Add multiply without proof', undefined, { skipProof: true });
    await h.co.plan(f0.id);
    await h.co.approve(f0.id);
    await h.co.implement(f0.id);
    expect((await status(h.co, f0.id)).status).toBe('implemented');
    const task = h.adapter.runs[1];
    expect(task.tools?.map((t) => t.name)).toEqual(['check']);
    expect(task.beforeFinish).toBeUndefined();
    expect(task.prompt).toContain('## Check your work as you go');
    expect(task.prompt).not.toMatch(/Write the required tests early/);
  });
});

describe('the planner submits the spec with a tool', () => {
  const unknownCommand: Spec = { ...SPEC, proofs: [{ ...SPEC.proofs[0], command: 'nope' }] };
  const submits =
    (specs: unknown[], results: { text: string; isError?: boolean }[], finalMessage = 'Submitted the multiply spec.'): Script =>
    async ({ spec, signal }) => {
      const tool = spec.tools!.find((t) => t.name === 'submit_spec')!;
      for (const s of specs) results.push(await tool.run({ spec: s }, signal));
      return { finalMessage };
    };

  it('problems come back at once, and the accepted spec needs no correction run', async () => {
    const results: { text: string; isError?: boolean }[] = [];
    const h = await harness([submits([unknownCommand, SPEC], results)]);
    await h.co.plan(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.status).toBe('awaiting-approval');
    expect(h.adapter.runs).toHaveLength(1);
    expect(results[0].isError).toBe(true);
    expect(results[0].text).toMatch(/^Kode-S can't approve this spec yet:\n- .*"nope"/);
    expect(results[1]).toEqual({ text: "Kode-S accepted the spec. End your turn now with one short sentence; don't repeat the spec." });
    expect((await h.co.readSpec(h.f.id)).spec?.title).toBe('Multiply');
    const prompt = h.adapter.runs[0].prompt;
    expect(prompt).toMatch(/## Answer\nSubmit the spec with the mcp__kodes__submit_spec tool/);
    expect(prompt).toMatch(/Never tell a task not to run its tests or not to build/);
    expect(prompt).not.toMatch(/Kode-S runs them\./);
  });

  it('a submitted spec without tasks stops as nothing to build', async () => {
    const results: { text: string; isError?: boolean }[] = [];
    const h = await harness([submits([{ ...SPEC, tasks: [], summary: 'multiply already exists.' }], results, 'Nothing to build.')]);
    await h.co.plan(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(results[0].text).toMatch(/nothing needs building/);
    expect(f.status).toBe('blocked');
    expect(f.reason).toMatch(/^Claude found nothing to build\. multiply already exists\./);
  });

  it('a submission still rejected at the end goes to a correction run in the same session; the JSON in a reply still counts without the tool', async () => {
    const results: { text: string; isError?: boolean }[] = [];
    const h = await harness([submits([unknownCommand], results, 'I could not fix it.'), planScript()]);
    await h.co.plan(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('awaiting-approval');
    expect(h.adapter.runs).toHaveLength(2);
    expect(h.adapter.runs[1].resumeSessionId).toBe('session-0');
    expect(h.adapter.runs[1].prompt).toMatch(/"nope"[\s\S]*Submit the corrected spec with the mcp__kodes__submit_spec tool/);
  });
});

describe('review: a finished feature waits for you to accept it or ask for rework', () => {
  const reworkScript =
    (value: 'correct' | 'wrong', handoff = 'multiply rounds now'): Script =>
    async ({ spec }) => {
      await write(path.join(spec.folder, 'impl.json'), JSON.stringify({ multiply: value, rounded: true }));
      return { finalMessage: `Done.\nHANDOFF: ${handoff}`, costUsd: 0.05 };
    };

  it('a passed feature waits for review, and Accept closes it', async () => {
    const h = await planned([planScript(), implScript('correct')]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    let f = await status(h.co, h.f.id);
    expect(f).toMatchObject({ status: 'passed', review: 'pending' });
    expect(awaitingReview(f)).toBe(true);
    expect(await h.co.canRework(h.f.id)).toBe(true);

    await h.co.accept(h.f.id);
    f = await status(h.co, h.f.id);
    expect(f).toMatchObject({ status: 'passed', review: 'accepted' });
    expect(f.acceptedAt).toEqual(expect.any(String));
    expect(awaitingReview(f)).toBe(false);
    const activity = (await h.store.readActivity(h.f.id, 500)) as { kind: string; text: string }[];
    expect(activity.some((e) => e.text === 'Accepted by you: the feature is done.')).toBe(true);
  });

  it('only a finished feature can be accepted or reworked', async () => {
    const h = await planned([planScript()]);
    await expect(h.co.accept(h.f.id)).rejects.toThrow(/Only a finished feature can be accepted/);
    expect(await h.co.canRework(h.f.id)).toBe(false);
    await expect(h.co.rework(h.f.id, 'Round the result.')).rejects.toThrow(/Rework applies to a finished feature/);
  });

  it('rework continues the session that built the folder, Kode-S proves the feature again, and it waits for review again', async () => {
    const h = await planned([planScript(), implScript('correct'), reworkScript('correct')]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    await h.co.accept(h.f.id);
    const firstProof = (await status(h.co, h.f.id)).proof!;

    await h.co.rework(h.f.id, 'Round the result to two decimals.');
    const f = await status(h.co, h.f.id);
    expect(f).toMatchObject({ status: 'passed', review: 'pending' });
    expect(f.reworks).toEqual([{ at: expect.any(String), request: 'Round the result to two decimals.' }]);
    expect(f.proof?.passed).toBe(true);
    expect(f.proof?.at).not.toBe(firstProof.at);
    expect(f.runs.map((r) => r.kind)).toEqual(['plan', 'task', 'rework']);
    expect(f.runs[2].handoff).toBe('multiply rounds now');

    const run = h.adapter.runs[2];
    expect(run).toMatchObject({ mode: 'write', resumeSessionId: 'session-1', agent: { name: 'coder' } });
    expect(run.tools?.map((t) => t.name)).toEqual(['check']);
    expect(run.prompt).toMatch(/^The user reviewed the feature "Multiply" now that it is implemented and proven, and asks for more work: rework 1, in folder "app"\./);
    expect(run.prompt).toContain('## What the user asks\nRound the result to two decimals.');
    expect(run.prompt).toContain(`## Tests the spec requires in "app"\n- ${TEST_ID}`);
    expect(run.prompt).toContain('update that test to the new behavior');
    // One folder: no split of the request, and the continued session needs no feature summary.
    expect(run.prompt).not.toContain('## Your part');
    expect(run.prompt).not.toContain('Acceptance criteria:');

    const activity = (await h.store.readActivity(h.f.id, 500)) as { kind: string; text: string }[];
    expect(activity.some((e) => e.kind === 'user' && e.text === 'Round the result to two decimals.')).toBe(true);
    await h.co.accept(h.f.id);
    expect((await status(h.co, h.f.id)).review).toBe('accepted');
  });

  it('a rework that breaks the proof is repaired with automatic cycles of its own', async () => {
    const h = await planned(
      [planScript(), implScript('wrong'), diagnoseScript('compute the product'), implScript('correct'), reworkScript('wrong'), diagnoseScript('keep the rounding, multiply again'), implScript('correct')],
      { maxRepairCycles: 1 },
    );
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('passed');

    // The one automatic cycle was used before the rework; the rework round gets its own.
    await h.co.rework(h.f.id, 'Round the result.');
    const f = await status(h.co, h.f.id);
    expect(f).toMatchObject({ status: 'passed', review: 'pending' });
    expect(f.repairs.map((r) => [r.rework, r.outcome])).toEqual([
      [undefined, 'passed'],
      [1, 'passed'],
    ]);
    expect(f.runs.map((r) => r.kind)).toEqual(['plan', 'task', 'diagnose', 'fix', 'rework', 'diagnose', 'fix']);
    expect(f.runs.map((r) => r.round)).toEqual([undefined, undefined, undefined, 1, 1, undefined, 2]);
    // The second diagnosis knows the whole history, and that the rework must be kept.
    const diagnosis = h.adapter.runs[5].prompt;
    expect(diagnosis).toContain(
      '## What has been done so far (each run\'s handoff, oldest first)\n- T1 in app: multiply is wrong\n- Fix (repair 1) in app: multiply is correct\n- Rework 1 ("Round the result.") in app: multiply rounds now',
    );
    expect(diagnosis).toContain('## Changes the user asked for after reviewing (keep them)\n- Rework 1: Round the result.');
  });

  it('a stopped rework leaves the feature to continue, and Continue proves it again for review', async () => {
    const stopped: Script = async () => ({ status: 'budget', finalMessage: '', costUsd: 0.05 });
    const h = await planned([planScript(), implScript('correct'), stopped]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    await h.co.rework(h.f.id, 'Round the result.');
    let f = await status(h.co, h.f.id);
    expect(f.status).toBe('blocked');
    expect(f.reason).toMatch(/^Rework 1 in app reached its cost limit/);
    await h.co.implement(h.f.id);
    f = await status(h.co, h.f.id);
    expect(f).toMatchObject({ status: 'passed', review: 'pending' });
  });

  it('without proof, a rework comes back implemented for review, and Kode-S runs nothing', async () => {
    const h = await harness([planScript(), implScript('wrong'), reworkScript('wrong')]);
    const f0 = await h.co.createFeature('Add multiply', undefined, { skipProof: true });
    await h.co.plan(f0.id);
    await h.co.approve(f0.id);
    await h.co.implement(f0.id);
    expect(await status(h.co, f0.id)).toMatchObject({ status: 'implemented', review: 'pending' });

    await h.co.rework(f0.id, 'Handle negative numbers.');
    const f = await status(h.co, f0.id);
    expect(f).toMatchObject({ status: 'implemented', review: 'pending' });
    expect(f.proof).toBeUndefined();
    const run = h.adapter.runs[2];
    expect(run.prompt).toMatch(/now that it is implemented, and asks for more work/);
    expect(run.prompt).not.toContain('Tests the spec requires');
    expect(run.beforeFinish).toBeUndefined();
  });

  it('a feature in two folders is reworked in each, in task order; a folder left alone needs no checks', async () => {
    const h = await harness([]);
    const web = await tempDir('kodes-web-');
    await write(path.join(web, 'run-tests.js'), RUN_TESTS);
    await h.store.writeKodespace(addFolder((await h.store.readKodespace())!, web, 'web').kodespace);
    await h.store.writeSetup('web', (await h.store.readSetup('app'))!);
    const two: Spec = {
      ...SPEC,
      criteria: [crit('C1', 'multiply(a, b) returns a*b'), crit('C2', 'the page shows the product')],
      tasks: [...SPEC.tasks, { id: 'T2', folder: 'web', agent: 'coder', title: 'Show the product', instructions: 'Show multiply on the page.' }],
      proofs: [...SPEC.proofs, { criterion: 'C2', folder: 'web', command: 'test', kind: 'integration', tests: [TEST_ID] }],
    };
    const finish: (string | undefined)[] = [];
    const reworkWeb: Script = async ({ spec, signal }) => {
      finish.push(await spec.beforeFinish!(signal));
      return { finalMessage: 'Nothing to change here.\nHANDOFF: no change needed in web' };
    };
    const scripts = [planScript(two), implScript('correct'), implScript('correct'), reworkScript('correct'), reworkWeb];
    const co = new Coordinator({
      store: h.store,
      adapter: (h.adapter = new ScriptedAdapter(scripts)),
      runner: new CommandRunner(),
      proof: new ProofChecker(new CommandRunner()),
      redactor: new Redactor({}),
      settings: () => ({ featureBudgetUsd: 10, taskTimeoutMinutes: 60 }),
    });
    const f0 = await co.createFeature('Multiply, on the page');
    await co.plan(f0.id);
    await co.approve(f0.id);
    await co.implement(f0.id);
    expect((await status(co, f0.id)).status).toBe('passed');

    await co.rework(f0.id, 'Round the result.');
    const f = await status(co, f0.id);
    expect(f).toMatchObject({ status: 'passed', review: 'pending' });
    const [, , , app, onWeb] = h.adapter.runs;
    expect(app).toMatchObject({ folder: h.app, resumeSessionId: 'session-1' });
    expect(onWeb).toMatchObject({ folder: web, resumeSessionId: 'session-2' });
    expect(app.prompt).toContain('## Your part\nThis feature spans the folders "app", "web".');
    expect(onWeb.prompt).toContain('## Already done for this request\n- app: multiply rounds now');
    expect(onWeb.prompt).toMatch(/If nothing in "web" needs to change, change nothing and say so\./);
    // web is as it was when the proof passed: the finish check runs nothing there.
    expect(finish).toEqual([undefined]);
    const activity = (await h.store.readActivity(f0.id, 500)) as { kind: string; text: string }[];
    expect(activity.some((e) => e.text === 'Nothing changed in web since the last proof passed: no checks needed')).toBe(true);
  });

  it('a re-verification after the source went stale keeps the acceptance when Claude changed nothing', () => {
    const run = (startedAt: string, kind: TaskRun['kind'] = 'task'): TaskRun => ({ kind, agent: 'coder', folder: 'app', model: 'm', effort: 'high', status: 'completed', costUsd: 0, startedAt });
    const at = '2026-12-17T10:00:00.000Z';
    expect(reviewAfterFinish({ review: 'accepted', acceptedAt: at, runs: [run('2026-12-17T09:00:00.000Z')] })).toBe('accepted');
    expect(reviewAfterFinish({ review: 'accepted', acceptedAt: at, runs: [run('2026-12-17T11:00:00.000Z', 'diagnose')] })).toBe('accepted');
    for (const kind of ['task', 'fix', 'rework'] as const) expect(reviewAfterFinish({ review: 'accepted', acceptedAt: at, runs: [run('2026-12-17T11:00:00.000Z', kind)] })).toBe('pending');
    expect(reviewAfterFinish({ review: 'pending', runs: [] })).toBe('pending');
    expect(reviewAfterFinish({ runs: [run('2026-12-17T09:00:00.000Z')] })).toBe('pending');
  });

  it('automatic repairs are counted per rework round', () => {
    const r = (rework?: number, requested?: boolean) => ({ cycle: 1, diagnosis: '', strategy: '', folder: 'app', outcome: 'failed' as const, rework, requested });
    expect(automaticRepairs({ repairs: [r(), r(), r(undefined, true)] })).toBe(2);
    expect(automaticRepairs({ repairs: [r(), r()], reworks: [{ at: '', request: 'x' }] })).toBe(0);
    expect(automaticRepairs({ repairs: [r(), r(1), r(2)], reworks: [{ at: '', request: 'x' }, { at: '', request: 'y' }] })).toBe(1);
  });
});

describe('a re-plan continues the feature: tasks already done are kept', () => {
  it('the planner is told which tasks are done, a spec that changes them is sent back, and only new tasks run', async () => {
    const changed: Spec = { ...SPEC, tasks: [{ ...SPEC.tasks[0], instructions: 'Implement divide.' }] };
    const more: Spec = { ...SPEC, tasks: [...SPEC.tasks, { id: 'T2', folder: 'app', agent: 'coder', title: 'Add divide', instructions: 'Implement divide.' }] };
    const h = await planned([planScript(), implScript('correct'), planScript(changed), planScript(more), implScript('correct')]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    await h.co.plan(h.f.id, 'Also add divide.');
    expect((await status(h.co, h.f.id)).status).toBe('awaiting-approval');
    expect(h.adapter.runs[2].prompt).toContain('Also add divide.\n\nTasks T1 are already implemented. Keep them in the spec unchanged, with the same IDs');
    expect(h.adapter.runs[3].prompt).toContain('Task T1 is already implemented, so Kode-S does not run it again, but this spec changes it.');
    // The user's words are recorded as they wrote them.
    const activity = (await h.store.readActivity(h.f.id, 500)) as { kind: string; text: string }[];
    expect(activity.filter((e) => e.kind === 'user').map((e) => e.text)).toEqual(['Add a multiply(a, b) function', 'Also add divide.']);

    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    expect(await status(h.co, h.f.id)).toMatchObject({ status: 'passed', review: 'pending' });
    expect(h.adapter.runs.map((r) => r.prompt.match(/^Implement task (T\d)/)?.[1]).filter(Boolean)).toEqual(['T1', 'T2']);
    // The new task is told what the earlier one did.
    expect(h.adapter.runs[4].prompt).toContain('## Notes from earlier work (oldest first)\n- T1 in app: multiply is correct');
  });

  it('only a changed task that is done is a problem', () => {
    const done = SPEC.tasks;
    expect(changedDoneTasks(done, SPEC)).toEqual([]);
    expect(changedDoneTasks(done, { ...SPEC, tasks: [{ ...SPEC.tasks[0], title: 'A new title' }] })).toEqual([]);
    expect(changedDoneTasks(done, { ...SPEC, tasks: [] })).toEqual([]);
    expect(changedDoneTasks(done, { ...SPEC, tasks: [{ ...SPEC.tasks[0], folder: 'web' }] })).toHaveLength(1);
  });
});

describe('work is handed on between runs', () => {
  it('the diagnosis gets what the task did; a fix in a new session gets its folder\'s record', async () => {
    const gone: Script = async () => ({ status: 'failed', finalMessage: '', error: 'No conversation found', costUsd: 0 });
    const h = await planned([planScript(), implScript('wrong'), diagnoseScript('compute the product'), gone, implScript('correct')]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('passed');
    const [, , diagnose, continued, fresh] = h.adapter.runs;
    expect(diagnose.prompt).toContain("## What has been done so far (each run's handoff, oldest first)\n- T1 in app: multiply is wrong");
    // The continued session knows its own work; the new one is told.
    expect(continued.prompt).not.toContain('What earlier runs did');
    expect(fresh.prompt).toContain('## What earlier runs did in "app" (oldest first)\n- T1 in app: multiply is wrong');
  });

  it('when the finish check sent the task back after its HANDOFF, the handoff is kept', async () => {
    const sentBack: Script = async ({ spec }) => {
      await write(path.join(spec.folder, 'impl.json'), JSON.stringify({ multiply: 'correct' }));
      return { finalMessage: 'Fixed the failing test; the checks pass.', handoffMessage: 'Implemented.\nHANDOFF: multiply is in src/math.js, exported from index.js' };
    };
    const h = await planned([planScript(), sentBack]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    const f = await status(h.co, h.f.id);
    expect(f.runs[1].handoff).toBe("multiply is in src/math.js, exported from index.js Then, after Kode-S's checks: Fixed the failing test; the checks pass.");
  });

  it('the user\'s answers are kept on the feature, and tasks and re-plans get them', async () => {
    const ask: Script = async (ctl) => {
      await ctl.ask({ kind: 'question', questions: [{ question: 'Integers only?', options: [{ label: 'Yes' }, { label: 'No' }] }] });
      return planScript()(ctl);
    };
    const h = await harness([ask, implScript('correct'), planScript()]);
    h.co.requestsChanged.on((rs) => {
      const p = rs.find((r) => r.state === 'pending');
      if (p) h.co.decide(p.request.id, { type: 'answer', answers: { 'Integers only?': 'No, decimals too' } });
    });
    await h.co.plan(h.f.id);
    await waitFor(async () => !!(await status(h.co, h.f.id)).answers?.length);
    expect((await status(h.co, h.f.id)).answers).toEqual([{ at: expect.any(String), question: 'Integers only?', answer: 'No, decimals too' }]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    expect(h.adapter.runs[1].prompt).toContain("## The user's answers to earlier questions\nThe user answered these during this feature. They still hold unless the spec says otherwise.\n- Integers only?\n  Answer: No, decimals too");
    await h.co.plan(h.f.id, 'Also handle zero.');
    expect(h.adapter.runs[2].prompt).toContain('Answer: No, decimals too');
  });

  it('a task retried in a new session is told how far the interrupted attempt got', async () => {
    const half: Script = async () => ({ status: 'budget', finalMessage: 'Wrote multiply; the test is still missing.', costUsd: 0.2 });
    const gone: Script = async () => ({ status: 'failed', finalMessage: '', error: 'No conversation found', costUsd: 0 });
    const h = await planned([planScript(), half, gone, implScript('correct')]);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('blocked');
    await h.co.raiseBudget(h.f.id, 20);
    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('passed');
    expect(h.adapter.runs[2].resumeSessionId).toBe('session-1');
    expect(h.adapter.runs[3].prompt).toMatch(/^An earlier attempt at this task was interrupted and may have left partial changes\. Inspect the folder and complete the work\.\nIts last message was:\n> Wrote multiply; the test is still missing\./);
  });
});

describe('bug fixes: the investigator plans, tests reproduce the bug first, then the fix', () => {
  const BUG: Spec = {
    ...SPEC,
    change: 'fix-multiply',
    title: 'multiply adds instead of multiplying',
    cause: 'multiply() uses + instead of *.',
    tasks: [
      { id: 'T1', folder: 'app', agent: 'coder', title: 'Reproduce: test multiply', instructions: 'Write the test.', phase: 'test' },
      { id: 'T2', folder: 'app', agent: 'coder', title: 'Fix multiply', instructions: 'Use *.' },
    ],
  };
  // The test task: the code still has the bug, so the test it writes fails.
  const writesTest =
    (finished: (string | undefined)[] = [], impl: 'wrong' | 'correct' = 'wrong'): Script =>
    async ({ spec, signal }) => {
      await write(path.join(spec.folder, 'impl.json'), JSON.stringify({ multiply: impl }));
      if (spec.beforeFinish) finished.push(await spec.beforeFinish(signal));
      return { finalMessage: 'HANDOFF: wrote the test' };
    };

  async function bug(scripts: Script[]) {
    const h = await harness(scripts);
    const f = await h.co.createFeature('multiply(2, 3) returns 5 instead of 6', undefined, { workflow: 'bug' });
    return { ...h, f };
  }

  it('the investigator plans read-only with its tools; the tests run first and fail; the fix gets the reproduction; it waits for review', async () => {
    const finished: (string | undefined)[] = [];
    const h = await bug([planScript(BUG), writesTest(finished), implScript('correct')]);
    await h.co.plan(h.f.id);
    let f = await status(h.co, h.f.id);
    expect(f.workflow).toBe('bug');
    expect(f.status).toBe('awaiting-approval');
    const plan = h.adapter.runs[0];
    expect(plan.agent.name).toBe('investigator');
    expect(plan.mode).toBe('read-only');
    expect(plan.prompt).toMatch(/^Investigate this bug and plan its fix\./);
    expect(plan.tools?.map((t) => t.name)).toEqual(expect.arrayContaining(['git', 'run_command']));
    expect(plan.role).toContain('mcp__kodes__run_command');

    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    expect(f.review).toBe('pending');
    expect(h.adapter.runs.map((r) => r.agent.name)).toEqual(['investigator', 'coder', 'coder']);
    // The test task's finish check found its test failing, as it should.
    expect(finished).toEqual([undefined]);
    expect(f.reproduction).toMatchObject({ confirmed: true, proofs: [{ folder: 'app', tests: [{ id: TEST_ID, status: 'failed' }] }] });
    expect(h.adapter.runs[1].prompt).toContain('## Tests to write now (they must FAIL until the bug is fixed)');
    expect(h.adapter.runs[2].prompt).toContain('multiply() uses + instead of *.');
    expect(h.adapter.runs[2].prompt).toContain(`- failed: ${TEST_ID}`);
    const activity = (await h.store.readActivity(h.f.id, 500)) as { kind: string; text: string }[];
    expect(activity.some((e) => e.text === 'Reproduced: 1 test fails because of the bug, as it should. Now the fix.')).toBe(true);
  });

  it('a test that passes before the fix blocks; Continue checks again, and you can go on without a reproduction', async () => {
    const sent: (string | undefined)[] = [];
    const h = await bug([planScript(BUG), writesTest(sent, 'correct'), implScript('correct')]);
    await h.co.plan(h.f.id);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    let f = await status(h.co, h.f.id);
    // The finish check sent the test task back (twice, the default), then Kode-S checked itself.
    expect(sent[0]).toMatch(/^Kode-S ran the tests you wrote before letting you finish \(check 1 of 2\)/);
    expect(f.status).toBe('blocked');
    expect(f.reason).toMatch(new RegExp(`^The tests don't reproduce the bug yet: "${TEST_ID}" passes already, so it does not reproduce the bug\\..* Fix the tests and Continue, re-plan with feedback, or continue without a reproduction\\.$`));
    expect(f.reproduction).toMatchObject({ confirmed: false });
    expect(h.adapter.runs).toHaveLength(2);

    await h.co.implement(h.f.id);
    expect((await status(h.co, h.f.id)).status).toBe('blocked');
    expect(h.adapter.runs).toHaveLength(2);

    await h.co.continueWithoutReproduction(h.f.id);
    expect((await status(h.co, h.f.id)).reproduction?.waived).toBe(true);
    await h.co.implement(h.f.id);
    f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    expect(h.adapter.runs.map((r) => r.agent.name)).toEqual(['investigator', 'coder', 'coder']);
    await expect(h.co.continueWithoutReproduction(h.f.id)).rejects.toThrow(/no failed tests-first check/);
  });

  it('a workflow without approval or review approves the spec, implements it and accepts it when it passes', async () => {
    const h = await harness([planScript(), implScript('correct')]);
    await h.store.writeKodespace(upsertWorkflow((await h.store.readKodespace())!, 'quick', { approval: false, review: false }));
    const f0 = await h.co.createFeature('Add multiply quickly', undefined, { workflow: 'quick' });
    await h.co.plan(f0.id);
    const f = await status(h.co, f0.id);
    expect(f.status).toBe('passed');
    expect(f.approval).toBeDefined();
    expect(f.review).toBe('accepted');
    expect(f.acceptedAt).toBeDefined();
    const activity = (await h.store.readActivity(f0.id, 500)) as { kind: string; text: string }[];
    expect(activity.some((e) => e.text === 'Approved automatically: the quick workflow does not ask for approval.')).toBe(true);
    await expect(h.co.createFeature('x', undefined, { workflow: 'nope' })).rejects.toThrow(/does not exist/);
  });

  it("a workflow's own diagnoser and number of repair cycles are used", async () => {
    const h = await harness([planScript(), implScript('wrong'), diagnoseScript('compute the product'), implScript('wrong')]);
    await h.store.writeKodespace(upsertWorkflow((await h.store.readKodespace())!, 'strict', { repair_cycles: 1, diagnoser: 'investigator' }));
    const f0 = await h.co.createFeature('Add multiply', undefined, { workflow: 'strict' });
    await h.co.plan(f0.id);
    await h.co.approve(f0.id);
    await h.co.implement(f0.id);
    const f = await status(h.co, f0.id);
    expect(f.status).toBe('failed');
    expect(f.repairs).toHaveLength(1);
    expect(h.adapter.runs.map((r) => r.agent.name)).toEqual(['planner', 'coder', 'investigator', 'coder']);
  });

  it("an agent's tools and MCP servers reach its runs; a missing environment variable blocks before the run starts", async () => {
    const h = await harness([planScript(), implScript('correct')]);
    let ks = (await h.store.readKodespace())!;
    ks = upsertMcpServer(ks, 'tracker', { command: node, args: ['tracker.js'], env: { TOKEN: '${env:KODES_TEST_TRACKER_TOKEN}' } });
    ks = upsertAgent(ks, 'coder', { ...ks.agents.coder, tools: ['web', 'git'], mcp: ['tracker'] });
    await h.store.writeKodespace(ks);
    delete process.env.KODES_TEST_TRACKER_TOKEN;
    await h.co.plan(h.f.id);
    await h.co.approve(h.f.id);
    await h.co.implement(h.f.id);
    let f = await status(h.co, h.f.id);
    expect(f.status).toBe('blocked');
    expect(f.reason).toBe('The MCP server "tracker" needs the environment variable KODES_TEST_TRACKER_TOKEN, which is not set for VS Code. Set it, or edit the agent "coder".');
    expect(h.adapter.runs).toHaveLength(1);

    process.env.KODES_TEST_TRACKER_TOKEN = 'secret-1';
    try {
      await h.co.implement(h.f.id);
    } finally {
      delete process.env.KODES_TEST_TRACKER_TOKEN;
    }
    f = await status(h.co, h.f.id);
    expect(f.status).toBe('passed');
    const task = h.adapter.runs[1];
    expect(task.web).toBe(true);
    expect(task.mcpServers).toEqual({ tracker: { command: node, args: ['tracker.js'], env: { TOKEN: 'secret-1' } } });
    expect(task.tools?.map((t) => t.name)).toEqual(['check', 'git']);
    expect(task.role).toContain('mcp__kodes__git');
    expect(task.role).toContain('The MCP server "tracker"');
    // The planner was not given them.
    expect(h.adapter.runs[0].web).toBeUndefined();
    expect(h.adapter.runs[0].mcpServers).toBeUndefined();
  });
});

import { describe, expect, it } from 'vitest';
import { createKodespace, addFolder, upsertAgent } from '../../src/core/kodespace';
import { approvalHash, extractJson, NO_PROOF_IN_SPEC, parseSpec, setupAdditions, validateSpec, withoutProofs } from '../../src/core/spec';
import { diagnosisPrompt, fixPrompt, folderClaudeSection, isRepeatedStrategy, parseDiagnosis, planningPrompt, SPEC_SCHEMA_NO_PROOF, specCorrectionPrompt, taskPrompt } from '../../src/core/prompts';
import type { FolderSetup, Spec } from '../../src/core/types';
import { CHANGE, crit } from './helpers';

const ks = addFolder(createKodespace('k', [], { model: 'claude-opus-5-5', effort: 'high' }), process.cwd(), 'app').kodespace;
const setups: Record<string, FolderSetup> = {
  app: { commands: { test: { run: ['npm', 'test'], report: 'reports/tests.json' }, e2e: { run: ['npx', 'playwright', 'test'], report: 'reports/e2e.json' }, build: { run: ['npm', 'run', 'build'] } }, verify: ['build', 'test'] },
};
const spec: Spec = {
  ...CHANGE,
  title: 'Multiply',
  criteria: [crit('C1', 'multiply(a, b) returns the product'), crit('C2', 'The page shows the product')],
  tasks: [{ id: 'T1', folder: 'app', agent: 'coder', title: 'Add multiply', instructions: 'Add it' }],
  proofs: [
    { criterion: 'C1', folder: 'app', command: 'test', kind: 'integration', tests: ['multiply multiplies'] },
    { criterion: 'C2', folder: 'app', command: 'e2e', kind: 'ui', tests: ['page shows product'] },
  ],
};

describe('spec parsing', () => {
  it('accepts JSON wrapped in prose or a code fence', () => {
    const json = JSON.stringify(spec);
    expect(parseSpec(json)).toMatchObject({ title: 'Multiply' });
    expect(parseSpec(`Here is the plan:\n\`\`\`json\n${json}\n\`\`\`\nLet me know.`)).toMatchObject({ title: 'Multiply' });
    expect(parseSpec(`I looked at the code. ${json} That's it {not json}.`).proofs).toHaveLength(2);
    expect(() => extractJson('no json here')).toThrow();
  });
});

describe('spec validation', () => {
  it('accepts a valid spec with integration and UI proofs', () => {
    expect(validateSpec(spec, ks, setups)).toEqual([]);
  });

  it('gives clear reasons for invalid specs', () => {
    const bad: Spec = {
      title: '',
      criteria: [{ id: 'C1', text: 'x' }, { id: 'C2', text: 'y' }],
      tasks: [{ id: 'T1', folder: 'nope', agent: 'ghost', title: 't', instructions: 'i' }],
      proofs: [
        { criterion: 'C1', folder: 'app', command: 'build', kind: 'integration', tests: ['a'] },
        { criterion: 'C1', folder: 'app', command: 'test', kind: 'manual' as never, tests: [] },
      ],
    };
    const errors = validateSpec(bad, ks, setups).join('\n');
    expect(errors).toMatch(/no title/);
    expect(errors).toMatch(/unknown folder "nope"/);
    expect(errors).toMatch(/unknown agent "ghost"/);
    expect(errors).toMatch(/declares no test report/);
    expect(errors).toMatch(/"integration" test or "ui" automation/);
    expect(errors).toMatch(/exact test IDs/);
    expect(errors).toMatch(/Criterion C2 has no proof/);
  });
});

describe('commands a spec adds to a folder setup', () => {
  const uiSetup: FolderSetup = { commands: { build: { run: ['npm', 'run', 'build'] } }, verify: ['build'] };
  const withUi: Spec = {
    ...CHANGE,
    title: 'Login page',
    criteria: [crit('C1', 'The login page signs a user in')],
    tasks: [{ id: 'T1', folder: 'app', agent: 'coder', title: 'Login page', instructions: 'Build it and its UI runner scenario' }],
    proofs: [{ criterion: 'C1', folder: 'app', command: 'ui', kind: 'ui', tests: ['login signs in'] }],
    setup: [{ folder: 'app', name: 'ui', run: ['npm', 'run', 'test:ui'], report: '.kode/validation/ui-proof.json', report_format: 'minimal', timeout_seconds: 900, reason: 'The folder has a UI runner but no declared command.' }],
  };

  it('a proof may use a command the spec adds; without it the error names the usable commands and the way out', () => {
    expect(validateSpec(withUi, ks, { app: uiSetup })).toEqual([]);
    const errors = validateSpec({ ...withUi, setup: undefined }, ks, { app: uiSetup }).join('\n');
    expect(errors).toMatch(/uses "ui", which is not a command of folder "app" \(commands with a report there: none\)\. Use one of them, or add the command under "setup"/);
  });

  it('an added command may not replace an existing one, must stay inside the folder, and must be used', () => {
    const replaces = validateSpec({ ...withUi, setup: [{ ...withUi.setup![0], name: 'build' }], proofs: [{ ...withUi.proofs[0], command: 'build' }] }, ks, { app: uiSetup }).join('\n');
    expect(replaces).toMatch(/would replace an existing command/);
    const outside = validateSpec({ ...withUi, setup: [{ ...withUi.setup![0], report: '../elsewhere.json' }] }, ks, { app: uiSetup }).join('\n');
    expect(outside).toMatch(/path inside the folder/);
    const unused = validateSpec({ ...withUi, setup: [...withUi.setup!, { ...withUi.setup![0], name: 'e2e2' }] }, ks, { app: uiSetup }).join('\n');
    expect(unused).toMatch(/"e2e2" for folder "app" is not used by any proof/);
    const noReason = validateSpec({ ...withUi, setup: [{ ...withUi.setup![0], reason: '' }] }, ks, { app: uiSetup }).join('\n');
    expect(noReason).toMatch(/must say why/);
  });

  it('after approval the command exists, and the same spec still validates', () => {
    const additions = setupAdditions(withUi, { app: uiSetup });
    expect(additions.app.commands.ui).toEqual({ run: ['npm', 'run', 'test:ui'], report: '.kode/validation/ui-proof.json', report_format: 'minimal', timeout_seconds: 900 });
    expect(validateSpec(withUi, ks, additions)).toEqual([]);
    expect(setupAdditions(withUi, additions)).toEqual({});
  });

  it('parses "setup" from the planner answer, including a command given as one string', () => {
    const parsed = parseSpec(JSON.stringify({ ...withUi, setup: [{ ...withUi.setup![0], run: 'npm run test:ui' }] }));
    expect(parsed.setup![0].run).toEqual(['npm', 'run', 'test:ui']);
    expect(parseSpec(JSON.stringify(spec)).setup).toBeUndefined();
  });
});

describe('approval hash', () => {
  it('changes with the spec, the folder setup and the agent settings', () => {
    const h = approvalHash(spec, ks, setups);
    expect(approvalHash(JSON.parse(JSON.stringify(spec)), ks, setups)).toBe(h);
    expect(approvalHash({ ...spec, title: 'Other' }, ks, setups)).not.toBe(h);
    const setups2 = { app: { ...setups.app, verify: ['test'] } };
    expect(approvalHash(spec, ks, setups2)).not.toBe(h);
    const ks2 = upsertAgent(ks, 'coder', { ...ks.agents.coder, effort: 'max' });
    expect(approvalHash(spec, ks2, setups)).not.toBe(h);
    // An agent the spec does not use does not matter.
    const ks3 = upsertAgent(ks, 'unused', { model: 'claude-haiku-5-5', effort: 'low' });
    expect(approvalHash(spec, ks3, setups)).toBe(h);
  });
});

describe('prompts', () => {
  it('the planning prompt explains integration vs UI automation proofs', () => {
    const p = planningPrompt('Add multiply', ks, setups);
    expect(p).toMatch(/"kind": "integration"/);
    expect(p).toMatch(/"kind": "ui"/);
    expect(p).toContain('"test": `npm test` → reports/tests.json');
    expect(p).toMatch(/other commands \(no report, not usable as proof\): "build" \(`npm run build`\)/);
  });

  it('the planning prompt states what each folder can prove, its own configuration, and to start from the code that exists', () => {
    const ks2 = addFolder(ks, process.cwd() + '/web', 'web').kodespace;
    const s2 = { ...setups, web: { commands: { build: { run: ['npm', 'run', 'build'] } }, verify: ['build'] } };
    const p = planningPrompt('Add a login page', ks2, s2, undefined, undefined, { web: { claudeMd: true, skills: ['ui-proof'], subagents: ['ui-proof-writer'] } });
    expect(p).toMatch(/### web:[\s\S]*NO command writes a test report/);
    expect(p).toMatch(/web[\\/]CLAUDE\.md first/);
    expect(p).toMatch(/skills \(load with the Skill tool[^\n]*\n {4}- ui-proof\n/);
    expect(p).toMatch(/subagents \(in \.claude\/agents\/\) the implementing agent can delegate to:\n {4}- ui-proof-writer/);
    expect(p).toMatch(/## Use each folder's own Claude setup/);
    expect(p).toMatch(/name it in that task's instructions \("Follow the <name> skill/);
    expect(p).toMatch(/"Use the <name> subagent to …"/);
    expect(p).toMatch(/prove that criterion with the existing test's exact ID and add no task for it/);
    expect(p).toMatch(/## Adding a proof command/);
    expect(p).toMatch(/Never leave a criterion without a proof/);
    expect(p).toMatch(/"setup": \[/);
  });

  it('the planning prompt has no folder-setup section when no folder has its own Claude setup', () => {
    expect(planningPrompt('Add multiply', ks, setups)).not.toMatch(/own Claude setup/);
  });

  it("task, fix and diagnosis prompts tell the run to use the folder's CLAUDE.md, skills and subagents", () => {
    const claude = {
      claudeMd: true,
      skills: ['api-tests'],
      subagents: ['reviewer'],
      skillInfo: [{ name: 'api-tests', description: 'How to write API integration tests here' }],
      subagentInfo: [{ name: 'code-reviewer', description: 'Reviews a change against the house style' }],
    };
    const spec: Spec = {
      title: 'Multiply', summary: 's', why: 'w'.repeat(60), change: 'add-multiply',
      criteria: [{ id: 'C1', text: 'The calculator SHALL multiply.' }],
      tasks: [{ id: 'T1', folder: 'app', agent: 'coder', title: 'Add multiply', instructions: 'Add it.' }],
      proofs: [{ criterion: 'C1', folder: 'app', command: 'test', kind: 'integration', tests: ['multiplies'] }],
    } as Spec;

    const task = taskPrompt(spec, spec.tasks[0], ks, [], undefined, undefined, claude);
    expect(task).toMatch(/## This folder's own Claude setup/);
    expect(task).toMatch(/\*\*CLAUDE\.md\*\* is loaded into this session\. Follow it/);
    expect(task).toMatch(/load it with the Skill tool and follow it[^\n]*\n {4}- api-tests: How to write API integration tests here/);
    // The subagent is listed by the name Claude knows it by, with what it is for.
    expect(task).toMatch(/delegate that part with the Agent tool, setting subagent_type to its name[^\n]*\n {4}- code-reviewer: Reviews a change/);

    const fix = fixPrompt(spec, { diagnosis: 'd', strategy: 's', folder: 'app', instructions: 'i' }, 1, [], undefined, claude);
    expect(fix).toMatch(/## This folder's own Claude setup[\s\S]*Agent tool/);

    const diag = diagnosisPrompt(spec, [], [], [], undefined, claude);
    expect(diag).toMatch(/## This folder's own Claude setup/);
    expect(diag).toMatch(/you can't run them, but when one fits the fix[^\n]*\n {4}- code-reviewer/);
    expect(diag).not.toMatch(/Agent tool/);

    // Nothing to say when the folder has no Claude setup of its own.
    expect(taskPrompt(spec, spec.tasks[0], ks, [], undefined, undefined, { claudeMd: false, skills: [], subagents: [] })).not.toMatch(/own Claude setup/);
    expect(folderClaudeSection(undefined, 'write')).toBe('');
    // Long descriptions are cut short.
    const long = folderClaudeSection({ claudeMd: false, skills: ['x'], subagents: [], skillInfo: [{ name: 'x', description: 'a'.repeat(1000) }] }, 'write');
    expect(long).toMatch(/- x: a{299}…/);
  });

  it('without proof, a spec needs no proofs and no folder setup, must have no proofs, and the approval binds the choice', () => {
    const base = { ...JSON.parse(JSON.stringify(spec)), proofs: [] } as Spec;
    // With proof (the default) the same spec is missing its proofs.
    expect(validateSpec(base, ks, setups).join(' ')).toMatch(/has no proof/);
    // Without proof, folders need no setup at all.
    expect(validateSpec(base, ks, {}, { skipProof: true })).toEqual([]);
    expect(validateSpec(spec, ks, setups, { skipProof: true })).toEqual([NO_PROOF_IN_SPEC]);
    expect(withoutProofs({ ...spec, setup: [] })).toEqual(base);
    // The content rules still apply.
    expect(validateSpec({ ...base, tasks: [] }, ks, {}, { skipProof: true })).toContain('The spec has no tasks.');
    expect(approvalHash(base, ks, setups, { skipProof: true })).not.toBe(approvalHash(base, ks, setups));
    expect(approvalHash(base, ks, setups, { skipProof: false })).toBe(approvalHash(base, ks, setups));
  });

  it('the planning, correction and task prompts drop the proof rules without proof', () => {
    const p = planningPrompt('Add multiply', ks, {}, undefined, undefined, {}, {}, { skipProof: true });
    expect(p).toMatch(/## This feature is implemented without proof[\s\S]*"proofs": \[\] and leave out "setup"/);
    expect(p).toMatch(/## Kodespace folders\n/);
    expect(p).not.toMatch(/How the feature will be proven|Adding a proof command|not set up|exact test ID/);
    expect(p).toMatch(/For this feature "proofs" is \[\]/);
    // The answer shape has an empty proofs list and no setup, and is still valid JSON in outline.
    expect(SPEC_SCHEMA_NO_PROOF).toMatch(/"files": \[[^\n]*\] \}\],\n {2}"proofs": \[\]\n\}$/);
    expect(SPEC_SCHEMA_NO_PROOF).not.toMatch(/"setup"/);
    expect(specCorrectionPrompt(['x'], { skipProof: true })).toMatch(/keep "proofs" empty/);
    const task = taskPrompt(withoutProofs(spec), spec.tasks[0], ks, [], undefined, undefined, undefined, { skipProof: true });
    expect(task).toMatch(/## Tests \(this feature is implemented without proof\)/);
    expect(task).not.toMatch(/Write these tests with exactly these names/);
  });

  it('parses diagnoses and rejects repeated strategies', () => {
    expect(parseDiagnosis('```json\n{"diagnosis":"d","strategy":"fix the off by one in multiply","folder":"app","instructions":"i"}\n```').folder).toBe('app');
    expect(() => parseDiagnosis('{"diagnosis":"d"}')).toThrow();
    expect(isRepeatedStrategy('Fix the off-by-one in multiply', ['fix the off by one in multiply'])).toBe(true);
    expect(isRepeatedStrategy('Rewrite the parser to handle negative numbers', ['fix the off by one in multiply'])).toBe(false);
  });
});

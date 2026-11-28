import { describe, expect, it } from 'vitest';
import { createKodespace, addFolder, upsertAgent } from '../../src/core/kodespace';
import { approvalHash, extractJson, parseSpec, setupAdditions, validateSpec } from '../../src/core/spec';
import { isRepeatedStrategy, parseDiagnosis, planningPrompt } from '../../src/core/prompts';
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
    expect(p).toMatch(/skills \(load with the Skill tool[^\n]*ui-proof/);
    expect(p).toMatch(/prove that criterion with the existing test's exact ID and add no task for it/);
    expect(p).toMatch(/## Adding a proof command/);
    expect(p).toMatch(/Never leave a criterion without a proof/);
    expect(p).toMatch(/"setup": \[/);
  });

  it('parses diagnoses and rejects repeated strategies', () => {
    expect(parseDiagnosis('```json\n{"diagnosis":"d","strategy":"fix the off by one in multiply","folder":"app","instructions":"i"}\n```').folder).toBe('app');
    expect(() => parseDiagnosis('{"diagnosis":"d"}')).toThrow();
    expect(isRepeatedStrategy('Fix the off-by-one in multiply', ['fix the off by one in multiply'])).toBe(true);
    expect(isRepeatedStrategy('Rewrite the parser to handle negative numbers', ['fix the off by one in multiply'])).toBe(false);
  });
});

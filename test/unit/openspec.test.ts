import * as os from 'node:os';
import { describe, expect, it } from 'vitest';
import { addFolder, createKodespace } from '../../src/core/kodespace';
import { checkOpenSpec, renderOpenSpec, type OpenSpecChange } from '../../src/core/openspec';
import { planningPrompt, taskPrompt } from '../../src/core/prompts';
import { openSpecProblems, parseSpec, validateSpec } from '../../src/core/spec';
import type { FolderSetup, Spec } from '../../src/core/types';

const TODO: Spec = {
  change: 'add-todo-persistence',
  title: 'Todo persistence',
  why: 'Todos disappear when the API restarts because they only live in memory, so users lose their lists.',
  summary: 'Store todos in PostgreSQL through the existing repository pattern.',
  criteria: [
    {
      id: 'C1',
      name: 'Todo saved to the database',
      capability: 'todo-persistence',
      text: 'The system SHALL save each new todo to the database.',
      scenarios: [{ name: 'Create a todo', given: ['a signed-in user'], when: ['the user adds the todo "Buy milk"'], then: ['the todo is stored in the database', 'it is listed after a restart'] }],
    },
    {
      id: 'C2',
      name: 'Todos listed after reload',
      capability: 'todo-list-ui',
      text: 'The todo page MUST list the todos stored for the signed-in user.',
      scenarios: [{ name: 'Reload the page', when: ['the user reloads the todo page'], then: ['the stored todos are listed'] }],
    },
  ],
  tasks: [
    { id: 'T1', folder: 'api', agent: 'coder', title: 'Persist todos', instructions: 'Add a PostgreSQL repository.', size: 'medium', files: [{ path: 'src/TodoRepository.cs', new: true, why: 'the repository' }] },
    { id: 'T2', folder: 'web', agent: 'coder', title: 'Load todos on start', instructions: 'Fetch /api/todos on load.' },
  ],
  proofs: [
    { criterion: 'C1', folder: 'api', command: 'test', kind: 'integration', tests: ['TodoTests.SavesTodo'] },
    { criterion: 'C2', folder: 'web', command: 'e2e', kind: 'ui', tests: ['todos survive a reload'] },
  ],
};

const strict = (c: OpenSpecChange) => checkOpenSpec(c).map((i) => `${i.level} ${i.file}: ${i.message}`);

describe('OpenSpec: specs are written as OpenSpec changes', () => {
  it('renders proposal, design, tasks and one delta spec per capability under the change name', () => {
    const c = renderOpenSpec(TODO);
    expect(c.change).toBe('add-todo-persistence');
    expect(Object.keys(c.files).sort()).toEqual(['design.md', 'proposal.md', 'specs/todo-list-ui/spec.md', 'specs/todo-persistence/spec.md', 'tasks.md']);
    expect(c.files['specs/todo-persistence/spec.md']).toBe(
      [
        '# Delta for Todo Persistence',
        '',
        '## ADDED Requirements',
        '',
        '### Requirement: Todo saved to the database',
        'The system SHALL save each new todo to the database.',
        '',
        '#### Scenario: Create a todo',
        '- **GIVEN** a signed-in user',
        '- **WHEN** the user adds the todo "Buy milk"',
        '- **THEN** the todo is stored in the database',
        '- **AND** it is listed after a restart',
        '',
      ].join('\n'),
    );
    expect(c.files['proposal.md']).toMatch(/^# Proposal: Todo persistence\n\n## Why\nTodos disappear .*\n\n## What Changes\n/);
    expect(c.files['proposal.md']).toContain('- Affected specs: `todo-persistence`, `todo-list-ui`');
    expect(c.files['tasks.md']).toContain('- [ ] 1.1 Persist todos (`api`, agent `coder`)');
    expect(c.files['tasks.md']).toContain('- [ ] 2.2 Prove "Todos listed after reload": run `e2e` in `web` (UI automation) and check `todos survive a reload` pass');
    expect(c.files['design.md']).toContain('| Todo saved to the database | `api` | `test` | integration | `TodoTests.SavesTodo` |');
  });

  it('passes the OpenSpec validator rules in strict mode (no errors, no warnings)', () => {
    expect(strict(renderOpenSpec(TODO))).toEqual([]);
  });

  it('checks off done tasks and proven requirements', () => {
    const c = renderOpenSpec(TODO, { taskDone: (t) => t === 'T1', proven: (id) => id === 'C1' });
    expect(c.files['tasks.md']).toContain('- [x] 1.1 Persist todos');
    expect(c.files['tasks.md']).toContain('- [ ] 1.2 Load todos on start');
    expect(c.files['tasks.md']).toContain('- [x] 2.1 Prove "Todo saved to the database"');
    expect(strict(c)).toEqual([]);
  });

  it('the conformance check catches what OpenSpec rejects', () => {
    const issues = (files: Record<string, string>) => strict({ change: 'x', files: { ...renderOpenSpec(TODO).files, ...files } }).join('\n');
    expect(issues({ 'proposal.md': '## Why\nToo short.\n\n## What Changes\n- x\n' })).toMatch(/ERROR proposal\.md: Why is 10 characters/);
    expect(issues({ 'proposal.md': '## Why\n' + 'x'.repeat(60) + '\n' })).toMatch(/missing "## What Changes"/);
    expect(issues({ 'specs/todo-persistence/spec.md': '## ADDED Requirements\n\n### Requirement: R\nThe system saves todos.\n\n#### Scenario: S\n- **WHEN** x\n- **THEN** y\n' })).toMatch(/WARNING .*has no SHALL or MUST/);
    expect(issues({ 'specs/todo-persistence/spec.md': '## ADDED Requirements\n\n### Requirement: R\nThe system SHALL save.\n' })).toMatch(/ERROR .*must include at least one scenario/);
    expect(issues({ 'specs/todo-persistence/spec.md': '## ADDED Requirements\n\n### Requirement: R\nThe system SHALL save.\n\n#### Scenario: S\n- the todo is saved\n' })).toMatch(/needs a WHEN or GIVEN step and a THEN step/);
    expect(issues({ 'specs/todo-persistence/spec.md': '## ADDED Requirements\n\n### Requirement: R\nThe system SHALL a.\n\n#### Scenario: S\n- WHEN x\n- THEN y\n\n### Requirement: R\nThe system SHALL b.\n\n#### Scenario: S\n- WHEN x\n- THEN y\n' })).toMatch(/duplicate requirement "R"/);
    expect(issues({ 'specs/spec.md': '## ADDED Requirements\n' })).toMatch(/specs\/<capability>\/spec\.md/);
    expect(issues({ 'tasks.md': '# Tasks\n- do it\n' })).toMatch(/without a checkbox and number/);
  });
});

describe('OpenSpec: what a spec needs before approval', () => {
  const ks = addFolder(addFolder(createKodespace('k', [], { model: 'claude-opus-5-5', effort: 'high' }), process.cwd(), 'api').kodespace, os.tmpdir(), 'web').kodespace;
  const setups: Record<string, FolderSetup> = {
    api: { commands: { test: { run: ['dotnet', 'test'], report: 'r.trx' } }, verify: ['test'] },
    web: { commands: { e2e: { run: ['npx', 'playwright', 'test'], report: 'r.json' } }, verify: ['e2e'] },
  };

  it('a conforming spec has no problems', () => {
    expect(openSpecProblems(TODO)).toEqual([]);
    expect(validateSpec(TODO, ks, setups)).toEqual([]);
  });

  it('names every OpenSpec rule a spec breaks, so the planner can correct it', () => {
    const bad: Spec = {
      ...TODO,
      change: 'Add Todos',
      why: 'short',
      criteria: [
        { id: 'C1', text: 'todos are saved', scenarios: [] },
        { id: 'C2', name: 'Same', capability: 'todos', text: 'The system SHALL a.', scenarios: [{ name: '', when: [], then: ['y'] }] },
        { id: 'C3', name: 'same', capability: 'todos', text: `The system SHALL ${'x'.repeat(500)}`, scenarios: [{ name: 's', when: ['x'], then: [] }] },
      ],
    };
    const p = openSpecProblems(bad).join('\n');
    expect(p).toMatch(/"change" name in kebab-case/);
    expect(p).toMatch(/"why" must say why .* in 50 to 1000 characters \(it has 5\)/);
    expect(p).toMatch(/Criterion C1 needs a "name"/);
    expect(p).toMatch(/Criterion C1 needs a "capability" in kebab-case/);
    expect(p).toMatch(/Criterion C1 must state the requirement with SHALL or MUST/);
    expect(p).toMatch(/Criterion C1 needs at least one scenario/);
    expect(p).toMatch(/Criterion C2, scenario 1 needs a name/);
    expect(p).toMatch(/Criterion C2, scenario 1 needs at least one "when" step/);
    expect(p).toMatch(/Criterion C3 has the same requirement name as C2 in capability "todos"/);
    expect(p).toMatch(/Criterion C3 is \d+ characters; keep the requirement under 500/);
    expect(p).toMatch(/Criterion C3, scenario 1 \("s"\) needs at least one "then" step/);
    const many = { ...TODO, criteria: Array.from({ length: 11 }, (_, i) => ({ ...TODO.criteria[0], id: `C${i}`, name: `R${i}` })) };
    expect(openSpecProblems(many).join('\n')).toMatch(/has 11 criteria; an OpenSpec change has at most 10 requirements/);
  });

  it('parses the planner JSON, accepting a single step as a string', () => {
    const s = parseSpec(JSON.stringify({ ...TODO, criteria: [{ ...TODO.criteria[0], scenarios: [{ name: 'One', when: 'x happens', then: ['y'] }] }] }));
    expect(s.change).toBe('add-todo-persistence');
    expect(s.why).toBe(TODO.why);
    expect(s.criteria[0]).toEqual({ ...TODO.criteria[0], scenarios: [{ name: 'One', when: ['x happens'], then: ['y'] }] });
  });

  it('the planner is asked for OpenSpec, and task prompts carry the scenarios', () => {
    const plan = planningPrompt('Save todos', ks, setups);
    expect(plan).toMatch(/## The spec follows OpenSpec/);
    expect(plan).toMatch(/"change": "add-todo-persistence"/);
    expect(plan).toMatch(/SHALL or MUST in capitals, in under 500 characters/);
    const task = taskPrompt(TODO, TODO.tasks[0], ks, []);
    expect(task).toContain('- C1: The system SHALL save each new todo to the database.\n  - Scenario "Create a todo": GIVEN a signed-in user; WHEN the user adds the todo "Buy milk"; THEN the todo is stored in the database; THEN it is listed after a restart');
  });
});

import * as path from 'node:path';
import type { Criterion, FolderSetup, Kodespace, ProofResult, RepairAttempt, Reproduction, Spec, SpecTask, CommandOutcome, WorkflowKind } from './types';
import { FIXED_ROLE_AGENTS } from './types';
import { kodesToolName } from './agent';
import { extractJson } from './spec';
import { SUPPORTED_REPORTS } from './reports';

/** Appended to every run's system prompt. */
export const KODE_S_ROLE = [
  'You are working inside Kode-S, a VS Code extension that coordinates feature work.',
  'Kode-S decides when a feature is done by running the declared build and test commands itself and reading their test reports.',
  'Your own statements about passing tests are not evidence, so make the named tests real and runnable.',
  'Only edit files in your task folder. Other kodespace folders are readable for context and belong to their own tasks.',
  'If you are unsure what the user wants, ask with the AskUserQuestion tool rather than guessing.',
].join('\n');

/** What a run learns about a folder's own Claude configuration (from discovery). */
export interface FolderConfigInfo {
  claudeMd: boolean;
  skills: string[];
  subagents: string[];
  /** Skills and subagents with what each is for, when discovery read them. */
  skillInfo?: { name: string; description: string }[];
  subagentInfo?: { name: string; description: string }[];
}

const MAX_HELPER_DESCRIPTION = 300;

/** One "- name: what it is for" line per skill or subagent, indented under a list item. */
function helperLines(names: string[], info: { name: string; description: string }[] | undefined, indent = '    '): string {
  const items = info?.length ? info : names.map((name) => ({ name, description: '' }));
  return items
    .map((h) => {
      const d = h.description.replace(/\s+/g, ' ').trim();
      return `${indent}- ${h.name}${d ? `: ${d.length > MAX_HELPER_DESCRIPTION ? `${d.slice(0, MAX_HELPER_DESCRIPTION - 1)}…` : d}` : ''}`;
    })
    .join('\n');
}

/**
 * How a task, fix or diagnosis run should use its folder's own CLAUDE.md, skills and subagents.
 * The run's working folder is this folder, so Claude has loaded its CLAUDE.md and can load its
 * skills and (when it may write) run its subagents. Empty when the folder defines none.
 */
export function folderClaudeSection(cfg: FolderConfigInfo | undefined, mode: 'write' | 'read-only'): string {
  if (!cfg || (!cfg.claudeMd && !cfg.skills.length && !cfg.subagents.length)) return '';
  const lines = [
    "## This folder's own Claude setup",
    "The people who maintain this folder set these up for work like yours. Use them wherever they apply: they take priority over your general habits.",
  ];
  if (cfg.claudeMd) {
    lines.push(
      mode === 'write'
        ? "- **CLAUDE.md** is loaded into this session. Follow it: its build and test commands, code style, architecture, and anything it says not to do. If it conflicts with this task or with Kode-S's rules (edit only this folder, use the required test names), follow the task and mention the conflict in your HANDOFF."
        : "- **CLAUDE.md** is loaded into this session. Use what it says about how the folder is built, how its tests run and are named, and its conventions when you look for the cause, and keep your fix instructions consistent with it.",
    );
  }
  if (cfg.skills.length) {
    lines.push(
      `- **Skills**: before you ${mode === 'write' ? 'do work a skill covers' : 'investigate an area a skill covers'}, load it with the Skill tool and follow it.${mode === 'write' ? ' A skill that describes how to write tests, run the app or follow a pattern here applies to your task.' : ''}`,
      helperLines(cfg.skills, cfg.skillInfo),
    );
  }
  if (cfg.subagents.length) {
    lines.push(
      mode === 'write'
        ? '- **Subagents**: when part of the work matches what one is for (a review, writing tests, a specialised area), delegate that part with the Agent tool, setting subagent_type to its name. Give it the context it needs (the task, the files, the required test names), check what it returns, and correct anything that is wrong: you stay responsible for the result. It works under the same rules as you.'
        : "- **Subagents**: you can't run them, but when one fits the fix (a test specialist, a reviewer, an area expert), tell the implementer in your instructions to use it by name.",
      helperLines(cfg.subagents, cfg.subagentInfo),
    );
  }
  return lines.join('\n');
}

function describeFolders(
  ks: Kodespace,
  setups: Record<string, FolderSetup | undefined>,
  configs: Record<string, FolderConfigInfo | undefined> = {},
  contexts: Record<string, string | undefined> = {},
  skipProof = false,
): string {
  return Object.entries(ks.folders)
    .map(([alias, f]) => {
      const setup = setups[alias];
      const lines = [`### ${alias}: ${f.path}`];
      if (skipProof) {
        // Nothing is run for this feature, so commands only hint at how the folder builds and tests.
        const cmds = Object.entries(setup?.commands ?? {});
        if (cmds.length) lines.push(`- commands declared for the folder: ${cmds.map(([n, c]) => `"${n}" (\`${c.run.join(' ')}\`)`).join(', ')}`);
      } else if (!setup) {
        lines.push('- not set up');
      } else {
        const proofCmds = Object.entries(setup.commands).filter(([, c]) => c.report);
        const otherCmds = Object.entries(setup.commands).filter(([, c]) => !c.report);
        lines.push(
          proofCmds.length
            ? `- commands that can prove criteria (they write a test report):\n${proofCmds.map(([n, c]) => `    - "${n}": \`${c.run.join(' ')}\` → ${c.report} (${c.report_format ?? 'auto'})`).join('\n')}`
            : '- ⚠ NO command writes a test report, so nothing in this folder can be proven yet. See "Adding a proof command".',
        );
        if (otherCmds.length) lines.push(`- other commands (no report, not usable as proof): ${otherCmds.map(([n, c]) => `"${n}" (\`${c.run.join(' ')}\`)`).join(', ')}`);
        if (setup.verify.length) lines.push(`- verify (must pass for every feature): ${setup.verify.join(', ')}`);
      }
      const cfg = configs[alias];
      if (cfg?.claudeMd) lines.push(`- read ${f.path}${f.path.endsWith('\\') || f.path.endsWith('/') ? '' : '/'}CLAUDE.md first: it describes the folder's conventions and how it proves behaviour`);
      if (cfg?.skills.length) lines.push(`- skills (load with the Skill tool, or read .claude/skills/<name>/SKILL.md):\n${helperLines(cfg.skills, cfg.skillInfo)}`);
      if (cfg?.subagents.length) lines.push(`- subagents (in .claude/agents/) the implementing agent can delegate to:\n${helperLines(cfg.subagents, cfg.subagentInfo)}`);
      if (contexts[alias]) lines.push('', contexts[alias]!);
      return lines.join('\n');
    })
    .join('\n\n');
}

function describeAgents(ks: Kodespace): string {
  return Object.entries(ks.agents)
    .filter(([name]) => !FIXED_ROLE_AGENTS.includes(name))
    .map(([name, a]) => `- ${name}: ${a.description ?? 'general coding'} (model ${a.model}, effort ${a.effort})`)
    .join('\n');
}

/** A criterion's scenarios as indented GIVEN/WHEN/THEN lines, for task prompts. */
function scenarioLines(c: Criterion): string {
  return (c.scenarios ?? [])
    .map((s) => `\n  - Scenario "${s.name}": ${[...(s.given ?? []).map((g) => `GIVEN ${g}`), ...s.when.map((w) => `WHEN ${w}`), ...s.then.map((t) => `THEN ${t}`)].join('; ')}`)
    .join('');
}

export const SPEC_SCHEMA = `{
  "change": "add-todo-persistence",
  "title": "short feature title",
  "why": "why this change is needed, in 1 to 3 sentences (50 to 1000 characters)",
  "summary": "one or two sentences on what changes",
  "criteria": [{ "id": "C1", "capability": "todo-persistence", "name": "Todo saved to the database",
                 "text": "The system SHALL save each new todo to the database.",
                 "scenarios": [{ "name": "Create a todo", "given": ["a signed-in user"], "when": ["the user adds the todo \\"Buy milk\\""], "then": ["the todo is stored in the database", "it is listed after a page reload"] }] }],
  "tasks": [{ "id": "T1", "folder": "<alias>", "agent": "<agent name>", "title": "...", "instructions": "what to change, including the tests to write", "size": "small" | "medium" | "large",
              "files": [{ "path": "<path relative to the task folder>", "lines": "40-120", "why": "what to change or look at there", "new": false }] }],
  "proofs": [{ "criterion": "C1", "folder": "<alias>", "command": "<a command with a report, listed above or added under setup>", "kind": "integration" | "ui", "tests": ["exact test ID as it appears in the report"] }],
  "setup": [{ "folder": "<alias>", "name": "<new command name>", "run": ["npm", "run", "test:ui"], "report": "<report path inside the folder>", "report_format": "auto" | "jest" | "playwright" | "junit" | "trx" | "minimal", "timeout_seconds": 900, "reason": "why the folder needs this command" }]
}
("setup" is optional: leave it out unless a proof needs a command the folder does not have.)`;

/** The spec shape without proofs or added commands, for a feature implemented without proof. */
export const SPEC_SCHEMA_NO_PROOF = SPEC_SCHEMA.replace(/\n {2}"proofs": [^\n]*/, '\n  "proofs": []')
  .replace(/\n {2}"setup": [^\n]*/, '')
  .replace(/\n\("setup" is optional[^\n]*/, '');

/** Replaces the proof sections of the planning prompt for a feature implemented without proof. */
const NO_PROOF_PLANNING = `## This feature is implemented without proof
The user chose to implement this feature without proof: Kode-S runs no build or tests for it, and nothing is verified automatically. This overrides any instruction to name proofs:
- Reply with "proofs": [] and leave out "setup". Do not ask about test commands or reports.
- Still write acceptance criteria with scenarios. They say what done means; the user reviews the work against them, and they are what a proof can check later.
- Where a folder has tests, the task instructions still ask for tests of the new behaviour, written the way that folder writes them, so the feature can be proven later. Do not add test tooling the folder does not have.`;

/** Kode-S's role text when the feature is implemented without proof (replaces KODE_S_ROLE). */
export const KODE_S_ROLE_NO_PROOF = [
  'You are working inside Kode-S, a VS Code extension that coordinates feature work.',
  'This feature is implemented without proof: Kode-S runs no build or tests for it and verifies nothing, so the quality of the work rests on you. Where your instructions say Kode-S runs the tests, that does not apply to this feature.',
  'Only edit files in your task folder. Other kodespace folders are readable for context and belong to their own tasks.',
  'If you are unsure what the user wants, ask with the AskUserQuestion tool rather than guessing.',
].join('\n');

export interface PromptProofOptions {
  /** The feature is implemented without proof. */
  skipProof?: boolean;
  /** Planning: the planner submits the spec with Kode-S's submit_spec tool. */
  submitSpec?: boolean;
  /** Tasks and fixes: the folder commands Kode-S's check tool runs (none: no check tool). */
  checkCommands?: string[];
  /** Tasks and fixes: Kode-S runs the folder's build and required tests before the run may finish. */
  finishCheck?: boolean;
  /** False when that finish check only builds (a later task in the folder completes its tests). */
  finishCheckTests?: boolean;
  /** The user's answers to Claude's questions so far in this feature (re-plans, tasks, new sessions). */
  answers?: { question: string; answer: string }[];
  /** The feature's workflow: what kind of work it is and how it runs (planning and tasks). */
  workflow?: PromptWorkflow;
  /** Tasks that make the change: the required tests as Kode-S ran them before it (tests first). */
  reproduction?: Reproduction;
  /** A task that writes the tests first: they must fail when it finishes. */
  failingFirst?: boolean;
}

/** What prompts need to know about a feature's workflow. */
export interface PromptWorkflow {
  kind: WorkflowKind;
  title: string;
  /** The required tests are written first and must fail before the change. */
  testsFirst: boolean;
  /** The agent tasks go to unless another fits better. */
  coder: string;
  /** The kodespace's own rules for this kind of work. */
  instructions?: string;
}

// ---------------------------------------------------------------- what later runs need to know

/** What a completed task, fix or rework said it did: one line of the record later runs get. */
export interface WorkNote {
  /** "T1", "Fix (repair 2)", "Rework 1 ("…")". */
  label: string;
  folder: string;
  handoff: string;
}

/** What a diagnosis needs to know beyond the spec and the failures. */
export interface FeatureMemory {
  /** What the completed tasks, fixes and reworks did, oldest first. */
  work?: WorkNote[];
  /** What the user asked to change after reviewing the feature, oldest first. */
  reworks?: string[];
  answers?: { question: string; answer: string }[];
}

const WORK_CHARS = 8000;
const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** The record of earlier work, newest kept when it is long. Empty without notes. */
export function workSection(heading: string, notes: readonly WorkNote[] = []): string {
  if (!notes.length) return '';
  const lines = notes.map((n) => `- ${n.label} in ${n.folder}: ${n.handoff.trim() || '(no summary)'}`);
  let first = lines.length;
  let total = 0;
  while (first > 0 && total + lines[first - 1].length < WORK_CHARS) total += lines[--first].length + 1;
  const left = first ? [`- (${first} earlier note${first === 1 ? '' : 's'} left out)`] : [];
  return `${heading}\n${[...left, ...lines.slice(first)].join('\n')}`;
}

/** The user's answers to Claude's questions, the latest 20. Empty without answers. */
export function answersSection(answers: readonly { question: string; answer: string }[] = []): string {
  if (!answers.length) return '';
  return `## The user's answers to earlier questions
The user answered these during this feature. They still hold unless the spec says otherwise.
${answers
  .slice(-20)
  .map((a) => `- ${oneLine(a.question, 300)}\n  Answer: ${oneLine(a.answer, 500)}`)
  .join('\n')}`;
}

/** Rework the user asked for: later repairs must keep it. Empty without rework. */
export function reworksSection(reworks: readonly string[] = []): string {
  if (!reworks.length) return '';
  return `## Changes the user asked for after reviewing (keep them)
${reworks.map((r, i) => `- Rework ${i + 1}: ${oneLine(r, 600)}`).join('\n')}
If a required test still expects the behaviour from before one of these changes, the test's expectation is what needs to change (keep its name), not the code.`;
}

/** How a task or fix checks its own work: Kode-S's check tool, and the finish check. Empty without the tool. */
export function checkSection(opts: PromptProofOptions): string {
  if (!opts.checkCommands?.length) return '';
  const lines = [
    '## Check your work as you go',
    `- Run this folder's commands with the ${kodesToolName('check')} tool (${opts.checkCommands.map((c) => `"${c}"`).join(', ')}). It runs them exactly as Kode-S does, without asking the user, and returns only what failed. Use it instead of Bash for these commands, and don't pipe them through tail or grep.`,
  ];
  if (opts.failingFirst) {
    lines.push(
      '- Run the tests you write with the check tool: it reports the tests this feature requires in this folder when you name none. Here they should FAIL, each on an assertion about the behaviour; the check tool reports FAILED for them, which is what this task needs.',
      '- When you finish, Kode-S runs these tests itself: each must exist and fail. If one passes already or is missing, it sends you back to fix that test.',
    );
  } else if (!opts.skipProof) {
    lines.push(
      '- Write the required tests early and run them with the check tool: it reports the tests this feature requires in this folder when you name none. Fix what fails before you finish. An instruction not to run the tests means not to run them yourself in the shell; the check tool runs them the way the proof does.',
    );
  }
  if (opts.finishCheck && !opts.failingFirst) {
    lines.push(
      opts.finishCheckTests === false
        ? "- When you finish, Kode-S runs this folder's build itself (a later task in this folder completes its required tests). If it fails, Kode-S sends you the failures to fix before the run ends."
        : "- When you finish, Kode-S runs this folder's build and required tests itself. If they fail, it sends you the failures to fix before the run ends, so finish when the check tool shows them passing.",
    );
  }
  lines.push('- Edit files with the Edit and Write tools, not with shell commands (sed -i, redirections, tee): shell edits wait for the user to approve them.');
  return lines.join('\n');
}

export function planningPrompt(
  description: string,
  ks: Kodespace,
  setups: Record<string, FolderSetup | undefined>,
  feedback?: string,
  previousSpec?: Spec,
  configs: Record<string, FolderConfigInfo | undefined> = {},
  contexts: Record<string, string | undefined> = {},
  opts: PromptProofOptions = {},
): string {
  const hasMaps = Object.values(contexts).some(Boolean);
  const skip = !!opts.skipProof;
  const wf = opts.workflow;
  const bug = wf?.kind === 'bug';
  const testsFirst = !!wf?.testsFirst && !skip;
  const coder = wf?.coder ?? 'coder';
  return `${bug ? 'Investigate this bug and plan its fix' : 'Plan this feature'}. Do not change any files: inspect the folders read-only.

## ${bug ? 'Bug report' : 'Feature'}
${description}

## Kodespace folders${skip ? '' : ' and what each can prove today'}
${describeFolders(ks, setups, configs, contexts, skip)}

## Agents you can assign to tasks
${describeAgents(ks)}

## Start from the code that exists
${
  hasMaps
    ? `Each folder above comes with a project map that Kode-S built from the code: its endpoints, UI routes, the tests that exist today, packages, signatures and files. Use it instead of exploring:
- Find what already exists in the map. Do not Glob or list whole folders to rediscover it; read only the files you need to confirm details (and each folder's CLAUDE.md and relevant skills).`
    : `Before writing the spec, read the code the feature touches in every folder (and each folder's CLAUDE.md and relevant skills, listed above):
- Find what already exists: endpoints, pages, components, tests.`
}
- Do not plan work that is already done; describe the gap between the code today and the request.
- If nothing needs to change (the request is already met, or the user declined the work in your questions), reply with a spec whose "tasks" list is empty and say why in "summary". Kode-S stops there and the user cancels the feature or re-plans; you can't cancel it yourself.
${
  skip
    ? '- Find how each folder tests behaviour today (its test runner, where tests live, how they are named), so the tasks write tests the same way.'
    : `- Find how each folder proves behaviour today: its test runners and the exact test IDs they report (xUnit DisplayName or method names, describe/it titles, a runner's list of IDs).
- When behaviour the feature relies on already exists and an existing test already covers it, prove that criterion with the existing test's exact ID and add no task for it.`
}
- For each task, list in "files" the files the implementing agent will change or create (paths relative to the task folder, with line ranges when you know them, and "new": true for files it creates), plus at most three existing files to read for patterns to follow. Keep it to what the task needs: usually no more than 8 entries. Do not list CLAUDE.md or .claude/ files (they load automatically) or files in other folders (the task can only edit its own folder; describe what it needs from another folder, such as an endpoint's shape, in the instructions). Estimate each task's "size".
${bug ? `\n${BUG_PLANNING}\n` : ''}
${
  Object.values(configs).some((c) => c && (c.claudeMd || c.skills.length || c.subagents.length))
    ? `## Use each folder's own Claude setup
Some folders above have their own CLAUDE.md, skills or subagents. Their maintainers set them up for exactly this kind of work, so use them wherever they apply:
- Read a folder's CLAUDE.md before you plan work in it (only the working folder's is loaded automatically). Its rules about structure, conventions and testing shape the tasks and the proofs: plan the change the way that folder says changes are made there.
- When a skill covers part of a task (how to add an endpoint, write a UI test, run a migration), read it while planning so the plan agrees with it, and name it in that task's instructions ("Follow the <name> skill to …").
- When a subagent fits part of a task (a reviewer, a test writer, an expert for an area), say so in that task's instructions ("Use the <name> subagent to …"). You can't run subagents yourself; the implementing agent can.
- Do not copy CLAUDE.md or skill contents into the spec. The implementing agent loads them itself.

`
    : ''
}## The spec follows OpenSpec
Kode-S writes every spec as an OpenSpec change (proposal, tasks and delta specs), so write it that way:
- "change": the change name in kebab-case, starting with a verb ("add-…", "update-…", "fix-…", "remove-…").
- "why": why the change is needed, 50 to 1000 characters.
- Each criterion is one requirement: a short "name", a kebab-case "capability" (the area of behaviour, for example "todo-persistence" or "user-auth"), and "text" that states one behaviour with SHALL or MUST in capitals, in under 500 characters, with no implementation details.
- Each criterion has at least one scenario: a "name" and "given" (optional), "when" and "then" steps that a test can check.${skip ? '' : " The proof's tests should check these scenarios."}
- At most 10 criteria. Requirement names are unique within a capability.

${skip ? NO_PROOF_PLANNING : PROOF_PLANNING}
${testsFirst ? `\n${testsFirstPlanning(bug)}\n` : ''}
## Rules
- Keep the spec proportional to the request: normally one task per folder that changes${testsFirst ? ', plus a test task where tests are written' : ''}.
- Each task has one folder and one agent from the list above (default "${coder}").
- If something essential is unclear, ask with AskUserQuestion before answering.
- Write every decision from the user's answers into the spec (a criterion, a scenario or a task's instructions): the agents that implement it don't see this conversation.
${wf?.instructions ? `\n## Rules of this kodespace for ${wf.title.toLowerCase()} work\n${wf.instructions}\n` : ''}${opts.answers?.length ? `\n${answersSection(opts.answers)}\n` : ''}${feedback ? `\n## Feedback on the previous plan\n${feedback}\n` : ''}${previousSpec ? `\n## Previous spec\n\`\`\`json\n${JSON.stringify(previousSpec, null, 2)}\n\`\`\`\n` : ''}
## Answer
${opts.submitSpec ? SUBMIT_SPEC_ANSWER : 'Reply with only the spec as JSON in this shape:'}
${specSchema(skip, bug, testsFirst)}`;
}

/** The spec's JSON shape for the planner: a bug adds "cause", tests first adds the test tasks' "phase". */
function specSchema(skip: boolean, bug: boolean, testsFirst: boolean): string {
  let schema = skip ? SPEC_SCHEMA_NO_PROOF : SPEC_SCHEMA;
  if (bug) {
    schema = schema
      .replace('"change": "add-todo-persistence"', '"change": "fix-cart-total-rounding"')
      .replace(/\n {2}"summary": [^\n]*/, (line) => `${line}\n  "cause": "the root cause: the files and lines, and why the code does the wrong thing",`);
  }
  const notes: string[] = [];
  if (skip) notes.push('For this feature "proofs" is [] and "setup" is left out: it is implemented without proof.');
  if (testsFirst) notes.push('A task that writes the required tests before the change has "phase": "test"; leave "phase" out of every other task.');
  return [schema, ...notes].join('\n');
}

/** How a bug is investigated, for the planner of a bug workflow. */
const BUG_PLANNING = `## How to investigate the bug
- Find the root cause, not the symptom: follow the code path from the entry point in the report (the page, endpoint, command or function) to the code that does the wrong thing. Write the chain from cause to symptom in "cause", naming the files and lines.
- Check which tests cover that code, and why they did not catch the bug.
- Each criterion states the correct behaviour that is broken now (with SHALL or MUST), and its scenario follows the report's steps: GIVEN and WHEN reproduce the bug, THEN states the expected result. Usually one to three criteria.
- Plan the smallest fix of the cause. No refactoring, renaming or behaviour nobody reported, and no special case for the reported input.
- "change" starts with "fix-".
- If you can't find the cause, or the report leaves out something that changes where the bug can be, ask with AskUserQuestion.`;

/** The tests-first rules of the planning prompt. */
function testsFirstPlanning(bug: boolean): string {
  const change = bug ? 'fix' : 'change';
  return `## The tests come first
Kode-S runs the required tests before the ${change} is made, and every one of them must FAIL then: that shows ${bug ? 'they reproduce the bug' : 'they test behaviour that does not exist yet'}. After the ${change}, they must pass.
- Put the writing of the required tests in their own task with "phase": "test", in each folder where tests are written, before the task that ${bug ? 'fixes the cause' : 'makes the change'}. A test task writes only tests (and the helpers or fixtures they need) and must not change the code they test. Kode-S runs every test task first, checks that the tests fail, then runs the other tasks.
- The tests assert the ${bug ? 'correct' : 'new'} behaviour, so they fail now ${bug ? 'because of the bug' : 'because it is not built yet'} and pass once the ${change} is in. ${bug ? 'Never assert the broken behaviour.' : ''}
- ${bug ? 'When an existing test already fails because of the bug, prove with it and add no test task for it.' : 'An existing test can only be a required test here if it fails today.'} A test that exists and passes today can't be a required test: it would not fail first.`.replace(/ \n/g, '\n');
}

/** The planner's answer when it has Kode-S's submit_spec tool. */
const SUBMIT_SPEC_ANSWER = `Submit the spec with the ${kodesToolName('submit_spec')} tool. Kode-S checks it at once against the folders and the code, and replies with anything it can't approve. Correct those problems and submit the whole spec again until Kode-S accepts it, then end your turn with one short sentence. Don't repeat the spec in your reply. The spec is a JSON object in this shape:`;

/** The proof sections of the planning prompt. */
const PROOF_PLANNING = `## How the feature will be proven
Every acceptance criterion must be proven by tests that Kode-S runs itself and reads from a test report:
- Use **"kind": "integration"** for behaviour that can be checked through code: functions, APIs, services, data, CLIs. Prefer this when it fully covers the criterion.
- Use **"kind": "ui"** (UI automation, for example Playwright) for behaviour a user sees or clicks through in a UI, when an integration test can't show it. A UI change (a page, a form, a button) is proven by UI automation in the folder that has the UI, not by tests of the backend it calls.
- The proof's "command" must be a command listed above for that folder that writes a report, or one you add under "setup". Never use any other command name.
- "tests" lists the exact test IDs as the report will show them. For Vitest/Jest use the full name: describe titles and the test title joined with single spaces. For Playwright use describe titles and the test title joined with single spaces. For JUnit use "classname.name" (pytest: "tests.test_file.TestClass.test_name"; Maven/Gradle: "package.Class.method"; Go: the test function name; PHPUnit: "Namespace.Class.testMethod"; GoogleTest: "Suite.Name"). For Mocha and RSpec use the full title (describe titles and the test title joined with single spaces); for Dart use the group and test names joined with spaces. For TRX use the xUnit DisplayName when the test sets one, otherwise the fully qualified method name. For a {"tests":[{"id","status"}]} report use the runner's own IDs.
- The tasks must write the tests for new behaviour. Do not add tasks that only run tests.
- Each task runs its folder's build and required tests while it works (Kode-S gives it a tool for that, and checks again before the task may finish). Never tell a task not to run its tests or not to build: a task that can't see its own failures leaves them for a costly repair.

## Adding a proof command
If a criterion can only be proven in a folder that has no suitable command with a report:
- If the folder already has a test runner that writes a machine-readable report (look at package.json scripts, the tests/ folder, CLAUDE.md and its skills), add a command for it under "setup" with the exact report path and format. Kode-S reads ${SUPPORTED_REPORTS}. A report path can be a folder of XML files (Maven, Gradle).
- If the folder has no such runner, a task may create one using only tools and packages already installed in that folder, and you add its command under "setup". If that needs new packages or anything else the user should decide, ask with AskUserQuestion first.
- Added commands are shown to the user and saved to the folder setup only when the spec is approved. They can never replace an existing command.
- Never leave a criterion without a proof. If a criterion can't be proven in any of these ways, ask the user, or leave it out and say so in the summary.`;

/** Sent back to the planner (same session) when Kode-S finds the spec can't be approved. */
export function specCorrectionPrompt(problems: string[], opts: PromptProofOptions = {}): string {
  return `Kode-S checked your spec and it can't be approved yet:
${problems.map((p) => `- ${p}`).join('\n')}

${
  opts.skipProof
    ? 'Fix these problems. This feature is implemented without proof, so keep "proofs" empty and leave out "setup".'
    : `Fix these problems. Every criterion needs a proof that uses a command listed for its folder, or a command you add under "setup" (only for a runner that exists or that a task creates). Use exact test IDs. If something can't be proven, ask the user with AskUserQuestion or drop the criterion and say so in the summary.`
}
${
  opts.submitSpec
    ? `Submit the corrected spec with the ${kodesToolName('submit_spec')} tool until Kode-S accepts it, then end your turn with one short sentence.`
    : 'Reply with only the corrected spec as JSON, in the same shape as before.'
}`;
}

export function taskPrompt(
  spec: Spec,
  task: SpecTask,
  ks: Kodespace,
  /** What the completed tasks, fixes and reworks did, oldest first. */
  handoffs: WorkNote[],
  resumeNote?: string,
  folderContext?: string,
  claude?: FolderConfigInfo,
  opts: PromptProofOptions = {},
): string {
  const proofs = spec.proofs.filter((p) => p.folder === task.folder);
  const claudeSection = folderClaudeSection(claude, 'write');
  const bug = opts.workflow?.kind === 'bug';
  const testFirst = task.phase === 'test' && !!opts.failingFirst;
  const checks = checkSection({ ...opts, failingFirst: testFirst });
  const tests = testFirst
    ? `## Tests to write now (they must FAIL until the ${bug ? 'bug is fixed' : 'change is made'})
${proofs.map((p) => `- ${p.criterion} (${p.kind === 'ui' ? 'UI automation' : 'integration test'}) via "${p.command}": ${p.tests.map((t) => JSON.stringify(t)).join(', ')}`).join('\n') || '- none in this folder'}
Write these tests with exactly these names, so they appear with these IDs in the report.
- Each one asserts the ${bug ? 'correct behaviour from the criteria, so it fails now because of the bug' : 'new behaviour from the criteria, so it fails now because the change is not made yet'}, and will pass once a later task ${bug ? 'fixes the cause' : 'makes the change'}.${bug ? ' Never assert the broken behaviour.' : ''}
- Only write tests (and the helpers or fixtures they need). Do not change the code under test${bug ? ' and do not fix the bug' : ''}: a later task does that.
- Each test must run and fail on an assertion about the behaviour, not on a compile error, a missing import or a typo. Kode-S checks that every one is in the report and fails.`
    : opts.skipProof
    ? `## Tests (this feature is implemented without proof)
Kode-S runs no build or tests for this feature and verifies nothing, so check your own work:
- Where this folder has tests, add or update tests for the new behaviour the way the folder writes them, so the feature can be proven later.
- Build and run the relevant tests yourself if you can, and fix what fails. Say in your HANDOFF what you ran and what you could not check.`
    : `## Tests that must exist and pass in this folder
${proofs.length ? proofs.map((p) => `- ${p.criterion} (${p.kind === 'ui' ? 'UI automation' : 'integration test'}) via "${p.command}": ${p.tests.map((t) => JSON.stringify(t)).join(', ')}`).join('\n') : '- none in this folder'}
Write these tests with exactly these names, so they appear with these IDs in the report.`;
  const start = (task.files ?? []).map((f) => `- ${f.path}${f.lines ? ` (lines ${f.lines})` : ''}${f.new ? ' (new file)' : ''}${f.why ? `: ${f.why}` : ''}`);
  const lead = testFirst
    ? `Write the tests first: task ${task.id} of the approved spec "${spec.title}" in folder "${task.folder}" (${ks.folders[task.folder]?.path}). This task only writes the required tests; a later task ${bug ? 'fixes the bug' : 'makes the change'}.`
    : `Implement task ${task.id} of the approved spec "${spec.title}" in folder "${task.folder}" (${ks.folders[task.folder]?.path}).`;
  const reproduced = !testFirst && opts.reproduction ? reproductionSection(opts.reproduction, task.folder, bug) : '';
  return `${resumeNote ? `${resumeNote}\n\n` : ''}${lead}

## Task
${task.title}
${task.instructions}
${spec.cause ? `\n## ${bug ? "The bug's cause" : 'Cause'} (from the investigation)\n${spec.cause}\n` : ''}${
  start.length
    ? `
## Start here
The planner chose these files for this task: the files to change or create, and a few to read for patterns. Read each one at most once, and only the line ranges you need when they are given. The project map below describes the rest of the folder, so search further only if something you need is missing from both.
${start.join('\n')}
`
    : ''
}${claudeSection ? `\n${claudeSection}\n` : ''}${folderContext ? `\n${folderContext}\n` : ''}
## Acceptance criteria of the whole feature
${spec.criteria.map((c) => `- ${c.id}: ${c.text}${scenarioLines(c)}`).join('\n')}

${tests}
${reproduced ? `\n${reproduced}\n` : ''}${checks ? `\n${checks}\n` : ''}
${[answersSection(opts.answers), workSection('## Notes from earlier work (oldest first)', handoffs)].filter(Boolean).map((x) => `${x}\n\n`).join('')}## When you are done
End your final message with a line that starts with "HANDOFF:" followed by a short summary of what you changed and anything a later task needs to know.`;
}

/**
 * The required tests as Kode-S ran them before the change: they failed, as they should. A task that
 * makes the change starts from these failures. Empty when the folder has none.
 */
export function reproductionSection(r: Reproduction, folder: string, bug: boolean): string {
  const tests = r.proofs.filter((p) => p.folder === folder).flatMap((p) => p.tests);
  if (!tests.length) return '';
  const lines = tests.map((t) => `- ${t.status}: ${t.id}${t.message ? `\n  ${t.message.replace(/\s+/g, ' ').trim().slice(0, 400)}` : ''}`);
  const how = r.confirmed
    ? `Kode-S ran them before your task: each one fails, as expected${bug ? ', so they reproduce the bug' : ''}. Make them pass.`
    : 'Kode-S ran them before your task, and not every one failed (the user chose to go on anyway). Make them all pass.';
  return `## The required tests before your ${bug ? 'fix' : 'change'}\n${how}\n${lines.join('\n')}`;
}

const HANDOFF_CHARS = 1500;

/** The text after a message's last HANDOFF:, or the end of the message when it has none. */
export function extractHandoff(finalMessage: string): string {
  const idx = finalMessage.lastIndexOf('HANDOFF:');
  if (idx >= 0) return finalMessage.slice(idx + 'HANDOFF:'.length).trim().slice(0, HANDOFF_CHARS);
  const text = finalMessage.trim();
  return text.length > HANDOFF_CHARS ? `…${text.slice(-(HANDOFF_CHARS - 1))}` : text;
}

/**
 * A run's handoff. When the finish check sent Claude back after it wrote its HANDOFF, the final
 * message only covers the fix: the handoff is the earlier one, followed by what came after.
 */
export function runHandoff(finalMessage: string, handoffMessage?: string): string {
  if (!handoffMessage || finalMessage.includes('HANDOFF:')) return extractHandoff(finalMessage);
  const earlier = extractHandoff(handoffMessage);
  const after = oneLine(finalMessage, 400);
  return after ? `${earlier} Then, after Kode-S's checks: ${after}`.slice(0, HANDOFF_CHARS + 420) : earlier;
}

/** One line per failing command or test: the only things a repair may target. */
export function failureList(verify: CommandOutcome[], proofs: ProofResult[]): string[] {
  return [
    ...verify.filter((v) => !v.passed).map((v) => `command "${v.command}" in ${v.folder} failed (exit ${v.exitCode})`),
    ...proofs
      .filter((p) => !p.passed)
      .flatMap((p) => {
        const bad = p.tests.filter((t) => t.status !== 'passed');
        return bad.length
          ? bad.map((t) => `${p.criterion}: test ${JSON.stringify(t.id)} in ${p.folder} is ${t.status}`)
          : [`${p.criterion}: ${p.reason ?? `proof via "${p.command}" in ${p.folder} failed`}`];
      }),
  ];
}

const REPAIR_SCOPE = [
  'Scope: fix only the failures listed above. Make the smallest change that makes them pass.',
  'Do not re-implement the feature, redo other tasks, refactor, rename, reformat or touch unrelated files.',
  'Keep every test that passes now passing. Do not weaken, skip, rename or delete the required tests.',
].join('\n');

export function diagnosisPrompt(
  spec: Spec,
  verify: CommandOutcome[],
  proofs: ProofResult[],
  previous: RepairAttempt[],
  note?: string,
  claude?: FolderConfigInfo,
  memory: FeatureMemory = {},
): string {
  const failedVerify = verify.filter((v) => !v.passed);
  const known = [
    workSection("## What has been done so far (each run's handoff, oldest first)", memory.work),
    reworksSection(memory.reworks),
    answersSection(memory.answers),
  ].filter(Boolean);
  const failedProofs = proofs.filter((p) => !p.passed);
  const claudeSection = folderClaudeSection(claude, 'read-only');
  return `Proof failed for the feature "${spec.title}". Diagnose the cause read-only. Do not change files.
${note ? `\n## What the user says about this failure\n${note}\n` : ''}${spec.cause ? `\n## The bug this work fixes, as the investigation found it\n${spec.cause}\n` : ''}${claudeSection ? `\n${claudeSection}\n` : ''}
## Failures to fix (only these)
${failureList(verify, proofs).map((l) => `- ${l}`).join('\n') || '- none reported'}
${known.length ? `\n${known.join('\n\n')}\n` : ''}
## Failed commands
${failedVerify.map((v) => `### ${v.folder}: ${v.command} (exit ${v.exitCode})\n\`\`\`\n${v.outputTail ?? ''}\n\`\`\``).join('\n') || '- none'}

## Failed proofs
${failedProofs
  .map(
    (p) =>
      `### ${p.criterion} in ${p.folder} via ${p.command} (${p.kind})\n${p.reason ?? ''}\n${p.tests
        .filter((t) => t.status !== 'passed')
        .map((t) => `- ${t.status}: ${t.id}${t.message ? `\n  ${t.message.slice(0, 800)}` : ''}`)
        .join('\n')}\n\`\`\`\n${p.outputTail ?? ''}\n\`\`\``,
  )
  .join('\n') || '- none'}

${previous.length ? `## Earlier repair attempts (each new attempt must use a different strategy)\n${previous.map((r) => `- cycle ${r.cycle}: ${r.strategy} → ${r.outcome}`).join('\n')}\n\n` : ''}${REPAIR_SCOPE}

## Answer
Reply with only JSON:
{ "diagnosis": "what is wrong and why", "strategy": "the approach for the fix, different from earlier ones", "folder": "<alias of the folder to fix>", "instructions": "precise, minimal fix instructions naming the files to change" }`;
}

export interface Diagnosis {
  diagnosis: string;
  strategy: string;
  folder: string;
  instructions: string;
}

export function parseDiagnosis(text: string): Diagnosis {
  const o = extractJson(text) as Record<string, unknown>;
  const d = {
    diagnosis: String(o.diagnosis ?? ''),
    strategy: String(o.strategy ?? ''),
    folder: String(o.folder ?? ''),
    instructions: String(o.instructions ?? ''),
  };
  if (!d.strategy || !d.folder) throw new Error('The diagnosis must name a strategy and a folder.');
  return d;
}

export function fixPrompt(
  spec: Spec,
  d: Diagnosis,
  cycle: number,
  failures: string[] = [],
  note?: string,
  claude?: FolderConfigInfo,
  opts: { continued?: boolean; memory?: FeatureMemory } & PromptProofOptions = {},
): string {
  const claudeSection = folderClaudeSection(claude, 'write');
  const checks = checkSection(opts);
  // A new session knows nothing of the feature: it gets the record of what was done in this folder.
  const known = opts.continued
    ? []
    : [workSection(`## What earlier runs did in "${d.folder}" (oldest first)`, opts.memory?.work), reworksSection(opts.memory?.reworks), answersSection(opts.memory?.answers)].filter(Boolean);
  const lead = opts.continued
    ? `Kode-S ran the build and the required tests after your work above, and some failed. Repair ${cycle} for the feature "${spec.title}" in folder "${d.folder}": use what you already know about this code, but read the files again before you edit them, because later tasks or repairs may have changed them. Only these failures remain.`
    : `Repair ${cycle} for the feature "${spec.title}" in folder "${d.folder}". The feature is already implemented; only these failures remain.`;
  return `${lead}

## Failures to fix (only these)
${failures.map((l) => `- ${l}`).join('\n') || '- see the diagnosis'}
${note ? `\n## What the user says\n${note}\n` : ''}${known.length ? `\n${known.join('\n\n')}\n` : ''}${claudeSection ? `\n${claudeSection}\n` : ''}
## Diagnosis
${d.diagnosis}

## Strategy
${d.strategy}

## Instructions
${d.instructions}
${checks ? `\n${checks}\n` : ''}
${REPAIR_SCOPE}
Fix the code, not the test IDs the spec requires.
End your final message with a line that starts with "HANDOFF:" and a short summary of exactly what you changed.`;
}

export interface ReworkPromptOptions extends PromptProofOptions {
  round: number;
  folder: string;
  /** The feature's folders, in the order the rework runs in them. */
  folders: string[];
  /** What this rework already changed in the folders before this one. */
  earlier?: { folder: string; handoff: string }[];
  /** Continues the session that last worked in this folder; a new session gets the feature's context. */
  continued?: boolean;
  /** What the feature's runs did in this folder, oldest first (for a new session). */
  work?: WorkNote[];
  claude?: FolderConfigInfo;
}

/**
 * Rework: the user reviewed the finished feature and asks for more. Kode-S runs the request in each
 * of the feature's folders in turn, continuing the session that last worked there.
 */
export function reworkPrompt(spec: Spec, request: string, o: ReworkPromptOptions): string {
  const claudeSection = folderClaudeSection(o.claude, 'write');
  const checks = checkSection(o);
  const shared = o.folders.length > 1;
  const finished = o.skipProof ? 'implemented' : 'implemented and proven';
  const lead = o.continued
    ? `The user reviewed the feature "${spec.title}" now that it is ${finished}, and asks for more work: rework ${o.round}, in folder "${o.folder}". Use what you already know about this code, but read the files again before you edit them: they may have changed since your last turn, and the user may have edited them too.`
    : `The feature "${spec.title}" is ${finished}. The user reviewed it and asks for more work: rework ${o.round}, in folder "${o.folder}". Read the code the feature changed before you edit it.`;
  const required = o.skipProof ? [] : [...new Set(spec.proofs.filter((p) => p.folder === o.folder).flatMap((p) => p.tests))];
  const scope = [
    'Make the change the user asks for, and only that. Do not redo the feature\'s tasks, refactor, rename, reformat or touch unrelated files.',
    'Keep the rest of the feature working: its acceptance criteria still hold unless the request changes them.',
    ...(o.skipProof
      ? []
      : [
          'When the request changes behavior that a test checks, update that test to the new behavior. Keep the IDs of the tests the spec requires: do not rename, skip or delete them.',
          'When the request adds behavior, add tests for it next to the existing ones.',
        ]),
    'If the request can be read more than one way, make the most reasonable reading and say in your final message what you assumed.',
  ];
  const sections = [
    lead,
    `## What the user asks\n${request}`,
    shared
      ? `## Your part\nThis feature spans the folders ${o.folders.map((a) => `"${a}"`).join(', ')}. Kode-S runs this request in each of them in turn, and you work in "${o.folder}" only. Make the part of the change that belongs here. If nothing in "${o.folder}" needs to change, change nothing and say so.`
      : '',
    o.earlier?.length ? `## Already done for this request\n${o.earlier.map((e) => `- ${e.folder}: ${e.handoff || '(no summary)'}`).join('\n')}` : '',
    o.continued
      ? ''
      : [
          `## The feature\n${spec.summary ?? ''}`.trim(),
          `Acceptance criteria:\n${spec.criteria.map((c) => `- ${c.id}: ${c.text}`).join('\n')}`,
          workSection(`What was done in "${o.folder}" so far (oldest first):`, o.work),
          answersSection(o.answers),
        ]
          .filter(Boolean)
          .join('\n\n'),
    required.length ? `## Tests the spec requires in "${o.folder}"\n${required.map((t) => `- ${t}`).join('\n')}` : '',
    claudeSection,
    checks,
    `## Scope\n${scope.map((l) => `- ${l}`).join('\n')}`,
    `End your final message with a line that starts with "HANDOFF:" and a short summary of exactly what you changed${shared ? ` (or that nothing in "${o.folder}" needed to change)` : ''}.`,
  ];
  return sections.filter(Boolean).join('\n\n');
}

/** Two strategies are "the same" when their normalized word sets mostly overlap. */
export function isRepeatedStrategy(strategy: string, previous: string[]): boolean {
  const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2));
  const a = words(strategy);
  if (a.size === 0) return previous.length > 0;
  return previous.some((p) => {
    const b = words(p);
    const inter = [...a].filter((w) => b.has(w)).length;
    const union = new Set([...a, ...b]).size;
    return union > 0 && inter / union >= 0.8;
  });
}

// ---------------------------------------------------------------- chats

/** What a chat may do, as a short phrase ("read only", "run commands and edit files with approval"). */
export function describeAccess(access: { commands: boolean; edits: boolean }): string {
  if (access.commands && access.edits) return 'read, run commands and edit files (you approve every edit and every undeclared command)';
  if (access.edits) return 'read and edit files (you approve every edit); no commands';
  if (access.commands) return 'read and run commands (you approve every undeclared command); no edits';
  return 'read only';
}

/** Kode-S's role text for a chat turn: replaces KODE_S_ROLE, and says what the chat may do now. */
export function chatRole(access: { commands: boolean; edits: boolean }): string {
  return [
    'You are working inside Kode-S, a VS Code extension, in a chat with the user about the folders of their kodespace. A chat has no spec, tasks or proof: answer, explain, or make the change the user asks for.',
    access.edits
      ? 'Edits are allowed in this chat: you may change files in any kodespace folder, and the user approves every edit. Change only what the user asked for.'
      : 'Edits are not allowed in this chat: do not try to change files. If the user wants a change, describe exactly what you would change, and tell them they can allow edits for this chat or start a feature.',
    access.commands
      ? "Commands are allowed in this chat: the working folder's declared commands run without asking, and anything else asks the user first. Never run anything destructive."
      : 'Commands are not allowed in this chat: you cannot run commands.',
    'If you are unsure what the user wants, ask with the AskUserQuestion tool rather than guessing.',
  ].join('\n');
}

/** Put before a message when the chat's access changed since Claude was last told. */
export function chatAccessNote(access: { commands: boolean; edits: boolean }): string {
  return `(Kode-S: the user changed this chat's settings. From now on you may ${describeAccess(access)}.)`;
}

export interface ChatPromptInput {
  ks: Kodespace;
  setups: Record<string, FolderSetup | undefined>;
  /** The working folder's alias. */
  focus: string;
  message: string;
  contexts?: Record<string, string | undefined>;
  configs?: Record<string, FolderConfigInfo | undefined>;
  /** Earlier messages, when the previous session could not be resumed. */
  history?: string;
}

/** The first message of a chat session: the folders, their maps and setup, then the user's message. */
export function chatFirstPrompt(o: ChatPromptInput): string {
  const folders = Object.entries(o.ks.folders).map(([alias, f]) => {
    const lines = [`### ${alias}${alias === o.focus ? ' (working folder)' : ''}: ${f.path}`];
    const cmds = Object.entries(o.setups[alias]?.commands ?? {});
    if (cmds.length) lines.push(`- declared commands: ${cmds.map(([n, c]) => `"${n}" (\`${c.run.join(' ')}\`)`).join(', ')}`);
    const cfg = o.configs?.[alias];
    if (cfg?.claudeMd) lines.push(alias === o.focus ? '- its CLAUDE.md is loaded into this session: follow it' : `- read ${path.join(f.path, 'CLAUDE.md')} before you answer about or change this folder`);
    if (cfg?.skills.length) lines.push(`- skills (load with the Skill tool when one covers the question):\n${helperLines(cfg.skills, cfg.skillInfo)}`);
    if (o.contexts?.[alias]) lines.push('', o.contexts[alias]!);
    return lines.join('\n');
  });
  return `You are in a chat about the folders of the kodespace "${o.ks.name}". The working folder is "${o.focus}". Every folder below is readable; use its project map to find your way, then read the files that matter.

## Folders
${folders.join('\n\n')}
${o.history ? `\n## The conversation so far\nThe earlier session could not be resumed, so here is what was said (oldest first):\n${o.history}\n` : ''}
## The user's message
${o.message}`;
}

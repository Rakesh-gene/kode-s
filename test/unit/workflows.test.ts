import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitArgsProblem, gitTool, resolveMcpServers, runGrants, toolsNote } from '../../src/core/agentTools';
import { buildOptions, isGrantedMcpTool } from '../../src/core/claudeAdapter';
import { CommandRunner } from '../../src/core/commandRunner';
import { addFolder, agentDeleteBlocker, agentToolsText, createKodespace, deleteMcpServer, parseMcpServer, upsertAgent, upsertMcpServer, validateMcpServerName, withRoleAgents } from '../../src/core/kodespace';
import { planningPrompt, reproductionSection, taskPrompt } from '../../src/core/prompts';
import { approvalHash, parseSpec, testsFirstProblems, validateSpec } from '../../src/core/spec';
import type { FolderSetup, Kodespace, Spec } from '../../src/core/types';
import {
  deleteWorkflow,
  featureStages,
  featureWorkflow,
  resetWorkflow,
  resolveWorkflow,
  upsertWorkflow,
  workflowNames,
  workflowStages,
  workflowSummary,
  workflowUses,
} from '../../src/core/workflows';
import { CHANGE, crit, tempDir, write } from './helpers';

const ks0 = addFolder(createKodespace('k', [], { model: 'claude-opus-5-5', effort: 'high' }), process.cwd(), 'app').kodespace;
const setups: Record<string, FolderSetup> = {
  app: { commands: { test: { run: ['npm', 'test'], report: 'reports/tests.json' }, build: { run: ['npm', 'run', 'build'] } }, verify: ['build', 'test'] },
};

describe('workflows', () => {
  it('every kodespace has the built-in feature and bug workflows; settings override the defaults of the kind', () => {
    expect(workflowNames(ks0)).toEqual(['feature', 'bug']);
    const feature = resolveWorkflow(ks0, 'feature');
    expect(feature).toMatchObject({ kind: 'feature', planner: 'planner', coder: 'coder', diagnoser: 'diagnoser', approval: true, testsFirst: false, proof: true, review: true, builtIn: true });
    const bug = resolveWorkflow(ks0, 'bug');
    expect(bug).toMatchObject({ kind: 'bug', title: 'Bug fix', planner: 'investigator', testsFirst: true, builtIn: true });
    expect(bug.repairCycles).toBeUndefined();
    expect(() => resolveWorkflow(ks0, 'nope')).toThrow(/does not exist/);

    const ks = upsertWorkflow(upsertWorkflow(ks0, 'bug', { tests_first: false, repair_cycles: 1, instructions: '  Keep fixes small.  ' }, 'bug'), 'hotfix', {
      kind: 'bug',
      approval: false,
      review: false,
      title: 'Hotfix',
    });
    expect(ks.workflows).toEqual({ bug: { tests_first: false, repair_cycles: 1, instructions: 'Keep fixes small.' }, hotfix: { kind: 'bug', approval: false, review: false, title: 'Hotfix' } });
    expect(workflowNames(ks)).toEqual(['feature', 'bug', 'hotfix']);
    expect(resolveWorkflow(ks, 'bug')).toMatchObject({ testsFirst: false, repairCycles: 1, instructions: 'Keep fixes small.' });
    expect(resolveWorkflow(ks, 'hotfix')).toMatchObject({ kind: 'bug', title: 'Hotfix', planner: 'investigator', approval: false, review: false, testsFirst: true, builtIn: false });
    // A feature names its workflow; one the kodespace no longer has falls back to feature.
    expect(featureWorkflow(ks, { workflow: 'hotfix' }).name).toBe('hotfix');
    expect(featureWorkflow(ks, { workflow: 'gone' }).name).toBe('feature');
    expect(featureWorkflow(ks, {}).name).toBe('feature');
    expect(workflowSummary(resolveWorkflow(ks, 'hotfix'))).toBe('investigator plans · approved automatically · reproduced first · proven · accepted automatically');
  });

  it('checks names, agents and repair cycles; built-ins are reset, not renamed or deleted; a workflow in use is not deleted', () => {
    expect(() => upsertWorkflow(ks0, 'Bad Name', {})).toThrow(/lowercase/);
    expect(() => upsertWorkflow(ks0, 'x', { planner: 'nobody' })).toThrow(/The planner "nobody" is not an agent/);
    expect(() => upsertWorkflow(ks0, 'x', { repair_cycles: 11 })).toThrow(/0 to 10/);
    expect(() => upsertWorkflow(ks0, 'x', { kind: 'chore' as never })).toThrow(/kind/);
    expect(() => upsertWorkflow(ks0, 'feature', {})).toThrow(/already exists/);
    expect(() => upsertWorkflow(ks0, 'features', {}, 'feature')).toThrow(/built in and can't be renamed/);
    const ks = upsertWorkflow(upsertWorkflow(ks0, 'feature', { review: false }, 'feature'), 'spike', { proof: false });
    expect(() => deleteWorkflow(ks, 'feature')).toThrow(/Reset it/);
    expect(() => deleteWorkflow(ks, 'spike', 2)).toThrow(/used by 2 unfinished features/);
    const renamed = upsertWorkflow(ks, 'research', { proof: false }, 'spike');
    expect(workflowNames(renamed)).toEqual(['feature', 'bug', 'research']);
    expect(deleteWorkflow(ks, 'spike').workflows).toEqual({ feature: { review: false } });
    expect(resetWorkflow(ks, 'feature').workflows).toEqual({ spike: { proof: false } });
    expect(resetWorkflow(resetWorkflow(ks, 'feature'), 'bug').workflows).toEqual({ spike: { proof: false } });
    expect('workflows' in deleteWorkflow(resetWorkflow(ks, 'feature'), 'spike')).toBe(false);
  });

  it('agents a workflow uses can not be deleted or renamed', () => {
    expect(workflowUses(ks0, 'coder')).toEqual(['feature (coder)', 'bug (coder)']);
    expect(workflowUses(ks0, 'investigator')).toEqual(['bug (planner)']);
    const ks = upsertAgent(ks0, 'fixer', { model: 'claude-opus-5-5', effort: 'high' });
    const withFixer = upsertWorkflow(ks, 'bug', { coder: 'fixer' }, 'bug');
    expect(agentDeleteBlocker(withFixer, 'fixer', [])).toBe('"fixer" is used by the workflow bug (coder).');
    expect(() => upsertAgent(withFixer, 'fixer2', withFixer.agents.fixer, 'fixer')).toThrow(/Change the workflow first/);
    expect(agentDeleteBlocker(ks, 'fixer', [])).toBeUndefined();
  });

  it('the stages follow the workflow, and show where a feature is', () => {
    const bug = resolveWorkflow(ks0, 'bug');
    expect(workflowStages(bug).map((s) => s.label)).toEqual(['Describe', 'Investigate', 'Approve spec', 'Reproduce', 'Fix', 'Prove', 'Accept']);
    expect(workflowStages(resolveWorkflow(ks0, 'feature')).map((s) => s.label)).toEqual(['Describe', 'Plan', 'Approve spec', 'Implement', 'Prove', 'Accept']);
    // Without proof nothing is reproduced, and Prove is skipped.
    expect(workflowStages(bug, true).map((s) => `${s.label}:${s.state}`)).toEqual(['Describe:todo', 'Investigate:todo', 'Approve spec:todo', 'Fix:todo', 'No proof:skip', 'Accept:todo']);
    const auto = resolveWorkflow(upsertWorkflow(ks0, 'quick', { approval: false, review: false }), 'quick');
    expect(workflowStages(auto).filter((s) => s.state === 'auto').map((s) => s.key)).toEqual(['approve', 'accept']);

    const f = { status: 'implementing' as const, skipProof: false, approval: undefined, proof: undefined, review: undefined, reproduction: undefined, runs: [] };
    const states = (x: Parameters<typeof featureStages>[1], change = false) => featureStages(bug, x, true, change).map((s) => s.state).join(' ');
    expect(states(f)).toBe('done done done now todo todo todo');
    expect(states({ ...f, reproduction: { at: '', confirmed: true, proofs: [] } })).toBe('done done done done now todo todo');
    expect(states({ ...f, status: 'blocked', approval: { at: '', hash: '' } as never, reproduction: { at: '', confirmed: false, proofs: [] } })).toBe('done done done err todo todo todo');
    expect(states({ ...f, status: 'passed', review: 'pending' })).toBe('done done done done done done now');
    expect(states({ ...f, status: 'passed', review: 'accepted' })).toBe('done done done done done done done');
    expect(featureStages(auto, { ...f, status: 'passed', review: 'accepted' }, true, true).map((s) => s.state).join(' ')).toBe('done done auto done done auto');
  });
});

describe('agent tools and MCP servers', () => {
  it('an agent is given tools and MCP servers the kodespace defines; servers in use are not removed', () => {
    expect(ks0.agents.investigator).toMatchObject({ tools: ['commands', 'git'] });
    expect(agentToolsText(ks0.agents.investigator)).toBe('commands, git');
    expect(() => upsertAgent(ks0, 'coder', { ...ks0.agents.coder, tools: ['shell' as never] })).toThrow(/commands, git, web/);
    expect(() => upsertAgent(ks0, 'coder', { ...ks0.agents.coder, mcp: ['jira'] })).toThrow(/"jira" is not an MCP server/);
    const ks = upsertMcpServer(ks0, 'jira', { command: 'npx', args: ['jira-mcp'], env: { TOKEN: '${env:JIRA_TOKEN}' } });
    const withJira = upsertAgent(ks, 'coder', { ...ks.agents.coder, tools: ['web'], mcp: ['jira'] });
    expect(agentToolsText(withJira.agents.coder)).toBe('web, mcp:jira');
    expect(() => deleteMcpServer(withJira, 'jira')).toThrow(/used by the agent coder/);
    expect('mcp_servers' in deleteMcpServer(ks, 'jira')).toBe(false);
    expect(validateMcpServerName('kodes')).toMatch(/Kode-S's own tools/);
    expect(() => parseMcpServer({ type: 'http' })).toThrow(/needs "url"/);
    expect(() => parseMcpServer({ args: [] })).toThrow(/needs "command"/);
    expect(parseMcpServer({ type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer ${env:T}' }, command: 'ignored' })).toEqual({
      type: 'http',
      url: 'https://mcp.example.com',
      headers: { Authorization: 'Bearer ${env:T}' },
    });
  });

  it('an old kodespace gets the investigator with the planner model', () => {
    const old: Kodespace = { ...ks0, agents: { ...ks0.agents, planner: { ...ks0.agents.planner, model: 'claude-sonnet-5-5', effort: 'medium' } } };
    delete (old.agents as Record<string, unknown>).investigator;
    const ks = withRoleAgents(old);
    expect(ks.agents.investigator).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'medium', tools: ['commands', 'git'] });
    expect(withRoleAgents(ks)).toBe(ks);
  });

  it('MCP server settings get their environment variables; a missing one is a problem, not a guess', () => {
    const ks = upsertMcpServer(upsertMcpServer(ks0, 'jira', { command: 'npx', args: ['jira-mcp', '--site', '${env:SITE}'], env: { TOKEN: '${env:JIRA_TOKEN}' } }), 'docs', {
      type: 'http',
      url: 'https://${env:SITE}/mcp',
      headers: { Authorization: 'Bearer ${env:DOCS_TOKEN}' },
    });
    const all = resolveMcpServers(ks, ['jira', 'docs'], { SITE: 'acme.example', JIRA_TOKEN: 'j1', DOCS_TOKEN: 'd1' });
    expect(all.problems).toEqual([]);
    expect(all.servers).toEqual({
      jira: { command: 'npx', args: ['jira-mcp', '--site', 'acme.example'], env: { TOKEN: 'j1' } },
      docs: { type: 'http', url: 'https://acme.example/mcp', headers: { Authorization: 'Bearer d1' } },
    });
    const missing = resolveMcpServers(ks, ['jira', 'docs', 'nope'], { SITE: 'acme.example' });
    expect(missing.servers).toEqual({});
    expect(missing.problems).toEqual([
      'The MCP server "jira" needs the environment variable JIRA_TOKEN, which is not set for VS Code.',
      'The MCP server "docs" needs the environment variable DOCS_TOKEN, which is not set for VS Code.',
      'The MCP server "nope" is not defined in the kodespace.',
    ]);
  });

  it('runs get the tools their mode allows, and a note that says what they are', () => {
    expect(runGrants(['commands', 'git', 'web'], 'read-only')).toEqual({ git: true, runCommand: true, web: true });
    // A write run has its folder's commands anyway; chats never run commands through this tool.
    expect(runGrants(['commands', 'git'], 'write')).toEqual({ git: true, runCommand: false, web: false });
    expect(runGrants(['commands'], 'chat')).toEqual({ git: false, runCommand: false, web: false });
    expect(runGrants(undefined, 'read-only')).toEqual({ git: false, runCommand: false, web: false });
    expect(toolsNote({})).toBe('');
    const note = toolsNote({ git: true, runCommand: true, web: true, mcp: ['jira'] });
    expect(note).toMatch(/^The user gave you these tools/);
    expect(note).toContain('- mcp__kodes__run_command: run the kodespace folders');
    expect(note).toContain('- mcp__kodes__git: read git history');
    expect(note).toContain('- WebSearch and WebFetch');
    expect(note).toContain('- The MCP server "jira" (tools named mcp__<server>__<tool>).');
  });

  it('the git tool only reads: the subcommands and options that write or run programs are refused', async () => {
    expect(gitArgsProblem(['log', '-n', '5'])).toBeUndefined();
    expect(gitArgsProblem(['blame', '--', 'src/a.ts'])).toBeUndefined();
    expect(gitArgsProblem([])).toMatch(/Only these git commands can run/);
    expect(gitArgsProblem(['push'])).toMatch(/Only these git commands/);
    expect(gitArgsProblem(['checkout', '.'])).toMatch(/Only these git commands/);
    for (const bad of ['--output=x.txt', '-Ox', '--no-index', '--ext-diff', '--textconv', '--exec=sh', '--upload-pack=x', '--open-files-in-pager=vi']) {
      expect(gitArgsProblem(['diff', bad])).toBe(`The option "${bad}" is not allowed: this tool only reads the repository.`);
    }

    const repo = await tempDir('kodes-git-');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    git('init', '-q');
    await write(path.join(repo, 'cart.js'), 'module.exports = (a, b) => a + b;\n');
    git('add', '.');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'Add the cart total');
    const tool = gitTool({ app: repo }, new CommandRunner(), new AbortController().signal, 'app');
    const signal = new AbortController().signal;
    expect(await tool.run({ args: ['log', '--format=%s'] }, signal)).toEqual({ text: 'Add the cart total', isError: false });
    expect(await tool.run({ args: ['push'] }, signal)).toMatchObject({ isError: true });
    expect(await tool.run({ args: ['log'], folder: 'web' }, signal)).toEqual({ text: '"web" is not a kodespace folder (app).', isError: true });
    expect((await tool.run({ args: ['show', 'nope'] }, signal)).text).toMatch(/^git show failed/);
  });

  it('the adapter adds web tools and the MCP servers; their tools and Kode-S tools are granted', () => {
    const cfg = { storageDir: path.join(process.cwd(), '.st'), credentialEnv: () => ({ ANTHROPIC_API_KEY: 'k' }), baseEnv: {} };
    const spec = (mode: 'read-only' | 'write' | 'chat') => ({
      folder: process.cwd(),
      otherFolders: [],
      prompt: 'p',
      mode,
      allowedCommands: [],
      agent: { name: 'investigator', model: 'claude-opus-5-5', effort: 'high' as const },
      maxBudgetUsd: 1,
      timeoutMinutes: 5,
      web: true,
      mcpServers: { jira: { command: 'npx', args: ['jira-mcp'], env: { T: '1' } }, docs: { type: 'http' as const, url: 'https://x.example/mcp' } },
    });
    const extras = { abortController: new AbortController(), canUseTool: async () => ({ behavior: 'allow' as const }) };
    const ro = buildOptions(spec('read-only'), cfg as never, extras);
    expect(ro.tools).toEqual(expect.arrayContaining(['WebSearch', 'WebFetch']));
    expect(ro.allowedTools).toEqual(expect.arrayContaining(['WebSearch', 'WebFetch']));
    expect(ro.mcpServers).toEqual({ jira: { type: 'stdio', command: 'npx', args: ['jira-mcp'], env: { T: '1' } }, docs: { type: 'http', url: 'https://x.example/mcp' } });
    const w = buildOptions(spec('write'), cfg as never, extras);
    expect(w.tools).toBeUndefined();
    expect(w.allowedTools).toEqual(expect.arrayContaining(['WebSearch', 'WebFetch']));
    const plain = buildOptions({ ...spec('read-only'), web: undefined, mcpServers: undefined }, cfg as never, extras);
    expect(plain.tools).not.toContain('WebSearch');
    expect(plain.mcpServers).toBeUndefined();
    expect(isGrantedMcpTool('mcp__jira__search', { jira: {} })).toBe(true);
    expect(isGrantedMcpTool('mcp__jiraa__search', { jira: {} })).toBe(false);
    expect(isGrantedMcpTool('mcp__jira__search', undefined)).toBe(false);
  });
});

const bugSpec: Spec = {
  ...CHANGE,
  change: 'fix-multiply',
  title: 'multiply adds instead of multiplying',
  cause: 'multiply() in calc.js uses + instead of *.',
  criteria: [crit('C1', 'multiply(a, b) returns a*b')],
  tasks: [
    { id: 'T1', folder: 'app', agent: 'coder', title: 'Reproduce', instructions: 'Write the test', phase: 'test' },
    { id: 'T2', folder: 'app', agent: 'coder', title: 'Fix multiply', instructions: 'Use *' },
  ],
  proofs: [{ criterion: 'C1', folder: 'app', command: 'test', kind: 'integration', tests: ['multiply multiplies'] }],
};

describe('bug fixes in the spec and the prompts', () => {
  it('a task "phase" names the tests-first tasks; a bug spec keeps its cause', () => {
    const parsed = parseSpec(JSON.stringify({ ...bugSpec, tasks: [{ ...bugSpec.tasks[0], phase: 'reproduce' }, { ...bugSpec.tasks[1], phase: 'other' }] }));
    expect(parsed.tasks.map((t) => t.phase)).toEqual(['test', undefined]);
    expect(parsed.cause).toBe(bugSpec.cause);
    expect(parseSpec(JSON.stringify({ ...bugSpec, tasks: [{ ...bugSpec.tasks[0], phase: 'tests' }] })).tasks[0].phase).toBe('test');
  });

  it('a bug needs its cause; tests first needs a test task with proofs and a task that makes the change', () => {
    const opts = { testsFirst: true, bug: true };
    expect(validateSpec(bugSpec, ks0, setups, opts)).toEqual([]);
    expect(validateSpec({ ...bugSpec, cause: undefined }, ks0, setups, opts).join(' ')).toMatch(/Say what causes the bug in "cause"/);
    expect(validateSpec({ ...bugSpec, cause: undefined }, ks0, setups, { testsFirst: true })).toEqual([]);
    expect(validateSpec({ ...bugSpec, tasks: [bugSpec.tasks[0]] }, ks0, setups, opts).length).toBeGreaterThan(0);
    expect(validateSpec({ ...bugSpec, tasks: [bugSpec.tasks[0], { ...bugSpec.tasks[1], folder: 'app' }], proofs: [] }, ks0, setups, opts).length).toBeGreaterThan(0);
    // Tests the folder doesn't have yet must come from a test task in that folder.
    const inventory = { app: { commands: { test: { command: 'test', source: 'report', at: '', ids: ['other test'], names: ['other test'], passed: [], failed: [] } }, fromSource: [] } } as never;
    const noTestTask = { ...bugSpec, tasks: [bugSpec.tasks[1]] };
    expect(testsFirstProblems(noTestTask, inventory)).toEqual([
      'The proof for C1 names the test "multiply multiplies", which folder "app" doesn\'t have yet. The tests come first here: add a task with "phase": "test" in "app" that writes it before the change, so Kode-S can check that it fails first.',
    ]);
    expect(testsFirstProblems(bugSpec, inventory)).toEqual([]);
  });

  it('the approval hash of a feature without workflow settings is unchanged; tests first and MCP servers are bound', () => {
    const plain = { ...bugSpec, cause: undefined, tasks: [bugSpec.tasks[1]] };
    const h = approvalHash(plain, ks0, setups);
    expect(approvalHash(plain, ks0, setups, { testsFirst: false, bug: false, diagnoser: 'diagnoser' })).toBe(h);
    expect(approvalHash(plain, ks0, setups, { testsFirst: true })).not.toBe(h);
    expect(approvalHash(plain, ks0, setups, { testsFirst: true, skipProof: true })).toBe(approvalHash(plain, ks0, setups, { skipProof: true }));
    expect(approvalHash(plain, ks0, setups, { diagnoser: 'investigator' })).not.toBe(h);
    const ks = upsertMcpServer(ks0, 'jira', { command: 'npx' });
    const withJira = upsertAgent(ks, 'coder', { ...ks.agents.coder, mcp: ['jira'] });
    const hj = approvalHash(plain, withJira, setups);
    expect(hj).not.toBe(h);
    expect(approvalHash(plain, upsertMcpServer(withJira, 'jira', { command: 'npx', args: ['-y'] }), setups)).not.toBe(hj);
  });

  it('a bug is investigated: the prompt asks for the cause, the reproducing tests first and the smallest fix', () => {
    const wf = { kind: 'bug' as const, title: 'Bug fix', testsFirst: true, coder: 'coder', instructions: 'Check the changelog for regressions.' };
    const p = planningPrompt('multiply(2, 3) returns 5', ks0, setups, undefined, undefined, undefined, undefined, { workflow: wf });
    expect(p).toMatch(/^Investigate this bug and plan its fix\./);
    expect(p).toContain('## Bug report\nmultiply(2, 3) returns 5');
    expect(p).toContain('"cause"');
    expect(p).toContain('"phase"');
    expect(p).toContain('Check the changelog for regressions.');
    const feature = planningPrompt('Add multiply', ks0, setups);
    expect(feature).toMatch(/^Plan this feature\./);
    expect(feature).not.toContain('"cause"');
  });

  it('the test task writes failing tests only; the fix task gets the cause and the reproduction', () => {
    const wf = { kind: 'bug' as const, title: 'Bug fix', testsFirst: true, coder: 'coder' };
    const first = taskPrompt(bugSpec, bugSpec.tasks[0], ks0, [], undefined, undefined, undefined, { workflow: wf, failingFirst: true });
    expect(first).toContain('## Tests to write now (they must FAIL until the bug is fixed)');
    expect(first).toContain('Never assert the broken behaviour.');
    const reproduction = { at: '', confirmed: true, proofs: [{ criterion: 'C1', folder: 'app', command: 'test', kind: 'integration' as const, passed: false, exitCode: 1, tests: [{ id: 'multiply multiplies', status: 'failed' as const, message: 'expected 6, got 5' }] }] };
    const fix = taskPrompt(bugSpec, bugSpec.tasks[1], ks0, [], undefined, undefined, undefined, { workflow: wf, reproduction });
    expect(fix).toContain(bugSpec.cause);
    expect(fix).toContain('- failed: multiply multiplies\n  expected 6, got 5');
    expect(reproductionSection(reproduction, 'other', true)).toBe('');
  });
});

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CommandRunner } from '../../src/core/commandRunner';
import { Coordinator } from '../../src/core/coordinator';
import { addFolder, agentDeleteBlocker, createKodespace, DEFAULT_AGENT_TEXT, deleteAgent, removeFolder, upsertAgent } from '../../src/core/kodespace';
import { ProofChecker } from '../../src/core/proofChecker';
import { Redactor } from '../../src/core/redact';
import { discoverClaudeConfig, discoverSetup, setupState, validateSetup } from '../../src/core/setupDiscovery';
import { Store } from '../../src/core/store';
import type { FolderSetup, Spec } from '../../src/core/types';
import { ScriptedAdapter, tempDir, write } from './helpers';

const defaults = { model: 'claude-opus-5-5', effort: 'high' as const };

describe('SetupDiscovery', () => {
  it('suggests npm commands with a Vitest JSON report and a Playwright UI automation command', async () => {
    const dir = await tempDir();
    await write(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { build: 'tsc', test: 'vitest run', 'test:e2e': 'playwright test', postinstall: 'node evil.js' }, devDependencies: { vitest: '5', '@playwright/test': '1' } }),
    );
    await write(path.join(dir, 'package-lock.json'), '{}');
    await write(path.join(dir, 'evil.js'), `require('fs').writeFileSync('RAN','1')`);
    const s = await discoverSetup(dir);
    expect(s.kind).toBe('npm');
    expect(s.setup.commands.install.run).toEqual(['npm', 'ci']);
    expect(s.setup.commands.build.run).toEqual(['npm', 'run', 'build']);
    expect(s.setup.commands.test.run).toEqual(['npm', 'run', 'test', '--', '--reporter=json', '--outputFile=reports/tests.json']);
    expect(s.setup.commands.test.report).toBe('reports/tests.json');
    expect(s.setup.commands.e2e.report_format).toBe('playwright');
    expect(s.setup.commands.e2e.env).toEqual({ PLAYWRIGHT_JSON_OUTPUT_NAME: 'reports/e2e.json' });
    expect(s.setup.dependencies).toEqual({ check: 'deps-ok', install: 'install' });
    expect(s.setup.verify).toEqual(['build', 'test']);
    expect(validateSetup(s.setup)).toEqual([]);
    // Discovery runs nothing.
    await expect(fs.access(path.join(dir, 'RAN'))).rejects.toThrow();
    await expect(fs.access(path.join(dir, 'node_modules'))).rejects.toThrow();
  });

  it('suggests .NET commands with a TRX report', async () => {
    const dir = await tempDir();
    await write(path.join(dir, 'Shop.sln'), '');
    const s = await discoverSetup(dir);
    expect(s.kind).toBe('dotnet');
    expect(s.setup.commands.build.run).toEqual(['dotnet', 'build', 'Shop.sln', '--no-restore']);
    expect(s.setup.commands.test.report).toBe('reports/tests.trx');
    expect(s.setup.commands.test.report_format).toBe('trx');
    expect(setupState(s.setup)).toBe('ready');
  });

  it('warns when no report is configured', async () => {
    const dir = await tempDir();
    await write(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'ava' } }));
    const s = await discoverSetup(dir);
    expect(setupState(s.setup)).toBe('no-report');
    expect(s.notes.join(' ')).toMatch(/report/);
  });

  it('lists the folder’s own .claude skills, commands and subagents', async () => {
    const dir = await tempDir();
    await write(path.join(dir, 'CLAUDE.md'), '# rules');
    await write(path.join(dir, '.claude', 'skills', 'api-client', 'SKILL.md'), '---\nname: api-client\ndescription: "Calls the API through the generated client"\n---\nbody');
    await write(path.join(dir, '.claude', 'skills', 'not-a-skill', 'README.md'), '');
    await write(path.join(dir, '.claude', 'commands', 'release.md'), '');
    await write(path.join(dir, '.claude', 'commands', 'db', 'migrate.md'), '');
    await write(path.join(dir, '.claude', 'agents', 'reviewer.md'), '---\r\nname: code-reviewer\r\ndescription: Reviews changes\r\ntools: Read\r\n---\r\nYou review.');
    await write(path.join(dir, '.claude', 'agents', 'plain.md'), 'No front matter.');
    const c = await discoverClaudeConfig(dir);
    expect(c).toMatchObject({ hasConfig: true, claudeMd: true, skills: ['api-client'], commands: ['/db:migrate', '/release'], subagents: ['plain', 'reviewer'] });
    expect(c.skillInfo).toEqual([{ name: 'api-client', description: 'Calls the API through the generated client' }]);
    // A subagent is known by its front matter name; without one, by its file name.
    expect(c.subagentInfo).toEqual([
      { name: 'plain', description: '' },
      { name: 'code-reviewer', description: 'Reviews changes' },
    ]);
    expect((await discoverClaudeConfig(await tempDir())).hasConfig).toBe(false);
  });

  it('validates setups', () => {
    const bad: FolderSetup = { commands: { t: { run: [], report: '../x.json' } }, verify: ['nope'], dependencies: { check: 'a', install: 'b' } };
    expect(validateSetup(bad).length).toBe(5);
  });
});

describe('Kodespace and Store', () => {
  it('activity written without waiting keeps its order, survives a trim, and a read sees all of it', async () => {
    const store = new Store(await tempDir('kodes-activity-'));
    // The coordinator appends without waiting, then reads (the chat panel, a test) at once.
    for (let i = 0; i < 50; i++) void store.appendActivity('f1', { n: i });
    expect(((await store.readActivity('f1')) as { n: number }[]).map((e) => e.n)).toEqual([...Array(50).keys()]);
    void store.appendChatActivity('c1', { n: 1 });
    expect(await store.readChatActivity('c1')).toEqual([{ n: 1 }]);

    // A trim of a full log, with an append made while it runs: the append is kept.
    const file = path.join(store.featureDir('f2'), 'activity.jsonl');
    await write(file, Array.from({ length: 5001 }, (_, i) => JSON.stringify({ n: i })).join('\n') + '\n');
    void store.trimActivity('f2');
    void store.appendActivity('f2', { n: 'late' });
    const lines = (await store.readActivity('f2', 10000)) as { n: number | string }[];
    expect(lines).toHaveLength(5001);
    expect(lines[0].n).toBe(1);
    expect(lines.at(-1)!.n).toBe('late');
  });

  it('keeps the kodespace and setups in storage; removing a folder deletes nothing', async () => {
    const storage = await tempDir('kodes-storage-');
    const ws = await tempDir('kodes-ws-');
    const outside = await tempDir('kodes-outside-');
    await write(path.join(outside, 'keep.txt'), 'data');
    const store = new Store(storage);
    let ks = createKodespace('shop', [ws], defaults);
    const added = addFolder(ks, outside, 'api');
    ks = added.kodespace;
    expect(Object.keys(ks.folders)).toHaveLength(2);
    expect(Object.keys(ks.agents).sort()).toEqual(['assistant', 'coder', 'diagnoser', 'investigator', 'planner']);
    await store.writeKodespace(ks);
    await store.writeSetup('api', { commands: { t: { run: ['node', '-v'] } }, verify: [] });
    expect(await store.readKodespace()).toEqual(ks);
    // Nothing was written into the folders.
    expect(await fs.readdir(ws)).toEqual([]);
    expect(await fs.readdir(outside)).toEqual(['keep.txt']);

    ks = removeFolder(ks, 'api');
    await store.writeKodespace(ks);
    expect(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('data');
    expect(Object.keys((await store.readKodespace())!.folders)).toHaveLength(1);
    // Adding the same folder twice keeps one alias.
    expect(addFolder(ks, ws).alias).toBe(Object.keys(ks.folders)[0]);
  });

  it('starts the planner, coder and diagnoser with a description and role instructions', () => {
    const ks = createKodespace('k', [], defaults);
    for (const role of ['planner', 'coder', 'diagnoser'] as const) {
      const a = ks.agents[role];
      expect(a).toMatchObject({ model: defaults.model, effort: defaults.effort, ...DEFAULT_AGENT_TEXT[role] });
      expect(a.description!.length).toBeGreaterThan(40);
      expect(a.instructions).toMatch(new RegExp(`^You are the ${role}\\.`));
    }
    // The read-only roles say they can't change files; the coder ends with the handoff the coordinator reads.
    expect(ks.agents.planner.instructions).toMatch(/can not change files/);
    expect(ks.agents.diagnoser.instructions).toMatch(/can not change files/);
    expect(ks.agents.coder.instructions).toMatch(/HANDOFF/);
    // upsertAgent keeps them unchanged (it trims, and they have no outer whitespace).
    expect(upsertAgent(ks, 'coder', ks.agents.coder).agents.coder).toEqual(ks.agents.coder);
    // The chat agent: medium effort by default, never more than the default effort when that is low.
    expect(ks.agents.assistant).toMatchObject({ model: defaults.model, effort: 'medium', ...DEFAULT_AGENT_TEXT.assistant });
    expect(ks.agents.assistant.instructions).toMatch(/^You are the assistant\./);
    expect(createKodespace('k', [], { ...defaults, effort: 'low' }).agents.assistant.effort).toBe('low');
  });

  it('the role agents keep their names and can not be deleted; neither can an agent a workflow uses', () => {
    let ks = createKodespace('k', [], defaults);
    expect(agentDeleteBlocker(ks, 'assistant', [])).toBe('"assistant" is used for chats.');
    expect(agentDeleteBlocker(ks, 'planner', [])).toBe('"planner" is used for planning.');
    expect(agentDeleteBlocker(ks, 'investigator', [])).toBe('"investigator" is used for investigating bugs.');
    // Both built-in workflows give their tasks to "coder" by default.
    expect(agentDeleteBlocker(ks, 'coder', [])).toBe('"coder" is used by the workflows feature (coder), bug (coder).');
    ks = upsertAgent(ks, 'dev', { model: 'm', effort: 'high' });
    ks = { ...ks, workflows: { feature: { coder: 'dev' }, bug: { coder: 'dev' } } };
    expect(agentDeleteBlocker(ks, 'coder', [])).toBeUndefined();
    expect(agentDeleteBlocker(ks, 'dev', [])).toMatch(/used by the workflows/);
    // Renaming it would leave the workflows without their agent.
    expect(() => upsertAgent(ks, 'dev2', ks.agents.dev, 'dev')).toThrow(/Change the workflow first/);
  });

  it('adds, edits and deletes agents; an agent used by a spec cannot be deleted', () => {
    let ks = createKodespace('k', [], defaults);
    ks = upsertAgent(ks, 'ui-coder', { model: 'claude-sonnet-5-5', effort: 'medium', description: 'Frontend' });
    expect(ks.agents['ui-coder'].model).toBe('claude-sonnet-5-5');
    ks = upsertAgent(ks, 'web', { ...ks.agents['ui-coder'], effort: 'high' }, 'ui-coder');
    expect(ks.agents['ui-coder']).toBeUndefined();
    expect(ks.agents.web.effort).toBe('high');
    const spec: Spec = { title: 't', criteria: [], tasks: [{ id: 'T1', folder: 'web', agent: 'web', title: 'x', instructions: 'y' }], proofs: [] };
    expect(agentDeleteBlocker(ks, 'web', [spec])).toMatch(/used by 1 task/);
    expect(() => deleteAgent(ks, 'web', [spec])).toThrow();
    expect(() => deleteAgent(ks, 'planner', [])).toThrow();
    ks = deleteAgent(ks, 'web', []);
    expect(ks.agents.web).toBeUndefined();
    expect(() => upsertAgent(ks, 'Bad Name', { model: 'm', effort: 'high' })).toThrow();
    expect(() => upsertAgent(ks, 'x', { model: 'm', effort: 'huge' as never })).toThrow();
  });
});

describe('Try commands', () => {
  async function coordinator() {
    const storage = await tempDir();
    const runner = new CommandRunner();
    return new Coordinator({ store: new Store(storage), adapter: new ScriptedAdapter([]), runner, proof: new ProofChecker(runner), redactor: new Redactor({}), settings: () => ({ featureBudgetUsd: 10, taskTimeoutMinutes: 60 }) });
  }

  it('a healthy dependency check causes zero installs', async () => {
    const dir = await tempDir();
    const node = process.execPath;
    await write(path.join(dir, 'install.js'), `require('fs').appendFileSync('installs.log','x')`);
    const setup: FolderSetup = {
      commands: { check: { run: [node, '-e', 'process.exit(0)'] }, install: { run: [node, 'install.js'] }, build: { run: [node, '-e', 'console.log("built")'] } },
      dependencies: { check: 'check', install: 'install' },
      verify: ['build'],
    };
    const out: string[] = [];
    const r = await (await coordinator()).tryCommands(dir, setup, (t) => out.push(t));
    expect(r.installs).toBe(0);
    expect(r.outcomes.map((o) => [o.command, o.passed])).toEqual([
      ['check', true],
      ['build', true],
    ]);
    expect(out.join('')).toContain('built');
    await expect(fs.access(path.join(dir, 'installs.log'))).rejects.toThrow();
  });

  it('installs only when the check fails, then checks again', async () => {
    const dir = await tempDir();
    const node = process.execPath;
    const setup: FolderSetup = {
      commands: {
        check: { run: [node, '-e', `process.exit(require('fs').existsSync('installed')?0:1)`] },
        install: { run: [node, '-e', `require('fs').writeFileSync('installed','1')`] },
      },
      dependencies: { check: 'check', install: 'install' },
      verify: [],
    };
    const r = await (await coordinator()).tryCommands(dir, setup, () => undefined);
    expect(r.installs).toBe(1);
    expect(r.outcomes.map((o) => [o.command, o.passed])).toEqual([
      ['check', false],
      ['install', true],
      ['check', true],
    ]);
  });
});

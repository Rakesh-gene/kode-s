import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { inventoryKnows, knownTest, type FolderInventory } from './context/inventory';
import type { AgentProfile, Criterion, FolderSetup, Kodespace, ReportFormat, Scenario, SetupCommand, Spec, SpecCommand, SpecTask, TaskFile } from './types';
import { PROOF_KINDS, REPORT_FORMATS } from './types';
import { sha256, stableStringify } from './util';

/**
 * Finds the JSON object in an agent's final message. Accepts bare JSON, JSON in a code
 * fence, or JSON wrapped in prose. Returns the last object that parses.
 */
export function extractJson(text: string): unknown {
  const candidates: string[] = [];
  const fence = /```(?:json)?\s*\n([\s\S]*?)```/g;
  for (let m = fence.exec(text); m; m = fence.exec(text)) candidates.push(m[1]);
  candidates.push(...balancedObjects(text));
  let found: unknown;
  for (const c of candidates) {
    try {
      const v = JSON.parse(c.trim());
      if (v && typeof v === 'object' && !Array.isArray(v)) found = v;
    } catch {
      /* try the next one */
    }
  }
  if (found === undefined) throw new Error('No JSON object was found in the response.');
  return found;
}

/** Top-level `{…}` substrings with balanced braces (string-aware). */
function balancedObjects(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"' && depth > 0) inStr = true;
    else if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0) out.push(text.slice(start, i + 1));
    }
  }
  return out;
}

export function parseSpec(text: string): Spec {
  const obj = extractJson(text) as Record<string, unknown>;
  const raw = (obj.spec && typeof obj.spec === 'object' ? obj.spec : obj) as Record<string, unknown>;
  return normalizeSpec(raw);
}

export function normalizeSpec(raw: Record<string, unknown>): Spec {
  const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
  const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v));
  const steps = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).map((s) => s.trim()).filter(Boolean) : typeof v === 'string' && v.trim() ? [v.trim()] : []);
  const criterion = (c: Record<string, unknown>): Criterion => {
    const out: Criterion = { id: str(c.id), text: str(c.text ?? c.requirement ?? c.description) };
    if (c.name !== undefined && str(c.name).trim()) out.name = str(c.name).trim();
    if (c.capability !== undefined && str(c.capability).trim()) out.capability = str(c.capability).trim();
    if (Array.isArray(c.scenarios)) {
      out.scenarios = arr(c.scenarios).map((s) => {
        const sc: Scenario = { name: str(s.name).trim(), when: steps(s.when), then: steps(s.then) };
        const given = steps(s.given);
        if (given.length) sc.given = given;
        return sc;
      });
    }
    return out;
  };
  return {
    ...(raw.change !== undefined && str(raw.change).trim() ? { change: str(raw.change).trim() } : {}),
    title: str(raw.title),
    ...(raw.why !== undefined && str(raw.why).trim() ? { why: str(raw.why).trim() } : {}),
    summary: raw.summary === undefined ? undefined : str(raw.summary),
    ...(raw.cause !== undefined && raw.cause !== null && str(raw.cause).trim() ? { cause: str(raw.cause).trim() } : {}),
    criteria: arr(raw.criteria).map(criterion),
    tasks: arr(raw.tasks).map((t, i) => {
      const task: SpecTask = {
        id: str(t.id ?? `T${i + 1}`),
        folder: str(t.folder),
        agent: str(t.agent ?? 'coder'),
        title: str(t.title),
        instructions: str(t.instructions ?? t.description),
      };
      const files = arr(t.files)
        .map((f) => (typeof f === 'string' ? { path: f } : f))
        .map((f): TaskFile => {
          const out: TaskFile = { path: str(f.path).replace(/\\/g, '/') };
          if (f.lines !== undefined && f.lines !== null && str(f.lines)) out.lines = str(f.lines);
          if (f.why !== undefined && str(f.why)) out.why = str(f.why);
          if (f.new === true) out.new = true;
          return out;
        })
        .filter((f) => f.path && !isContextOnlyFile(f.path));
      if (files.length) task.files = files;
      if (t.size === 'small' || t.size === 'medium' || t.size === 'large') task.size = t.size;
      if (['test', 'tests', 'reproduce'].includes(str(t.phase).trim().toLowerCase())) task.phase = 'test';
      return task;
    }),
    proofs: arr(raw.proofs).map((p) => ({
      criterion: str(p.criterion),
      folder: str(p.folder),
      command: str(p.command),
      kind: str(p.kind) as Spec['proofs'][number]['kind'],
      tests: Array.isArray(p.tests) ? (p.tests as unknown[]).map(str) : [],
    })),
    ...(Array.isArray(raw.setup) && raw.setup.length
      ? {
          setup: arr(raw.setup).map((c) => {
            const out: SpecCommand = {
              folder: str(c.folder),
              name: str(c.name),
              run: Array.isArray(c.run) ? (c.run as unknown[]).map(str) : typeof c.run === 'string' ? c.run.split(/\s+/).filter(Boolean) : [],
              reason: str(c.reason),
            };
            if (c.report !== undefined && c.report !== null && str(c.report)) out.report = str(c.report);
            if (c.report_format !== undefined) out.report_format = str(c.report_format) as ReportFormat;
            if (c.timeout_seconds !== undefined) out.timeout_seconds = Number(c.timeout_seconds);
            return out;
          }),
        }
      : {}),
  };
}


function toSetupCommand(c: SpecCommand): SetupCommand {
  const out: SetupCommand = { run: c.run };
  if (c.timeout_seconds !== undefined) out.timeout_seconds = c.timeout_seconds;
  if (c.report) out.report = c.report;
  if (c.report_format) out.report_format = c.report_format;
  return out;
}

function sameCommand(a: SetupCommand, b: SetupCommand): boolean {
  return stableStringify({ run: a.run, report: a.report ?? null }) === stableStringify({ run: b.run, report: b.report ?? null });
}

/** Problems with the commands a spec proposes to add. */
function validateSpecCommands(spec: Spec, ks: Kodespace, setups: Record<string, FolderSetup | undefined>): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const c of spec.setup ?? []) {
    const where = `The added command "${c.name || '(no name)'}" for folder "${c.folder}"`;
    if (!ks.folders[c.folder]) {
      errors.push(`${where} uses an unknown folder.`);
      continue;
    }
    if (!setups[c.folder]) errors.push(`${where} needs the folder to be set up first.`);
    if (!/^[a-z][a-z0-9:_-]{0,31}$/.test(c.name)) errors.push(`${where} needs a short lowercase name (letters, digits, ":", "-", "_").`);
    const key = `${c.folder}/${c.name}`;
    if (seen.has(key)) errors.push(`${where} is added twice.`);
    seen.add(key);
    if (c.run.length === 0 || c.run.some((a) => !a.trim())) errors.push(`${where} must give the command and its arguments as a list.`);
    if (c.report && (/^([a-zA-Z]:)?[\\/]/.test(c.report) || c.report.split(/[\\/]/).includes('..'))) errors.push(`${where} must write its report to a path inside the folder.`);
    if (c.report_format && !REPORT_FORMATS.includes(c.report_format)) errors.push(`${where} has an unknown report format "${c.report_format}" (use ${REPORT_FORMATS.join(', ')}).`);
    if (c.timeout_seconds !== undefined && !(c.timeout_seconds >= 10 && c.timeout_seconds <= 7200)) errors.push(`${where} needs a timeout between 10 and 7200 seconds.`);
    if (!c.reason.trim()) errors.push(`${where} must say why it is needed.`);
    const existing = setups[c.folder]?.commands[c.name];
    // Re-adding an identical command is harmless (it is what an approved spec looks like afterwards).
    if (existing && !sameCommand(existing, toSetupCommand(c))) errors.push(`${where} would replace an existing command; use another name. Existing commands are never changed by a spec.`);
  }
  return errors;
}

/** The folder setups as they will be once the spec's added commands are applied. */
export function effectiveSetups(spec: Spec, setups: Record<string, FolderSetup | undefined>): Record<string, FolderSetup | undefined> {
  if (!spec.setup?.length) return setups;
  const out: Record<string, FolderSetup | undefined> = { ...setups };
  for (const c of spec.setup) {
    const base = out[c.folder];
    if (!base || base.commands[c.name]) continue;
    out[c.folder] = { ...base, commands: { ...base.commands, [c.name]: toSetupCommand(c) } };
  }
  return out;
}

/** The setups that change when the spec's added commands are applied (alias → new setup). */
export function setupAdditions(spec: Spec, setups: Record<string, FolderSetup | undefined>): Record<string, FolderSetup> {
  const after = effectiveSetups(spec, setups);
  const changed: Record<string, FolderSetup> = {};
  for (const [alias, s] of Object.entries(after)) if (s && s !== setups[alias]) changed[alias] = s;
  return changed;
}

/** OpenSpec limits (Fission-AI/OpenSpec, src/core/validation/constants.ts). */
export const OPENSPEC = { minWhy: 50, maxWhy: 1000, maxRequirementText: 500, maxRequirements: 10 } as const;
const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHALL_OR_MUST = /\b(SHALL|MUST)\b/;

/**
 * What keeps a spec from being a valid OpenSpec change (strict mode: no errors and no warnings):
 * a kebab-case change name, a Why of 50 to 1000 characters, at most 10 requirements, and per
 * requirement a unique name, a kebab-case capability, SHALL or MUST in at most 500 characters,
 * and at least one scenario with WHEN and THEN steps.
 */
export function openSpecProblems(spec: Spec): string[] {
  const errors: string[] = [];
  if (!spec.change || !KEBAB.test(spec.change)) errors.push('The spec needs a "change" name in kebab-case that starts with a verb, for example "add-todo-persistence" (its OpenSpec change folder).');
  const why = (spec.why ?? '').trim().length;
  if (why < OPENSPEC.minWhy || why > OPENSPEC.maxWhy) errors.push(`The spec's "why" must say why the change is needed in ${OPENSPEC.minWhy} to ${OPENSPEC.maxWhy} characters (it has ${why}); it is the OpenSpec proposal's Why.`);
  if (spec.criteria.length > OPENSPEC.maxRequirements) errors.push(`The spec has ${spec.criteria.length} criteria; an OpenSpec change has at most ${OPENSPEC.maxRequirements} requirements. Merge related criteria or plan a smaller feature.`);
  const names = new Map<string, string>();
  for (const c of spec.criteria) {
    const who = `Criterion ${c.id || '(no ID)'}`;
    if (!c.name?.trim()) errors.push(`${who} needs a "name": a short requirement name, its OpenSpec "### Requirement:" heading.`);
    if (!c.capability || !KEBAB.test(c.capability)) errors.push(`${who} needs a "capability" in kebab-case, for example "todo-persistence" (its OpenSpec specs/<capability>/ folder).`);
    if (c.name && c.capability) {
      const k = `${c.capability}/${c.name.trim().toLowerCase().replace(/\s+/g, ' ')}`;
      if (names.has(k)) errors.push(`${who} has the same requirement name as ${names.get(k)} in capability "${c.capability}".`);
      names.set(k, who.replace('Criterion ', ''));
    }
    if (c.text.trim() && !SHALL_OR_MUST.test(c.text)) errors.push(`${who} must state the requirement with SHALL or MUST in capitals, for example "The system SHALL save each todo to the database."`);
    if (c.text.length > OPENSPEC.maxRequirementText) errors.push(`${who} is ${c.text.length} characters; keep the requirement under ${OPENSPEC.maxRequirementText} and move detail into its scenarios.`);
    if (/^#{1,6}\s/m.test(c.text)) errors.push(`${who} must not contain Markdown headings.`);
    const scenarios: Scenario[] = c.scenarios ?? [];
    if (scenarios.length === 0) errors.push(`${who} needs at least one scenario with "when" and "then" steps.`);
    scenarios.forEach((s, i) => {
      const where = `${who}, scenario ${i + 1}${s.name ? ` ("${s.name}")` : ''}`;
      if (!s.name) errors.push(`${where} needs a name.`);
      if (s.when.length === 0) errors.push(`${where} needs at least one "when" step.`);
      if (s.then.length === 0) errors.push(`${where} needs at least one "then" step.`);
    });
  }
  return errors;
}

/** How a feature is checked: with proof (the default) or implemented without proof, and what its workflow asks of the spec. */
export interface ProofOptions {
  skipProof?: boolean;
  /** The workflow writes the required tests first, and they must fail before the change (bound by the approval). */
  testsFirst?: boolean;
  /** A bug fix: the spec must say what causes the bug. */
  bug?: boolean;
  /** The workflow's diagnoser, whose settings the approval binds (default "diagnoser"). */
  diagnoser?: string;
}

export const NO_PROOF_IN_SPEC = 'This feature is implemented without proof: leave "proofs" empty and leave out "setup".';

/** A spec for a feature without proof: the same spec with no proofs and no added commands. */
export function withoutProofs(spec: Spec): Spec {
  const { setup: _setup, ...rest } = spec;
  return { ...rest, proofs: [] };
}

/** Problems that keep a spec from being approved. Empty means valid. */
export function validateSpec(spec: Spec, ks: Kodespace, currentSetups: Record<string, FolderSetup | undefined>, opts: ProofOptions = {}): string[] {
  if (opts.skipProof) return validateUnprovenSpec(spec, ks, opts);
  const errors: string[] = validateSpecCommands(spec, ks, currentSetups);
  // Proofs may use the folder's commands and the ones this spec adds.
  const setups = effectiveSetups(spec, currentSetups);
  const critIds = new Set(spec.criteria.map((c) => c.id).filter(Boolean));
  errors.push(...specContentProblems(spec, ks, opts));
  if (opts.testsFirst) {
    for (const t of spec.tasks.filter((x) => x.phase === 'test')) {
      if (!spec.proofs.some((p) => p.folder === t.folder)) errors.push(`Task ${t.id} writes the tests first ("phase": "test"), but no proof in "${t.folder}" requires tests.`);
    }
    if (spec.tasks.length && spec.tasks.every((t) => t.phase === 'test')) {
      errors.push('Every task only writes tests ("phase": "test"). Add the task that makes the change, so the tests can pass after it.');
    }
  }

  for (const p of spec.proofs) {
    const where = `The proof for ${p.criterion || '(no criterion)'}`;
    if (!critIds.has(p.criterion)) errors.push(`${where} refers to an unknown criterion.`);
    if (!PROOF_KINDS.includes(p.kind)) errors.push(`${where} must say whether it is an "integration" test or "ui" automation.`);
    if (!ks.folders[p.folder]) {
      errors.push(`${where} uses the unknown folder "${p.folder}".`);
      continue;
    }
    const setup = setups[p.folder];
    const cmd = setup?.commands[p.command];
    if (!setup) errors.push(`${where} needs folder "${p.folder}" to be set up.`);
    else if (!cmd) {
      const names = Object.entries(setup.commands).filter(([, c]) => c.report).map(([n]) => n);
      errors.push(
        `${where} uses "${p.command}", which is not a command of folder "${p.folder}" (commands with a report there: ${names.length ? names.join(', ') : 'none'}). Use one of them, or add the command under "setup".`,
      );
    }
    else if (!cmd.report) errors.push(`${where} uses "${p.command}", which declares no test report.`);
    if (p.tests.length === 0 || p.tests.some((t) => !t.trim())) errors.push(`${where} must name the exact test IDs that have to pass.`);
  }
  for (const id of critIds) {
    if (!spec.proofs.some((p) => p.criterion === id)) {
      errors.push(`Criterion ${id} has no proof. Every criterion needs a test that a folder command with a report runs (add the command under "setup" if the folder has none), or drop the criterion.`);
    }
  }
  for (const c of spec.setup ?? []) {
    if (!spec.proofs.some((p) => p.folder === c.folder && p.command === c.name)) errors.push(`The added command "${c.name}" for folder "${c.folder}" is not used by any proof.`);
  }
  return errors;
}

/** Without proof, folders need no setup: the spec only has to be complete and have no proofs. */
function validateUnprovenSpec(spec: Spec, ks: Kodespace, opts: ProofOptions = {}): string[] {
  const errors = specContentProblems(spec, ks, opts);
  if (spec.proofs.length || spec.setup?.length) errors.push(NO_PROOF_IN_SPEC);
  return errors;
}

/** What every spec needs, proven or not: a title, criteria, tasks, OpenSpec shape, known folders and agents (and a bug's cause). */
function specContentProblems(spec: Spec, ks: Kodespace, opts: ProofOptions = {}): string[] {
  const errors: string[] = [];
  if (!spec.title.trim()) errors.push('The spec has no title.');
  if (spec.criteria.length === 0) errors.push('The spec has no acceptance criteria.');
  if (spec.tasks.length === 0) errors.push('The spec has no tasks.');
  if (opts.bug && spec.tasks.length && !spec.cause?.trim()) errors.push('Say what causes the bug in "cause": the files and lines, and why the code does the wrong thing.');

  errors.push(...openSpecProblems(spec));
  const critIds = new Set<string>();
  for (const c of spec.criteria) {
    if (!c.id) errors.push('A criterion has no ID.');
    else if (critIds.has(c.id)) errors.push(`The criterion ID "${c.id}" is used twice.`);
    critIds.add(c.id);
    if (!c.text.trim()) errors.push(`Criterion ${c.id} has no text.`);
  }

  const taskIds = new Set<string>();
  for (const t of spec.tasks) {
    if (taskIds.has(t.id)) errors.push(`The task ID "${t.id}" is used twice.`);
    taskIds.add(t.id);
    if (!ks.folders[t.folder]) errors.push(`Task ${t.id} uses the unknown folder "${t.folder}".`);
    if (!ks.agents[t.agent]) errors.push(`Task ${t.id} uses the unknown agent "${t.agent}".`);
    if (!t.instructions.trim() && !t.title.trim()) errors.push(`Task ${t.id} has no instructions.`);
    for (const f of t.files ?? []) {
      if (/^([a-zA-Z]:)?[\\/]/.test(f.path) || f.path.split('/').includes('..')) errors.push(`Task ${t.id} lists the file "${f.path}", which is not a path inside its folder (use a path relative to the folder).`);
    }
  }
  return errors;
}

/**
 * Task file entries that are dropped instead of sent back to the planner: the folder's
 * CLAUDE.md and .claude/ files load anyway, and files in other folders belong to their own
 * tasks (the project map already describes them). Task files are a starting point, not part
 * of what the spec promises, so dropping them never changes what is proven.
 */
export function isContextOnlyFile(path: string): boolean {
  const p = path.replace(/\\/g, '/').replace(/^\.\//, '');
  if (p.split('/').includes('..')) return true;
  const name = p.split('/').pop()!.toLowerCase();
  return name === 'claude.md' || name === 'claude.local.md' || p.startsWith('.claude/');
}

/** Task files that should exist but don't (files the task creates are marked `new`). */
export async function taskFileProblems(spec: Spec, ks: Kodespace): Promise<string[]> {
  const problems: string[] = [];
  for (const t of spec.tasks) {
    const root = ks.folders[t.folder]?.path;
    if (!root) continue;
    for (const f of t.files ?? []) {
      if (f.new || /^([a-zA-Z]:)?[\\/]/.test(f.path) || f.path.split('/').includes('..')) continue;
      const exists = await fs
        .stat(path.join(root, f.path))
        .then(() => true)
        .catch(() => false);
      if (!exists) problems.push(`Task ${t.id} lists "${f.path}", which doesn't exist in folder "${t.folder}". Fix the path, or mark it "new": true if the task creates it.`);
    }
  }
  return problems;
}

/**
 * Proofs in a folder that no task changes must name tests that exist today. Checked against the
 * folder's test inventory (its last report, a collected run, or the test source).
 */
export function inventoryProblems(spec: Spec, inventories: Record<string, FolderInventory | undefined>): string[] {
  const problems: string[] = [];
  for (const p of spec.proofs) {
    if (spec.tasks.some((t) => t.folder === p.folder)) continue;
    const inv = inventories[p.folder];
    if (!inv || !inventoryKnows(inv, p.command)) continue;
    for (const id of p.tests) {
      if (!knownTest(inv, p.command, id)) {
        problems.push(
          `The proof for ${p.criterion} names the test "${id}", which folder "${p.folder}" doesn't have today, and no task in "${p.folder}" writes it. Use an existing test ID from that folder's "Tests that exist today", or add a task that writes the test.`,
        );
      }
    }
  }
  return problems;
}

/**
 * With tests first, a required test that a folder doesn't have yet must be written by a task with
 * "phase": "test" in that folder: Kode-S runs those tasks first and checks their tests fail before
 * the change. Checked against the folder's test inventory, when Kode-S knows it.
 */
export function testsFirstProblems(spec: Spec, inventories: Record<string, FolderInventory | undefined>): string[] {
  const problems: string[] = [];
  for (const p of spec.proofs) {
    if (spec.tasks.some((t) => t.folder === p.folder && t.phase === 'test')) continue;
    const inv = inventories[p.folder];
    if (!inv || !inventoryKnows(inv, p.command)) continue;
    for (const id of p.tests) {
      if (!knownTest(inv, p.command, id)) {
        problems.push(
          `The proof for ${p.criterion} names the test "${id}", which folder "${p.folder}" doesn't have yet. The tests come first here: add a task with "phase": "test" in "${p.folder}" that writes it before the change, so Kode-S can check that it fails first.`,
        );
      }
    }
  }
  return problems;
}

/** Folders a spec touches: task folders plus proof folders, in first-use order. */
export function specFolders(spec: Spec): string[] {
  return [...new Set([...spec.tasks.map((t) => t.folder), ...spec.proofs.map((p) => p.folder)])];
}

/**
 * What an approval binds: the spec, the setups of the folders it uses, and the settings of
 * the agents it uses (plus the planner and diagnoser), and whether the feature is implemented
 * without proof. Folder `.claude/` files are not included.
 */
export function approvalHash(spec: Spec, ks: Kodespace, setups: Record<string, FolderSetup | undefined>, opts: ProofOptions = {}): string {
  const folders = specFolders(spec);
  const agentNames = [...new Set([...spec.tasks.map((t) => t.agent), opts.diagnoser ?? 'diagnoser'])].sort();
  const agents: Record<string, AgentProfile | null> = {};
  for (const a of agentNames) agents[a] = ks.agents[a] ?? null;
  const setupPart: Record<string, unknown> = {};
  for (const f of folders.sort()) setupPart[f] = { path: ks.folders[f]?.path ?? null, setup: setups[f] ?? null };
  // The MCP servers those agents use: a changed server changes what the agents can do.
  const servers = [...new Set(agentNames.flatMap((a) => ks.agents[a]?.mcp ?? []))].sort();
  // Each part is added only when it is not the default, so approvals made before it existed keep their hashes.
  return sha256(
    stableStringify({
      spec,
      setups: setupPart,
      agents,
      ...(opts.skipProof ? { proof: false } : {}),
      ...(opts.testsFirst && !opts.skipProof ? { testsFirst: true } : {}),
      ...(servers.length ? { mcp: Object.fromEntries(servers.map((m) => [m, ks.mcp_servers?.[m] ?? null])) } : {}),
    }),
  );
}

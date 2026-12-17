import type { Criterion, Spec } from './types';

/**
 * A Kode-S spec written as an OpenSpec change (https://github.com/Fission-AI/OpenSpec, the
 * `spec-driven` schema): `proposal.md`, `design.md`, `tasks.md` and one delta spec per capability
 * under `specs/<capability>/spec.md`, all inside `openspec/changes/<change>/`. spec.json stays the
 * source Kode-S checks and runs; these files are generated from it.
 */

export interface OpenSpecChange {
  /** The change folder name. */
  change: string;
  /** File contents by path relative to `openspec/changes/<change>/`. */
  files: Record<string, string>;
}

export interface OpenSpecContext {
  /** The feature description the user typed. */
  description?: string;
  /** Whether a task is done (checked in tasks.md). */
  taskDone?: (taskId: string) => boolean;
  /** Whether a criterion's proof passed (checked in tasks.md). */
  proven?: (criterionId: string) => boolean;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'change';

const oneLine = (s: string) => s.replace(/\s*\n\s*/g, ' ').trim();
const titleCase = (kebab: string) => kebab.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

export function changeName(spec: Spec): string {
  return spec.change || slug(spec.title);
}

function capabilityOf(c: Criterion, spec: Spec): string {
  return c.capability || slug(spec.title);
}

function requirementName(c: Criterion): string {
  return oneLine(c.name || c.id);
}

export function renderOpenSpec(spec: Spec, ctx: OpenSpecContext = {}): OpenSpecChange {
  const change = changeName(spec);
  const files: Record<string, string> = {};
  const capabilities = [...new Set(spec.criteria.map((c) => capabilityOf(c, spec)))];
  const folders = [...new Set(spec.tasks.map((t) => t.folder))];

  // ---- proposal.md
  const what = spec.tasks.length ? spec.tasks.map((t) => `- ${oneLine(t.title)} (\`${t.folder}\`)`) : ['- No code changes.'];
  const code = folders.map((f) => {
    const paths = [...new Set(spec.tasks.filter((t) => t.folder === f).flatMap((t) => (t.files ?? []).filter((x) => x.new || x.lines || x.why).map((x) => `\`${x.path}\``)))];
    return `- \`${f}\`${paths.length ? `: ${paths.join(', ')}` : ''}`;
  });
  files['proposal.md'] = [
    `# Proposal: ${oneLine(spec.title)}`,
    '',
    '## Why',
    oneLine(spec.why || ctx.description || spec.summary || spec.title),
    '',
    '## What Changes',
    ...(spec.summary ? [oneLine(spec.summary), ''] : []),
    ...what,
    '',
    '## Impact',
    `- Affected specs: ${capabilities.map((c) => `\`${c}\``).join(', ') || 'none'}`,
    ...(code.length ? ['- Affected code:', ...code.map((l) => `  ${l}`)] : []),
    '',
  ].join('\n');

  // ---- tasks.md
  const check = (done: boolean | undefined) => (done ? '[x]' : '[ ]');
  const verification = spec.proofs.map((p, i) => {
    const c = spec.criteria.find((x) => x.id === p.criterion);
    return `- ${check(ctx.proven?.(p.criterion))} 2.${i + 1} Prove "${c ? requirementName(c) : p.criterion}": run \`${p.command}\` in \`${p.folder}\` (${p.kind === 'ui' ? 'UI automation' : 'integration'}) and check ${p.tests.map((t) => `\`${oneLine(t)}\``).join(', ')} pass`;
  });
  files['tasks.md'] = [
    '# Tasks',
    '',
    '## 1. Implementation',
    ...(spec.tasks.length ? spec.tasks.map((t, i) => `- ${check(ctx.taskDone?.(t.id))} 1.${i + 1} ${oneLine(t.title)} (\`${t.folder}\`, agent \`${t.agent}\`${t.phase === 'test' ? ', tests first' : ''})`) : ['- [x] 1.1 Nothing to change']),
    '',
    '## 2. Verification',
    ...(verification.length ? verification : ['- [ ] 2.1 No proofs']),
    '',
  ].join('\n');

  // ---- design.md
  const design = [`# Design: ${oneLine(spec.title)}`, '', ...(spec.cause ? ['## Cause', spec.cause.trim(), ''] : []), '## Approach', oneLine(spec.summary || spec.why || spec.title), '', '## Tasks'];
  spec.tasks.forEach((t, i) => {
    design.push('', `### 1.${i + 1} ${oneLine(t.title)}`, `Folder \`${t.folder}\`, agent \`${t.agent}\`${t.size ? `, ${t.size}` : ''}${t.phase === 'test' ? ', tests first: the required tests are written and must fail before the change' : ''}.`, '', t.instructions.trim());
    if (t.files?.length) {
      design.push('', 'Files:', ...t.files.map((f) => `- \`${f.path}\`${f.lines ? ` (lines ${f.lines})` : ''}${f.new ? ' (new)' : ''}${f.why ? `: ${oneLine(f.why)}` : ''}`));
    }
  });
  design.push('', '## Proof', '', '| Requirement | Folder | Command | Kind | Tests |', '| --- | --- | --- | --- | --- |');
  for (const p of spec.proofs) {
    const c = spec.criteria.find((x) => x.id === p.criterion);
    design.push(`| ${c ? requirementName(c) : p.criterion} | \`${p.folder}\` | \`${p.command}\` | ${p.kind === 'ui' ? 'UI automation' : 'integration'} | ${p.tests.map((t) => `\`${oneLine(t).replace(/\|/g, '\\|')}\``).join('<br>')} |`);
  }
  files['design.md'] = design.join('\n') + '\n';

  // ---- specs/<capability>/spec.md: delta specs
  for (const cap of capabilities) {
    const out = [`# Delta for ${titleCase(cap)}`, '', '## ADDED Requirements'];
    for (const c of spec.criteria.filter((x) => capabilityOf(x, spec) === cap)) {
      out.push('', `### Requirement: ${requirementName(c)}`, c.text.trim());
      for (const s of c.scenarios ?? []) {
        out.push('', `#### Scenario: ${oneLine(s.name)}`);
        const step = (kw: string, list: string[] = []) => list.forEach((x, i) => out.push(`- **${i === 0 ? kw : 'AND'}** ${oneLine(x)}`));
        step('GIVEN', s.given);
        step('WHEN', s.when);
        step('THEN', s.then);
      }
    }
    files[`specs/${cap}/spec.md`] = out.join('\n') + '\n';
  }
  return { change, files };
}

// ---------------------------------------------------------------- conformance

export interface OpenSpecIssue {
  level: 'ERROR' | 'WARNING';
  file: string;
  message: string;
}

const HEADER = /^#{1,6}\s/;
const SCENARIO_HEADER = /^####\s+/;
const SCENARIO_BODY_END = /^#{1,4}\s/;
const BOLD_TRIGGER = /(?:\*\*|__)(?:WHEN|GIVEN):?(?:\*\*|__)/i;
const BARE_TRIGGER = /\b(?:WHEN|GIVEN)\b/;
const BOLD_OUTCOME = /(?:\*\*|__)THEN:?(?:\*\*|__)/i;
const BARE_OUTCOME = /\bTHEN\b/;
const DELTA_SECTION = /^##\s+(ADDED|MODIFIED|REMOVED|RENAMED)\s+Requirements\s*$/;

function sections(md: string): Map<string, string> {
  const out = new Map<string, string>();
  let name: string | undefined;
  let body: string[] = [];
  for (const line of md.split('\n')) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m && !line.startsWith('###')) {
      if (name) out.set(name, body.join('\n').trim());
      name = m[1];
      body = [];
    } else if (name) body.push(line);
  }
  if (name) out.set(name, body.join('\n').trim());
  return out;
}

/**
 * Checks a change against the rules of OpenSpec's validator (`openspec validate --strict`): the
 * proposal's Why and What Changes, delta sections, requirement bodies with SHALL/MUST under 500
 * characters, scenarios with a body, WHEN/GIVEN and THEN steps, unique names, at most 10 deltas,
 * and numbered task checkboxes. Strict mode fails on warnings too.
 */
export function checkOpenSpec(change: OpenSpecChange): OpenSpecIssue[] {
  const issues: OpenSpecIssue[] = [];
  const add = (level: OpenSpecIssue['level'], file: string, message: string) => issues.push({ level, file, message });

  const proposal = change.files['proposal.md'];
  if (!proposal) add('ERROR', 'proposal.md', 'missing');
  else {
    const s = sections(proposal);
    const why = s.get('Why');
    if (why === undefined) add('ERROR', 'proposal.md', 'missing "## Why"');
    else if (why.length < 50) add('ERROR', 'proposal.md', `Why is ${why.length} characters (minimum 50)`);
    else if (why.length > 1000) add('ERROR', 'proposal.md', `Why is ${why.length} characters (maximum 1000)`);
    if (!s.has('What Changes')) add('ERROR', 'proposal.md', 'missing "## What Changes"');
  }

  let deltas = 0;
  const specFiles = Object.keys(change.files).filter((f) => f.startsWith('specs/'));
  for (const f of specFiles) if (!/^specs\/.+\/spec\.md$/.test(f)) add('ERROR', f, 'delta specs must be specs/<capability>/spec.md');
  if (!specFiles.some((f) => /^specs\/.+\/spec\.md$/.test(f))) add('ERROR', 'specs/', 'a change needs at least one delta spec');
  for (const file of specFiles) {
    const lines = change.files[file].split('\n');
    let section: string | undefined;
    const names = new Set<string>();
    let sectionEntries = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const ds = DELTA_SECTION.exec(line);
      if (ds) {
        if (section && sectionEntries === 0) add('ERROR', file, `"## ${section} Requirements" has no requirements`);
        section = ds[1];
        sectionEntries = 0;
        continue;
      }
      if (/^##\s/.test(line) && !/^###/.test(line)) {
        section = undefined;
        continue;
      }
      const req = /^###\s+Requirement:\s*(.*)$/.exec(line);
      if (!req) continue;
      const name = req[1].trim();
      if (!section) add('WARNING', file, `requirement "${name}" is outside a delta section`);
      if (!name) add('ERROR', file, 'a requirement has no name');
      const key = name.toLowerCase().replace(/\s+/g, ' ');
      if (names.has(key)) add('ERROR', file, `duplicate requirement "${name}"`);
      names.add(key);
      sectionEntries++;
      deltas++;
      // The block runs to the next ### or ## header.
      let end = i + 1;
      while (end < lines.length && !/^#{1,3}\s/.test(lines[end])) end++;
      const block = lines.slice(i + 1, end);
      const body: string[] = [];
      for (const l of block) {
        if (HEADER.test(l)) break;
        if (l.trim()) body.push(l.trim());
      }
      const text = body.join('\n');
      if (!text) add('ERROR', file, `requirement "${name}" has no body`);
      else if (!/\b(SHALL|MUST)\b/.test(text)) add('WARNING', file, `requirement "${name}" has no SHALL or MUST`);
      if (text.length > 500) add('WARNING', file, `requirement "${name}" is over 500 characters`);
      if (section === 'ADDED' || section === 'MODIFIED') {
        let scenarios = 0;
        for (let j = 0; j < block.length; j++) {
          if (!SCENARIO_HEADER.test(block[j])) continue;
          const sb: string[] = [];
          for (let k = j + 1; k < block.length && !SCENARIO_BODY_END.test(block[k]); k++) sb.push(block[k]);
          if (!sb.join('').trim()) continue;
          scenarios++;
          const trigger = sb.some((l) => BOLD_TRIGGER.test(l) || BARE_TRIGGER.test(l));
          const outcome = sb.some((l) => BOLD_OUTCOME.test(l) || BARE_OUTCOME.test(l));
          if (!trigger || !outcome) add('WARNING', file, `a scenario of "${name}" needs a WHEN or GIVEN step and a THEN step`);
        }
        if (scenarios < 1) add('ERROR', file, `requirement "${name}" must include at least one scenario`);
      }
      i = end - 1;
    }
    if (section && sectionEntries === 0) add('ERROR', file, `"## ${section} Requirements" has no requirements`);
  }
  if (deltas > 10) add('WARNING', 'specs/', `${deltas} deltas (more than 10: split the change)`);

  const tasks = change.files['tasks.md'];
  if (tasks) {
    for (const l of tasks.split('\n')) {
      if (/^\s*-\s/.test(l) && !/^\s*- \[[ x]\] \d+(?:\.\d+)+ \S/.test(l)) add('WARNING', 'tasks.md', `task line without a checkbox and number: ${l.trim()}`);
    }
  }
  return issues;
}

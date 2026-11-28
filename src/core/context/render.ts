import * as path from 'node:path';
import type { FolderInventory } from './inventory';
import type { ProjectMap } from './projectMap';

/** About four characters per token for code and paths. */
export const CHARS_PER_TOKEN = 4;
export const PLANNING_BUDGET_CHARS = 2000 * CHARS_PER_TOKEN;
export const TASK_BUDGET_CHARS = 1200 * CHARS_PER_TOKEN;

interface Section {
  title: string;
  lines: string[];
  /** What to tell the agent when the section is cut. */
  more: string;
}

/**
 * Renders a folder's map and test inventory within a character budget. Sections are added in
 * priority order (endpoints, pages, tests, manifests, signatures, files); a section that doesn't
 * fit is cut with a note saying how to find the rest.
 */
export function renderFolderContext(alias: string, map: ProjectMap | undefined, inv: FolderInventory | undefined, budgetChars: number, focusFiles: string[] = []): string {
  if (!map && !inv) return '';
  const sections: Section[] = [];
  if (map) {
    if (map.endpoints.length) {
      sections.push({
        title: 'HTTP endpoints',
        lines: map.endpoints.map((e) => `${e.method} ${e.path} → ${e.handler}${e.auth === 'required' ? ' [auth]' : ''} (${e.file}:${e.line})`),
        more: 'Grep for the route declarations to find the rest',
      });
    }
    if (map.pages.length) {
      sections.push({ title: 'UI routes', lines: map.pages.map((p) => `${p.path} → ${p.component} (${p.file}:${p.line})`), more: 'Grep for the router or look in the pages folder for the rest' });
    }
  }
  if (inv) {
    const lines: string[] = [];
    for (const c of Object.values(inv.commands)) {
      lines.push(`"${c.command}" reports ${c.ids.length} test${c.ids.length === 1 ? '' : 's'} (from ${c.source === 'report' ? 'its last report' : 'a collected run'}, ${c.at.slice(0, 16).replace('T', ' ')}; ${c.passed} passed, ${c.failed} failed):`);
      for (const id of c.ids) lines.push(`  ${id}`);
    }
    const covered = new Set(Object.values(inv.commands).flatMap((c) => c.names));
    const fromSource = inv.fromSource.filter((t) => !covered.has(t.id));
    if (fromSource.length) {
      lines.push(`Read from test source (approximate; confirm before relying on an ID):`);
      for (const t of fromSource) lines.push(`  ${t.id} (${t.file}:${t.line})`);
    }
    if (lines.length) sections.push({ title: 'Tests that exist today', lines, more: 'read the test files to see the rest' });
  }
  if (map) {
    const m: string[] = [];
    for (const x of map.manifests) {
      if (x.kind === 'npm' || x.scripts) {
        m.push(`${x.file}${x.name ? ` (${x.name})` : ''}: scripts ${Object.entries(x.scripts ?? {}).map(([k, v]) => `${k}="${v}"`).join(', ') || 'none'}`);
        if (x.dependencies?.length) m.push(`  packages: ${x.dependencies.join(', ')}`);
      } else if (x.kind === 'dotnet-solution') m.push(`${x.file}: ${x.projects?.join(', ') ?? ''}`);
      else {
        const label = [x.name, x.framework].filter(Boolean).join(', ');
        const parts = x.kind === 'dotnet-project' || x.dependencies?.length ? [x.dependencies?.join(', ') || 'no packages'] : [];
        if (x.projects?.length) parts.push(`${x.kind === 'dotnet-project' ? 'references' : 'modules'} ${x.projects.join(', ')}`);
        m.push(`${x.file}${label ? ` (${label})` : ''}: ${parts.join('; ') || x.kind}`);
      }
    }
    if (m.length) sections.push({ title: 'Projects and packages', lines: m, more: 'read the manifests for the rest' });

    // Signatures of the focus files first (a task's files), then the rest.
    const focus = new Set(focusFiles.map((f) => f.replace(/\\/g, '/')));
    const groups = [...map.symbols].sort((a, b) => Number(focus.has(b.file)) - Number(focus.has(a.file)));
    const sym: string[] = [];
    for (const g of groups) {
      sym.push(`${g.file}:`);
      for (const i of g.items) sym.push(`  ${i}`);
    }
    if (sym.length) sections.push({ title: 'Public types and exports (signatures only)', lines: sym, more: 'Grep or read the files for the rest' });
    sections.push({ title: `Files (${map.fileCount}${map.hiddenCount ? `; ${map.hiddenCount} generated, secret or denied files not listed` : ''})`, lines: fileTree(map.files), more: 'use Glob for the rest' });
  }

  const header = `#### Project map of ${alias} (built locally from the code: an index of what exists; read the files to confirm details)`;
  let out = header;
  // Room is kept for one closing line naming the sections that did not fit.
  let left = budgetChars - header.length - 160;
  const omitted: string[] = [];
  for (const s of sections) {
    const title = `\n${s.title}:`;
    if (left < title.length + 80) {
      omitted.push(`${s.title.replace(/ \(.*$/, '')} (${s.more})`);
      continue;
    }
    out += title;
    left -= title.length;
    let shown = 0;
    for (const line of s.lines) {
      const l = line.startsWith('  ') ? `\n${line}` : `\n- ${line}`;
      if (l.length > left - 60) break;
      out += l;
      left -= l.length;
      shown++;
    }
    if (shown < s.lines.length) {
      const note = `\n- … ${s.lines.length - shown} more (${s.more})`;
      out += note;
      left -= note.length;
    }
  }
  if (omitted.length) out += `\nLeft out for size: ${omitted.join('; ')}`.slice(0, 160 + Math.max(0, left));
  return out;
}

/** Files grouped by directory: "src/api/: registrationApi.js, usersApi.js". */
export function fileTree(files: string[], perDir = 25): string[] {
  const dirs = new Map<string, string[]>();
  for (const f of files) {
    const d = path.posix.dirname(f);
    const key = d === '.' ? '' : `${d}/`;
    const list = dirs.get(key) ?? [];
    list.push(path.posix.basename(f));
    dirs.set(key, list);
  }
  return [...dirs.entries()].map(([d, names]) => `${d || './'}: ${names.slice(0, perDir).join(', ')}${names.length > perDir ? `, … ${names.length - perDir} more` : ''}`);
}

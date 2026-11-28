import { parseReport } from '../reports';
import type { ReportFormat } from '../types';
import type { StaticTest } from './staticTests';

/**
 * The tests a folder's proof commands report today. Exact when taken from a real report
 * (a proof Kode-S ran, or "Collect test inventory"); approximate when read from source.
 */
export interface CommandInventory {
  command: string;
  source: 'report' | 'collected';
  at: string;
  /** The primary ID of each test, as a proof should name it. */
  ids: string[];
  /** Every name a test can be matched by (for checking a spec's test IDs). */
  names: string[];
  passed: number;
  failed: number;
}

export interface FolderInventory {
  commands: Record<string, CommandInventory>;
  /** Read from test source; used for commands without a report yet. */
  fromSource: StaticTest[];
}

export function inventoryFromReport(command: string, reportText: string, format: ReportFormat | undefined, at: string, source: CommandInventory['source']): CommandInventory {
  const parsed = parseReport(reportText, format ?? 'auto');
  const ids: string[] = [];
  const names = new Set<string>();
  let passed = 0;
  let failed = 0;
  for (const t of parsed.tests) {
    if (t.ids[0]) ids.push(t.ids[0]);
    for (const n of t.ids) names.add(n);
    if (t.status === 'passed') passed++;
    else if (t.status === 'failed') failed++;
  }
  return { command, source, at, ids: [...new Set(ids)], names: [...names], passed, failed };
}

/** Whether a test ID is known to exist in the folder today, by any source. */
export function knownTest(inv: FolderInventory, command: string, id: string): boolean {
  const c = inv.commands[command];
  if (c?.names.includes(id)) return true;
  return inv.fromSource.some((t) => t.id === id);
}

/** Whether the inventory can tell existing tests from missing ones for this command. */
export function inventoryKnows(inv: FolderInventory, command: string): boolean {
  return !!inv.commands[command] || inv.fromSource.length > 0;
}

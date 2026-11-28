import * as fs from 'node:fs';
import * as path from 'node:path';
import Mocha from 'mocha';

export function run(): Promise<void> {
  // Files run in name order: they share one extension host and build on each other's state,
  // so the run stops at the first failure instead of letting later tests time out one by one.
  const mocha = new Mocha({ ui: 'bdd', color: true, timeout: 60000, bail: true });
  for (const f of fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js')).sort()) mocha.addFile(path.join(__dirname, f));
  return new Promise((resolve, reject) => {
    mocha.run((failures) => (failures ? reject(new Error(`${failures} integration test(s) failed.`)) : resolve()));
  });
}

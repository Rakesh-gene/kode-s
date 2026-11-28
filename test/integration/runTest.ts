import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';

/**
 * Starts a real VS Code (Extension Development Host) with Kode-S loaded, on a disposable
 * workspace, and runs the Mocha suites inside it.
 */
async function main(): Promise<void> {
  // When launched from inside VS Code's terminal, Electron would otherwise start as plain Node.
  delete process.env.ELECTRON_RUN_AS_NODE;
  const root = path.resolve(__dirname, '../..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodes-it-'));
  const workspace = path.join(tmp, 'calc');
  fs.mkdirSync(workspace, { recursive: true });
  // A tiny npm project whose "test" script writes a minimal report from impl.json.
  fs.writeFileSync(
    path.join(workspace, 'package.json'),
    JSON.stringify({ name: 'calc', version: '1.0.0', scripts: { build: 'node -e "process.exit(0)"', test: 'node run-tests.js' } }, null, 2),
  );
  fs.writeFileSync(
    path.join(workspace, 'run-tests.js'),
    `const fs=require('fs');let impl={};try{impl=JSON.parse(fs.readFileSync('impl.json','utf8'))}catch{}
const tests=[{id:'multiply multiplies two numbers',status:impl.multiply==='correct'?'passed':'failed'}];
fs.mkdirSync('reports',{recursive:true});fs.writeFileSync('reports/tests.json',JSON.stringify({tests}));
process.exit(tests.every(t=>t.status==='passed')?0:1);`,
  );
  fs.mkdirSync(path.join(workspace, '.claude', 'skills', 'math-style'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.claude', 'skills', 'math-style', 'SKILL.md'), '---\nname: math-style\ndescription: Style rules\n---\n');
  fs.writeFileSync(path.join(workspace, 'CLAUDE.md'), '# Calc rules\n');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');

  try {
    await runTests({
      version: process.env.KODES_VSCODE_VERSION ?? 'stable',
      extensionDevelopmentPath: root,
      extensionTestsPath: path.resolve(__dirname, 'suite', 'index'),
      launchArgs: [workspace, '--disable-extensions', '--disable-workspace-trust', '--user-data-dir', path.join(tmp, 'user-data'), '--skip-welcome', '--skip-release-notes'],
      extensionTestsEnv: { KODES_TEST_TMP: tmp, KODES_TEST_WORKSPACE: workspace, KODES_TEST_OUTSIDE: outside },
    });
  } catch (err) {
    console.error('Integration tests failed:', err);
    process.exit(1);
  }
}

void main();

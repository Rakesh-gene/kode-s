import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getApi } from './support';
import { TEST_KEY } from './02-credentials.test';

function scan(dir: string, needle: string, hits: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'CachedData' || e.name === 'Cache' || e.name === 'GPUCache' || e.name === 'Code Cache') continue;
      scan(p, needle, hits);
    } else if (e.isFile()) {
      try {
        const st = fs.statSync(p);
        if (st.size > 20_000_000) continue;
        if (fs.readFileSync(p).includes(needle)) hits.push(p);
      } catch {
        /* locked files */
      }
    }
  }
}

describe('Security: the API key appears in no file, log or webview message', () => {
  it('is not in extension storage, the workspace, settings, the log or webview traffic', async () => {
    const api = await getApi();
    const hits: string[] = [];
    scan(path.dirname(api.storageDir), TEST_KEY, hits);
    scan(process.env.KODES_TEST_WORKSPACE!, TEST_KEY, hits);
    scan(path.join(process.env.KODES_TEST_TMP!, 'user-data', 'User'), TEST_KEY, hits);
    // VS Code's own encrypted secret store is the only allowed place; it never holds the plain key.
    assert.deepStrictEqual(hits, []);
    assert.ok(!api.log.lines.join('').includes(TEST_KEY), 'key in log');
    assert.ok(!api.webviewTraffic.join('').includes(TEST_KEY), 'key in webview messages');
  });
});

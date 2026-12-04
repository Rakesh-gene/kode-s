import * as assert from 'node:assert';
import { getApi } from './support';

/**
 * Uses the real bundled Claude runtime from inside the extension host, with the fake test key.
 * Nothing here can be billed: listing models makes no API call, and the check call is rejected.
 */
describe('M4: the bundled Claude runtime (live, no billable calls)', function () {
  this.timeout(120000);

  it('loads the SDK from the bundled extension and lists models as canonical IDs', async () => {
    const api = await getApi();
    const models = await (api as unknown as { claudeAdapter: { listModels(): Promise<{ id: string }[]> } }).claudeAdapter.listModels();
    const ids = models.map((m) => m.id);
    assert.ok(ids.includes('claude-opus-5-5'), ids.join(', '));
    assert.ok(ids.every((id) => id.startsWith('claude-')), ids.join(', '));
  });

  it('Check Setup reports an invalid key distinctly', async function () {
    const api = await getApi();
    const r = await (api as unknown as { claudeAdapter: { checkSetup(m: string): Promise<{ kind: string; message: string }> } }).claudeAdapter.checkSetup('claude-haiku-5-5');
    if (r.kind === 'network' || (r.kind === 'other' && /ENOTFOUND|ECONNREFUSED|network|fetch failed/i.test(r.message))) this.skip(); // offline machine
    assert.strictEqual(r.kind, 'invalid-key', r.message);
    assert.ok(!r.message.includes('INTEGRATIONTESTKEY'));
  });
});

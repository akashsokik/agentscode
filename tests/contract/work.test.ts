// Ported from tests/work.test.ts (ACH-256): the Work cleanup route refuses a cross-origin write,
// against any PODCODE_CONTRACT_TARGET.
import assert from 'node:assert/strict';
import test from 'node:test';
import { start } from './target.ts';

test('the cleanup route refuses a cross-origin write', async () => {
  const t = await start();
  try {
    const res = await t.http('POST', '/api/work/cleanup', { projectId: 'x', folders: [], branches: ['main'] }, { Origin: 'https://evil.example' });
    assert.equal(res.status, 403);
    assert.deepEqual((await t.http('GET', '/api/work')).json.projects, []);
  } finally {
    await t.stop();
  }
});

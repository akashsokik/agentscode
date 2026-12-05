// Ported from tests/routines.test.ts (ACH-256): the SuperAgent's routines over HTTP, against any
// PODCODE_CONTRACT_TARGET.
import assert from 'node:assert/strict';
import test from 'node:test';
import { start } from './target.ts';

test('the app manages routines over HTTP', async () => {
  const t = await start();
  try {
    const base = '/api/super/routines';
    const added = (await t.http('POST', base, { name: 'Morning', instruction: 'Brief me.', projectId: null, schedule: { kind: 'daily', at: '08:30' } })).json;
    const id = added.routines[0].id;
    assert.equal(added.routines[0].by, 'user');
    assert.equal((await t.http('POST', base, { name: 'Bad', instruction: 'x', schedule: { kind: 'daily', at: 'noon' } })).status, 400);
    const paused = (await t.http('PATCH', `${base}/${id}`, { enabled: false })).json;
    assert.equal(paused.routines[0].enabled, false);
    assert.deepEqual((await t.http('DELETE', `${base}/${id}`)).json.routines, []);
    assert.equal((await t.http('DELETE', `${base}/${id}`)).status, 404);
  } finally {
    await t.stop();
  }
});

// ACH-555: scheduler/store vectors run in r14_ach555_refs_routines.rs; integration uses native HTTP.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startRust, type Target } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
import { waitFor } from './helpers.ts';
await ensureRustTestBinaries();

async function team() {
  const t = await startRust();
  try {
    await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00', superWake: false, superMorning: false });
    const sup = await t.api.createSuper();
    await t.api.send(sup.id, 'Run the team.');
    const turn = await t.engines.nextTurn({ text: 'Run the team.' });
    const call = async (tool: string, args: Record<string, unknown>) => {
      const r = await t.api.comms(turn.token!, tool, args);
      assert.equal(r.status, 200, r.text);
      return r.json?.podcodeMidTurnMail ? r.json.result : r.json;
    };
    return { t, sup, turn, call };
  } catch (error) { await t.stop(); throw error; }
}
async function tick(t: Target) { assert.equal((await t.http('POST', '/__contract/tick')).status, 200); await t.idle(); }
function waiting(t: Target): unknown[] {
  return JSON.parse(fs.readFileSync(path.join(t.home, 'state.json'), 'utf8')).superPending ?? [];
}
function age(t: Target, id: string, hours: number) {
  const file = path.join(t.home, "super.json");
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  data.routines = data.routines.map((r: {id: string}) => r.id === id ? {...r, createdAt: Date.now() - hours * 3_600_000} : r);
  fs.writeFileSync(file, JSON.stringify(data));
}
async function done(t: Target, id: string) {
  await waitFor(async () => (await t.api.state()).agents.find((a: {id: string}) => a.id === id)?.status === 'done', 'completed native routine turn');
}

test('a due routine becomes an update for the SuperAgent, through every wake check, once per slot', async () => {
  const { t, sup, turn } = await team();
  try {
    await turn.complete(); await done(t, sup.id);
    const view = await t.api.call('POST', '/api/super/routines', { name: 'CI check', instruction: 'Check CI on main and tell me if it is red.', projectId: null, schedule: { kind: 'every', hours: 1 } });
    age(t, view.routines[0].id, 2);
    const before = t.engines.turns.length;
    await tick(t);
    await waitFor(() => waiting(t).length === 1, 'one pending routine');
    assert.equal(waiting(t).length, 1);
    assert.equal(t.engines.turns.length, before, 'wake disabled: nothing delivered');
    await t.api.settings({ superWake: true });
    await tick(t);
    const update = await t.engines.nextTurn({ text: 'Routine "CI check"' });
    assert.equal(t.engines.turns.length, before + 1, 'the waiting routine was delivered');
    assert.match(update.prompt, /Routine "CI check", as the user set it up: Check CI on main and tell me if it is red\./);
    assert.equal((await t.api.state()).agents.find((a: {id: string}) => a.id === sup.id).currentTask.source, 'system');
    await update.complete(); await done(t, sup.id);
    await tick(t);
    await waitFor(() => waiting(t).length === 0, 'routine consumed once');
    assert.equal(waiting(t).length, 0);
    assert.ok((await t.api.superView()).routines[0].lastRunAt);
  } finally { await t.stop(); }
});

test('the SuperAgent can list routines and only propose one; a proposal never runs until you confirm it, and undo withdraws it', async () => {
  const { t, call } = await team();
  try {
    const { proposed } = await call('propose_routine', { name: 'Stale branches', schedule: { kind: 'every', hours: 1 }, instruction: 'List merged branches.', why: 'They pile up.' });
    assert.equal(proposed.proposed, true);
    assert.equal(proposed.enabled, false);
    assert.match((await t.api.superView()).log[0].summary, /Proposed the routine "Stale branches" \(every 1 hour\)/);
    age(t, proposed.id, 5); await tick(t);
    assert.equal(waiting(t).length, 0, 'a proposal never runs');
    assert.equal((await call('list_routines', {})).routines.length, 1);
    await t.api.undoSuper((await t.api.superView()).log[0].id);
    assert.equal((await t.api.superView()).routines.length, 0);
    const again = await call('propose_routine', { name: 'Stale branches', schedule: { kind: 'daily', at: '08:00' }, instruction: 'List merged branches.', why: 'x' });
    await t.api.call('PATCH', `/api/super/routines/${again.proposed.id}`, { confirm: true });
    assert.equal((await t.http('POST', `/api/super/log/${(await t.api.superView()).log[0].id}/undo`)).status, 409);
    assert.equal((await t.api.superView()).routines[0].enabled, true);
  } finally { await t.stop(); }
});

test('the app manages routines over HTTP', async () => {
  const t = await startRust();
  try {
    const base = '/api/super/routines';
    const added = await t.api.call('POST', base, { name: 'Morning', instruction: 'Brief me.', projectId: null, schedule: { kind: 'daily', at: '08:30' } });
    const id = added.routines[0].id;
    assert.equal(added.routines[0].by, 'user');
    assert.equal((await t.http('POST', base, { name: 'Bad', instruction: 'x', schedule: { kind: 'daily', at: 'noon' } })).status, 400);
    const paused = await t.api.call('PATCH', `${base}/${id}`, { enabled: false });
    assert.equal(paused.routines[0].enabled, false);
    assert.deepEqual((await t.api.call('DELETE', `${base}/${id}`)).routines, []);
    assert.equal((await t.http('DELETE', `${base}/${id}`)).status, 404);
  } finally { await t.stop(); }
});

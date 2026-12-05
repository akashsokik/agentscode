// ACH-289, R0d-5: settings over HTTP, WebSocket and disk (ALL-D19, ACH-245, ACH-246).
// Fresh homes only: schema-era fixtures belong to R0c (ACH-N197).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Settings } from '../../shared/types.ts';
import { start, targetKind, type Target } from './target.ts';

const ownedHome = { skip: targetKind() === 'url' ? 'needs a fresh home and restart owned by the harness' : false };

async function savedSettings(t: Target, expected: Settings): Promise<string> {
  assert.deepEqual((await t.api.state()).settings, expected, 'GET /api/state agrees with PATCH');
  await t.idle();
  const raw = fs.readFileSync(path.join(t.home, 'state.json'), 'utf8');
  const state = JSON.parse(raw);
  assert.deepEqual(state.settings, expected, 'the settled write contains every setting');
  // PLAN.md 2.3: state.json is compact JSON without a trailing newline.
  assert.equal(raw, JSON.stringify(state), 'state.json stays compact');
  assert.equal(raw.endsWith('\n'), false, 'state.json has no trailing newline');
  return raw;
}

async function patchSettings(t: Target, patch: Record<string, unknown>, expected: Settings): Promise<void> {
  const response = await t.http('PATCH', '/api/settings', patch);
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(response.json, expected, 'PATCH returns the complete merged settings');
  await savedSettings(t, expected);
}

async function restartSettings(t: Target, expected: Settings): Promise<void> {
  const home = t.home;
  await t.restart();
  assert.equal(t.home, home, 'restart reuses the same data folder');
  await savedSettings(t, expected);
  const events = await t.ws();
  try {
    const first = await events.next(undefined, 'the restarted snapshot');
    assert.equal(first.type, 'snapshot');
    assert.deepEqual(first.data.settings, expected, 'a new client sees the persisted settings');
  } finally {
    await events.close();
  }
}

test('settings: quiet hours, Off and re-enabling round trip through the data dir', ownedHome, async () => {
  const t = await start();
  try {
    let expected: Settings = (await t.api.state()).settings;
    for (const [patch, times] of [
      [{ superQuietFrom: ' 23:30 ', superQuietTo: ' 06:15 ' }, { superQuietFrom: '23:30', superQuietTo: '06:15' }],
      // ACH-246's Off switch sends equal times, rather than a separate boolean.
      [{ superQuietFrom: '00:00', superQuietTo: '00:00' }, { superQuietFrom: '00:00', superQuietTo: '00:00' }],
      [{ superQuietFrom: '22:00', superQuietTo: '08:00' }, { superQuietFrom: '22:00', superQuietTo: '08:00' }],
    ]) {
      expected = { ...expected, ...times };
      await patchSettings(t, patch, expected);
      await restartSettings(t, expected);
    }
  } finally {
    await t.stop();
  }
});

test('settings: autonomy patches merge switches and broadcast complete settings in order', ownedHome, async () => {
  const t = await start();
  try {
    let expected: Settings = (await t.api.state()).settings;
    const events = await t.ws();
    const seen: { type: string; settings: Settings }[] = [];
    try {
      const first = await events.next(undefined, 'the initial snapshot');
      assert.equal(first.type, 'snapshot');
      assert.deepEqual(first.data.settings, expected);
      const patches: (Omit<Partial<Settings>, 'superAskFirst'> & { superAskFirst: Partial<Settings['superAskFirst']> })[] = [
        { superAutonomy: 'ask', superPaused: true, superAskFirst: { deleteData: false, outsideAccounts: false, removeUserAgents: false, forcePush: false } },
        { superAutonomy: 'standard', superAskFirst: { forcePush: true } },
        { superAutonomy: 'full', superPaused: false, superAskFirst: { deleteData: true } },
        { superAutonomy: 'standard', superPaused: true, superAskFirst: { outsideAccounts: true } },
        // An empty nested patch preserves every switch, and still emits a settings event.
        { superAskFirst: {} },
      ];
      for (const patch of patches) {
        expected = { ...expected, ...patch, superAskFirst: { ...expected.superAskFirst, ...patch.superAskFirst } };
        const from = events.messages.length;
        await patchSettings(t, patch, expected);
        const event = await events.next(m => events.messages.indexOf(m) >= from && m.type === 'settings', 'the next settings event');
        assert.deepEqual(event, { type: 'settings', settings: expected });
        seen.push(event);
      }
      assert.deepEqual(events.messages.filter(m => m.type === 'settings'), seen, 'one ordered settings event per accepted patch');
    } finally {
      await events.close();
    }
    await restartSettings(t, expected);
  } finally {
    await t.stop();
  }
});

test('settings: wake and spending caps can be enabled, turned off and restored across restarts', ownedHome, async () => {
  const t = await start();
  try {
    let expected: Settings = (await t.api.state()).settings;
    for (const patch of [
      { superWake: true, superNotify: false, superMaxWakesPerHour: 60, superDailyBudgetUsd: 1000, superMaxCreatesPerDay: 200 },
      // ALL-D19: wake and spending caps use zero for unlimited, independently of the wake-up switch.
      { superWake: true, superNotify: true, superMaxWakesPerHour: 0, superDailyBudgetUsd: 0, superMaxCreatesPerDay: 0 },
      { superWake: false },
      { superWake: true, superNotify: false, superMaxWakesPerHour: 6, superDailyBudgetUsd: 12.5, superMaxCreatesPerDay: 3 },
    ]) {
      expected = { ...expected, ...patch };
      await patchSettings(t, patch, expected);
      await restartSettings(t, expected);
    }
  } finally {
    await t.stop();
  }
});

test('settings: invalid patches return 400 without changing state, disk or the event stream', ownedHome, async () => {
  const t = await start();
  try {
    const initial: Settings = (await t.api.state()).settings;
    const patch = { superQuietFrom: '23:30', superQuietTo: '06:15', superMaxWakesPerHour: 12, superDailyBudgetUsd: 25.5, superAutonomy: 'standard' as const };
    const expected = { ...initial, ...patch };
    await patchSettings(t, patch, expected);
    const before = await savedSettings(t, expected);
    const events = await t.ws();
    try {
      await events.next(m => m.type === 'snapshot', 'the initial snapshot');
      const invalid: Record<string, unknown>[] = [
        ...['25:00', '12:60', '07:0', '', null, 2200].map(superQuietFrom => ({ superQuietFrom })),
        ...['24:00', '08:60', false].map(superQuietTo => ({ superQuietTo })),
        ...[-1, 61, 1.5, '6', null].map(superMaxWakesPerHour => ({ superMaxWakesPerHour })),
        ...[-1, 1001, '5', null].map(superDailyBudgetUsd => ({ superDailyBudgetUsd })),
        ...[-1, 201, 1.5].map(superMaxCreatesPerDay => ({ superMaxCreatesPerDay })),
        { superWake: 'yes' }, { superNotify: 1 }, { superPaused: 'true' },
        { superAutonomy: 'unrestricted' }, { superAutonomy: null },
        { superAskFirst: null }, { superAskFirst: 'all' },
        { superAskFirst: { deleteData: 'false' } }, { superAskFirst: { unknown: true } },
        { superAskFirst: { forcePush: false, outsideAccounts: 1 } },
      ];
      for (const bad of invalid) {
        const label = JSON.stringify(bad);
        // Include a valid change too: validation must reject the entire patch.
        const response = await t.http('PATCH', '/api/settings', { superNotify: !expected.superNotify, ...bad });
        assert.equal(response.status, 400, label);
        assert.deepEqual(Object.keys(response.json), ['error'], label);
        assert.equal(typeof response.json.error, 'string', label);
        assert.ok(response.json.error.length > 0, label);
        assert.equal(await savedSettings(t, expected), before, `rejected patch leaves bytes unchanged: ${label}`);
      }
      // A successful event is an ordering barrier on the same socket; no sleeps for missing events.
      await patchSettings(t, { superNotify: !expected.superNotify }, { ...expected, superNotify: !expected.superNotify });
      const event = await events.next(m => m.type === 'settings', 'the accepted settings event');
      assert.deepEqual(event, { type: 'settings', settings: { ...expected, superNotify: !expected.superNotify } });
      assert.deepEqual(events.messages.filter(m => m.type === 'settings'), [event], 'rejected patches emit no settings event');
    } finally {
      await events.close();
    }
  } finally {
    await t.stop();
  }
});

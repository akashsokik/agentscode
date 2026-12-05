import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../server/store.ts';
import { SuperStore, SuperWatcher, type WatcherHost } from '../server/superAgent.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { SETTINGS_INDEX } from '../web/settingsIndex.ts';
import { tempDir } from './helpers.ts';

// ACH-153 (ALL-D19): the hourly wake cap can be turned off. 0 wake-ups an hour means no cap, as 0
// already does for the daily budget; superWake off is how to have no wake-ups at all.

function watcherWith(cap: number, wakes: number) {
  const now = new Date(2026, 11, 2, 12, 0).getTime();
  const settings = { ...DEFAULT_SETTINGS, superMaxWakesPerHour: cap, superQuietFrom: '00:00', superQuietTo: '00:00', superDailyBudgetUsd: 0 };
  const store = new SuperStore(tempDir('wakecap'));
  for (let i = 0; i < wakes; i++) store.noteWake(now - (i + 1) * 60_000);
  const host: WatcherHost = { superId: () => 'sup', idle: () => true, settings: () => settings, store, deliver: () => {}, now: () => now };
  return new SuperWatcher(host);
}

test('0 wake-ups an hour means no cap: a hundred wakes in the hour hold nothing back', () => {
  assert.notEqual(watcherWith(0, 100).blocked(), 'the hourly wake budget is used');
  assert.equal(watcherWith(0, 100).blocked(), null);
});

test('n wake-ups an hour is a cap of n', () => {
  assert.equal(watcherWith(3, 2).blocked(), null, 'under the cap');
  assert.equal(watcherWith(3, 3).blocked(), 'the hourly wake budget is used', 'at the cap');
  assert.equal(watcherWith(1, 1).blocked(), 'the hourly wake budget is used');
  assert.equal(watcherWith(60, 59).blocked(), null);
});

/** A state.json as an older or newer build wrote it, read back by a fresh Store. */
function load(settings: Record<string, unknown>) {
  const dir = tempDir('wakecap-store');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ agents: [], projects: [], settings }));
  const store = new Store(dir);
  store.load();
  return store.settings;
}

test('stored values keep working: an older 0 (no wake-ups) becomes wake-ups off; any other value is kept', () => {
  // Written before ACH-153: 0 meant none at all, so it stays none, through the switch.
  const old0 = load({ superWake: true, superMaxWakesPerHour: 0 });
  assert.equal(old0.superWake, false);
  assert.equal(old0.superMaxWakesPerHour, 0);
  assert.equal(old0.wakeCapZeroIsUnlimited, true, 'marked, so it is never turned off again');
  // Other older values mean the same as before.
  const old6 = load({ superWake: true, superMaxWakesPerHour: 6 });
  assert.deepEqual([old6.superWake, old6.superMaxWakesPerHour], [true, 6]);
  const old40 = load({ superWake: false, superMaxWakesPerHour: 40 });
  assert.deepEqual([old40.superWake, old40.superMaxWakesPerHour], [false, 40]);
  // Written by this build: 0 is no cap, and wake-ups stay on.
  const new0 = load({ superWake: true, superMaxWakesPerHour: 0, wakeCapZeroIsUnlimited: true });
  assert.deepEqual([new0.superWake, new0.superMaxWakesPerHour], [true, 0]);
  // No file at all: the defaults, marked.
  const empty = new Store(tempDir('wakecap-empty'));
  empty.load();
  assert.equal(empty.settings.wakeCapZeroIsUnlimited, true);
});

test('Settings says how to have no cap: the row\'s Off switch, which saves 0 (ACH-246)', () => {
  const row = SETTINGS_INDEX.find(r => r.id === 'wakes-per-hour');
  assert.match(row?.description ?? '', /Off means no cap/);
});

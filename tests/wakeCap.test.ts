import assert from 'node:assert/strict';
import test from 'node:test';
import { SETTINGS_INDEX } from '../web/settingsIndex.ts';

// ACH-532: the three backend cases and every boundary literal now run in
// rust/podcode-core/tests/r14_e5_parity.rs. Source: d4296028:tests/wakeCap.test.ts.

test('Settings says how to have no cap: the row\'s Off switch, which saves 0 (ACH-246)', () => {
  const row = SETTINGS_INDEX.find(r => r.id === 'wakes-per-hour');
  assert.match(row?.description ?? '', /Off means no cap/);
});

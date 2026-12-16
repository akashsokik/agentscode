// ACH-245. Native check-back, review, and persistence cases are in wake-limits-ledger.json.
import assert from 'node:assert/strict';
import test from 'node:test';
import { inQuietHours, QUIET_HOURS_OFF, QUIET_HOURS_DEFAULT } from '../shared/superAgent.ts';

test('the quiet-hours display spans midnight and switches off at equal times', () => {
  for (const [hour, minute, quiet] of [[21, 59, false], [22, 0, true], [0, 0, true], [7, 59, true], [8, 0, false]] as const) {
    const now = new Date(2026, 11, 5, hour, minute);
    assert.equal(inQuietHours(QUIET_HOURS_DEFAULT, now), quiet);
    assert.equal(inQuietHours(QUIET_HOURS_OFF, now), false);
  }
});

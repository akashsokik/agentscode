// ACH-25. The native delivery and wake-accounting cases are in wake-limits-ledger.json.
import assert from 'node:assert/strict';
import test from 'node:test';
import { heldText } from '../web/superText.ts';

test('the held-mail notice distinguishes hourly and daily limits and exempts user work', () => {
  const hourly = heldText({ count: 1, reason: 'the hourly wake budget is used' });
  const daily = heldText({ count: 2, reason: 'the daily budget is used' });
  assert.match(hourly, /^1 message to the SuperAgent waiting: the hourly wake budget is used\./);
  assert.doesNotMatch(hourly, /tomorrow/);
  assert.match(daily, /^2 messages to the SuperAgent waiting: the daily budget is used\./);
  assert.match(daily, /Raise the budget in Settings, or they go tomorrow/);
  for (const notice of [hourly, daily]) assert.match(notice, /the work you asked for always go/);
});

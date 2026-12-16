// ACH-117. Real question, tool, permission, removal and turn boundaries run in
// core/turns_tests.rs. Keep the consumer's handling of incomplete health data here.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readHealth } from './fixtures/restartHealth.ts';

test('the restart waiter only discounts a positive integer count of question-only turns', () => {
  assert.equal(readHealth('asking_user', '{"busyAgents":3,"askingUser":2}'), 2);
  for (const body of ['{}', '{"askingUser":-1}', '{"askingUser":0.5}', '{"askingUser":"2"}', 'unavailable']) {
    assert.equal(readHealth('asking_user', body), 0, body);
  }
});

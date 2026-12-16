// ACH-119. The native mailbox, queue and restart scenarios run in core/turns_tests.rs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readHealth } from './fixtures/restartHealth.ts';

test('the restart waiter distinguishes durable held mail from work still queued', () => {
  for (const queued of [0, 1]) {
    const body = JSON.stringify({ held: 2, queued });
    assert.equal(readHealth('held_messages', body), 2);
    assert.equal(readHealth('queued_messages', body), queued);
  }
  for (const body of ['{}', 'unavailable']) {
    assert.equal(readHealth('held_messages', body), 0);
    assert.equal(readHealth('queued_messages', body), -1);
  }
});

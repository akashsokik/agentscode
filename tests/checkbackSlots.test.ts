// ACH-440. The two-slot cancellation and stale reservation tests run against the
// real scheduler in core/turns_tests.rs. Check what clients can schedule here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('every native agent can schedule a timed check-back with a note and cancel it by id', () => {
  const { tools } = JSON.parse(readFileSync(new URL('../rust/podcode-mcp/tools.json', import.meta.url), 'utf8'));
  const tool = (name: string) => tools.find((t: { name: string }) => t.name === name);
  const schedule = tool('schedule_checkback');
  const cancel = tool('cancel_checkback');
  for (const t of [schedule, cancel]) {
    assert.deepEqual(t.variants, { ordinary: true, eyes: true, executive: true, executiveEyes: true });
  }
  assert.deepEqual(schedule.inputSchema.required, ['in', 'note']);
  assert.deepEqual(schedule.inputSchema.properties.in.anyOf.map((v: { type: string }) => v.type), ['number', 'string']);
  assert.equal(schedule.inputSchema.properties.note.minLength, 1);
  assert.deepEqual(cancel.inputSchema.required, ['id']);
});

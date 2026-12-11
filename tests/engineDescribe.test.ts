import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';

// ACH-527: preserved independent TS recording. Behavior is exercised by engine-host's
// describe::tests::matches_the_typescript_golden_table; this check detects fixture drift.
// The historical generator is recorded in fixtures/r14-reference/e3-ledger.json.
test('the describe reference retains its recorded bytes; Rust replays every case', () => {
  assert.notEqual(process.env.PODCODE_WRITE_GOLDEN, '1', 'The TS generator is retired; review new independent recordings explicitly.');
  const bytes = fs.readFileSync(new URL('./fixtures/engines/describe-golden.json', import.meta.url));
  assert.equal(bytes.length, 21665);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '741c314f5b16c16eef95e452e5b19d39a52c0b5dae336fc9af16cf7785e0f598');
});

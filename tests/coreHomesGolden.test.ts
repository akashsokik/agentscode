// ACH-522: frozen TS recording integrity; Rust replays the preserved cases (see manifest).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ERAS, HOMES_DIR } from './contract/homes/homes.ts';
import { verifyGolden } from './fixtures/r14-reference/check.ts';

test('coreHomesGolden: the independently recorded fixture retains its reviewed bytes', () => {
  verifyGolden('coreHomesGolden.test.ts');
});

// Keep the original newest-era identity assertion in addition to Rust's load/save replay.
test('the newest recorded home is already in the saved form', () => {
  const golden = JSON.parse(fs.readFileSync(new URL('../rust/podcode-core/fixtures/core-homes/saved.json', import.meta.url), 'utf8'));
  const newest = ERAS.at(-1)!;
  assert.equal(golden[newest], fs.readFileSync(path.join(HOMES_DIR, newest, 'state.json'), 'utf8'));
});

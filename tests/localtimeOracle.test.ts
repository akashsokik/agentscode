// ACH-341: rust/podcode-core/src/localtime.rs reads local time as JavaScript's Date does, by the
// answers in rust/podcode-core/testdata/localtime/cases.json (five zones, every DST change from 2025 to
// 2027). This keeps them honest: if this Node's Date (its ICU tz data) now answers differently, the
// fixture is stale and this fails until the oracle writes it again and cargo test shows what changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
test('the Rust local-time fixtures still match JavaScript\'s Date', { timeout: 90_000 }, async () => {
  const run = exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/localtime/oracle.mjs', import.meta.url)), '--check'], { timeout: 60_000 });
  await assert.doesNotReject(run);
});

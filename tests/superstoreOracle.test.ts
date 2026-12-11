// ACH-515: verify frozen recording integrity; cargo replay checks Rust behavior against it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
test('frozen superstore reference retains reviewed bytes', { timeout: 90_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/superstore/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    // The cases were recorded in Berlin: routine slots and local days read that zone.
    env: { ...process.env, TZ: 'Europe/Berlin', NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /Frozen reference verified: testdata\/superstore /);
});

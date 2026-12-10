// ACH-385: storage cleanup in Rust (rust/podcode-core/src/storage/cleanup.rs) replays TypeScript's
// own: its fixture must still be what server/storageCleanup.ts answers and leaves behind (ACH-N233).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('the storage cleanup fixtures still match TypeScript', { timeout: 180_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/storage_cleanup/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 150_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /10 scenarios, 41 steps match cases\.json/);
});

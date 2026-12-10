// ACH-385 M1: the core's running-app protection (rust/podcode-core/src/storage/protection.rs) replays
// TypeScript's storageAppProtection over a dev checkout with and without a .git (ACH-N233).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('the storage protection answers still match TypeScript', { skip: process.platform === 'win32' ? 'POSIX layouts (symlinks)' : false, timeout: 60_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/storage_protection/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 50_000,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /3 scenarios, 216 answers match cases\.json/);
});

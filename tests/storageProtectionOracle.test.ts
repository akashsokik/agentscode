// ACH-515: verify frozen recording integrity; cargo replay checks Rust behavior against it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('frozen storage_protection reference retains reviewed bytes', { skip: process.platform === 'win32' ? 'POSIX layouts (symlinks)' : false, timeout: 60_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/storage_protection/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 50_000,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /Frozen reference verified: testdata\/storage_protection /);
});

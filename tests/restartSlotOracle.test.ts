// ACH-515: verify frozen recording integrity; cargo replay checks Rust behavior against it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('frozen restart_slot reference retains reviewed bytes', { skip: process.platform === 'win32' ? 'POSIX scratch trees (links, modes)' : false, timeout: 180_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/restart_slot/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 150_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /Frozen reference verified: testdata\/restart_slot /);
});

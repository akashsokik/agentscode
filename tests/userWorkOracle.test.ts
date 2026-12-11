// ACH-515: verify frozen recording integrity; cargo replay checks Rust behavior against it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('frozen user-work reference retains reviewed bytes', { timeout: 90_000 }, async () => {
  const { stdout } = await exec(process.execPath, ['--import', './tests/isolate.ts', 'rust/podcode-core/testdata/user-work/oracle.mjs', '--check'], {
    cwd: root,
    timeout: 60_000,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /Frozen reference verified: testdata\/user-work /);
});

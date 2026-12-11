// ACH-515: verify frozen recording integrity; cargo replay checks Rust behavior against it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('frozen merge-closes reference retains reviewed bytes', { timeout: 90_000 }, async () => {
  const { stdout } = await exec(process.execPath, ['--import', './tests/isolate.ts', 'rust/podcode-core/testdata/merge-closes/oracle.mjs', '--check'], {
    cwd: root,
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /Frozen reference verified: testdata\/merge-closes /);
});

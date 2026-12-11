// ACH-472: npm test guards the Rust userWork fixture (rust/podcode-core/testdata/user-work) against changes
// to server/userWork.ts isUserWork, which the manager's userWork calls; cargo test replays it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('the Rust userWork fixture still matches what isUserWork answers', { timeout: 90_000 }, async () => {
  const { stdout } = await exec(process.execPath, ['--import', './tests/isolate.ts', 'rust/podcode-core/testdata/user-work/oracle.mjs', '--check'], {
    cwd: root,
    timeout: 60_000,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /16 cases match cases\.json/);
});

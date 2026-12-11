// ACH-457: npm test guards the Rust Work writer fixture (rust/podcode-core/testdata/work-writer) against
// changes to server/work.ts's MergeRecords and server/workOwners.ts's WorkOwners; cargo test replays it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('the Rust Work writer fixture still matches what MergeRecords and WorkOwners write', { timeout: 90_000 }, async () => {
  const { stdout } = await exec(process.execPath, ['--import', './tests/isolate.ts', 'rust/podcode-core/testdata/work-writer/oracle.mjs', '--check'], {
    cwd: root,
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /121 steps match cases\.json/);
});

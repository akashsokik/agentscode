// ACH-386: npm test guards the Rust merge closes fixture (rust/podcode-core/testdata/merge-closes) against
// changes to server/issueLinks.ts's localMerges and githubMerges and the SuperStore; cargo test replays it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('the Rust merge closes fixture still matches what issueLinks.ts closes', { timeout: 90_000 }, async () => {
  const { stdout } = await exec(process.execPath, ['--import', './tests/isolate.ts', 'rust/podcode-core/testdata/merge-closes/oracle.mjs', '--check'], {
    cwd: root,
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /5 steps match cases\.json/);
});

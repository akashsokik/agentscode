// ACH-377: npm test guards the Rust issue links fixture (rust/podcode-core/testdata/issue-links) against
// changes to server/issueLinks.ts and server/refMentions.ts; cargo test replays it in Rust.
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('the Rust issue links fixture still matches what issueLinks.ts and refMentions.ts answer', { timeout: 90_000 }, async () => {
  await exec(process.execPath, ['--import', './tests/isolate.ts', 'rust/podcode-core/testdata/issue-links/oracle.mjs', '--check'], {
    cwd: root,
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
  });
});

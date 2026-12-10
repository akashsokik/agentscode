// ACH-407: review_sandbox in Rust (rust/podcode-core/src/review_sandbox/) replays TypeScript's own: its
// cases must still be what server/reviewSandbox.ts does in scratch repositories, command for command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('the review_sandbox cases still match TypeScript', { skip: process.platform === 'win32' ? 'POSIX scratch repositories' : false, timeout: 180_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/review_sandbox/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 150_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /15 sandboxes \(91 git commands\) match cases\.json/);
});

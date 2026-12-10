// ACH-406: merge_issue in Rust (rust/podcode-core/src/merge_issue/) replays TypeScript's own: its cases
// must still be what server/mergeIssue.ts does in scratch repositories, command for command (ACH-N233).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('the merge_issue cases still match TypeScript', { skip: process.platform === 'win32' ? 'POSIX scratch repositories' : false, timeout: 180_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/merge_issue/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 150_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /24 merges \(181 git commands\), 10 checks match cases\.json/);
});

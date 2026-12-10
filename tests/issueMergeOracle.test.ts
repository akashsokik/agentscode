// ACH-409: take_action merge's gate and startMerge in the Rust core (rust/podcode-core/src/core/
// issue_merge.rs) replay manager.ts's own: the cases must still be what TypeScript answers and does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('the issue_merge cases still match TypeScript', { timeout: 120_000 }, async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(AUTHOR|COMMITTER)_/.test(k)));
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/issue_merge/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 100_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /14 merges match cases\.json/);
});

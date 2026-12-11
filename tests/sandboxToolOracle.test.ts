// ACH-426: the review_sandbox tool in the Rust core (rust/podcode-core/src/core/sandbox_tool.rs)
// replays manager.ts's own reviewSandboxTool and sandboxDone: the cases must still be what TypeScript
// answers, writes on the issue and sends the reviewer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('the review_sandbox tool cases still match TypeScript', { timeout: 120_000 }, async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(AUTHOR|COMMITTER)_/.test(k)));
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/sandbox_tool/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 100_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /20 steps, 6 results delivered match cases\.json/);
});

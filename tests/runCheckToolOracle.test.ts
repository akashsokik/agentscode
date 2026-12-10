// ACH-409: run_check's entry point in the Rust core (rust/podcode-core/src/core/eyes_tools.rs) replays
// manager.ts's own: its cases must still be what the TypeScript tool answers and hands the executor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('the run_check tool cases still match TypeScript', { timeout: 120_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/run_check_tool/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 100_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /26 run_check calls match cases\.json/);
});

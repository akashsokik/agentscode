// ACH-408: the restart slot in Rust (rust/podcode-core/src/restart_slot/) replays TypeScript's own:
// its cases must still be what server/restartSlot.ts answers and does, step by step (ACH-N233).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('the restart slot cases still match TypeScript', { skip: process.platform === 'win32' ? 'POSIX scratch trees (links, modes)' : false, timeout: 180_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/restart_slot/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 150_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /28 scenarios \(455 calls\), 7 barriers, 32 native calls match cases\.json/);
});

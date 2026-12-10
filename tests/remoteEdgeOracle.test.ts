// ACH-373: the Rust remote listener's edge (rust/podcode-core/src/remote_edge.rs) replays TypeScript's
// own: its fixture must still be what server/remoteServer.ts answers at its edge (ACH-N233).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('the remote edge fixtures still match TypeScript', { timeout: 90_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/remote_edge/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /31 requests, 10 upgrades match cases\.json/);
});

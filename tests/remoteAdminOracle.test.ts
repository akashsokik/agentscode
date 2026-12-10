// ACH-373: the "remote" family's admin side (rust/podcode-core/src/remote_control.rs and
// remote_local_network.rs) replays TypeScript's own: its fixture must still be what
// server/remoteControl.ts and server/localNetwork.ts answer (ACH-N233).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('the remote admin fixtures still match TypeScript', { timeout: 90_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/remote_admin/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /12 outcomes, 25 gateways, 15 checks, 108 admin steps match cases\.json/);
});

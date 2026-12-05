import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

// ACH-329 (R12b): rust/podcode-core/src/remote_routes.rs matches TypeScript's remote route lists,
// filters, folder rules and bind checks by the answers in rust/podcode-core/fixtures/remote-routes/.
// A change to server/remoteRoutes.ts, remoteFolders.ts, remoteAddress.ts or the contract's routes.json
// leaves those answers stale; this fails until `node rust/podcode-core/fixtures/remote-routes/oracle.mjs`
// writes them again (and cargo test then shows what the Rust side must change).

const ORACLE = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'remote-routes', 'oracle.mjs');

test('the Rust remote-route fixtures are what TypeScript answers now', { skip: process.platform === 'win32' ? 'the oracle makes symlinks' : false, timeout: 60_000 }, () => {
  const run = spawnSync(process.execPath, [ORACLE, '--check'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

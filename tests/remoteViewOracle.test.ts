// ACH-358: npm test guards the Rust remote-view fixtures (rust/podcode-core/testdata/remote-view,
// replayed by src/remote_view.rs, ACH-330) against changes to the TypeScript they were recorded
// from: server/machineView.ts, server/remoteServer.ts, shared/machines.ts and shared/machineName.ts.
// If one changes on purpose, regenerate cases.json (the oracle without --check) and port the change.
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { LOAD_BUDGET_MS } from './helpers.ts';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('the Rust remote-view fixtures match the TypeScript they were recorded from', { timeout: LOAD_BUDGET_MS }, async () => {
  await exec(process.execPath, ['--import', './tests/isolate.ts', 'rust/podcode-core/testdata/remote-view/oracle.mjs', '--check'], {
    cwd: root,
    timeout: LOAD_BUDGET_MS,
    maxBuffer: 2 * 1024 * 1024,
  });
});

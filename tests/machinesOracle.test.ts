// ACH-374: npm test guards the Rust machines fixtures (rust/podcode-core/testdata/machines,
// replayed by src/machines) against changes to the TypeScript they were recorded from:
// server/lanClient.ts and server/machines.ts. If one changes on purpose, regenerate cases.json
// (the oracle without --check) and port the change.
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { LOAD_BUDGET_MS } from './helpers.ts';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('the Rust machines fixtures match the TypeScript they were recorded from', { timeout: LOAD_BUDGET_MS }, async () => {
  await exec(process.execPath, ['--import', './tests/isolate.ts', 'rust/podcode-core/testdata/machines/oracle.mjs', '--check'], {
    cwd: root,
    timeout: LOAD_BUDGET_MS,
    maxBuffer: 2 * 1024 * 1024,
  });
});

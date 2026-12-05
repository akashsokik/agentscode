// ACH-358: npm test guards the Rust desktop-channel fixtures (rust/podcode-core/testdata/
// desktop-channel, replayed by src/desktop_channel.rs, ACH-331) against changes to the TypeScript
// they were recorded from: server/machineSecrets.ts, server/lanClient.ts, server/lanProtocol.ts,
// server/userAuth.ts and shared/rendererErrors.ts. If one changes on purpose, regenerate
// cases.json (the oracle without --check) and port the change.
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { LOAD_BUDGET_MS } from './helpers.ts';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('the Rust desktop-channel fixtures match the TypeScript they were recorded from', { timeout: LOAD_BUDGET_MS }, async () => {
  await exec(process.execPath, ['--import', './tests/isolate.ts', 'rust/podcode-core/testdata/desktop-channel/oracle.mjs', '--check'], {
    cwd: root,
    timeout: LOAD_BUDGET_MS,
    maxBuffer: 2 * 1024 * 1024,
  });
});

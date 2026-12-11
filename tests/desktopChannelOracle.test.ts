// ACH-515: verify frozen recording integrity; cargo replay checks Rust behavior against it.
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { LOAD_BUDGET_MS } from './helpers.ts';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('frozen desktop-channel reference retains reviewed bytes', { timeout: LOAD_BUDGET_MS }, async () => {
  await exec(process.execPath, ['--import', './tests/isolate.ts', 'rust/podcode-core/testdata/desktop-channel/oracle.mjs', '--check'], {
    cwd: root,
    timeout: LOAD_BUDGET_MS,
    maxBuffer: 2 * 1024 * 1024,
  });
});

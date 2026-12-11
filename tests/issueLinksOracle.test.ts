// ACH-515: verify frozen recording integrity; cargo replay checks Rust behavior against it.
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('frozen issue-links reference retains reviewed bytes', { timeout: 90_000 }, async () => {
  await exec(process.execPath, ['--import', './tests/isolate.ts', 'rust/podcode-core/testdata/issue-links/oracle.mjs', '--check'], {
    cwd: root,
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
  });
});

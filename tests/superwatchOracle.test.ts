// ACH-352: the Rust SuperWatcher replays cases.json (rust/podcode-core/src/superwatch/tests.rs). This keeps
// those fixtures honest: TypeScript's own SuperWatcher and updatePrompt must still give exactly what they
// hold, so a change to server/superAgent.ts can never leave the Rust test passing on stale answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
test('the Rust SuperWatcher fixtures still match the TypeScript oracle', { timeout: 90_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/superwatch/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    // The cases were recorded in Berlin: update lines and the brief read local time.
    env: { ...process.env, TZ: 'Europe/Berlin', NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /4 prompts, 5 watcher cases, 73 steps match cases\.json/);
});

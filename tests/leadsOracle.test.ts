// ACH-416: the leads line and the SuperAgent's autonomy text in Rust (rust/podcode-core/src/prompts/
// leads.rs) replay TypeScript's own: the fixture must still be what shared/roles.ts and
// shared/autonomy.ts give (ACH-N233).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('the leads and autonomy fixtures still match TypeScript', { timeout: 60_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/leads/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 30_000,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /5 agent, 3 super, 18 autonomy, 5 cleaned match cases\.json/);
});

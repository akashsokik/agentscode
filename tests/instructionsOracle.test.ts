// ACH-391: the agent instructions in Rust (rust/podcode-core/src/prompts/instructions.rs) replay
// TypeScript's own: the fixture and the texts it embeds must still be what server/agents/runner.ts,
// the comms tools and the roles give (ACH-N233).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

test('the agent instructions fixtures still match TypeScript', { timeout: 90_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/instructions/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /20 cases, 4 sections, 5 refreshes, 10 seen steps match cases\.json and the embedded texts/);
});

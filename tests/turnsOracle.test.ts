// ACH-272: the Rust turn loop's fixtures (src/turns) must still be what TypeScript's own modules give:
// the prompt queues, the engine handoff, whereabouts and worktrees, and the ScopedRunner (ACH-N233).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const check = (script: string) => exec(process.execPath, [fileURLToPath(new URL(`../rust/podcode-core/testdata/turns/${script}`, import.meta.url)), '--check'], {
  timeout: 60_000,
  maxBuffer: 2 * 1024 * 1024,
  env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
});

test('the prompt-queue fixtures still match TypeScript', { timeout: 90_000 }, async () => {
  const { stdout } = await check('queues_oracle.mjs');
  assert.match(stdout, /5 cases, 38 steps match queues_cases\.json/);
});

test('the handoff, whereabouts and worktree fixtures still match TypeScript', { timeout: 90_000 }, async () => {
  const { stdout } = await check('b_oracle.mjs');
  assert.match(stdout, /13 worktree steps match b_cases\.json/);
});

test('the ScopedRunner traces still match TypeScript', { timeout: 90_000 }, async () => {
  const { stdout } = await check('scoped_oracle.mjs');
  assert.match(stdout, /22 cases, 164 steps match scoped_cases\.json/);
});

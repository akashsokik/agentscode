// ACH-272: the Rust turn loop's fixtures (src/turns) must still be what TypeScript's own modules give:
// the prompt queues, the engine handoff, whereabouts and worktrees, the ScopedRunner, the send ids and the glue around each runner (ACH-N233).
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
  assert.match(stdout, /28 cases, 207 steps match scoped_cases\.json/);
});

test('the send-id fixtures still match TypeScript', { timeout: 90_000 }, async () => {
  const { stdout } = await check('sends_oracle.mjs');
  assert.match(stdout, /20 ids, 6 line cases, 42 steps, 10 tails match sends_cases\.json/);
});

test('the turn-loop glue traces still match TypeScript', { timeout: 90_000 }, async () => {
  const { stdout } = await check('glue_oracle.mjs');
  assert.match(stdout, /18 cases, 164 steps match glue_cases\.json/);
});

// ACH-392: ClaudePolicy (claude.ts), the push check (pushGuard.ts) and the ExternalRunner's claudeStart and control.
const checkPolicy = () => exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/claude-policy/oracle.mjs', import.meta.url)), '--check'], {
  timeout: 60_000,
  maxBuffer: 2 * 1024 * 1024,
  env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
});
test('the Claude policy cases still match TypeScript', { timeout: 90_000 }, async () => {
  const { stdout } = await checkPolicy();
  assert.match(stdout, /20 policies, 18 tools, 43 commands, 6 starts, 109 control steps match cases\.json/);
});

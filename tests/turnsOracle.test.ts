// ACH-515: verify frozen recording integrity; cargo replay checks Rust behavior against it.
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

test('frozen prompt-queue reference retains reviewed bytes', { timeout: 90_000 }, async () => {
  const { stdout } = await check('queues_oracle.mjs');
  assert.match(stdout, /Frozen reference verified: testdata\/turns /);
});

test('frozen handoff, whereabouts and worktree reference retains reviewed bytes', { timeout: 90_000 }, async () => {
  const { stdout } = await check('b_oracle.mjs');
  assert.match(stdout, /Frozen reference verified: testdata\/turns /);
});

test('frozen ScopedRunner trace reference retains reviewed bytes', { timeout: 90_000 }, async () => {
  const { stdout } = await check('scoped_oracle.mjs');
  assert.match(stdout, /Frozen reference verified: testdata\/turns /);
});

test('frozen send-id reference retains reviewed bytes', { timeout: 90_000 }, async () => {
  const { stdout } = await check('sends_oracle.mjs');
  assert.match(stdout, /Frozen reference verified: testdata\/turns /);
});

test('frozen turn-loop glue trace reference retains reviewed bytes', { timeout: 90_000 }, async () => {
  const { stdout } = await check('glue_oracle.mjs');
  assert.match(stdout, /Frozen reference verified: testdata\/turns /);
});

const checkPolicy = () => exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/claude-policy/oracle.mjs', import.meta.url)), '--check'], {
  timeout: 60_000,
  maxBuffer: 2 * 1024 * 1024,
  env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
});
test('frozen Claude policy reference retains reviewed bytes', { timeout: 90_000 }, async () => {
  const { stdout } = await checkPolicy();
  assert.match(stdout, /Frozen reference verified: testdata\/claude-policy /);
});

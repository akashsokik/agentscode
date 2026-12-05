// ACH-275: a source oracle, not a live server. Record only fixture hosts and temporary skill trees.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
test('Rust core route fixtures still match the TypeScript oracle', { timeout: 90_000 }, async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../rust/podcode-core/testdata/core_routes/oracle.mjs', import.meta.url)), '--check'], {
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
  });
  assert.match(stdout, /410 settings cases, 44 catalogs, 26 event variants/);
});

// ACH-515: verify frozen recording integrity; cargo replay checks Rust behavior against it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

const ORACLE = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'remote-routes', 'oracle.mjs');

test('frozen remote-routes reference retains reviewed bytes', { skip: process.platform === 'win32' ? 'the oracle makes symlinks' : false, timeout: 60_000 }, () => {
  const run = spawnSync(process.execPath, [ORACLE, '--check'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

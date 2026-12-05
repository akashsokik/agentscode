import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isInheritedAppEnv } from './isolate.ts';

// ACH-319: a test process never inherits the live server's PodCode settings. The merge gate runs npm
// test from the live server, with PODCODE_HOME=~/.podcode and PODCODE_NODE set.

const root = path.join(import.meta.dirname, '..');

test('a child started under isolate.ts sees a fresh home, not the parent\'s, and no PODCODE_NODE', () => {
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-live-stand-in-'));
  try {
    const script = `const { DATA_DIR } = await import('./server/config.ts');
      console.log(JSON.stringify({ home: process.env.PODCODE_HOME ?? null, node: process.env.PODCODE_NODE ?? null, old: process.env.AGENTSCODE_HOME ?? null, side: process.env.PODCODE_SIDE_ANSWERS ?? null, target: process.env.PODCODE_CONTRACT_TARGET ?? null, held: process.env.PODCODE_HEAVY_HELD ?? null, dataDir: DATA_DIR }));`;
    const env: NodeJS.ProcessEnv = { ...process.env, PODCODE_HOME: live, AGENTSCODE_HOME: live, PODCODE_NODE: '/Applications/PodCode.app/Contents/MacOS/PodCode', PODCODE_SIDE_ANSWERS: '1', PODCODE_CONTRACT_TARGET: 'ts', PODCODE_HEAVY_HELD: 'suite' };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--import', './tests/isolate.ts', '--input-type=module', '-e', script], { cwd: root, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    const seen = JSON.parse(r.stdout.trim().split('\n').pop()!) as Record<string, string | null>;
    assert.notEqual(seen.home, live, 'not the parent\'s home');
    assert.ok(seen.home && path.basename(seen.home).startsWith('podcode-test-home-'), String(seen.home));
    assert.equal(seen.dataDir, seen.home, 'the server\'s data folder is the fresh one');
    assert.equal(seen.node, null, 'PODCODE_NODE is dropped');
    assert.equal(seen.old, null, 'the old AGENTSCODE_HOME is dropped');
    assert.equal(seen.side, null, 'other app settings are dropped');
    assert.equal(seen.target, 'ts', 'the contract target is kept');
    assert.equal(seen.held, 'suite', 'the heavy-job queue state is kept');
    assert.equal(fs.existsSync(seen.home), false, 'the fresh home is removed when the process ends');
    assert.deepEqual(fs.readdirSync(live), [], 'nothing was written to the parent\'s home');
  } finally {
    fs.rmSync(live, { recursive: true, force: true });
  }
});

test('which variables a test run keeps', () => {
  for (const name of ['PODCODE_HOME', 'PODCODE_NODE', 'AGENTSCODE_HOME', 'PODCODE_PUBLIC_PORT', 'PODCODE_TOKEN']) assert.equal(isInheritedAppEnv(name), true, name);
  for (const name of ['PODCODE_CONTRACT', 'PODCODE_CONTRACT_KEY', 'PODCODE_HEAVY_HELD', 'PODCODE_HEAVY_DIR', 'PODCODE_TEST_CHROME', 'PODCODE_RUST_BIN', 'PODCODE_WRITE_GOLDEN', 'PATH', 'HOME']) assert.equal(isInheritedAppEnv(name), false, name);
});

test('this test process itself runs on a fresh home', () => {
  assert.ok(process.env.PODCODE_HOME && path.basename(process.env.PODCODE_HOME).startsWith('podcode-test-home-'));
  assert.equal(process.env.PODCODE_NODE, undefined);
});

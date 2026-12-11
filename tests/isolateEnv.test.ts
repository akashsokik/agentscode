import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ISOLATED_HOME, isInheritedAppEnv } from './isolate.ts';

// ACH-319: a test process never inherits the live server's PodCode settings. The merge gate runs npm
// test from the live server, with PODCODE_HOME=~/.podcode and PODCODE_NODE set. ACH-333: what a test
// sets on purpose for a child it starts (PODCODE_HOME, PODCODE_PUBLIC_PORT) reaches that child.

const root = path.join(import.meta.dirname, '..');

test('a child started under isolate.ts sees a fresh home, not the parent\'s, and no PODCODE_NODE', () => {
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-live-stand-in-'));
  try {
    const script = `const { resolveDataDir } = await import('./electron/dataDir.ts');
      const DATA_DIR = resolveDataDir();
      console.log(JSON.stringify({ home: process.env.PODCODE_HOME ?? null, node: process.env.PODCODE_NODE ?? null, old: process.env.AGENTSCODE_HOME ?? null, side: process.env.PODCODE_SIDE_ANSWERS ?? null, target: process.env.PODCODE_CONTRACT_TARGET ?? null, held: process.env.PODCODE_HEAVY_HELD ?? null, dataDir: DATA_DIR }));`;
    const env: NodeJS.ProcessEnv = { ...process.env, PODCODE_HOME: live, AGENTSCODE_HOME: live, PODCODE_NODE: '/Applications/PodCode.app/Contents/MacOS/PodCode', PODCODE_SIDE_ANSWERS: '1', PODCODE_CONTRACT_TARGET: 'ts', PODCODE_HEAVY_HELD: 'suite' };
    delete env.NODE_TEST_CONTEXT;
    delete env[ISOLATED_HOME]; // the live server's environment was never isolated
    const r = spawnSync(process.execPath, ['--import', './tests/isolate.ts', '--input-type=module', '-e', script], { cwd: root, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    const seen = JSON.parse(r.stdout.trim().split('\n').pop()!) as Record<string, string | null>;
    assert.notEqual(seen.home, live, 'not the parent\'s home');
    assert.ok(seen.home && path.basename(seen.home).startsWith('podcode-test-home-'), String(seen.home));
    assert.equal(seen.dataDir, seen.home, 'the desktop\'s data folder is the fresh one');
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

/** Runs `script` in a child under isolate.ts with `env`, and returns the JSON it prints last. */
function child(env: NodeJS.ProcessEnv, script: string): Record<string, string | null> {
  const full: NodeJS.ProcessEnv = { ...env };
  delete full.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--import', './tests/isolate.ts', '--input-type=module', '-e', script], { cwd: root, env: full, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop()!) as Record<string, string | null>;
}

test('a child a test starts keeps what the test set for it: its own home, the public port', () => {
  const given = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-given-home-'));
  try {
    // This process is isolated, so its environment carries the mark; the test adds what the child needs.
    assert.ok(process.env[ISOLATED_HOME]);
    const seen = child({ ...process.env, PODCODE_HOME: given, PODCODE_PUBLIC_PORT: '4999', PORT: '4998' }, `
      const { resolveDataDir } = await import('./electron/dataDir.ts');
      const DATA_DIR = resolveDataDir();
      const { PORT, PODCODE_PUBLIC_PORT: PUBLIC_PORT } = process.env;
      console.log(JSON.stringify({ home: process.env.PODCODE_HOME ?? null, dataDir: DATA_DIR, port: String(PORT), publicPort: String(PUBLIC_PORT) }));`);
    assert.equal(seen.home, given, 'the home the test handed it');
    assert.equal(seen.dataDir, given);
    assert.equal(seen.port, '4998');
    assert.equal(seen.publicPort, '4999', 'PODCODE_PUBLIC_PORT reaches the child (ACH-333)');
    assert.ok(fs.existsSync(given), 'a home the test handed over is not removed by the child');
  } finally {
    fs.rmSync(given, { recursive: true, force: true });
  }
});

test('a child that only inherits its parent\'s fresh home gets one of its own', () => {
  const seen = child({ ...process.env }, `console.log(JSON.stringify({ home: process.env.PODCODE_HOME ?? null }));`);
  assert.notEqual(seen.home, process.env.PODCODE_HOME);
  assert.ok(seen.home && path.basename(seen.home).startsWith('podcode-test-home-'));
});

test('a mark that names no real test home is not trusted: the process is scrubbed as an unmarked one (ACH-338)', () => {
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-live-stand-in-'));
  const notATestHome = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-other-'));
  try {
    const bogus = [
      os.homedir(), // not under the temp folder
      '/', // nor this
      path.join(os.tmpdir(), `podcode-test-home-missing-${process.pid}`), // the right name, but no such folder
      notATestHome, // a real temp folder, but not a test home
      live, // the live home itself
    ];
    for (const mark of bogus) {
      const seen = child({ ...process.env, [ISOLATED_HOME]: mark, PODCODE_HOME: live, PODCODE_NODE: '/Applications/PodCode.app/Contents/MacOS/PodCode', PODCODE_PUBLIC_PORT: '4999' },
        `console.log(JSON.stringify({ home: process.env.PODCODE_HOME ?? null, node: process.env.PODCODE_NODE ?? null, port: process.env.PODCODE_PUBLIC_PORT ?? null }));`);
      assert.notEqual(seen.home, live, `mark ${mark}: not the inherited home`);
      assert.ok(seen.home && path.basename(seen.home).startsWith('podcode-test-home-'), `mark ${mark}: a fresh home`);
      assert.equal(seen.node, null, `mark ${mark}: PODCODE_NODE dropped`);
      assert.equal(seen.port, null, `mark ${mark}: everything inherited dropped`);
    }
    assert.deepEqual(fs.readdirSync(live), [], 'nothing was written to the live home');
  } finally {
    fs.rmSync(live, { recursive: true, force: true });
    fs.rmSync(notATestHome, { recursive: true, force: true });
  }
});

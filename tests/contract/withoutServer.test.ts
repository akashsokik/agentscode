// ACH-517: imports and a real contract child work in a copied tree with no server/ at all.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { scriptEnv, tempDir } from '../helpers.ts';

test('neutral helpers and the default Rust target work without server/', { timeout: 120_000 }, () => {
  const source = path.resolve(import.meta.dirname, '../..');
  const root = tempDir('contract-without-server');
  try {
    for (const name of ['shared', 'tests/contract', 'tests/helpers.ts', 'tests/isolate.ts', 'package.json']) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.cpSync(path.join(source, name), path.join(root, name), { recursive: true });
    }
    fs.symlinkSync(path.join(source, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    assert.equal(fs.existsSync(path.join(root, 'server')), false);
    const check = spawnSync(process.execPath, ['--import', './tests/isolate.ts', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { tempDir, FakeRunner, FakeDreamEngine } from './tests/helpers.ts';
      import { start, targetKind, coreKind, tsServerKind } from './tests/contract/target.ts';
      assert.equal(typeof tempDir, 'function');
      assert.equal(typeof FakeRunner, 'function');
      assert.equal(typeof FakeDreamEngine, 'function');
      assert.deepEqual([targetKind(), coreKind(), tsServerKind()], ['rust', 'rust', 'none']);
      const target = await start();
      try {
        const health = await target.http('GET', '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.headers.get('x-podcode-core'), 'rust');
        assert.equal((await target.http('GET', '/__core/health')).json.upstream, 0);
      } finally { await target.stop(); }
    `], {
      cwd: root, encoding: 'utf8', timeout: 100_000,
      env: { ...scriptEnv(), PODCODE_RUST_BIN: process.env.PODCODE_RUST_BIN || path.join(source, 'rust/target/release/podcode-core') },
    });
    assert.equal(check.status, 0, `${check.error ?? ''}\n${check.stdout}\n${check.stderr}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

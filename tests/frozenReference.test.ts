import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { manifest, ROOT, verifyGolden } from './fixtures/r14-reference/check.ts';

test('ACH-522: frozen references reject drift and verification runs without server/', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ach522-reference-'));
  try {
    for (const name of ['package.json', 'tests/fixtures/r14-reference']) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.cpSync(path.join(ROOT, name), path.join(root, name), { recursive: true });
    }
    for (const entry of manifest.entries) {
      const target = path.join(root, entry.fixture);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(ROOT, entry.fixture), target);
    }
    assert.equal(fs.existsSync(path.join(root, 'server')), false);
    const script = "import {manifest,verifyGolden} from './tests/fixtures/r14-reference/check.ts'; for(const e of manifest.entries)verifyGolden(e.test.split('/').at(-1)); console.log('all recorded bytes verified');";
    assert.match(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8' }), /all recorded bytes verified/);
    const sample = manifest.entries[0];
    fs.appendFileSync(path.join(root, sample.fixture), ' ');
    assert.throws(() => verifyGolden(path.basename(sample.test), root), /recorded length changed/);
    assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env: { ...process.env, PODCODE_WRITE_GOLDEN: '1' }, stdio: 'pipe' }), /regeneration is archival/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

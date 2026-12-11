import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

test('ACH-518: missing native prerequisites build this tree once per worker, fail closed and retry', {
  skip: process.platform === 'win32' ? 'POSIX stand-in cargo executable' : false,
}, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach518-binary-prep-'));
  try {
    const root = path.join(dir, 'pinned');
    const bin = path.join(dir, 'bin');
    const log = path.join(dir, 'cargo.jsonl');
    fs.mkdirSync(path.join(root, 'rust'), { recursive: true });
    fs.writeFileSync(path.join(root, 'rust/Cargo.toml'), '[workspace]\n');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'cargo'), `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.PODCODE_TEST_CARGO_LOG, JSON.stringify({cwd: process.cwd(), args}) + '\\n');
if (process.env.PODCODE_TEST_CARGO_MODE === 'fail') process.exit(81);
if (process.env.PODCODE_TEST_CARGO_MODE !== 'omit') {
  const release = path.join(args[args.indexOf('--target-dir') + 1], 'release');
  fs.mkdirSync(release, {recursive:true});
  for (const name of ['podcode-core', 'podcode-engines', 'podcode-mcp']) fs.writeFileSync(path.join(release, name), '#!/bin/sh\\nexit 0\\n', {mode:0o755});
}
`, { mode: 0o755 });
    const helper = pathToFileURL(path.join(import.meta.dirname, 'rustTestBinaries.ts')).href;
    const code = `import assert from 'node:assert/strict';
import { ensureRustTestBinaries } from ${JSON.stringify(helper)};
const root = ${JSON.stringify(root)};
process.env.PODCODE_TEST_CARGO_MODE = 'fail';
await assert.rejects(ensureRustTestBinaries(root), /exit 81/);
process.env.PODCODE_TEST_CARGO_MODE = 'omit';
await assert.rejects(ensureRustTestBinaries(root), /binaries are missing/);
process.env.PODCODE_TEST_CARGO_MODE = 'ok';
await Promise.all([ensureRustTestBinaries(root), ensureRustTestBinaries(root)]);
await ensureRustTestBinaries(root);
`;
    execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, timeout: 15_000,
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, PODCODE_TEST_CARGO_LOG: log, CARGO_TARGET_DIR: path.join(dir, 'unrelated-cache') } });
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls.length, 3, 'one failed build, one incomplete build, one successful shared build; ready binaries do not rebuild');
    for (const call of calls) {
      assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(root));
      assert.deepEqual(call.args, ['build', '--release', '--locked', '--manifest-path', path.join(root, 'rust/Cargo.toml'),
        '--target-dir', path.join(root, 'rust/target'), '--bin', 'podcode-core', '--bin', 'podcode-engines', '--bin', 'podcode-mcp']);
    }
    assert.equal(fs.existsSync(path.join(dir, 'unrelated-cache')), false, 'an inherited cargo target never supplies another tree\'s binaries');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// ACH-318/520: keep the standalone hook in the package for build tools. The Rust backend embeds
// and installs the same hook; its byte-for-byte installation is covered by pushguard.rs tests.

const root = path.join(import.meta.dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

test('the packaged files put the hook at out/scripts/hooks, and only the hook', () => {
  const pkg = JSON.parse(read('package.json')) as { build: { files: (string | { from: string; to: string; filter: string[] })[] } };
  const sets = pkg.build.files.filter((f): f is { from: string; to: string; filter: string[] } => typeof f === 'object');
  assert.deepEqual(sets, [{ from: 'scripts/hooks', to: 'out/scripts/hooks', filter: ['podcode-merge-lock'] }]);
  // NOTICE and the Rust crates' license texts ship from out/, where build:desktop writes them (ACH-338).
  assert.deepEqual(pkg.build.files.filter(f => typeof f === 'string'), ['out/**/*', '!out/server{,/**/*}', '!out/shared{,/**/*}', 'package.json'], 'ACH-449 excludes the retired server while preserving the hook');
  const hook = path.join(root, 'scripts', 'hooks', 'podcode-merge-lock');
  assert.ok(fs.statSync(hook).isFile(), 'the source of the file set exists');
  assert.match(fs.readFileSync(hook, 'utf8'), /^#!/, 'it is a script');
});

test('verify-package checks the hook is in the packaged app', () => {
  assert.match(read('scripts/release/verify-package.mjs'), /\['podcode-merge-lock hook', path\.join\(app, 'out', 'scripts', 'hooks', 'podcode-merge-lock'\)\]/);
});

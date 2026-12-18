// ACH-279 / ACH-D206. The test run: every tests/*.test.ts, in a tree that has no server/ (npm test
// runs this since ACH-587, when the TypeScript backend was deleted). server-dependent.txt listed the
// files still waiting on it; it is empty now, and a name in it is refused.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const pending = new Set(read('tests/fixtures/r14-reference/server-dependent.txt').split(/\r?\n/).filter(Boolean));
const files = fs.readdirSync(path.join(root, 'tests')).filter(name => name.endsWith('.test.ts')).sort().map(name => 'tests/' + name);
// Only names from the reviewed inventory can be pending. A new test always
// runs here, even when it accidentally picks up an indirect server import.
const original = JSON.parse(read('tests/fixtures/r14-reference/inventory.json')).tests;
for (const file of pending) {
  assert.ok(files.includes(file) && original.some(t => t.file === file), 'Unknown R14 dependency: ' + file);
  assert.match(read(file), /^(?:import .*|}) from ['"]\.\.\/server\/|\bharness\(/m,
    'Remove the migrated test from server-dependent.txt: ' + file);
}
const native = files.filter(file => !pending.has(file));
assert.ok(native.length > 0);
if (process.argv[2] === '--list') {
  console.log(JSON.stringify(native));
  process.exit(0);
}
for (const dir of ['server', 'out/server']) {
  assert.ok(!fs.existsSync(path.join(root, dir)), 'Expected a checkout without ' + dir);
}

console.log(`Running ${native.length}/${files.length} files without server/.`);
// Flags given to npm test (`npm test -- --test-name-pattern=...`) go to the runner, before the files.
const result = spawnSync(process.execPath, ['--import', './tests/isolate.ts', '--test', ...process.argv.slice(2), ...native], { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(new URL('./frozen.json', import.meta.url), 'utf8'));

function isolated(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-frozen-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Only recorded data and the verifiers: no server/, shared/, node_modules or git checkout.
  const files = new Set([
    'testdata/frozen.mjs', 'testdata/frozen.json', ...Object.keys(manifest.records),
    ...Object.values(manifest.groups).flatMap(group => group.generators.map(g => g.path)),
  ]);
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(source, file), path.join(root, file));
  }
  return root;
}

function run(root, script = 'testdata/frozen.mjs', args = ['--check'], env = {}) {
  return spawnSync(process.execPath, [path.join(root, script), ...args], {
    cwd: root, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: '', PODCODE_WRITE_GOLDEN: '', ...env },
  });
}

test('all records and every retired generator entry point verify without TS or dependencies', t => {
  const root = isolated(t);
  for (const script of ['testdata/frozen.mjs', ...Object.values(manifest.groups).flatMap(g => g.generators.map(g => g.path)).filter(p => p.endsWith('.mjs'))]) {
    const result = run(root, script);
    assert.equal(result.status, 0, `${script}: ${result.stderr}`);
    assert.match(result.stdout, /Frozen reference verified:/);
  }
  const remote = spawnSync(process.execPath, ['--input-type=module', '-e',
    "const { oracle } = await import('./fixtures/remote-store/oracle.ts'); if (!(await oracle())) throw Error('missing recording');"],
  { cwd: root, encoding: 'utf8', timeout: 10_000, env: { ...process.env, NODE_OPTIONS: '', PODCODE_WRITE_GOLDEN: '' } });
  assert.equal(remote.status, 0, remote.stderr);
});

test('changed JSON, changed embedded text and missing recordings fail', t => {
  const root = isolated(t);
  for (const file of ['testdata/dreams/cases.json', 'src/dreams/prompt-rules.txt']) {
    const target = path.join(root, file);
    const before = fs.readFileSync(target);
    fs.appendFileSync(target, '\n');
    const result = run(root);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(`Frozen reference changed: ${file}`), result.stderr);
    fs.writeFileSync(target, before);
  }
  fs.unlinkSync(path.join(root, 'testdata/dreams/cases.json'));
  assert.notEqual(run(root).status, 0);
});

test('write attempts fail and leave the reference bytes unchanged', t => {
  const root = isolated(t);
  const target = path.join(root, 'testdata/dreams/cases.json');
  const before = fs.readFileSync(target);
  for (const [args, env] of [[['--write'], {}], [['--check'], { PODCODE_WRITE_GOLDEN: '1' }]]) {
    const result = run(root, 'testdata/dreams/oracle.mjs', args, env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /read-only/);
    assert.deepEqual(fs.readFileSync(target), before);
  }
});

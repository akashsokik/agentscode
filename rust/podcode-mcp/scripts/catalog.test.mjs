import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CATALOG, readCatalog, variantTools } from './catalog.mjs';
import { binaryPath } from './client.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
test('catalog rejects duplicate names, missing variants and malformed schema roots', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-catalog-validation-'));
  const file = path.join(root, 'tools.json');
  try {
    for (const [mutate, reason] of [
      [catalog => catalog.tools.push(catalog.tools[0]), /duplicate tool/],
      [catalog => { delete catalog.tools[0].variants.executiveEyes; }, /four variants/],
      [catalog => { catalog.tools[0].variants.eyes = 'yes'; }, /eyes/],
      [catalog => { catalog.tools[0].inputSchema.type = 'array'; }, /schema root/],
    ]) {
      const catalog = readCatalog();
      mutate(catalog);
      fs.writeFileSync(file, JSON.stringify(catalog));
      assert.throws(() => readCatalog(file), reason);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ACH-516 / ACH-N348: independent sentinels make all four selectors observable without
// changing the published catalog. Use the same input for the JS reader and compiled Rust.
function distinctCatalog() {
  const base = readCatalog().tools[0];
  return { tools: [
    { ...base, name: 'ordinary_only', variants: { ordinary: true, eyes: false, executive: false, executiveEyes: false } },
    { ...base, name: 'eyes_only', variants: { ordinary: false, eyes: true, executive: false, executiveEyes: false } },
    { ...base, name: 'executive_only', variants: { ordinary: false, eyes: false, executive: true, executiveEyes: false } },
    { ...base, name: 'executive_eyes_only', variants: { ordinary: false, eyes: false, executive: false, executiveEyes: true } },
    { ...base, name: 'common', variants: { ordinary: true, eyes: true, executive: true, executiveEyes: true } },
  ] };
}

test('catalog selects distinct ordinary, eyes, executive and executiveEyes fixtures', () => {
  const catalog = distinctCatalog();
  const expected = {
    ordinary: ['common', 'ordinary_only'],
    eyes: ['common', 'eyes_only'],
    executive: ['common', 'executive_only'],
    executiveEyes: ['common', 'executive_eyes_only'],
  };
  for (const [variant, names] of Object.entries(expected)) {
    assert.deepEqual(variantTools(catalog, variant).map(tool => tool.name), names, variant);
  }
});

test('compiled Rust distinguishes executive variants and rejects the legacy selector', { timeout: 600_000 }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-selector-'));
  const rust = path.join(root, 'rust');
  const crate = path.join(rust, 'podcode-mcp');
  const target = path.join(root, 'target');
  try {
    // Isolate both the synthetic catalog and Cargo outputs: no production fixture or binary changes.
    fs.mkdirSync(rust);
    for (const name of ['Cargo.toml', 'Cargo.lock', 'podcode-core', 'engine-host', 'podcode-mcp']) {
      fs.cpSync(path.join(ROOT, 'rust', name), path.join(rust, name), { recursive: true });
    }
    fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(path.join(crate, 'tools.json'), JSON.stringify(distinctCatalog()));
    const build = () => execFileSync('cargo', ['build', '--locked', '--manifest-path', path.join(rust, 'Cargo.toml'),
      '-p', 'podcode-mcp', '--bin', 'podcode-mcp', '--target-dir', target], {
      cwd: root, timeout: 480_000, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    });
    const check = () => spawnSync(process.execPath, [path.join(crate, 'scripts/schema-equality.mjs')], {
      cwd: root, timeout: 20_000, encoding: 'utf8',
      env: { ...process.env, PODCODE_MCP_BINARY: path.join(target, 'debug', process.platform === 'win32' ? 'podcode-mcp.exe' : 'podcode-mcp') },
    });
    build();
    const correct = check();
    assert.equal(correct.status, 0, correct.stderr);
    assert.match(correct.stdout, /all four live Rust registration variants match/);

    // Reproduce the old Rust selector in the disposable source, then require live tools/list
    // to reject it. Merely changing expected JSON would not exercise these compiled branches.
    const source = path.join(crate, 'src/lib.rs');
    const original = fs.readFileSync(source, 'utf8');
    assert.match(original, /variants\["executiveEyes"\]/);
    assert.match(original, /variants\["executive"\]/);
    for (const [variant, legacyVariant] of [['executive', 'ordinary'], ['executiveEyes', 'eyes']]) {
      fs.writeFileSync(source, original.replace(`variants["${variant}"]`, `variants["${legacyVariant}"]`));
      build();
      const legacy = check();
      assert.equal(legacy.status, 1, legacy.stderr);
      assert.match(legacy.stderr, new RegExp(`${variant}: registrations differ`));
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('generation, live schema and engine-profile checks need no server tree; schema/variant drift fails', { timeout: 60_000 }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-server-free-'));
  const scripts = path.join(root, 'rust', 'podcode-mcp', 'scripts');
  const file = path.join(root, 'rust', 'podcode-mcp', 'tools.json');
  const original = fs.readFileSync(CATALOG, 'utf8');
  const env = { ...process.env, PODCODE_MCP_BINARY: binaryPath() };
  const run = (script, args = []) => execFileSync(process.execPath, [script, ...args], { cwd: root, env, timeout: 20_000, encoding: 'utf8' });
  try {
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.cpSync(new URL('.', import.meta.url), scripts, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'scripts/generate-rust-mcp-tools.mjs'), path.join(root, 'scripts/generate-rust-mcp-tools.mjs'));
    fs.writeFileSync(file, original);
    fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(fs.existsSync(path.join(root, 'server')), false);
    run('scripts/generate-rust-mcp-tools.mjs');
    assert.equal(fs.readFileSync(file, 'utf8'), original, 'authoritative catalog is preserved byte for byte');
    run('scripts/generate-rust-mcp-tools.mjs', ['--check']);
    assert.match(run('rust/podcode-mcp/scripts/schema-equality.mjs'), /all four live Rust registration variants match/);
    assert.equal(run('rust/podcode-mcp/scripts/roundtrip-engines.mjs').trim().split('\n').length, 16);
    for (const mutate of [
      catalog => { catalog.tools[0].description += ' changed'; },
      catalog => { catalog.tools.find(tool => tool.name === 'list_agents').variants.executive = false; },
    ]) {
      const catalog = JSON.parse(original);
      mutate(catalog);
      fs.writeFileSync(file, JSON.stringify(catalog));
      const child = spawnSync(process.execPath, ['rust/podcode-mcp/scripts/schema-equality.mjs'], { cwd: root, env, timeout: 20_000, encoding: 'utf8' });
      assert.equal(child.status, 1, 'a compiled/catalog mismatch must fail');
      assert.match(child.stderr, /metadata\/schema differs|registrations differ/);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

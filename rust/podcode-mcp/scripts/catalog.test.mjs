import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CATALOG, readCatalog } from './catalog.mjs';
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

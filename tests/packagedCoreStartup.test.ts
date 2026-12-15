import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CoreChannel } from '../electron/core-protocol.ts';
import { packagedCoreOnly } from '../electron/coreStartup.ts';
import { CORE_BINARY, NO_TYPESCRIPT, coreBinaryPath, freePort, startFrontDoor, type CoreSidecar } from '../electron/coreSidecar.ts';
import { readRustSwitches, typescriptServer } from '../electron/coreSettings.ts';
import { tempDir } from './helpers.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const BINARY = path.join(ROOT, 'rust', 'target', 'release', CORE_BINARY);
const stale = [{ server: 'behind' }, { core: 'ts' }, { core: 'ts', server: 'none' }];

function fixture(settings: unknown) {
  const root = tempDir('packaged-core-startup');
  const resourcesPath = path.join(root, 'resources');
  const appRoot = path.join(resourcesPath, 'app');
  const dataDir = path.join(root, 'podcode');
  fs.mkdirSync(path.join(appRoot, 'out', 'electron'), { recursive: true });
  fs.mkdirSync(dataDir);
  const file = path.join(dataDir, 'rust.json');
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  fs.writeFileSync(file, text);
  const warnings: string[] = [];
  const choose = (packaged = true) => packagedCoreOnly({
    packaged, appRoot, dataDir, switches: readRustSwitches(dataDir, { frontDoor: true }), log: warning => warnings.push(warning),
  });
  return { root, resourcesPath, appRoot, dataDir, file, text, warnings, choose };
}

test('missing TS entry: recover from a stale source or packaged rollback, warn clearly, preserve settings (ACH-510)', () => {
  for (const settings of stale) {
    const f = fixture(settings);
    try {
      assert.equal(f.choose(false), true, 'source builds also ship without a compiled TS server');
      assert.equal(f.warnings.length, 1);
      assert.match(f.warnings.pop()!, /source build has no out\/server\/index\.js/);
      assert.equal(f.choose(), true);
      assert.equal(f.warnings.length, 1);
      assert.match(f.warnings[0], /core\/server TypeScript rollback switches/);
      assert.ok(f.warnings[0].includes(f.file));
      assert.match(f.warnings[0], /no out\/server\/index\.js.*Starting the Rust core alone.*rust\.json is unchanged/);
      assert.equal(fs.readFileSync(f.file, 'utf8'), f.text);
      fs.mkdirSync(path.join(f.appRoot, 'out', 'server'));
      fs.writeFileSync(path.join(f.appRoot, 'out', 'server', 'index.js'), '// older packaged server');
      assert.equal(f.choose(false), false, 'an older source build with its compiled server supports rollback');
      assert.equal(f.choose(), false, 'an older package with its server still supports rollback');
      assert.equal(f.warnings.length, 1);
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test('a normal Rust-only package needs no override or warning (ACH-510)', () => {
  const f = fixture({ core: 'rust', server: 'none' });
  try {
    assert.equal(f.choose(), false);
    fs.unlinkSync(f.file);
    assert.equal(f.choose(), false, 'missing rust.json uses Rust-only defaults');
    assert.deepEqual(f.warnings, []);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

for (const settings of stale) test(`packaged layout with ${JSON.stringify(settings)} starts a real Rust core and keeps its settings (ACH-510)`, {
  skip: fs.existsSync(BINARY) ? false : 'Build podcode-core before running the packaged-startup regression.', timeout: 90_000,
}, async () => {
  const f = fixture(settings);
  const env = { ...process.env };
  let core: CoreSidecar | undefined;
  try {
    fs.copyFileSync(BINARY, path.join(f.resourcesPath, CORE_BINARY));
    const binary = coreBinaryPath({ packaged: true, resourcesPath: f.resourcesPath, appRoot: f.appRoot });
    assert.ok(binary);
    assert.equal(fs.existsSync(path.join(f.appRoot, 'out', 'server', 'index.js')), false);
    // No real CLI or home: the core starts with an empty Store and discovers only system programs.
    Object.assign(process.env, { HOME: f.root, USERPROFILE: f.root, PODCODE_HOME: f.dataDir,
      PATH: process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/usr/bin:/bin' });
    const switches = readRustSwitches(f.dataDir, { frontDoor: true });
    const coreOnly = f.choose();
    const withServer = typescriptServer(switches) && !coreOnly;
    assert.equal(withServer, false, 'main must not call startServer');
    assert.equal(f.warnings.length, 1, 'the packaged fallback was logged');
    const port = await freePort();
    let key = '';
    const log: string[] = [];
    core = await startFrontDoor({ binary, publicPort: port, upstreamPort: NO_TYPESCRIPT, dataDir: f.dataDir, coreOnly,
      timeoutMs: 30_000, log: line => log.push(line),
      channel: (from, to) => { new CoreChannel(from, to, { request(payload, reply) {
        if (payload.type === 'podcode:user-token' && typeof payload.token === 'string') {
          key = payload.token;
          reply({ type: 'podcode:user-token', ok: true, bridgeToken: 'b'.repeat(64) });
        }
      } }); },
    });
    assert.match(key, /^[a-f0-9]{64}$/);
    for (const endpoint of ['/api/health', '/api/state']) {
      const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, { headers: { 'x-podcode-user': key } });
      assert.equal(response.status, 200, `${endpoint}: ${await response.text()}`);
      assert.equal(response.headers.get('x-podcode-core'), 'rust');
    }
    assert.ok(log.some(line => line.includes('no TypeScript server behind it')), log.join('\n'));
    assert.ok(JSON.parse(fs.readFileSync(path.join(f.dataDir, 'rust-core.lock'), 'utf8')).owns.includes('core'));
    assert.equal(fs.readFileSync(f.file, 'utf8'), f.text, 'effective override never rewrites user settings');
  } finally {
    try { await core?.stop(4000); }
    finally {
      for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
      Object.assign(process.env, env);
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
});

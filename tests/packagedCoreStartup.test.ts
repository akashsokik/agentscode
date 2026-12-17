import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CoreChannel } from '../electron/core-protocol.ts';
import { ignoreRollbackSwitches } from '../electron/coreStartup.ts';
import { CORE_BINARY, NO_TYPESCRIPT, coreBinaryPath, freePort, startFrontDoor, type CoreSidecar } from '../electron/coreSidecar.ts';
import { readRustSwitches } from '../electron/coreSettings.ts';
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
  const choose = () => ignoreRollbackSwitches({
    dataDir, switches: readRustSwitches(dataDir, { frontDoor: true }), log: warning => warnings.push(warning),
  });
  return { root, resourcesPath, appRoot, dataDir, file, text, warnings, choose };
}

test('stale rollback switches are ignored with one line, in every build, and rust.json is kept (ACH-510, ACH-579)', () => {
  for (const settings of stale) {
    const f = fixture(settings);
    try {
      assert.equal(f.choose(), true);
      assert.equal(f.warnings.length, 1);
      assert.match(f.warnings[0], /core\/server TypeScript rollback switches/);
      assert.ok(f.warnings[0].includes(f.file));
      assert.match(f.warnings[0], /retired at R14\. Starting the Rust core alone; rust\.json is unchanged/);
      assert.equal(fs.readFileSync(f.file, 'utf8'), f.text);
      // An older build's compiled server in the app no longer brings the rollback back (R14).
      fs.mkdirSync(path.join(f.appRoot, 'out', 'server'));
      fs.writeFileSync(path.join(f.appRoot, 'out', 'server', 'index.js'), '// older packaged server');
      assert.equal(f.choose(), true);
      assert.equal(f.warnings.length, 2);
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
    assert.equal(f.choose(), true, 'the stale switches were noticed');
    assert.equal(f.warnings.length, 1, 'and logged once');
    const port = await freePort();
    let key = '';
    const log: string[] = [];
    // As electron/main.ts starts it: alone, always (ACH-579).
    core = await startFrontDoor({ binary, publicPort: port, upstreamPort: NO_TYPESCRIPT, dataDir: f.dataDir, coreOnly: true,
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

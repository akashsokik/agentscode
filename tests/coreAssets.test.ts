// ACH-262: Electron supplies asset roots explicitly; shell fixture overrides never select them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { coreAssetRoots, coreEnv, startFrontDoor } from '../electron/coreSidecar.ts';

test('desktop roots match the compiled server and override no inherited environment', () => {
  const app = path.resolve('/Applications/PodCode.app/Contents/Resources/app');
  const assets = coreAssetRoots(app);
  assert.deepEqual(assets, { dist: path.join(app, 'out/dist'), public: path.join(app, 'out/public'), demos: path.join(app, 'out/docs/demos') });
  const env = { PODCODE_ASSET_ROOTS: '{"dist":"/untrusted"}', PODCODE_CONTRACT: '1', PODCODE_CONTRACT_KEY: 'a'.repeat(64), PATH: '/bin' };
  assert.deepEqual(coreEnv(env), { PATH: '/bin' });
  assert.deepEqual(coreEnv(env, assets), { PATH: '/bin', PODCODE_ASSET_ROOTS: JSON.stringify(assets) });
});

test('front-door starts pass explicit asset roots to the child', { skip: process.platform === 'win32' ? 'POSIX stand-in executable' : false, timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-core-assets-'));
  const received = path.join(dir, 'received.json');
  const script = path.join(dir, 'core.mjs');
  const executable = path.join(dir, 'podcode-core');
  fs.writeFileSync(script, `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(received)}, JSON.stringify({ roots: JSON.parse(process.env.PODCODE_ASSET_ROOTS), args: process.argv.slice(2) }));
console.log('podcode-core listening on 127.0.0.1:12345');
process.stdin.on('end', () => process.exit(0)); process.stdin.resume();
`);
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o755 });
  const assets = coreAssetRoots(dir);
  let core: Awaited<ReturnType<typeof startFrontDoor>> | undefined;
  try {
    core = await startFrontDoor({ binary: executable, publicPort: 12345, upstreamPort: 23456, dataDir: dir, assets, timeoutMs: 30_000 });
    const observed = JSON.parse(fs.readFileSync(received, 'utf8'));
    assert.deepEqual(observed.roots, assets);
    assert.deepEqual(observed.args, ['--port', '12345', '--upstream', '23456', '--data-dir', dir]);
    await core.stop();
    // Electron names its own runtime, as the server's PODCODE_NODE: the core's cleanup protects the running app from it (ACH-385).
    core = await startFrontDoor({ binary: executable, publicPort: 12345, upstreamPort: 23456, dataDir: dir, desktopRuntime: '/E/Electron.app/Contents/MacOS/Electron', assets, timeoutMs: 30_000 });
    assert.deepEqual(JSON.parse(fs.readFileSync(received, 'utf8')).args, ['--port', '12345', '--upstream', '23456', '--data-dir', dir, '--desktop-runtime', '/E/Electron.app/Contents/MacOS/Electron']);
  } finally { await core?.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { tempDir } from './helpers.ts';
// @ts-expect-error: build script has no TypeScript declarations
import { buildElectron } from '../scripts/build-electron.mjs';
// @ts-expect-error: source launcher has no TypeScript declarations
import { coreLaunch, startCore } from '../scripts/start-core.mjs';

test('desktop bundling includes neutral helpers without retaining the retired server tree (ACH-449/520)', async () => {
  const root = tempDir('desktop-bundle');
  const put = (name: string, text: string) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  put('package.json', '{"type":"module"}');
  put('shared/helper.ts', 'export const value: number = 42;');
  put('electron/main.ts', 'export { value } from "../shared/helper.ts";');
  put('electron/updater.ts', 'export const ready = true;');
  put('electron/preload.cts', 'module.exports = { ready: true };');
  put('out/server/index.js', 'throw new Error("retired server");');
  put('out/shared/stale.js', 'stale');
  put('out/electron/stale.js', 'stale');
  put('out/dist/index.html', 'keep the web app');
  await buildElectron(root);
  assert.equal((await import(pathToFileURL(path.join(root, 'out/electron/main.js')).href)).value, 42);
  for (const stale of ['server', 'shared', 'electron/stale.js']) assert.equal(fs.existsSync(path.join(root, 'out', stale)), false, stale);
  assert.equal(fs.readFileSync(path.join(root, 'out/dist/index.html'), 'utf8'), 'keep the web app');
  assert.ok(fs.existsSync(path.join(root, 'out/electron/updater.js')));
  assert.ok(fs.existsSync(path.join(root, 'out/electron/preload.cjs')));
  for (const name of fs.readdirSync(path.join(root, 'out/electron'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'out/electron', name), 'utf8'), /(?:from|import)\s*[('"].*\.\.\/server/);
  }
});

test('the real Electron sources build and typecheck without server, including transitive imports (ACH-511)', async () => {
  const root = tempDir('electron-without-server');
  const source = path.resolve(import.meta.dirname, '..');
  for (const dir of ['electron', 'shared']) fs.cpSync(path.join(source, dir), path.join(root, dir), { recursive: true });
  for (const file of ['package.json', 'tsconfig.node.json', 'tsconfig.desktop.json']) {
    fs.copyFileSync(path.join(source, file), path.join(root, file));
  }
  fs.symlinkSync(fs.realpathSync(path.join(source, 'node_modules')), path.join(root, 'node_modules'), 'junction');
  execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', path.join(root, 'tsconfig.desktop.json')], { stdio: 'pipe', encoding: 'utf8' });
  await buildElectron(root);
  assert.equal(fs.existsSync(path.join(root, 'server')), false);
  assert.ok(fs.statSync(path.join(root, 'out/electron/main.js')).size > 0);
});

test('desktop builds reject a transitive server import in main and preload (ACH-520)', async () => {
  for (const entry of ['main.ts', 'preload.cts']) {
    const root = tempDir('desktop-server-regression');
    const put = (name: string, text: string) => {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    put('package.json', '{"type":"module"}');
    put('electron/main.ts', 'export const ready = true;');
    put('electron/updater.ts', 'export const ready = true;');
    put('electron/preload.cts', 'module.exports = { ready: true };');
    put('server/helper.ts', 'export const value = 42;');
    put('shared/helper.ts', 'export { value } from "../server/helper.ts";');
    put(`electron/${entry}`, 'import { value } from "../shared/helper.ts"; console.log(value);');
    await assert.rejects(buildElectron(root), /must not import retired server code/);
  }
});

test('source start selects native binaries on each platform and retains explicit rollback settings (ACH-520)', async () => {
  const root = tempDir('native-source-start');
  const env = { PORT: '5432', PODCODE_HOME: root };
  for (const platform of ['darwin', 'linux', 'win32']) {
    const launch = coreLaunch(root, env, platform);
    assert.equal(path.basename(launch.command), platform === 'win32' ? 'podcode-core.exe' : 'podcode-core');
    assert.deepEqual(launch.args, [], 'server mode lets the core read rust.json itself');
    assert.deepEqual(launch.options.env, env);
    assert.equal(launch.options.cwd, root);
  }
  assert.equal(coreLaunch(root, {}).options.env.PORT, '4320');
  await assert.rejects(startCore(root, {}), /npm run build:core/);
});

test('the native source launcher forwards child failures without a server tree (ACH-520)', { skip: process.platform === 'win32' && 'POSIX executable fixture; platform selection is tested separately' }, async () => {
  const root = tempDir('native-source-exit');
  const binary = coreLaunch(root).command;
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, '#!/bin/sh\nexit 7\n');
  fs.chmodSync(binary, 0o755);
  assert.equal(await startCore(root), 7, 'child failure propagates');
  assert.equal(fs.existsSync(path.join(root, 'server')), false);
});

test('default package commands use the native core; no command checks a TypeScript backend (ACH-520, ACH-587)', () => {
  const scripts = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts;
  for (const name of ['dev:server', 'start']) {
    assert.match(scripts[name], /build:core/);
    assert.match(scripts[name], /node scripts\/start-core\.mjs$/);
    assert.doesNotMatch(scripts[name], /server\/index/);
  }
  assert.doesNotMatch(scripts['typecheck:now'], /tsconfig\.server/);
  assert.match(scripts['typecheck:now'], /tsconfig\.tests/);
  assert.equal(scripts['typecheck:rollback'], undefined, 'the rollback check went with server/ (ACH-587)');
  assert.equal(fs.existsSync(new URL('../tsconfig.server.json', import.meta.url)), false);
  assert.equal(fs.existsSync(new URL('../server', import.meta.url)), false);
  assert.doesNotMatch(scripts['build:mcp'], /--import|server\//);
});

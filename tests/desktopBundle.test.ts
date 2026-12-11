import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { tempDir } from './helpers.ts';
// @ts-expect-error: build script has no TypeScript declarations
import { buildElectron } from '../scripts/build-electron.mjs';

test('desktop bundling includes imported helpers without retaining the retired server tree (ACH-449)', async () => {
  const root = tempDir('desktop-bundle');
  const put = (name: string, text: string) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  put('package.json', '{"type":"module"}');
  put('server/helper.ts', 'export const value: number = 42;');
  put('electron/main.ts', 'export { value } from "../server/helper.ts";');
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
  for (const file of ['package.json', 'tsconfig.server.json', 'tsconfig.desktop.json']) {
    fs.copyFileSync(path.join(source, file), path.join(root, file));
  }
  fs.symlinkSync(fs.realpathSync(path.join(source, 'node_modules')), path.join(root, 'node_modules'), 'junction');
  execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', path.join(root, 'tsconfig.desktop.json')], { stdio: 'pipe', encoding: 'utf8' });
  await buildElectron(root);
  assert.equal(fs.existsSync(path.join(root, 'server')), false);
  assert.ok(fs.statSync(path.join(root, 'out/electron/main.js')).size > 0);
});

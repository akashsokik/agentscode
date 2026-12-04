import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { tempDir } from './helpers.ts';
// @ts-expect-error: a plain .mjs script with no type declarations
import { bundleProblem, reactCopies, selfLinkProblem } from '../scripts/bundle-guard.mjs';

// ACH-200: a desktop build stops before it ships a blank window: no node_modules self-link before
// bundling, and exactly one React copy in the bundle after.

const SCRIPT = path.join(import.meta.dirname, '..', 'scripts', 'bundle-guard.mjs');
// What one minified React copy holds (react assigns its internals; react-dom only reads them).
const REACT = 'var a={};a.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE=C,a.useSyncExternalStore=function(e,t,n){return C.H.useSyncExternalStore(e,t,n)},a.version=`19.3.1`;';
const REACT_DOM = 'var l=t.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;if(l.T===null){}';

function dist(files: Record<string, string>) {
  const dir = tempDir('bundle-guard');
  fs.mkdirSync(path.join(dir, 'assets'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'assets', name), text);
  return dir;
}
const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

test('one React copy passes; two fail, in one chunk or split across chunks', () => {
  const one = dist({ 'main-a.js': `${REACT}${REACT_DOM}`, 'other-b.js': 'console.log(1)', 'style.css': REACT });
  assert.equal(reactCopies(one), 1, 'react-dom\'s read and a .css file do not count');
  assert.equal(bundleProblem(one), null);
  assert.equal(run('post', one).status, 0);

  const two = dist({ 'main-a.js': `${REACT}${REACT_DOM}${REACT}` });
  assert.equal(reactCopies(two), 2);
  assert.match(bundleProblem(two), /^2 React copies in .*assets: the app would open to a blank window\./);
  const split = dist({ 'main-a.js': REACT, 'vendor-b.js': REACT });
  assert.equal(reactCopies(split), 2);
  const cli = run('post', two);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /^\[bundle-guard\] 2 React copies/);
});

test('no React at all fails too: the bundle is not the app', () => {
  assert.match(bundleProblem(dist({ 'main-a.js': 'console.log(1)' })), /^No React found in /);
});

test('a node_modules inside node_modules fails before bundling, naming the path', () => {
  const root = tempDir('bundle-guard-root');
  fs.mkdirSync(path.join(root, 'node_modules'));
  assert.equal(selfLinkProblem(root), null);
  assert.equal(run('pre', root).status, 0);
  // The self-link ACH-N160 found, copied into a worktree.
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(root, 'node_modules', 'node_modules'));
  const nested = path.join(root, 'node_modules', 'node_modules');
  assert.ok(selfLinkProblem(root).startsWith(`${nested} exists.`));
  const cli = run('pre', root);
  assert.equal(cli.status, 1);
  assert.ok(cli.stderr.includes(nested), cli.stderr);
  // A dangling one counts as well.
  fs.unlinkSync(nested);
  fs.symlinkSync(path.join(root, 'gone'), nested);
  assert.notEqual(selfLinkProblem(root), null);
});

test('build:desktop runs the guard around vite build (so dist:mac, dist:win and dist:linux do); npm run dev does not', () => {
  const scripts = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts as Record<string, string>;
  assert.equal(scripts['build:desktop'], 'node scripts/prepare-pty.mjs && node scripts/bundle-guard.mjs pre && vite build --outDir out/dist && node scripts/bundle-guard.mjs post && tsc -p tsconfig.desktop.json');
  for (const name of ['dist:mac:now', 'dist:win', 'dist:linux']) assert.match(scripts[name], /^npm run build:desktop && /, name);
  for (const name of ['dev', 'dev:server', 'dev:web', 'build']) assert.doesNotMatch(scripts[name], /bundle-guard/, name);
});

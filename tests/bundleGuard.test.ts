import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { tempDir } from './helpers.ts';
// @ts-expect-error: a plain .mjs script with no type declarations
import { bundleProblem, reactCopies, reactMarkerCounts, selfLinkProblem } from '../scripts/bundle-guard.mjs';

// ACH-200: a desktop build stops before it ships a blank window: no node_modules self-link before
// bundling, and exactly one React copy in the bundle after.

const SCRIPT = path.join(import.meta.dirname, '..', 'scripts', 'bundle-guard.mjs');
// What one minified React copy holds (react assigns its internals; react-dom only reads them).
const REACT = 'var C={H:null,A:null,T:null,S:null};var a={};a.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE=C,a.useSyncExternalStore=function(e,t,n){return C.H.useSyncExternalStore(e,t,n)},a.version=`19.3.1`;';
// A second copy as Rolldown left it in the broken 0.4.2 builds (dee-build-bcd93f2, styles chunk): its
// internals object and hook wrappers, tree-shaken of the internals export and version. react-dom wired
// itself to the first copy, so this one's g.H stays null: the blank window.
const TREE_SHAKEN = 'Array.isArray;var g={H:null,A:null,T:null,S:null};e.useState=function(e){return g.H.useState(e)},e.useSyncExternalStore=function(e,t,n){return g.H.useSyncExternalStore(e,t,n)};';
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
  assert.match(bundleProblem(two), /^2 React copies in .*assets \(internalsObject 2, useSyncExternalStore 2, internalsExport 2\): the app would open to a blank window\./);
  const split = dist({ 'main-a.js': REACT, 'vendor-b.js': REACT });
  assert.equal(reactCopies(split), 2);
  const cli = run('post', two);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /^\[bundle-guard\] 2 React copies/);
});

test('a tree-shaken second copy (no internals export, still its internals object and hooks) fails: the real 0.4.2 failure', () => {
  const broken = dist({ 'styles-a.js': `${TREE_SHAKEN}${REACT}${REACT_DOM}` });
  assert.deepEqual(reactMarkerCounts(broken), { internalsObject: 2, useSyncExternalStore: 2, internalsExport: 1 });
  assert.equal(reactCopies(broken), 2);
  assert.match(bundleProblem(broken), /^2 React copies in .* \(internalsObject 2, useSyncExternalStore 2, internalsExport 1\)/);
  assert.equal(run('post', broken).status, 1);
});

test('the CLI runs however it is named: /tmp or /private/tmp, relative or absolute (Rhea\'s L1)', () => {
  const root = tempDir('bundle-guard-cli');
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(root, 'node_modules', 'node_modules'));
  // A copy of the script under /tmp, run by its /tmp path (on macOS a link to /private/tmp).
  const copy = path.join(fs.mkdtempSync('/tmp/bundle-guard-'), 'bundle-guard.mjs');
  fs.copyFileSync(SCRIPT, copy);
  try {
    assert.equal(spawnSync(process.execPath, [copy, 'pre', root], { encoding: 'utf8' }).status, 1);
    assert.equal(spawnSync(process.execPath, [fs.realpathSync(copy), 'pre', root], { encoding: 'utf8' }).status, 1);
  } finally {
    fs.rmSync(path.dirname(copy), { recursive: true, force: true });
  }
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
  // The Rust notices are written into out/ right after the Rust build (ACH-327, ACH-338); they come from
  // cargo metadata of every workspace member, podcode-mcp included, so the MCP build after them changes nothing.
  assert.equal(scripts['build:desktop'], 'npm run -s build:core && node scripts/rust-notices.mjs --out out && npm run -s build:mcp && node scripts/bundle-guard.mjs pre && vite build --outDir out/dist && node scripts/bundle-guard.mjs post && node scripts/build-electron.mjs');
  for (const name of ['dist:mac:now', 'dist:win', 'dist:linux']) assert.match(scripts[name], /^npm run build:desktop && /, name);
  for (const name of ['dev', 'dev:server', 'dev:web', 'build']) assert.doesNotMatch(scripts[name], /bundle-guard/, name);
});

test('the packaged app rejects retired server files, runtimes and dependencies (ACH-449)', async () => {
  // @ts-expect-error: the build script has no TypeScript declarations
  const { retiredServerProblem } = await import('../scripts/bundle-guard.mjs');
  const root = tempDir('retired-server-guard');
  const app = path.join(root, 'app');
  fs.mkdirSync(app);
  assert.equal(retiredServerProblem(app, root), null);
  const retired = ['out/server/index.js', 'node', 'node.exe', 'node_modules/express/package.json',
    'node_modules/innocent/node_modules/express/package.json',
    'node_modules/node-pty/package.json', 'node_modules/@modelcontextprotocol/sdk/package.json',
    'node_modules/@anthropic-ai/claude-agent-sdk/package.json', 'node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude'];
  for (const name of retired) {
    const file = path.join(app, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'must not ship');
    assert.match(retiredServerProblem(app, root), /Retired/, name);
    fs.rmSync(app, { recursive: true });
    fs.mkdirSync(app);
  }
  fs.writeFileSync(path.join(root, 'node'), 'retired');
  assert.match(retiredServerProblem(app, root), /Node server runtime/);
});

test('electron-builder runs the retired-server guard on each staged app (ACH-449)', async () => {
  // @ts-expect-error: the package hook has no TypeScript declarations
  const { default: guard } = await import('../scripts/release/guard-package.mjs');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.build.afterPack, 'scripts/release/guard-package.mjs');
  for (const platform of ['darwin', 'linux', 'win32']) {
    const appOutDir = tempDir('package-hook');
    const app = path.join(appOutDir, ...(platform === 'darwin' ? ['PodCode.app', 'Contents', 'Resources'] : ['resources']), 'app');
    const context = { appOutDir, electronPlatformName: platform, packager: { appInfo: { productFilename: 'PodCode' } } };
    assert.throws(() => guard(context), /Missing unpacked app/);
    fs.mkdirSync(app, { recursive: true });
    guard(context);
    fs.mkdirSync(path.join(app, 'out/server'), { recursive: true });
    fs.writeFileSync(path.join(app, 'out/server/index.js'), 'retired');
    assert.throws(() => guard(context), /Retired TypeScript server/);
  }
});

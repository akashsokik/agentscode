import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { CoreChannel, type Payload } from '../electron/core-protocol.ts';
import { CORE_BINARY, NO_TYPESCRIPT, freePort, startFrontDoor, type CoreSidecar } from '../electron/coreSidecar.ts';
import { DEFAULT_SWITCHES, readRustSwitches, RUST_SWITCHES_FILE, typescriptServer } from '../electron/coreSettings.ts';
import { tempDir } from './helpers.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-447 (R13c): rust.json's "server": "none" under "core": "rust" runs podcode-core alone. Electron
// main starts no TypeScript server, gives no stdin line, and quitting stops the core itself. The live
// cases start the release core as main does (startFrontDoor, the desktop channel, upstream 0) with no
// Electron and no window (ALL-D20): they stand in for a launched app.

// Independent on-disk lock contract; Rust owns the writer.
const RUST_LOCK_FILE = 'rust-core.lock';
const ROOT = path.resolve(import.meta.dirname, '..');
const BINARY = path.join(ROOT, 'rust', 'target', 'release', CORE_BINARY);
const skip = fs.existsSync(BINARY) ? false : `No Rust build at ${path.relative(ROOT, BINARY)} (npm run build:core).`;
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('rust.json "server": "none" counts only under the Rust core, as switches.rs reads it', () => {
  const dir = tempDir('core-only-switches');
  const write = (value: unknown) => { fs.writeFileSync(path.join(dir, RUST_SWITCHES_FILE), JSON.stringify(value)); return readRustSwitches(dir); };
  assert.equal(DEFAULT_SWITCHES.server, 'ts', 'standalone TS keeps its server');
  const defaults = readRustSwitches(dir, { frontDoor: true });
  assert.deepEqual([defaults.core, defaults.server, typescriptServer(defaults)], ['rust', 'none', false], 'Electron starts only the Rust core by default');
  assert.equal(typescriptServer(readRustSwitches(dir)), true, 'no rust.json: as today');
  assert.equal(typescriptServer(write({ core: 'rust' })), false, 'ACH-506: Rust runs alone when server is absent');
  const alone = write({ core: 'rust', server: 'none' });
  assert.deepEqual([alone.server, typescriptServer(alone), alone.warning], ['none', false, undefined]);
  const tsCore = write({ core: 'ts', server: 'none' });
  assert.equal(typescriptServer(tsCore), true, 'the TypeScript core needs its server');
  assert.match(tsCore.warning ?? '', /"server": "none" counts only with "core": "rust"; the TypeScript server still starts/);
  assert.equal(typescriptServer(write({ server: 'none' })), true, 'core defaults to ts');
  for (const other of ['behind', 'ts', 'off', 'None', '', 0, null]) assert.equal(typescriptServer(write({ core: 'rust', server: other })), true, `${JSON.stringify(other)} is not none`);
  // The switches tests in other files build switches without the key: it may be left out.
  assert.equal(typescriptServer({ core: 'rust' }), false);
});

test('wiring: main starts the core alone with "server": "none", and quitting and the updater stop the core', () => {
  const main = read('electron/main.ts');
  // The decision is read where the core starts, from the same rust.json, and its upstream is none.
  assert.match(main, /withServer = typescriptServer\(switches\) && !coreOnly;\n[^\n]*\n  const upstream = withServer \? await freePort\(\) : NO_TYPESCRIPT;/);
  assert.match(main, /const coreOnly = packagedCoreOnly\(\{ packaged: app\.isPackaged, appRoot: app\.getAppPath\(\), dataDir, switches, log:/);
  assert.match(main, /upstreamPort: upstream, dataDir, coreOnly, desktopRuntime:/);
  assert.match(main, /  if \(withServer\) startServer\(\);\n  else startCoreAlone\(\);\n\}/);
  // Alone: no server child, no stdin line; the window opens once the core answers, and the browser
  // bridge's socket is the core's, with the token main handed it (ACH-476).
  const alone = main.slice(main.indexOf('function startCoreAlone'), main.indexOf('\n}\n', main.indexOf('function startCoreAlone')));
  assert.doesNotMatch(alone, /startServer|tellServer|spawn\(/);
  assert.match(alone, /\n  bridge\.useSocket\(bridgeToken\);$/);
  // The bridge token goes to the core in the acknowledgement alone (and to a server over its stdin):
  // never into a file, argv or env, and nowhere else in main.
  const uses = main.split('\n').filter(line => line.includes('bridgeToken') && !/^\s*(\/\/|\*)/.test(line)).map(line => line.trim());
  assert.deepEqual(uses, [
    "const bridgeToken = randomBytes(32).toString('hex');",
    'reply({ type: USER_TOKEN_MESSAGE, ok: true, bridgeToken });',
    'try { server.stdin?.write(`${JSON.stringify({ userKey, bridgeToken, relayKey })}\\n`); } catch { /* the server has exited */ }',
    'bridge.useSocket(bridgeToken);',
    'bridge.useSocket(bridgeToken);',
  ]);
  assert.match(alone, /void serverAnswers\(\)\.then\(up => \{ if \(up\) markReady\(\); \}\);/);
  assert.match(alone, /fatal\('PodCode could not start', `podcode-core did not answer on port \$\{PORT\} within a minute\.`\);/);
  // The updater's stopServer and the quit stop the core, which runs the agents then; nothing restarts it meanwhile.
  assert.match(main, /if \(!server\) return withServer \? Promise\.resolve\(\) : stopCoreAlone\(\);/);
  const stop = main.slice(main.indexOf('async function stopCoreAlone'), main.indexOf('\n}\n', main.indexOf('async function stopCoreAlone')));
  assert.match(stop, /quitting = true;\n  await running\.stop\(SHUTDOWN_GRACE_MS \/ 2\);\n  if \(core === running\) core = null;/);
  assert.match(main, /if \(!server && \(withServer \|\| !core\)\) \{/);
  assert.match(main, /void startUpdater\(\{ window: \(\) => window, stopServer \}\);/);
  assert.equal(NO_TYPESCRIPT, 0, 'nothing can listen on port 0');
});

/** A scratch data dir with a rust.json, and an environment that finds no engine CLI and no real home. */
function home(switches: unknown): { dir: string; env: Record<string, string> } {
  const dir = tempDir('core-only');
  if (switches !== undefined) fs.writeFileSync(path.join(dir, RUST_SWITCHES_FILE), JSON.stringify(switches));
  const scratchHome = tempDir('core-only-home');
  return { dir, env: { PATH: '/usr/bin:/bin', HOME: scratchHome, PODCODE_HOME: dir } };
}

/** startFrontDoor as electron/main.ts calls it, over the desktop channel; resolves with the key main took. */
async function startAlone(dir: string, env: Record<string, string>, upstreamPort = NO_TYPESCRIPT, bridgeToken?: string): Promise<{ core: CoreSidecar; key: string; port: number; log: string[]; channel: () => CoreChannel }> {
  const port = await freePort();
  const log: string[] = [];
  let key = '';
  let channel: CoreChannel | null = null;
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    const core = await startFrontDoor({
      binary: BINARY, publicPort: port, upstreamPort, dataDir: dir, timeoutMs: 20_000, log: line => log.push(line),
      channel: (from, to) => void (channel = new CoreChannel(from, to, {
        request(payload, reply) {
          // As main answers (electron/main.ts): the bridge token, when there is one, in the acknowledgement.
          if (payload.type === 'podcode:user-token' && typeof payload.token === 'string') { key = payload.token; reply({ type: 'podcode:user-token', ok: true, ...(bridgeToken ? { bridgeToken } : {}) }); }
        },
      })),
    });
    return { core, key, port, log, channel: () => channel! };
  } finally {
    for (const name of Object.keys(env)) delete process.env[name];
    Object.assign(process.env, saved);
  }
}

/**
 * The routes the R13 gate lists as still passed to TypeScript (typescript-owners.json), a `*` filled
 * in. Some may be the core's by now; with no TypeScript server each gets the core's answer or the 503.
 */
function gateRoutes(): { method: string; path: string; upgrade: boolean }[] {
  const owners = JSON.parse(read('tests/contract/typescript-owners.json')) as { owners: Record<string, string> };
  return Object.keys(owners.owners).map(route => {
    const [method, raw] = route.split(' ');
    const routePath = raw.replace(/\*$/, 'x').replace(/:[a-z]+/gi, 'x');
    return method === 'WS' ? { method: 'GET', path: routePath, upgrade: true } : { method, path: routePath, upgrade: false };
  });
}

/** One raw HTTP/1.1 exchange with the user's key (an upgrade asked for when `upgrade`): its status and body. */
function exchange(port: number, key: string, route: { method: string; path: string; upgrade: boolean }, extra = ''): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const upgrade = route.upgrade ? 'Connection: Upgrade, close\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' : 'Connection: close\r\n';
      const body = route.method === 'POST' ? '{}' : '';
      socket.end(`${route.method} ${route.path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nx-podcode-user: ${key}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n${extra}${upgrade}\r\n${body}`);
    });
    let out = '';
    socket.on('data', chunk => { out += String(chunk); });
    socket.on('error', reject);
    socket.on('close', () => {
      const [head, ...rest] = out.split('\r\n\r\n');
      resolve({ status: Number(head.split(' ')[1] ?? 0), body: rest.join('\r\n\r\n') });
    });
    socket.setTimeout(10_000, () => socket.destroy());
  });
}

/** Main's socket to the browser bridge (electron/bridge.ts): its token, no Origin. 'open', or the status it was refused with. */
function openBridge(port: number, token: string): Promise<'open' | number> {
  return new Promise(resolve => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/browser-bridge`, { headers: { 'x-podcode-bridge': token } });
    socket.once('open', () => { socket.close(); resolve('open'); });
    socket.once('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); socket.terminate(); });
    socket.once('error', () => resolve(0));
  });
}

/** A process's argv and environment as ps shows them (BSD ps: `eww`). */
function argvAndEnv(pid: number): string {
  try { return execFileSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }); } catch { return ''; }
}

/** The command lines of a process's children (ps), so a test sees what the core started. */
function children(pid: number): string[] {
  try { return execFileSync('ps', ['-A', '-o', 'ppid=,command='], { encoding: 'utf8' }).split('\n').map(l => l.trim()).filter(l => l.startsWith(`${pid} `)).map(l => l.slice(String(pid).length + 1)); } catch { return []; }
}

test('alone: the core answers /api/health and /api/state with no TypeScript server, a 503 for the rest, and frees its lock on exit', { skip: skip || process.platform === 'win32', timeout: 90_000 }, async () => {
  const { dir, env } = home({ core: 'rust', server: 'none' });
  const { core, key, port, log } = await startAlone(dir, env);
  try {
    assert.match(key, /^[0-9a-f]{64}$/, 'main took the key over the channel');
    assert.ok(log.some(l => /podcode-core listening on 127\.0\.0\.1:\d+ \(front door, no TypeScript server behind it;/.test(l)), log.join('\n'));
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(((await health.json()) as { ok?: unknown }).ok, true, 'what main\'s serverAnswers() waits for');
    const state = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-podcode-user': key } });
    assert.equal(state.status, 200);
    assert.ok(Array.isArray(((await state.json()) as { agents?: unknown }).agents), 'the core\'s own state');
    // What still went to TypeScript: the core's own answer by now, or the 503 naming it; never a 502.
    for (const route of gateRoutes()) {
      const { status, body } = await exchange(port, key, route);
      assert.notEqual(status, 502, `${route.method} ${route.path}: ${body}`);
      if (status === 503 && body.includes('no TypeScript server')) assert.deepEqual(JSON.parse(body), { error: 'no TypeScript server behind podcode-core', route: `${route.method} ${route.path}` });
    }
    assert.deepEqual(children(core.pid).filter(c => /server[\\/]index|node /.test(c)), [], 'no TypeScript server process');
    assert.ok(fs.existsSync(path.join(dir, RUST_LOCK_FILE)), 'the core holds the data dir');
  } finally {
    await core.stop(4000);
  }
  // Main's quit: the channel's end stops the core, and the lock goes with it (a relaunch finds the dir free).
  assert.equal(fs.existsSync(path.join(dir, RUST_LOCK_FILE)), false);
});

test('alone: an --upstream port given anyway is never used: no route, renderer error or bridge token lookup reaches it', { skip: skip || process.platform === 'win32', timeout: 90_000 }, async () => {
  const { dir, env } = home({ core: 'rust', server: 'none' });
  const reached: string[] = [];
  const squatter = http.createServer((req, res) => { reached.push(`${req.method} ${req.url}`); res.end('{}'); });
  squatter.on('upgrade', (req, socket: net.Socket) => { reached.push(`UPGRADE ${req.url}`); socket.destroy(); });
  await new Promise<void>(resolve => squatter.listen(0, '127.0.0.1', resolve));
  const { core, key, port, channel } = await startAlone(dir, env, (squatter.address() as net.AddressInfo).port);
  try {
    for (const route of gateRoutes()) await exchange(port, key, route);
    // The core's own calls to TypeScript: the renderer error main sends (posted with the user's key),
    // and the bridge token lookup a /browser-bridge socket starts (with the run key).
    channel().notify({ type: 'podcode:renderer-error', error: { kind: 'uncaught', message: 'boom', at: '2026-12-11T00:00:00Z' } } as Payload);
    await exchange(port, key, { method: 'GET', path: '/browser-bridge', upgrade: true }, `x-podcode-bridge: ${'b'.repeat(64)}\r\n`);
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-podcode-user': key } })).status, 200);
    assert.deepEqual(reached, [], 'not a request, key or token');
  } finally {
    await core.stop(4000);
    squatter.closeAllConnections();
    await new Promise<void>(resolve => squatter.close(() => resolve()));
  }
});

test('alone: main\'s bridge token reaches the core over the channel alone, and the bridge opens with it (ACH-476)', { skip: skip || process.platform === 'win32', timeout: 90_000 }, async () => {
  const { dir, env } = home({ core: 'rust', server: 'none' });
  const bridgeToken = randomBytes(32).toString('hex');
  const { core, port, log } = await startAlone(dir, env, NO_TYPESCRIPT, bridgeToken);
  try {
    assert.equal(await openBridge(port, bridgeToken), 'open', 'main opens the bridge with its token');
    assert.equal(await openBridge(port, 'f'.repeat(64)), 403, 'a wrong token');
    assert.equal(await openBridge(port, bridgeToken.slice(1)), 403, 'part of it');
    // It never left the channel: no file, not in the core's argv or environment, not in its output.
    assert.equal(fs.existsSync(path.join(dir, 'browser-bridge.token')), false, 'no token file');
    const seen = argvAndEnv(core.pid);
    assert.ok(seen.includes('podcode-core'), `ps shows the core: ${seen.slice(0, 200)}`);
    assert.ok(seen.includes(`PODCODE_HOME=${dir}`), 'ps shows its environment too, so the check below covers it');
    assert.equal(seen.includes(bridgeToken), false, 'not in argv or env');
    assert.equal(log.join('\n').includes(bridgeToken), false, 'not in its output');
  } finally {
    await core.stop(4000);
  }
});

test('behind TypeScript too (the switch off), main\'s token is the core\'s and TypeScript is never asked for one (ACH-476)', { skip: skip || process.platform === 'win32', timeout: 90_000 }, async () => {
  const { dir, env } = home({ core: 'rust', server: 'behind' });
  const asked: string[] = [];
  const typescript = http.createServer((req, res) => { asked.push(`${req.method} ${req.url}`); res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: 'e'.repeat(64) })); });
  await new Promise<void>(resolve => typescript.listen(0, '127.0.0.1', resolve));
  const bridgeToken = randomBytes(32).toString('hex');
  const { core, port } = await startAlone(dir, env, (typescript.address() as net.AddressInfo).port, bridgeToken);
  try {
    assert.equal(await openBridge(port, bridgeToken), 'open');
    assert.equal(await openBridge(port, 'e'.repeat(64)), 403, 'not the token TypeScript would say');
    assert.deepEqual(asked.filter(a => a.includes('bridge-token')), [], 'TypeScript was never asked for the token');
  } finally {
    await core.stop(4000);
    typescript.closeAllConnections();
    await new Promise<void>(resolve => typescript.close(() => resolve()));
  }
});

for (const switches of [undefined, { core: 'rust' }, { core: 'rust', server: 'none' }, { core: 'ts' }, { core: 'rust', server: 'behind' }]) test(`the server mode starts no TypeScript server for ${JSON.stringify(switches) ?? 'a missing rust.json'} (ACH-506), answers /api/health, and TERM ends it`, { skip: skip || process.platform === 'win32', timeout: 90_000 }, async () => {
  const { dir, env } = home(switches);
  const port = await freePort();
  const stale = switches?.core === 'ts' || switches?.server === 'behind';
  const child = spawn(BINARY, [], { cwd: stale ? dir : ROOT, env: { ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', chunk => { out += String(chunk); });
  child.stderr.on('data', chunk => { out += String(chunk); });
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  try {
    const until = Date.now() + 20_000;
    while (!/podcode-core listening on 127\.0\.0\.1:/.test(out)) {
      assert.ok(Date.now() < until, `it listens: ${out}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.match(out, /no TypeScript server behind the front door \(rust\.json: "server": "none"\)/);
    if (stale) {
      assert.match(out, /ignoring TypeScript rollback because server\/index\.ts is absent/);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, RUST_SWITCHES_FILE), 'utf8')), switches);
    }
    // No main started it and no TypeScript server writes the bridge token: the core does, as TypeScript would (ACH-476).
    const file = path.join(dir, 'browser-bridge.token');
    const own = fs.readFileSync(file, 'utf8');
    assert.match(own, /^[0-9a-f]{64}$/);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'readable by this user alone');
    assert.equal(await openBridge(port, own), 'open', 'a main that did not start it opens the bridge with it');
    assert.equal(await openBridge(port, 'f'.repeat(64)), 403);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
    assert.deepEqual(children(child.pid!).filter(c => /server[\\/]index|node /.test(c)), [], 'no node server/index.ts');
  } finally {
    child.kill('SIGTERM');
  }
  assert.equal(await exited, 0);
});

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { CoreChannel, type Payload } from '../electron/core-protocol.ts';
import { CORE_BINARY, NO_TYPESCRIPT, freePort, startFrontDoor, type CoreSidecar } from '../electron/coreSidecar.ts';
import { DEFAULT_SWITCHES, readRustSwitches, RUST_LOCK_FILE, RUST_SWITCHES_FILE, typescriptServer } from '../server/rustSwitches.ts';
import { tempDir } from './helpers.ts';

// ACH-447 (R13c): rust.json's "server": "none" under "core": "rust" runs podcode-core alone. Electron
// main starts no TypeScript server, gives no stdin line, and quitting stops the core itself. The live
// cases start the release core as main does (startFrontDoor, the desktop channel, upstream 0) with no
// Electron and no window (ALL-D20): they stand in for a launched app.

const ROOT = path.resolve(import.meta.dirname, '..');
const BINARY = path.join(ROOT, 'rust', 'target', 'release', CORE_BINARY);
const skip = fs.existsSync(BINARY) ? false : `No Rust build at ${path.relative(ROOT, BINARY)} (npm run build:core).`;
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('rust.json "server": "none" counts only under the Rust core, as switches.rs reads it', () => {
  const dir = tempDir('core-only-switches');
  const write = (value: unknown) => { fs.writeFileSync(path.join(dir, RUST_SWITCHES_FILE), JSON.stringify(value)); return readRustSwitches(dir); };
  assert.equal(DEFAULT_SWITCHES.server, 'ts', 'the default keeps the TypeScript server');
  assert.equal(typescriptServer(readRustSwitches(dir)), true, 'no rust.json: as today');
  assert.equal(typescriptServer(write({ core: 'rust' })), true, 'no server key: as today');
  const alone = write({ core: 'rust', server: 'none' });
  assert.deepEqual([alone.server, typescriptServer(alone), alone.warning], ['none', false, undefined]);
  const tsCore = write({ core: 'ts', server: 'none' });
  assert.equal(typescriptServer(tsCore), true, 'the TypeScript core needs its server');
  assert.match(tsCore.warning ?? '', /"server": "none" counts only with "core": "rust"; the TypeScript server still starts/);
  assert.equal(typescriptServer(write({ server: 'none' })), true, 'core defaults to ts');
  for (const other of ['ts', 'off', 'None', '', 0, null]) assert.equal(typescriptServer(write({ core: 'rust', server: other })), true, `${JSON.stringify(other)} is not none`);
  // The switches tests in other files build switches without the key: it may be left out.
  assert.equal(typescriptServer({ core: 'rust' }), true);
});

test('wiring: main starts the core alone with "server": "none", and quitting and the updater stop the core', () => {
  const main = read('electron/main.ts');
  // The decision is read where the core starts, from the same rust.json, and its upstream is none.
  assert.match(main, /withServer = typescriptServer\(switches\);\n[^\n]*\n  const upstream = withServer \? await freePort\(\) : NO_TYPESCRIPT;/);
  assert.match(main, /  if \(withServer\) startServer\(\);\n  else startCoreAlone\(\);\n\}/);
  // Alone: no server child, no stdin line, no bridge socket; the window opens once the core answers.
  const alone = main.slice(main.indexOf('function startCoreAlone'), main.indexOf('\n}\n', main.indexOf('function startCoreAlone')));
  assert.doesNotMatch(alone, /startServer|tellServer|spawn\(|bridge\.useSocket/);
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
  fs.writeFileSync(path.join(dir, RUST_SWITCHES_FILE), JSON.stringify(switches));
  const scratchHome = tempDir('core-only-home');
  return { dir, env: { PATH: '/usr/bin:/bin', HOME: scratchHome, PODCODE_HOME: dir } };
}

/** startFrontDoor as electron/main.ts calls it, over the desktop channel; resolves with the key main took. */
async function startAlone(dir: string, env: Record<string, string>, upstreamPort = NO_TYPESCRIPT): Promise<{ core: CoreSidecar; key: string; port: number; log: string[]; channel: () => CoreChannel }> {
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
          if (payload.type === 'podcode:user-token' && typeof payload.token === 'string') { key = payload.token; reply({ type: 'podcode:user-token', ok: true }); }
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

test('the server mode starts no TypeScript server with "server": "none", answers /api/health, and TERM ends it', { skip: skip || process.platform === 'win32', timeout: 90_000 }, async () => {
  const { dir, env } = home({ core: 'rust', server: 'none' });
  const port = await freePort();
  const child = spawn(BINARY, [], { cwd: ROOT, env: { ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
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
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
    assert.deepEqual(children(child.pid!).filter(c => /server[\\/]index|node /.test(c)), [], 'no node server/index.ts');
  } finally {
    child.kill('SIGTERM');
  }
  assert.equal(await exited, 0);
});

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { CoreChannel, type Payload } from '../electron/core-protocol.ts';
import { CORE_BINARY, freePort, startFrontDoor } from '../electron/coreSidecar.ts';
import { tempDir } from './helpers.ts';

// ACH-397 (R13a): Electron main's side of the desktop channel (electron/core-protocol.ts) against a
// real podcode-core started with --desktop-channel over pipes, as main starts it, with no Electron:
// the core makes the user's key and nothing binds before main took it; main asks for it again; the
// channel's end stops the core.

const ROOT = path.resolve(import.meta.dirname, '..');
const BINARY = path.join(ROOT, 'rust', 'target', 'release', CORE_BINARY);
const skip = fs.existsSync(BINARY) ? false : `No Rust build at ${path.relative(ROOT, BINARY)} (npm run build:core).`;

/** A stand-in TypeScript server behind the front door. */
async function upstream(): Promise<{ port: number; close(): Promise<void> }> {
  const server = http.createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as net.AddressInfo).port, close: () => new Promise(resolve => server.close(() => resolve())) };
}

const bound = (port: number) => new Promise<boolean>(resolve => {
  const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); });
  socket.on('error', () => resolve(false));
});

function start(publicPort: number, upstreamPort: number, home: string) {
  const child: ChildProcess = spawn(BINARY, ['--port', String(publicPort), '--upstream', String(upstreamPort), '--data-dir', home, '--desktop-channel'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += String(chunk); });
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  return { child, exited, stderr: () => stderr };
}

/**
 * A test's cleanup: main's pipe ends (the channel's end stops the core), and a core that is still
 * there is killed outright, so a failed assertion never leaves it holding the test file open (ACH-421).
 */
function stop(core: ReturnType<typeof start>): void {
  core.child.stdin?.end();
  if (core.child.exitCode === null && core.child.signalCode === null) core.child.kill('SIGKILL');
}

/** Main's answer to the core's keys: both 64 hex digits, and not the same. */
function takeKeys(payload: Payload): { token: string; relayKey: string } {
  const token = String(payload.token);
  const relayKey = String(payload.relayKey);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.match(relayKey, /^[0-9a-f]{64}$/, 'the relay key comes with the user\'s key (ACH-421)');
  assert.notEqual(relayKey, token);
  return { token, relayKey };
}

test('the core publishes its key over the channel before it binds, answers it again, and stops at the channel\'s end', { skip, timeout: 30_000 }, async () => {
  const ts = await upstream();
  const publicPort = await freePort();
  const core = start(publicPort, ts.port, tempDir('core-protocol'));
  let keyFrom: ((token: string) => void) | null = null;
  const published = new Promise<string>(resolve => { keyFrom = resolve; });
  let ack: (() => void) | null = null;
  const channel = new CoreChannel(core.child.stdout!, core.child.stdin!, {
    request(payload, reply) {
      if (payload.type !== 'podcode:user-token') return;
      keyFrom!(takeKeys(payload).token);
      // Main installs its header hook, then acknowledges: hold the answer to see nothing binds meanwhile.
      ack = () => reply({ type: 'podcode:user-token', ok: true, id: payload.id });
    },
  });
  try {
    const key = await published;
    assert.match(key, /^[0-9a-f]{64}$/, 'a fresh key, 64 lowercase hex digits');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(await bound(publicPort), false, 'nothing listens before main took the key');
    ack!();
    const until = Date.now() + 10_000;
    while (!(await bound(publicPort))) {
      assert.ok(Date.now() < until, `the front door listens once the key was taken: ${core.stderr()}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    // The line comes once the services started, a moment after the port accepts: under the Rust core
    // (the default since ACH-350) the families boot in between (Rhea on ACH-350).
    while (!/podcode-core listening on 127\.0\.0\.1:/.test(core.stderr())) {
      assert.ok(Date.now() < until, `the listening line on stderr: stdout is the protocol alone: ${core.stderr()}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const health = await (await fetch(`http://127.0.0.1:${publicPort}/__core/health`)).json() as { keyed: boolean };
    assert.equal(health.keyed, true, 'the front door holds the key it published');
    // A reloaded window: main asks again and gets the same key.
    const again = await channel.request({ type: 'podcode:user-token?' } as Payload, 3000);
    assert.equal(again.token, key);
    // The renderer error is an event; the channel stays up.
    channel.notify({ type: 'podcode:renderer-error', error: null } as Payload);
    assert.equal((await channel.request({ type: 'podcode:user-token?' } as Payload, 3000)).token, key);
    // Main gone: the channel's end stops the core.
    core.child.stdin!.end();
    assert.equal(await core.exited, 0);
    await channel.closed();
  } finally {
    stop(core);
    await ts.close();
  }
});

test('a SIGTERM stops the core while main\'s pipe is still open, and its lock file goes with it (ACH-421)', { skip, timeout: 30_000 }, async () => {
  const ts = await upstream();
  const publicPort = await freePort();
  const home = tempDir('core-protocol-term');
  const core = start(publicPort, ts.port, home);
  new CoreChannel(core.child.stdout!, core.child.stdin!, {
    request(payload, reply) { if (payload.type === 'podcode:user-token') reply({ type: 'podcode:user-token', ok: true, id: payload.id }); },
  });
  try {
    const until = Date.now() + 10_000;
    while (!(await bound(publicPort))) {
      assert.ok(Date.now() < until, `the core listens: ${core.stderr()}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(fs.existsSync(path.join(home, 'rust-core.lock')), 'it holds the data folder\'s lock');
    core.child.kill('SIGTERM');
    const code = await Promise.race([core.exited, new Promise(resolve => setTimeout(() => resolve('still running'), 5000))]);
    assert.equal(code, 0, 'stopped, its pipe from main still open');
    assert.equal(fs.existsSync(path.join(home, 'rust-core.lock')), false, 'the lock file went with it');
  } finally {
    stop(core);
    await ts.close();
  }
});

test('a key main does not take stops the core before it ever binds', { skip, timeout: 30_000 }, async () => {
  const ts = await upstream();
  const publicPort = await freePort();
  const core = start(publicPort, ts.port, tempDir('core-protocol-refused'));
  new CoreChannel(core.child.stdout!, core.child.stdin!, {
    request(payload, reply) { reply({ type: String(payload.type), ok: false, id: payload.id }); },
  });
  try {
    assert.equal(await core.exited, 1);
    assert.match(core.stderr(), /did not take the user's key/);
    assert.equal(await bound(publicPort), false);
  } finally {
    stop(core);
    await ts.close();
  }
});

test('a main slow to take the key is waited for, as TypeScript waits for its stdin line; nothing binds meanwhile, and a main that goes away ends the core (ACH-490)', { skip, timeout: 30_000 }, async () => {
  const ts = await upstream();
  const publicPort = await freePort();
  const core = start(publicPort, ts.port, tempDir('core-protocol-slow'));
  const main: { answer?: () => void } = {};
  new CoreChannel(core.child.stdout!, core.child.stdin!, {
    request(payload, reply) { if (payload.type === 'podcode:user-token') main.answer = () => reply({ type: 'podcode:user-token', ok: true }); },
  });
  try {
    // Past the 3 s seal deadline it once had: still waiting for main, not gone and not bound.
    await new Promise(resolve => setTimeout(resolve, 3500));
    assert.ok(main.answer, 'the core asked');
    assert.equal(core.child.exitCode, null, `still waiting for main: ${core.stderr()}`);
    assert.equal(await bound(publicPort), false, 'nothing binds before main took the key');
    main.answer();
    const until = Date.now() + 10_000;
    while (!(await bound(publicPort))) {
      assert.ok(Date.now() < until, `it binds once main answers: ${core.stderr()}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  } finally {
    stop(core);
  }
  // A main that goes away without answering: no key, no core.
  const gonePort = await freePort();
  const gone = start(gonePort, ts.port, tempDir('core-protocol-gone'));
  let asked = false;
  new CoreChannel(gone.child.stdout!, gone.child.stdin!, { request() { asked = true; } });
  try {
    const until = Date.now() + 10_000;
    while (!asked) { assert.ok(Date.now() < until, 'the core asked'); await new Promise(resolve => setTimeout(resolve, 50)); }
    gone.child.stdin!.end();
    assert.equal(await gone.exited, 1);
    assert.match(gone.stderr(), /did not take the user's key/);
    assert.equal(await bound(gonePort), false);
  } finally {
    stop(gone);
    await ts.close();
  }
});

test('a core waiting for main\'s answer still stops on a SIGTERM, having bound nothing (ACH-490)', { skip, timeout: 30_000 }, async () => {
  const ts = await upstream();
  const publicPort = await freePort();
  const home = tempDir('core-protocol-term');
  const core = start(publicPort, ts.port, home);
  let asked = false;
  new CoreChannel(core.child.stdout!, core.child.stdin!, { request() { asked = true; } });
  try {
    const until = Date.now() + 10_000;
    while (!asked) { assert.ok(Date.now() < until, 'the core asked'); await new Promise(resolve => setTimeout(resolve, 50)); }
    assert.ok(fs.existsSync(path.join(home, 'rust-core.lock')), 'startup holds the data folder lock');
    core.child.kill('SIGTERM');
    const code = await Promise.race([core.exited, new Promise(resolve => setTimeout(() => resolve('still running'), 3000))]);
    assert.equal(code, 0, 'it cleans up promptly, never waiting on main past a TERM (ACH-519)');
    assert.equal(fs.existsSync(path.join(home, 'rust-core.lock')), false, 'startup TERM releases the lock');
    assert.equal(await bound(publicPort), false);
  } finally {
    stop(core);
    await ts.close();
  }
});

test('main\'s own start timeout ends a core whose key main never took: it rejects, the core is gone, nothing bound (ACH-490)', { skip, timeout: 30_000 }, async () => {
  const ts = await upstream();
  const publicPort = await freePort();
  const home = tempDir('core-protocol-main-timeout');
  try {
    await assert.rejects(startFrontDoor({ binary: BINARY, publicPort, upstreamPort: ts.port, dataDir: home, timeoutMs: 1500, channel: (from, to) => void new CoreChannel(from, to, { request() {} }) }), /did not start in time/);
    assert.equal(await bound(publicPort), false);
    // Rejected only once the core exited (startCoreSidecar stops it first): no process holds this data
    // folder. Windows has no `ps`, and no portable way to read another process's command line without
    // PowerShell: there the check is left out, the rest of the case runs (ACH-496).
    if (process.platform !== 'win32') {
      const left = execFileSync('ps', ['-A', '-o', 'command='], { encoding: 'utf8' }).split('\n').filter(line => line.includes(home));
      assert.deepEqual(left, []);
    }
  } finally {
    await ts.close();
  }
});

test('a frame outside the protocol closes main\'s side, and its pending calls fail', async () => {
  const { PassThrough } = await import('node:stream');
  const from = new PassThrough();
  const to = new PassThrough();
  const channel = new CoreChannel(from, to, { request() {} });
  const asked = channel.request({ type: 'podcode:user-token?' } as Payload, 5000);
  const sent = JSON.parse(String(to.read()).trim());
  assert.deepEqual(sent, { v: 1, kind: 'request', id: 'main-1', payload: { type: 'podcode:user-token?' } }, 'main-N ids, the id in the envelope only');
  // A late reply for another channel is ignored; then a payload carrying its own id closes the channel.
  from.write(`${JSON.stringify({ v: 1, kind: 'reply', id: 'main-1', payload: { type: 'podcode:secret', ok: true } })}\n`);
  from.write(`${JSON.stringify({ v: 1, kind: 'event', payload: { type: 'podcode:lan', id: 'x' } })}\n`);
  await assert.rejects(asked, /desktop channel closed/);
  assert.match((await channel.closed()).message, /outside the protocol/);
});

test('the server\'s LAN and sealing messages reach main through the core with the user\'s key, and the renderer error reaches the server', { skip, timeout: 30_000 }, async () => {
  // A stand-in TypeScript server that records what the core tells it.
  const told: { path: string; key: unknown; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => { told.push({ path: req.url ?? '', key: req.headers['x-podcode-user'], body }); res.writeHead(204); res.end(); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const publicPort = await freePort();
  const home = tempDir('core-protocol-relay');
  fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ server: 'behind' })); // ACH-506: the TS relay control.
  const core = start(publicPort, (server.address() as net.AddressInfo).port, home);
  const events: Payload[] = [];
  let key = '';
  let relayKey = '';
  const channel = new CoreChannel(core.child.stdout!, core.child.stdin!, {
    request(payload, reply) {
      if (payload.type === 'podcode:user-token') { ({ token: key, relayKey } = takeKeys(payload)); reply({ type: 'podcode:user-token', ok: true }); return; }
      // Main's sealing, as answerSecret answers: the id put back here, moved out again by the channel.
      if (payload.type === 'podcode:secret') reply({ type: 'podcode:secret', id: payload.id, ok: true, data: `sealed:${String(payload.data)}` });
      // Main's LAN check, as lanRelays.handle answers a probe.
      if (payload.type === 'podcode:lan' && payload.op === 'probe') reply({ type: 'podcode:lan', id: payload.id, ok: true, status: { state: 'granted', checkedAt: 1 } });
    },
    event(payload) { events.push(payload); },
  });
  try {
    const until = Date.now() + 10_000;
    while (!(await bound(publicPort))) {
      assert.ok(Date.now() < until, `the core listens: ${core.stderr()}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const relay = (body: unknown, withKey = true, withRelay = true) => fetch(`http://127.0.0.1:${publicPort}/__core/desktop`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(withKey ? { 'x-podcode-user': key } : {}), ...(withRelay ? { 'x-podcode-relay': relayKey } : {}) }, body: JSON.stringify(body) });
    // Sealing: a request with its id, answered by main, the id back on the reply.
    const sealed = await relay({ type: 'podcode:secret', id: 'srv-1', op: 'seal', data: 'token-1' });
    assert.equal(sealed.status, 200);
    assert.deepEqual(await sealed.json(), { type: 'podcode:secret', id: 'srv-1', ok: true, data: 'sealed:token-1' });
    // A LAN request (the Local Network check): answered by main, the id back on the reply.
    const probed = await relay({ type: 'podcode:lan', id: 'srv-2', op: 'probe', fresh: true });
    assert.deepEqual([probed.status, await probed.json()], [200, { type: 'podcode:lan', id: 'srv-2', ok: true, status: { state: 'granted', checkedAt: 1 } }]);
    // A LAN event (the paired machines): no id, no answer; main gets it.
    const machines = await relay({ type: 'podcode:lan', op: 'machines', machines: [] });
    assert.equal(machines.status, 204);
    const until2 = Date.now() + 5000;
    while (!events.length) { assert.ok(Date.now() < until2, 'main got the LAN event'); await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.deepEqual(events[0], { type: 'podcode:lan', op: 'machines', machines: [] });
    // Only the server main started can ask: the user's key, and only LAN and sealing messages.
    assert.equal((await relay({ type: 'podcode:secret', id: 'x', op: 'seal', data: 'y' }, false)).status, 403);
    // A window's request carries the user's key (main adds it), never the relay key: no sealing, opening or LAN for it (ACH-421).
    for (const message of [{ type: 'podcode:secret', id: 'w1', op: 'open', data: 'sealed:token-1' }, { type: 'podcode:secret', id: 'w2', op: 'seal', data: 'y' }, { type: 'podcode:lan', id: 'w3', op: 'probe', fresh: true }]) {
      const refused = await relay(message, true, false);
      assert.equal(refused.status, 403, `${message.type} ${message.op} without the relay key`);
      assert.match(((await refused.json()) as { error: string }).error, /relay key/);
    }
    const wrong = await fetch(`http://127.0.0.1:${publicPort}/__core/desktop`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-podcode-user': key, 'x-podcode-relay': key }, body: JSON.stringify({ type: 'podcode:secret', id: 'w4', op: 'open', data: 'z' }) });
    assert.equal(wrong.status, 403, 'the user\'s key in the relay key\'s place');
    assert.equal((await relay({ type: 'podcode:user-token', id: 'x' })).status, 400);
    // The renderer error: main to the core, the core to the server with the key.
    channel.notify({ type: 'podcode:renderer-error', error: { kind: 'uncaught', message: 'boom', at: '2026-12-10T00:00:00Z' } } as Payload);
    const until3 = Date.now() + 5000;
    while (!told.some(t => t.path === '/api/internal/renderer-error')) { assert.ok(Date.now() < until3, 'the server was told'); await new Promise(resolve => setTimeout(resolve, 20)); }
    const errorTold = told.find(t => t.path === '/api/internal/renderer-error')!;
    assert.equal(errorTold.key, key, 'with the user\'s key');
    assert.deepEqual(JSON.parse(errorTold.body), { error: { kind: 'uncaught', message: 'boom', at: '2026-12-10T00:00:00Z' } });
    core.child.stdin!.end();
    assert.equal(await core.exited, 0);
  } finally {
    stop(core);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

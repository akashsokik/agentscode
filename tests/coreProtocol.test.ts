import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { CoreChannel, type Payload } from '../electron/core-protocol.ts';
import { CORE_BINARY, freePort } from '../electron/coreSidecar.ts';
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
      keyFrom!(String(payload.token));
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
    assert.match(core.stderr(), /podcode-core listening on 127\.0\.0\.1:/, 'the listening line on stderr: stdout is the protocol alone');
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
    core.child.kill();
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
    core.child.kill();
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

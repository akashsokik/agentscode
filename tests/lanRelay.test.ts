import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import test from 'node:test';
import { LanRelays } from '../electron/lanRelay.ts';
import { LAN_MESSAGE, type LanMachine, type LanReply } from '../shared/desktopMessages.ts';
import { parentPortLan } from '../server/lanClient.ts';

// ACH-89: the desktop app's main process opens LAN connections for the server through loopback
// relays, so macOS counts them as PodCode (com.agentscode.app), not the PodCode Helper. Here the
// paired machine's LAN address is sent to a server on 127.0.0.1 by the injected connect.

const MINI: LanMachine = { id: 'mach_0a1b2c3d', host: '192.168.0.200', port: 4330, active: true };

async function serve(onSocket: (socket: net.Socket) => void) {
  const server = net.createServer(onSocket);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  return { server, port: (server.address() as net.AddressInfo).port, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

const echo = () => serve(socket => socket.pipe(socket));

/** Relays whose LAN addresses go to local servers: `routes` maps host:port to a 127.0.0.1 port. */
function relays(routes: Record<string, number>, options: { idleMs?: number } = {}) {
  const lan = new LanRelays({
    idleMs: options.idleMs ?? 60_000,
    connect: (host, port) => {
      const local = routes[`${host}:${port}`];
      if (local) return net.connect({ host: '127.0.0.1', port: local });
      // An address nobody answers on: refused at once.
      return net.connect({ host: '127.0.0.1', port: 9 });
    },
  });
  return lan;
}

/** A relay as open() gives it: its port, and the secret each connection must open with. */
type Opened = { port: number; secret: Buffer };

/** Connect to a relay, sending its secret first (as the server does), or to a bare port. */
function connectTo(to: number | Opened, host = '127.0.0.1'): Promise<net.Socket> {
  const port = typeof to === 'number' ? to : to.port;
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    if (typeof to !== 'number') socket.write(to.secret);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

/** Send a line through a socket and read the same back. */
function roundTrip(socket: net.Socket, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = '';
    socket.on('data', chunk => {
      got += chunk;
      if (got.length >= text.length) resolve(got);
    });
    socket.once('error', reject);
    socket.write(text);
  });
}

/** Whether a fresh connection (with the right secret) is refused or cut off without carrying anything. */
async function refused(port: Opened): Promise<boolean> {
  try {
    const socket = await connectTo(port);
    return await new Promise<boolean>(resolve => {
      socket.once('close', () => resolve(true));
      socket.once('data', () => resolve(false));
      socket.write('ping');
      setTimeout(() => resolve(false), 500).unref();
    });
  } catch {
    return true;
  }
}

test('only a paired machine at its own private address, or a pairing link\'s private address, is relayed', async () => {
  const target = await echo();
  const lan = relays({ '192.168.0.200:4330': target.port });
  try {
    lan.setMachines([MINI, { id: 'mach_99999999', host: '10.0.0.5', port: 4330, active: false }]);
    const refusedTargets: [string | null, unknown, unknown][] = [
      [MINI.id, '8.8.8.8', 4330], // public
      [MINI.id, '127.0.0.1', 4320], // loopback: this Mac's own server
      [MINI.id, '192.168.0.201', 4330], // not where the machine is
      [MINI.id, '192.168.0.200', 4331],
      ['mach_ffffffff', '192.168.0.200', 4330], // not paired
      ['mach_99999999', '10.0.0.5', 4330], // revoked
      [null, '8.8.8.8', 80], // pairing, but public
      [null, '127.0.0.1', 4320],
      [null, 'localhost', 4330],
      [null, '0.0.0.0', 4330],
      [MINI.id, '192.168.0.200', 0],
      [MINI.id, '192.168.0.200', '4330'],
    ];
    for (const [id, host, port] of refusedTargets) await assert.rejects(lan.open(id, host, port), Error, `${id} ${host}:${port}`);
    assert.deepEqual(lan.openRelays(), [], 'nothing opened for a refused target');
    assert.equal(typeof (await lan.open(MINI.id, '192.168.0.200', 4330)).port, 'number');
    assert.equal(typeof (await lan.open(null, '192.168.0.200', 4330)).port, 'number', 'pairing with a private address');
  } finally {
    lan.closeAll();
    await target.close();
  }
});

test('a relay listens on 127.0.0.1 only and passes data both ways', async () => {
  const target = await echo();
  const lan = relays({ '192.168.0.200:4330': target.port });
  try {
    lan.setMachines([MINI]);
    const port = await lan.open(MINI.id, '192.168.0.200', 4330);
    assert.equal((await lan.open(MINI.id, '192.168.0.200', 4330)).port, port.port, 'the same relay again');
    const socket = await connectTo(port);
    assert.equal(await roundTrip(socket, 'hello mini'), 'hello mini');
    socket.destroy();
    // Not on any other interface of this Mac.
    const other = Object.values(os.networkInterfaces()).flat().find(i => i && !i.internal && i.family === 'IPv4');
    if (other) await assert.rejects(connectTo(port, other.address), /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/);
  } finally {
    lan.closeAll();
    await target.close();
  }
});

test('backpressure: a page that stops reading stops the relay reading from the machine', async () => {
  // A machine that writes as fast as it may: it only gets on when the bytes are taken.
  let written = 0;
  const CEILING = 256 * 1024 * 1024;
  const chunk = Buffer.alloc(64 * 1024, 1);
  const source = await serve(socket => {
    socket.on('error', () => undefined);
    const pump = () => {
      while (written < CEILING) {
        written += chunk.length;
        if (!socket.write(chunk)) return void socket.once('drain', pump);
      }
    };
    pump();
  });
  const lan = relays({ '192.168.0.200:4330': source.port });
  try {
    lan.setMachines([MINI]);
    const port = await lan.open(MINI.id, '192.168.0.200', 4330);
    const page = await connectTo(port);
    page.pause(); // never reads
    await new Promise(resolve => setTimeout(resolve, 600));
    const stalled = written;
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(written, stalled, 'the machine is held back');
    assert.ok(stalled < 64 * 1024 * 1024, `only socket buffers' worth passed: ${Math.round(stalled / 1024)} KB`);
    // Reading again lets it go on.
    let read = 0;
    page.on('data', data => { read += data.length; });
    page.resume();
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.ok(written > stalled && read > 0, 'flows again once read');
    page.destroy();
  } finally {
    lan.closeAll();
    await source.close();
  }
});

test('after a remove, a revoke or a move, the relay closes: a new connection on the old port is refused, open ones end', async () => {
  const target = await echo();
  const lan = relays({ '192.168.0.200:4330': target.port, '192.168.0.201:4330': target.port });
  try {
    for (const [what, next] of [
      ['removed', [] as LanMachine[]],
      ['revoked', [{ ...MINI, active: false }]],
      ['moved', [{ ...MINI, host: '192.168.0.201' }]],
    ] as const) {
      lan.setMachines([MINI]);
      const port = await lan.open(MINI.id, '192.168.0.200', 4330);
      const open = await connectTo(port);
      assert.equal(await roundTrip(open, 'x'), 'x');
      const ended = new Promise<void>(resolve => open.once('close', () => resolve()));
      lan.setMachines([...next]);
      await ended;
      assert.equal(await refused(port), true, `${what}: the old port`);
      assert.deepEqual(lan.openRelays(), [], what);
    }
    // A moved machine gets a relay to its new address only.
    await assert.rejects(lan.open(MINI.id, '192.168.0.200', 4330));
    assert.equal(typeof (await lan.open(MINI.id, '192.168.0.201', 4330)).port, 'number');
  } finally {
    lan.closeAll();
    await target.close();
  }
});

test('an idle relay closes and is made again on demand; a pairing relay closes when pairing is done', async () => {
  const target = await echo();
  const lan = relays({ '192.168.0.200:4330': target.port }, { idleMs: 60 });
  try {
    lan.setMachines([MINI]);
    const port = await lan.open(MINI.id, '192.168.0.200', 4330);
    // A connection held open keeps it.
    const held = await connectTo(port);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(await roundTrip(held, 'still'), 'still');
    held.destroy();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual(lan.openRelays(), [], 'idle: closed');
    assert.equal(await refused(port), true);
    const again = await lan.open(MINI.id, '192.168.0.200', 4330);
    assert.equal(await roundTrip(await connectTo(again), 'back'), 'back');

    const sent: LanReply[] = [];
    await lan.handle({ type: LAN_MESSAGE, op: 'relay', id: 'r1', machineId: null, host: '192.168.0.200', port: 4330 }, r => sent.push(r));
    assert.equal(sent[0].ok, true);
    assert.ok(lan.openRelays().some(k => k.startsWith('pair|')));
    await lan.handle({ type: LAN_MESSAGE, op: 'done', host: '192.168.0.200', port: 4330 }, r => sent.push(r));
    assert.ok(!lan.openRelays().some(k => k.startsWith('pair|')));
  } finally {
    lan.closeAll();
    await target.close();
  }
});

test('a new relay first reaches the machine, so the server learns why it cannot (EHOSTUNREACH, refused)', async () => {
  const unreachable = new LanRelays({
    connect: () => {
      const socket = new net.Socket();
      setImmediate(() => socket.emit('error', Object.assign(new Error('connect EHOSTUNREACH 192.168.0.200:4330'), { code: 'EHOSTUNREACH' })));
      return socket;
    },
  });
  unreachable.setMachines([MINI]);
  const sent: LanReply[] = [];
  await unreachable.handle({ type: LAN_MESSAGE, op: 'relay', id: 'a', machineId: MINI.id, host: MINI.host, port: MINI.port }, r => sent.push(r));
  assert.deepEqual({ ok: sent[0].ok, code: (sent[0] as { code?: string }).code }, { ok: false, code: 'EHOSTUNREACH' });
  unreachable.closeAll();

  const refusedHere = relays({});
  refusedHere.setMachines([MINI]);
  await assert.rejects(refusedHere.open(MINI.id, MINI.host, MINI.port), (err: NodeJS.ErrnoException) => err.code === 'ECONNREFUSED');
  refusedHere.closeAll();
});

test('the message channel: the server asks for relays and the Local Network check; main answers only well-formed requests', async () => {
  const target = await echo();
  const lan = new LanRelays({
    connect: () => net.connect({ host: '127.0.0.1', port: target.port }),
    probe: async fresh => ({ state: 'granted', reason: 'refused', message: fresh ? 'fresh' : 'kept', checkedAt: 1 }),
  });
  // A fake parentPort joining the server's client (server/lanClient.ts) to main's relays.
  const listeners: ((event: { data?: unknown }) => void)[] = [];
  const posted: unknown[] = [];
  const port = {
    postMessage(message: unknown) {
      posted.push(message);
      void lan.handle(message, reply => { for (const l of listeners) l({ data: reply }); });
    },
    on(_event: 'message', listener: (event: { data?: unknown }) => void) { listeners.push(listener); },
  };
  const client = parentPortLan(port, 500);
  try {
    client.machines?.([MINI]);
    const where = await client.target({ id: MINI.id, host: MINI.host, port: MINI.port });
    assert.equal(where.host, '127.0.0.1', 'the server connects to main\'s relay');
    assert.equal(where.prefix?.length, 32, 'with the relay\'s secret');
    assert.equal(await roundTrip(await connectTo({ port: where.port, secret: where.prefix! }), 'via main'), 'via main');
    await assert.rejects(client.target({ id: MINI.id, host: '8.8.8.8', port: 80 }), /private/);
    assert.equal((await client.probe(true)).message, 'fresh', 'the check runs in main');
    // Garbage is ignored, not answered.
    const replies: LanReply[] = [];
    for (const junk of [null, 42, { type: 'other' }, { type: LAN_MESSAGE, op: 'relay' }, { type: LAN_MESSAGE, op: 'machines', machines: 'x' }]) await lan.handle(junk, r => replies.push(r));
    assert.deepEqual(replies, []);
    // Main does not answer: fail (ETIMEDOUT), never connect from the server's own process.
    const silent = parentPortLan({ postMessage: () => undefined, on: () => undefined }, 50);
    await assert.rejects(silent.target({ id: MINI.id, host: MINI.host, port: MINI.port }), (err: NodeJS.ErrnoException) => err.code === 'ETIMEDOUT');
    assert.equal((await silent.probe(false)).state, 'unknown');
  } finally {
    lan.closeAll();
    await target.close();
  }
});

test('requests that arrive together for one machine share one relay; nothing is left listening', async () => {
  const target = await echo();
  const lan = relays({ '192.168.0.200:4330': target.port }, { idleMs: 60 });
  try {
    lan.setMachines([MINI]);
    const ports = await Promise.all(Array.from({ length: 5 }, () => lan.open(MINI.id, '192.168.0.200', 4330)));
    assert.equal(new Set(ports.map(p => p.port)).size, 1, 'one port');
    assert.equal(lan.openRelays().length, 1, 'one relay');
    const socket = await connectTo(ports[0]);
    assert.equal(await roundTrip(socket, 'one'), 'one');
    socket.destroy(); // an open connection keeps a relay; closed, it idles out
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.deepEqual(lan.openRelays(), []);
    assert.equal(await refused(ports[0]), true, 'idle: refused, no stray listener');
  } finally {
    lan.closeAll();
    await target.close();
  }
});

test('a connection that does not open with the relay\'s secret, in time, is dropped before main dials the machine', async () => {
  let dialed = 0;
  const target = await serve(socket => { dialed++; socket.pipe(socket); });
  const lan = new LanRelays({ connect: () => net.connect({ host: '127.0.0.1', port: target.port }), secretTimeoutMs: 150 });
  try {
    lan.setMachines([MINI]);
    const relay = await lan.open(MINI.id, MINI.host, MINI.port);
    assert.equal(relay.secret.length, 32);
    await new Promise(resolve => setTimeout(resolve, 50)); // let the echo server count the relay's first reach
    const afterReach = dialed;
    assert.equal(afterReach, 1, 'one reach when the relay was made');
    /** Connect, send `bytes` (if any), and report whether the socket was closed on us. */
    const dropped = (bytes: Buffer | null, wait = 400) => new Promise<boolean>(resolve => {
      const socket = net.connect({ host: '127.0.0.1', port: relay.port });
      let echoed = false;
      socket.on('data', () => { echoed = true; });
      socket.on('error', () => undefined);
      socket.once('connect', () => { if (bytes) socket.write(bytes); });
      socket.once('close', () => resolve(!echoed));
      setTimeout(() => { socket.destroy(); resolve(false); }, wait).unref();
    });
    const wrong = Buffer.from(relay.secret);
    wrong[31] ^= 1;
    assert.equal(await dropped(Buffer.concat([wrong, Buffer.from('GET / HTTP/1.1\r\n\r\n')])), true, 'a wrong secret');
    assert.equal(await dropped(Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r\n')), true, 'no secret, straight to HTTP');
    assert.equal(await dropped(null), true, 'nothing sent: dropped at the timeout');
    assert.equal(await dropped(relay.secret.subarray(0, 31)), true, 'a slow sender: 31 bytes, then nothing');
    assert.equal(dialed, afterReach, 'the machine was never dialed for any of them');
    // The right secret, sent in pieces with data after it in the same write, is relayed.
    const socket = net.connect({ host: '127.0.0.1', port: relay.port });
    socket.write(relay.secret.subarray(0, 10));
    await new Promise(resolve => setTimeout(resolve, 20));
    socket.write(Buffer.concat([relay.secret.subarray(10), Buffer.from('hello')]));
    assert.equal(await roundTrip(socket, ' there'), 'hello there', 'what follows the secret, and only that, reaches the machine');
    assert.equal(dialed, afterReach + 1);
    socket.destroy();
    // Another relay's secret does not open this one.
    const pairing = await lan.open(null, MINI.host, MINI.port);
    assert.notDeepEqual(pairing.secret, relay.secret, 'each relay has its own');
    assert.equal(await dropped(pairing.secret), true);
  } finally {
    lan.closeAll();
    await target.close();
  }
});

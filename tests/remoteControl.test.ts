import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parsePairingLink, type RemoteStatus } from '../shared/remote.ts';
import { createApp } from '../server/app.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { RemoteAccess } from '../server/remoteAccess.ts';
import { RemoteControl } from '../server/remoteControl.ts';
import type { RemoteBinding } from '../server/remoteServer.ts';
import { Store } from '../server/store.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';
import { tempDir } from './helpers.ts';

// ACH-85: Settings > Remote access on the local listener: off by default, the states ACH-86 shows,
// pairing links, devices and revoke. The listener is a stand-in here; tests/remoteServer.test.ts
// covers the real one.

const nic = (address: string, internal = false) => ({ address, family: address.includes(':') ? 'IPv6' : 'IPv4', internal, netmask: '', mac: '00:00:00:00:00:00', cidr: null }) as unknown as os.NetworkInterfaceInfo;
const TAILNET: NodeJS.Dict<os.NetworkInterfaceInfo[]> = { lo0: [nic('127.0.0.1', true)], en0: [nic('192.168.1.20')], utun4: [nic('100.101.102.103')] };

async function boot(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = TAILNET) {
  const dir = tempDir('remote-control');
  const store = new Store(path.join(dir, 'data'));
  store.load();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, new Hub(), { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  const access = new RemoteAccess(path.join(dir, 'data'));
  access.load();
  const made: { binding: RemoteBinding; listening: boolean; closed: boolean }[] = [];
  let failNext: string | null = null;
  const nics = { current: interfaces };
  // Never the real network: Settings' Local Network check answers from this stand-in.
  const probes: boolean[] = [];
  const localNetwork = { check: async (fresh = false) => { probes.push(fresh); return { state: 'blocked' as const, reason: 'unreachable' as const, message: 'blocked', checkedAt: 1 }; } };
  const control = new RemoteControl(access, binding => {
    const server = { binding, listening: false, closed: false };
    made.push(server);
    return {
      listen: async () => {
        if (failNext) {
          const err = Object.assign(new Error(failNext), { code: failNext });
          failNext = null;
          throw err;
        }
        server.listening = true;
      },
      close: async () => { server.listening = false; server.closed = true; },
      onError: () => undefined,
    };
  }, () => nics.current, localNetwork);
  const key = new UserKey();
  const app = createApp(manager, undefined, undefined, key, control);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = { [USER_HEADER]: key.token }) => {
    const res = await fetch(base + url, { method, headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, data: text ? JSON.parse(text) : null };
  };
  const close = async () => {
    await control.stop();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  };
  return { access, control, made, call, close, nics, probes, fail: (code: string) => { failNext = code; } };
}

test('remote access is off by default, and an empty change starts nothing', async () => {
  const h = await boot();
  try {
    const status = (await h.call('GET', '/api/remote')).data as RemoteStatus;
    assert.deepEqual({ enabled: status.enabled, state: status.state, url: status.url, error: status.error, pairing: status.pairing, devices: status.devices }, { enabled: false, state: 'off', url: null, error: null, pairing: null, devices: [] });
    assert.equal(status.port, 4330);
    assert.deepEqual(status.addresses.map(a => [a.address, a.kind, a.encrypted]), [['100.101.102.103', 'tailscale', true], ['192.168.1.20', 'lan', false]]);
    assert.equal((await h.call('PATCH', '/api/remote', {})).status, 200);
    await h.control.start();
    assert.equal(h.made.length, 0, 'no listener');
    assert.equal((await h.call('POST', '/api/remote/pairing')).status, 409, 'no pairing while off');
  } finally { await h.close(); }
});

test('turning it on binds the Tailscale address; turning it off closes the listener', async () => {
  const h = await boot();
  try {
    const on = (await h.call('PATCH', '/api/remote', { enabled: true })).data as RemoteStatus;
    assert.equal(on.state, 'listening');
    assert.equal(on.address, '100.101.102.103');
    assert.equal(on.url, 'http://100.101.102.103:4330');
    assert.deepEqual(h.made.map(m => m.binding), [{ address: '100.101.102.103', port: 4330 }]);
    // Same settings again: the same listener.
    await h.call('PATCH', '/api/remote', { enabled: true });
    assert.equal(h.made.length, 1);
    // A new port: a new listener, the old one closed.
    const moved = (await h.call('PATCH', '/api/remote', { port: 4331 })).data as RemoteStatus;
    assert.equal(moved.url, 'http://100.101.102.103:4331');
    assert.equal(h.made[0].closed, true);
    const off = (await h.call('PATCH', '/api/remote', { enabled: false })).data as RemoteStatus;
    assert.equal(off.state, 'off');
    assert.equal(h.made[1].closed, true);
    assert.deepEqual(h.access.settings(), { enabled: false, address: '100.101.102.103', port: 4331 });
  } finally { await h.close(); }
});

test('the error states Settings shows: refused address, no private address, address not here, port in use', async () => {
  const h = await boot();
  try {
    for (const address of ['0.0.0.0', '::', '127.0.0.1', '8.8.8.8', '::ffff:10.0.0.1', 'fe80::1%en0', 'mac-mini.local']) {
      const refused = await h.call('PATCH', '/api/remote', { enabled: true, address });
      assert.equal(refused.status, 400, address);
      assert.equal(refused.data.code, 'address-refused', address);
    }
    assert.equal(h.made.length, 0);
    assert.equal(h.access.settings().enabled, false, 'a refused change changes nothing');
    for (const body of [{ port: 80 }, { port: 70000 }, { port: '4330' }, { enabled: 'yes' }]) {
      assert.equal((await h.call('PATCH', '/api/remote', body)).status, 400, JSON.stringify(body));
    }

    const away = (await h.call('PATCH', '/api/remote', { enabled: true, address: '100.64.9.9' })).data as RemoteStatus;
    assert.equal(away.state, 'error');
    assert.equal(away.error?.code, 'address-not-on-machine');

    h.fail('EADDRINUSE');
    const busy = (await h.call('PATCH', '/api/remote', { address: '192.168.1.20' })).data as RemoteStatus;
    assert.equal(busy.error?.code, 'port-in-use');
    assert.match(busy.error?.message ?? '', /4330/);
    assert.equal(busy.url, null);

    // Tailscale comes up / the port frees: an empty change tries again.
    const retried = (await h.call('PATCH', '/api/remote', {})).data as RemoteStatus;
    assert.equal(retried.state, 'listening');
    assert.equal(retried.url, 'http://192.168.1.20:4330');

    h.nics.current = { lo0: [nic('127.0.0.1', true)], en5: [nic('203.0.113.9')] };
    const none = (await h.call('PATCH', '/api/remote', { address: null })).data as RemoteStatus;
    assert.equal(none.error?.code, 'no-private-address');
    assert.deepEqual(none.addresses, []);
  } finally { await h.close(); }
});

test('a pairing link is shown once, carries the code after #, expires, and is never logged or listed', async () => {
  const h = await boot();
  const printed: string[] = [];
  const saved = { log: console.log, error: console.error, warn: console.warn };
  for (const name of ['log', 'error', 'warn'] as const) console[name] = (...args: unknown[]) => { printed.push(args.map(String).join(' ')); };
  try {
    await h.call('PATCH', '/api/remote', { enabled: true });
    const made = await h.call('POST', '/api/remote/pairing');
    assert.equal(made.status, 201);
    const { link, expiresAt } = made.data as { link: string; expiresAt: number };
    const parsed = parsePairingLink(link);
    assert.ok(parsed);
    assert.deepEqual({ host: parsed.host, port: parsed.port }, { host: '100.101.102.103', port: 4330 });
    assert.match(link, /^podcode:\/\/100\.101\.102\.103:4330\/pair#[A-Za-z0-9_-]{43}$/);
    assert.ok(expiresAt > Date.now() && expiresAt <= Date.now() + 10 * 60 * 1000);
    const status = await h.call('GET', '/api/remote');
    assert.deepEqual((status.data as RemoteStatus).pairing, { expiresAt });
    assert.ok(!status.text.includes(parsed.code), 'the status never shows the code again');
    assert.ok(!printed.some(line => line.includes(parsed.code)), 'never printed');
    const redeemed = h.access.redeem(parsed.code, 'M3 laptop', '100.64.0.9');
    assert.ok(redeemed.ok);
    assert.ok(!printed.some(line => line.includes(redeemed.token)), 'the token is never printed');
    // A new link replaces the last; cancelling ends it.
    await h.call('POST', '/api/remote/pairing');
    assert.equal((await h.call('DELETE', '/api/remote/pairing')).status, 204);
    assert.equal(((await h.call('GET', '/api/remote')).data as RemoteStatus).pairing, null);
  } finally {
    Object.assign(console, saved);
    await h.close();
  }
});

test('devices are listed without secrets and revoked by id', async () => {
  const h = await boot();
  try {
    const { code } = h.access.createPairing();
    const paired = h.access.redeem(code, 'M3 laptop', '100.64.0.9');
    assert.ok(paired.ok);
    const listed = await h.call('GET', '/api/remote/devices');
    assert.deepEqual(listed.data.map((d: { id: string; name: string }) => [d.id, d.name]), [[paired.device.id, 'M3 laptop']]);
    assert.ok(!listed.text.includes(paired.token.split('.')[1]) && !listed.text.includes('secretHash'));
    assert.equal((await h.call('DELETE', `/api/remote/devices/${paired.device.id}`)).status, 204);
    assert.equal(h.access.verify(paired.token), null);
    assert.equal((await h.call('DELETE', `/api/remote/devices/${paired.device.id}`)).status, 404);
    assert.deepEqual(((await h.call('GET', '/api/remote')).data as RemoteStatus).devices, []);
  } finally { await h.close(); }
});

test('the Settings routes need the user\'s key', async () => {
  const h = await boot();
  try {
    for (const [method, url] of [['GET', '/api/remote'], ['PATCH', '/api/remote'], ['POST', '/api/remote/pairing'], ['DELETE', '/api/remote/pairing'], ['GET', '/api/remote/devices'], ['DELETE', '/api/remote/devices/x'], ['GET', '/api/remote/local-network']]) {
      const without = await h.call(method, url, method === 'GET' || method === 'DELETE' ? undefined : { enabled: true }, {});
      assert.equal(without.status, 401, `${method} ${url}`);
    }
    assert.equal(h.access.settings().enabled, false);
  } finally { await h.close(); }
});

test('two quick changes both land, in order, on one listener', async () => {
  const h = await boot();
  try {
    const [first, second] = await Promise.all([h.control.update({ port: 4331 }), h.control.update({ enabled: true })]);
    assert.equal(first.state, 'off');
    assert.equal(second.url, 'http://100.101.102.103:4331');
    assert.deepEqual(h.access.settings(), { enabled: true, address: '100.101.102.103', port: 4331 });
    assert.equal(h.made.length, 1);
  } finally { await h.close(); }
});

test('Settings reads the Local Network check on request only; ?fresh=1 checks again', async () => {
  const h = await boot();
  try {
    await h.call('GET', '/api/remote');
    await h.call('PATCH', '/api/remote', { enabled: true });
    assert.deepEqual(h.probes, [], 'never probed by the status or by turning on');
    const read = await h.call('GET', '/api/remote/local-network');
    assert.equal(read.status, 200);
    assert.deepEqual(read.data, { state: 'blocked', reason: 'unreachable', message: 'blocked', checkedAt: 1 });
    await h.call('GET', '/api/remote/local-network?fresh=1');
    assert.deepEqual(h.probes, [false, true]);
  } finally { await h.close(); }
});

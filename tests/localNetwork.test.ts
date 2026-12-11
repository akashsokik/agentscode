import assert from 'node:assert/strict';
import test from 'node:test';
import { CACHE_MS, LocalNetworkCheck, parseDefaultGateway, PROBE_PORT, stateForOutcome, type ProbeOutcome } from '../electron/localNetwork.ts';

// ACH-D124: the Local Network permission probe, with an injected connect: never the real network.

const MACOS_26 = { platform: 'darwin' as const, release: '25.6.0' };

function probe(outcome: ProbeOutcome | Error, options: { gateway?: string | null; platform?: NodeJS.Platform; release?: string } = {}) {
  let now = 1_800_000_000_000;
  const calls: { host: string; port: number }[] = [];
  const check = new LocalNetworkCheck({
    ...MACOS_26,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.release ? { release: options.release } : {}),
    gateway: async () => (options.gateway === undefined ? '192.168.0.1' : options.gateway),
    connect: async (host, port) => {
      calls.push({ host, port });
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    now: () => now,
  });
  return { check, calls, tick: (ms: number) => { now += ms; } };
}

test('errno to state: an answer from the network is granted, unreachable is blocked, the rest unknown', () => {
  const cases: [ProbeOutcome, string, string][] = [
    [{ kind: 'connected' }, 'granted', 'connected'],
    [{ kind: 'error', code: 'ECONNREFUSED' }, 'granted', 'refused'],
    [{ kind: 'error', code: 'ECONNRESET' }, 'granted', 'refused'],
    [{ kind: 'timeout' }, 'granted', 'timeout'],
    [{ kind: 'error', code: 'ETIMEDOUT' }, 'granted', 'timeout'],
    [{ kind: 'error', code: 'EHOSTUNREACH' }, 'blocked', 'unreachable'],
    [{ kind: 'error', code: 'ENETUNREACH' }, 'blocked', 'unreachable'],
    [{ kind: 'error', code: 'EHOSTDOWN' }, 'unknown', 'ambiguous'],
    [{ kind: 'error', code: 'EACCES' }, 'unknown', 'ambiguous'],
    [{ kind: 'error', code: 'EPERM' }, 'unknown', 'ambiguous'],
    [{ kind: 'error', code: 'UNKNOWN' }, 'unknown', 'ambiguous'],
  ];
  for (const [outcome, state, reason] of cases) assert.deepEqual(stateForOutcome(outcome), { state, reason }, JSON.stringify(outcome));
});

test('the probe connects to the gateway and reports the state, with a message for Settings', async () => {
  const blocked = probe({ kind: 'error', code: 'EHOSTUNREACH' });
  const result = await blocked.check.check();
  assert.equal(result.state, 'blocked');
  assert.equal(result.reason, 'unreachable');
  assert.match(result.message, /Local Network/);
  assert.deepEqual(blocked.calls, [{ host: '192.168.0.1', port: PROBE_PORT }]);
  assert.equal((await probe({ kind: 'error', code: 'ECONNREFUSED' }).check.check()).state, 'granted');
  assert.equal((await probe({ kind: 'timeout' }).check.check()).state, 'granted');
  assert.equal((await probe(new Error('boom')).check.check()).state, 'unknown', 'a failing probe is unknown');
});

test('no LAN gateway is unknown, and nothing is probed', async () => {
  for (const gateway of [null, '']) {
    const p = probe({ kind: 'connected' }, { gateway });
    assert.deepEqual([(await p.check.check()).state, (await p.check.check(true)).reason], ['unknown', 'no-gateway']);
    assert.equal(p.calls.length, 0);
  }
  const failing = new LocalNetworkCheck({ ...MACOS_26, gateway: async () => { throw new Error('no route binary'); }, connect: async () => ({ kind: 'connected' }) });
  assert.equal((await failing.check()).reason, 'no-gateway');
});

test('outside macOS 15 and later there is no permission to ask for', async () => {
  const linux = probe({ kind: 'error', code: 'EHOSTUNREACH' }, { platform: 'linux' });
  assert.deepEqual([(await linux.check.check()).state, (await linux.check.check()).reason], ['granted', 'not-macos']);
  const sonoma = probe({ kind: 'error', code: 'EHOSTUNREACH' }, { release: '23.6.0' });
  assert.deepEqual([(await sonoma.check.check()).state, (await sonoma.check.check()).reason], ['granted', 'not-required']);
  const sequoia = probe({ kind: 'error', code: 'EHOSTUNREACH' }, { release: '24.0.0' });
  assert.equal((await sequoia.check.check()).state, 'blocked');
  assert.equal(linux.calls.length + sonoma.calls.length, 0);
});

test('a result is kept briefly; fresh checks again; concurrent checks share one probe', async () => {
  const p = probe({ kind: 'connected' });
  const [a, b] = await Promise.all([p.check.check(), p.check.check()]);
  assert.equal(a, b);
  assert.equal(p.calls.length, 1, 'one probe for both');
  p.tick(CACHE_MS - 1);
  await p.check.check();
  assert.equal(p.calls.length, 1, 'kept');
  await p.check.check(true);
  assert.equal(p.calls.length, 2, 'fresh probes again');
  p.tick(CACHE_MS);
  await p.check.check();
  assert.equal(p.calls.length, 3, 'expired');
});

test('the gateway comes from the routing table, only when it is a private LAN IPv4 on a LAN interface', () => {
  const route = (gateway: string, iface = 'en0') => `   route to: default\ndestination: default\n       mask: default\n    gateway: ${gateway}\n  interface: ${iface}\n      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>\n`;
  assert.equal(parseDefaultGateway(route('192.168.0.1')), '192.168.0.1');
  assert.equal(parseDefaultGateway(route('10.0.0.1', 'en7')), '10.0.0.1');
  assert.equal(parseDefaultGateway(route('172.20.10.1', 'en0')), '172.20.10.1');
  // A default route through a VPN, a public or CGNAT gateway, an interface route, or none at all.
  assert.equal(parseDefaultGateway(route('10.8.0.1', 'utun4')), null);
  assert.equal(parseDefaultGateway(route('100.100.100.100', 'en0')), null);
  assert.equal(parseDefaultGateway(route('203.0.113.1', 'en0')), null);
  assert.equal(parseDefaultGateway(route('link#5', 'en0')), null);
  assert.equal(parseDefaultGateway(route('fe80::1%en0', 'en0')), null);
  assert.equal(parseDefaultGateway('route: writing to routing socket: not in table\n'), null);
  assert.equal(parseDefaultGateway(''), null);
});

import assert from 'node:assert/strict';
import type os from 'node:os';
import test from 'node:test';
import { candidateAddresses, checkBindAddress, hostFor } from '../electron/remoteAddress.ts';

// ACH-85: the remote listener binds only a private-network address of this Mac (docs/ACH-85-threat-model.md).

test('Tailscale and RFC 1918 addresses are allowed, with their kind and canonical form', () => {
  const allowed: [string, string, 'tailscale' | 'lan'][] = [
    ['100.64.0.1', '100.64.0.1', 'tailscale'],
    ['100.101.102.103', '100.101.102.103', 'tailscale'],
    ['100.127.255.254', '100.127.255.254', 'tailscale'],
    ['10.0.0.1', '10.0.0.1', 'lan'],
    ['10.255.255.254', '10.255.255.254', 'lan'],
    ['172.16.0.1', '172.16.0.1', 'lan'],
    ['172.31.255.254', '172.31.255.254', 'lan'],
    ['192.168.1.20', '192.168.1.20', 'lan'],
    // Tailscale's IPv6 range is allowed (decision in the threat model), in canonical form.
    ['fd7a:115c:a1e0::1', 'fd7a:115c:a1e0::1', 'tailscale'],
    ['FD7A:115C:A1E0:0:0:0:0:1', 'fd7a:115c:a1e0::1', 'tailscale'],
    ['[fd7a:115c:a1e0:ab12:4843:cd96:6258:b240]', 'fd7a:115c:a1e0:ab12:4843:cd96:6258:b240', 'tailscale'],
  ];
  for (const [input, address, kind] of allowed) {
    const check = checkBindAddress(input);
    assert.ok(check.ok, `${input} is allowed: ${check.ok ? '' : check.reason}`);
    assert.equal(check.address, address, input);
    assert.equal(check.kind, kind, input);
  }
});

test('wildcards, loopback, mapped forms, link-local, public and malformed addresses are refused', () => {
  const refused = [
    // Wildcards.
    '0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::0',
    // Loopback.
    '127.0.0.1', '127.1.2.3', '::1', '0:0:0:0:0:0:0:1',
    // IPv4-mapped, IPv4-compatible and NAT64, dotted and hex: one address in two spellings.
    '::ffff:10.0.0.1', '::ffff:100.64.0.1', '::FFFF:192.168.1.2', '::ffff:a00:1', '::ffff:6440:1', '0:0:0:0:0:ffff:a00:1',
    '::10.0.0.1', '::a00:1', '64:ff9b::a00:1', '64:ff9b::10.0.0.1',
    // Public, CGNAT edges, other private-looking ranges.
    '8.8.8.8', '1.1.1.1', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.1', '11.0.0.1', '192.169.0.1',
    // Link-local, multicast, broadcast.
    '169.254.1.1', '224.0.0.1', '255.255.255.255', 'fe80::1', 'ff02::1',
    // Other IPv6: other ULAs, the next Tailscale /48, documentation, global.
    'fd00::1', 'fc00::1', 'fd7a:115c:a1e1::1', 'fd7a:115c:a1df::1', '2001:db8::1', '2606:4700::1111',
    // Zone ids.
    'fe80::1%en0', 'fd7a:115c:a1e0::1%utun4', '100.64.0.1%en0',
    // Not plain IP literals.
    '010.0.0.1', '10.0.0.01', '10.1', '10.0.1', '10.0.0.1.', '.10.0.0.1', '0x0a000001', '167772161', '0x64.0x40.0.1',
    ' 10.0.0.1', '10.0.0.1 ', '10.0.0.1:4330', '[fd7a:115c:a1e0::1]:4330', '256.0.0.1', '10.0.0.-1',
    'localhost', 'mac-mini', 'mac-mini.tail1234.ts.net', 'http://10.0.0.1', '',
  ];
  for (const input of refused) {
    const check = checkBindAddress(input);
    assert.equal(check.ok, false, `${JSON.stringify(input)} is refused`);
    if (!check.ok) assert.ok(check.reason.length > 0);
  }
  for (const input of [null, undefined, 42, {}, ['10.0.0.1']]) assert.equal(checkBindAddress(input).ok, false, String(input));
});

test('this Mac\'s candidate addresses: refused and internal ones dropped, Tailscale first, LAN marked unencrypted', () => {
  const nic = (address: string, family: 'IPv4' | 'IPv6', internal = false) => ({ address, family, internal, netmask: '', mac: '00:00:00:00:00:00', cidr: null }) as unknown as os.NetworkInterfaceInfo;
  const interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
    lo0: [nic('127.0.0.1', 'IPv4', true), nic('::1', 'IPv6', true)],
    en0: [nic('192.168.1.20', 'IPv4'), nic('fe80::1c2b:3a4d:5e6f:7081', 'IPv6'), nic('2a02:1810::1', 'IPv6')],
    en5: [nic('203.0.113.9', 'IPv4')],
    utun4: [nic('100.101.102.103', 'IPv4'), nic('fd7a:115c:a1e0::abcd', 'IPv6')],
    bridge0: [nic('10.0.0.1', 'IPv4'), nic('10.0.0.1', 'IPv4')],
  };
  assert.deepEqual(candidateAddresses(interfaces), [
    { address: '100.101.102.103', family: 4, kind: 'tailscale', encrypted: true, interface: 'utun4' },
    { address: 'fd7a:115c:a1e0::abcd', family: 6, kind: 'tailscale', encrypted: true, interface: 'utun4' },
    { address: '192.168.1.20', family: 4, kind: 'lan', encrypted: false, interface: 'en0' },
    { address: '10.0.0.1', family: 4, kind: 'lan', encrypted: false, interface: 'bridge0' },
  ]);
  assert.deepEqual(candidateAddresses({ lo0: interfaces.lo0, en5: interfaces.en5 }), [], 'no private address');
});

test('hosts are written with IPv6 in brackets', () => {
  assert.equal(hostFor('100.64.0.7', 4330), '100.64.0.7:4330');
  assert.equal(hostFor('fd7a:115c:a1e0::1', 4330), '[fd7a:115c:a1e0::1]:4330');
});

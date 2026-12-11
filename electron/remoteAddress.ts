import net from 'node:net';
import os from 'node:os';
import type { RemoteAddressInfo } from '../shared/remote.ts';

/**
 * Which addresses the remote listener may bind (ACH-85, docs/ACH-85-threat-model.md). Only a
 * private-network address of this Mac: Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48) or a
 * private LAN (RFC 1918). Never a wildcard, loopback, link-local, mapped, public or other address,
 * and only a plain IP literal: no host name, zone id, or octal or shortened IPv4.
 *
 * Pure apart from candidateAddresses' default, so it is tested without a real 100.x interface.
 */

export type AddressKind = 'tailscale' | 'lan';

export type AddressCheck =
  | { ok: true; address: string; family: 4 | 6; kind: AddressKind }
  | { ok: false; reason: string };

/** An address of this Mac the remote listener could bind, for the Settings picker. */
export type CandidateAddress = RemoteAddressInfo;

const subnets = (family: 'ipv4' | 'ipv6', list: [string, number][]) => {
  const block = new net.BlockList();
  for (const [address, prefix] of list) block.addSubnet(address, prefix, family);
  return block;
};
const TAILSCALE_V4 = subnets('ipv4', [['100.64.0.0', 10]]);
const LAN_V4 = subnets('ipv4', [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]]);
// Tailscale gives each node one address here, reachable only inside the tailnet: the same trust as its 100.x address.
const TAILSCALE_V6 = subnets('ipv6', [['fd7a:115c:a1e0::', 48]]);

/** Four decimal parts, 0 to 255, without leading zeros ("010" would be octal to some parsers). */
const DOTTED_QUAD = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** The eight 16-bit groups of a valid IPv6 literal with no dotted part. */
function hextets(address: string): number[] {
  const [head, tail] = address.includes('::') ? address.split('::') : [address, undefined];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = tail === undefined ? [] : new Array(8 - left.length - right.length).fill('0');
  return [...left, ...fill, ...right].map(group => parseInt(group, 16));
}

/** The canonical spelling (lower case, zeros compressed), which the link and the Host check use. */
function canonicalV6(address: string): string {
  return new URL(`http://[${address}]/`).hostname.slice(1, -1);
}

function checkV4(address: string): AddressCheck {
  if (!DOTTED_QUAD.test(address)) return { ok: false, reason: 'Use a plain IPv4 address such as 100.101.102.103.' };
  if (address === '0.0.0.0') return { ok: false, reason: 'A wildcard address would listen on every network, public ones included.' };
  if (address.startsWith('127.')) return { ok: false, reason: 'Loopback is the local window\'s address. Choose a Tailscale or LAN address.' };
  if (TAILSCALE_V4.check(address, 'ipv4')) return { ok: true, address, family: 4, kind: 'tailscale' };
  if (LAN_V4.check(address, 'ipv4')) return { ok: true, address, family: 4, kind: 'lan' };
  return { ok: false, reason: 'Only a Tailscale (100.64.0.0/10) or private LAN (10/8, 172.16/12, 192.168/16) address can be used.' };
}

function checkV6(address: string): AddressCheck {
  // A dotted tail is an IPv4 address in IPv6 clothing (::ffff:10.0.0.1, ::10.0.0.1, 64:ff9b::10.0.0.1).
  if (address.includes('.')) return { ok: false, reason: 'IPv4-mapped and embedded IPv4 addresses are refused. Use the IPv4 address itself.' };
  if (!net.isIPv6(address)) return { ok: false, reason: 'That is not an IP address.' };
  const groups = hextets(address.toLowerCase());
  if (groups.every(g => g === 0)) return { ok: false, reason: 'A wildcard address would listen on every network, public ones included.' };
  if (groups.slice(0, 7).every(g => g === 0) && groups[7] === 1) return { ok: false, reason: 'Loopback is the local window\'s address. Choose a Tailscale or LAN address.' };
  // ::ffff:a00:1 is 10.0.0.1 written in hex: refused like its dotted form, and ::a00:1 (IPv4-compatible) with it.
  if (groups.slice(0, 5).every(g => g === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
    return { ok: false, reason: 'IPv4-mapped and embedded IPv4 addresses are refused. Use the IPv4 address itself.' };
  }
  const canonical = canonicalV6(address);
  if (TAILSCALE_V6.check(canonical, 'ipv6')) return { ok: true, address: canonical, family: 6, kind: 'tailscale' };
  return { ok: false, reason: 'Only Tailscale\'s IPv6 range (fd7a:115c:a1e0::/48) can be used; other IPv6 addresses are refused.' };
}

/** Whether the remote listener may bind this address, and its canonical form. */
export function checkBindAddress(input: unknown): AddressCheck {
  if (typeof input !== 'string' || !input) return { ok: false, reason: 'Choose an address.' };
  if (input !== input.trim()) return { ok: false, reason: 'That is not an IP address.' };
  if (input.includes('%')) return { ok: false, reason: 'Zone ids (such as %en0) are refused; link-local addresses cannot be used.' };
  if (/^[\d.]+:\d+$/.test(input) || /^\[.*\]:\d+$/.test(input)) return { ok: false, reason: 'Give the address without a port; the port is set separately.' };
  const bare = input.startsWith('[') && input.endsWith(']') ? input.slice(1, -1) : input;
  if (bare.includes(':')) return checkV6(bare);
  return checkV4(bare);
}

/** How the address appears in a URL and in the Host header: IPv6 in brackets. */
export function hostFor(address: string, port: number): string {
  return `${address.includes(':') ? `[${address}]` : address}:${port}`;
}

/** This Mac's addresses that pass checkBindAddress, Tailscale first. */
export function candidateAddresses(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): CandidateAddress[] {
  const found: CandidateAddress[] = [];
  for (const [name, infos] of Object.entries(interfaces)) {
    for (const info of infos ?? []) {
      if (info.internal) continue;
      const check = checkBindAddress(info.address);
      if (!check.ok || found.some(c => c.address === check.address)) continue;
      found.push({ address: check.address, family: check.family, kind: check.kind, encrypted: check.kind === 'tailscale', interface: name });
    }
  }
  const rank = (c: CandidateAddress) => (c.kind === 'tailscale' ? 0 : 2) + (c.family === 4 ? 0 : 1);
  return found.sort((a, b) => rank(a) - rank(b));
}

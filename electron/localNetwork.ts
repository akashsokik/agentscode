import { execFile } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import type { LocalNetworkReason, LocalNetworkState, LocalNetworkStatus } from '../shared/remote.ts';
import { checkBindAddress } from './remoteAddress.ts';

/**
 * Whether macOS lets PodCode reach the local network (ACH-D124), for Settings > Remote access.
 * Since macOS 15 an app needs the Local Network privilege to connect to LAN addresses (listening
 * needs none, so the Mac being paired with does not need it; the Mac pairing does). There is no
 * API to read the privilege, so this tries one harmless TCP connection to the default gateway,
 * read from the routing table, and reads the answer:
 *
 * - connected, refused, reset or timed out: the packet left this Mac, so `granted`;
 * - EHOSTUNREACH or ENETUNREACH at once: `blocked` (also what a VPN that blocks LAN traffic does);
 * - no LAN gateway, or any other answer: `unknown`.
 *
 * It runs only when asked (never at start, never from GET /api/remote), because the first
 * connection can itself make macOS show its prompt. Results are kept for CACHE_MS. Nothing is
 * logged. See docs/ACH-85-remote-api.md for how far to trust it.
 */

export const CACHE_MS = 30 * 1000;
export const PROBE_TIMEOUT_MS = 1500;
/** Any port does: a refusal is as good an answer as a connection. Nothing is sent. */
export const PROBE_PORT = 80;

export type ProbeOutcome = { kind: 'connected' } | { kind: 'timeout' } | { kind: 'error'; code: string };
export type ConnectProbe = (host: string, port: number, timeoutMs: number) => Promise<ProbeOutcome>;

/** A connect outcome as a permission state. */
export function stateForOutcome(outcome: ProbeOutcome): { state: LocalNetworkState; reason: LocalNetworkReason } {
  if (outcome.kind === 'connected') return { state: 'granted', reason: 'connected' };
  if (outcome.kind === 'timeout') return { state: 'granted', reason: 'timeout' };
  switch (outcome.code) {
    case 'ECONNREFUSED':
    case 'ECONNRESET':
      return { state: 'granted', reason: 'refused' };
    case 'ETIMEDOUT':
      return { state: 'granted', reason: 'timeout' };
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return { state: 'blocked', reason: 'unreachable' };
    default:
      // EHOSTDOWN (no ARP answer), EACCES, EPERM, ...: not clearly one or the other.
      return { state: 'unknown', reason: 'ambiguous' };
  }
}

/**
 * The default IPv4 gateway from `route -n get default`, when it is a private LAN address on a
 * LAN interface. A default route through a VPN (utun, ipsec, ppp) has no LAN gateway to probe.
 */
export function parseDefaultGateway(routeOutput: string): string | null {
  const gateway = /^\s*gateway:\s*(\S+)\s*$/m.exec(routeOutput)?.[1];
  const iface = /^\s*interface:\s*(\S+)\s*$/m.exec(routeOutput)?.[1] ?? '';
  if (!gateway || /^(utun|ipsec|ppp|tun|tap|wg)/.test(iface)) return null;
  const check = checkBindAddress(gateway);
  return check.ok && check.kind === 'lan' && check.family === 4 ? check.address : null;
}

function routeTable(): Promise<string> {
  return new Promise(resolve => {
    execFile('/sbin/route', ['-n', 'get', 'default'], { timeout: 2000 }, (_err, stdout) => resolve(String(stdout ?? '')));
  });
}

export const tcpProbe: ConnectProbe = (host, port, timeoutMs) => new Promise(resolve => {
  const socket = net.connect({ host, port });
  const finish = (outcome: ProbeOutcome) => {
    clearTimeout(timer);
    socket.destroy();
    resolve(outcome);
  };
  const timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
  socket.once('connect', () => finish({ kind: 'connected' }));
  socket.once('error', (err: NodeJS.ErrnoException) => finish({ kind: 'error', code: err.code ?? 'UNKNOWN' }));
});

const MESSAGES: Record<LocalNetworkReason, string> = {
  connected: 'PodCode can reach the local network.',
  refused: 'PodCode can reach the local network.',
  timeout: 'PodCode can reach the local network.',
  unreachable: 'PodCode cannot reach the local network. Allow it in System Settings > Privacy & Security > Local Network, or check whether a VPN blocks LAN traffic.',
  'no-gateway': 'No local network router was found to check against (no Wi-Fi or Ethernet, or the default route goes through a VPN).',
  ambiguous: 'The check could not tell whether PodCode may reach the local network.',
  'not-macos': 'This system has no Local Network permission.',
  'not-required': 'This macOS version has no Local Network permission.',
};

export interface LocalNetworkOptions {
  platform?: NodeJS.Platform;
  /** os.release(): Darwin 24 is macOS 15, the first with Local Network privacy. */
  release?: string;
  gateway?: () => Promise<string | null>;
  connect?: ConnectProbe;
  now?: () => number;
}

export class LocalNetworkCheck {
  private readonly platform: NodeJS.Platform;
  private readonly release: string;
  private readonly gateway: () => Promise<string | null>;
  private readonly connect: ConnectProbe;
  private readonly now: () => number;
  private last: LocalNetworkStatus | null = null;
  private running: Promise<LocalNetworkStatus> | null = null;

  constructor(options: LocalNetworkOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.release = options.release ?? os.release();
    this.gateway = options.gateway ?? (async () => parseDefaultGateway(await routeTable()));
    this.connect = options.connect ?? tcpProbe;
    this.now = options.now ?? Date.now;
  }

  /** The kept result when fresh enough, else a new probe (one at a time). */
  check(fresh = false): Promise<LocalNetworkStatus> {
    if (!fresh && this.last && this.now() - this.last.checkedAt < CACHE_MS) return Promise.resolve(this.last);
    this.running ??= this.probe().then(result => {
      this.last = result;
      return result;
    }).finally(() => { this.running = null; });
    return this.running;
  }

  private async probe(): Promise<LocalNetworkStatus> {
    const result = (state: LocalNetworkState, reason: LocalNetworkReason): LocalNetworkStatus => ({ state, reason, message: MESSAGES[reason], checkedAt: this.now() });
    if (this.platform !== 'darwin') return result('granted', 'not-macos');
    if ((Number.parseInt(this.release, 10) || 0) < 24) return result('granted', 'not-required');
    let gateway: string | null;
    try {
      gateway = await this.gateway();
    } catch {
      gateway = null;
    }
    if (!gateway) return result('unknown', 'no-gateway');
    let outcome: ProbeOutcome;
    try {
      outcome = await this.connect(gateway, PROBE_PORT, PROBE_TIMEOUT_MS);
    } catch {
      return result('unknown', 'ambiguous');
    }
    const { state, reason } = stateForOutcome(outcome);
    return result(state, reason);
  }
}

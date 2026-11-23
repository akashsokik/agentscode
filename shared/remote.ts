// Remote access (ACH-85, docs/ACH-85-remote-api.md): what the Settings page reads, and the
// pairing link and socket protocols a paired PodCode uses to reach this one.

import type { Settings, Snapshot } from './types.ts';

/** App settings without the SuperAgent's (its wake-ups, budget, autonomy, ask-first, pause). */
export type RemoteSettings = Omit<Settings, Extract<keyof Settings, `super${string}`>>;

/**
 * The snapshot a paired device gets (GET /api/state, the first /ws event): without the profile
 * (user.md), the SuperAgent's state (asks, issues, routines, its log) or its settings. `home` stays,
 * for showing paths on that Mac as ~/...
 */
export type RemoteSnapshot = Omit<Snapshot, 'profile' | 'super' | 'settings'> & { settings: RemoteSettings };

/**
 * The remote API's version. A client compares it with its own and says plainly when the two Macs run
 * builds that cannot talk; it goes up when a remote route or event changes incompatibly.
 */
export const REMOTE_API_VERSION = 1;

/** The WebSocket subprotocol a remote client offers; the server answers with it, never with the token. */
export const REMOTE_PROTOCOL = 'podcode.v1';
/** A browser cannot set headers on a WebSocket, so it offers its token as `podcode.token.<token>`, beside REMOTE_PROTOCOL. */
export const REMOTE_TOKEN_PROTOCOL_PREFIX = 'podcode.token.';

export type RemoteErrorCode = 'no-private-address' | 'address-refused' | 'address-not-on-machine' | 'port-in-use' | 'listen-failed';

export interface RemoteAddressInfo {
  address: string;
  family: 4 | 6;
  kind: 'tailscale' | 'lan';
  /** Tailscale traffic travels inside WireGuard; a LAN address has no transport encryption. */
  encrypted: boolean;
  /** The network interface it is on (utun4, en0). */
  interface: string;
}

/** A paired device as the Settings page sees it: never its token. */
export interface RemoteDeviceInfo {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  /** The address it last called from. */
  lastAddress: string | null;
}

/** GET /api/remote: everything Settings > Remote access shows. */
export interface RemoteStatus {
  enabled: boolean;
  /** The chosen address, or null until one is chosen (turning on picks a Tailscale address). */
  address: string | null;
  port: number;
  state: 'off' | 'listening' | 'error';
  error: { code: RemoteErrorCode; message: string } | null;
  /** Where paired devices reach it, while listening. */
  url: string | null;
  /** This Mac's addresses that may be chosen, Tailscale first. */
  addresses: RemoteAddressInfo[];
  devices: RemoteDeviceInfo[];
  /** The pairing link waiting to be used: only its expiry. The link itself is shown once, when made. */
  pairing: { expiresAt: number } | null;
}

/** macOS Local Network permission as PodCode's own probe reads it (ACH-D124, server/localNetwork.ts). */
export type LocalNetworkState = 'granted' | 'blocked' | 'unknown';
export type LocalNetworkReason = 'connected' | 'refused' | 'timeout' | 'unreachable' | 'no-gateway' | 'ambiguous' | 'not-macos' | 'not-required';

/** GET /api/remote/local-network. */
export interface LocalNetworkStatus {
  state: LocalNetworkState;
  /** What the probe saw: connected, refused or timeout (granted); unreachable (blocked); no-gateway or ambiguous (unknown); not-macos or not-required (granted, nothing to ask). */
  reason: LocalNetworkReason;
  message: string;
  checkedAt: number;
}

/** POST /api/remote/pairing. */
export interface RemotePairing {
  link: string;
  expiresAt: number;
}

/** POST /api/remote/pair on the remote listener, the pairing link's code traded for a token. */
/** Which PodCode build answers: package version, short commit and the full build id (shared/buildInfo.ts). Null when unknown. */
export interface RemoteServerBuild {
  version: string | null;
  commit: string | null;
  build: string | null;
}

export interface RemotePairResponse {
  token: string;
  device: RemoteDeviceInfo;
  /** The host name of the Mac that was paired with. */
  machine: string;
  /** That PodCode's stable instance id (random, never a host name): one machine, whatever address reached it. */
  instanceId: string;
  apiVersion: number;
  server: RemoteServerBuild;
}

/** GET /api/remote/hello: the token works; which Mac and build it reached. */
export interface RemoteHello {
  device: RemoteDeviceInfo;
  machine: string;
  /** As in RemotePairResponse. */
  instanceId: string;
  platform: string;
  apiVersion: number;
  server: RemoteServerBuild;
}

/**
 * The pairing link: `podcode://<host>:<port>/pair#<code>`. The code sits after the `#`, so a link
 * pasted into a browser never sends it anywhere. Treat the link like a password.
 */
export function pairingLink(host: string, port: number, code: string): string {
  return `podcode://${host.includes(':') ? `[${host}]` : host}:${port}/pair#${code}`;
}

export function parsePairingLink(link: string): { host: string; port: number; code: string } | null {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return null;
  }
  const port = Number(url.port);
  const code = url.hash.slice(1);
  if (url.protocol !== 'podcode:' || url.pathname !== '/pair' || url.search || !url.hostname || !Number.isInteger(port) || port < 1 || port > 65535 || !/^[A-Za-z0-9_-]{43}$/.test(code)) return null;
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port, code };
}

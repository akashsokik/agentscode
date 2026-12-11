import type { LocalNetworkStatus } from './remote.ts';

// ACH-511: wire declarations shared by Electron and the Rust desktop channel.
// Keep message names stable; no backend implementations belong in this module.

export const USER_HEADER = 'x-podcode-user';
export const USER_TOKEN_MESSAGE = 'podcode:user-token';
/** Source checkout TS fallback only; packaged builds run the Rust core. */
export const DESKTOP_STDIN_ENV = 'PODCODE_DESKTOP_STDIN';

export const SECRET_MESSAGE = 'podcode:secret';

export interface SecretRequest {
  type: typeof SECRET_MESSAGE;
  id: string;
  op: 'seal' | 'open';
  data: string;
}

export interface SecretReply {
  type: typeof SECRET_MESSAGE;
  id: string;
  ok: boolean;
  data?: string;
}

export const LAN_MESSAGE = 'podcode:lan';

/** A paired machine as main checks relays against: what the server last told it. */
export interface LanMachine {
  id: string;
  host: string;
  port: number;
  /** false once the machine refused this device (revoked): no relay to it is allowed. */
  active: boolean;
}

export type LanRequest =
  /** A relay to a paired machine (`machineId`), or for pairing with a link's address (`machineId` null). */
  | { type: typeof LAN_MESSAGE; op: 'relay'; id: string; machineId: string | null; host: string; port: number }
  /** Close the pairing relay to this address (pairing is over). */
  | { type: typeof LAN_MESSAGE; op: 'done'; host: string; port: number }
  /** The paired machines now: relays to any other, or to a changed address, close. */
  | { type: typeof LAN_MESSAGE; op: 'machines'; machines: LanMachine[] }
  /** The Local Network check, run in main. */
  | { type: typeof LAN_MESSAGE; op: 'probe'; id: string; fresh: boolean };

export type LanReply =
  /** `secret`: the relay's 32 bytes (base64url), which every connection to `port` must send first. */
  | { type: typeof LAN_MESSAGE; id: string; ok: true; port?: number; secret?: string; status?: LocalNetworkStatus }
  /** `code`: the errno of a failed first connection (EHOSTUNREACH, ECONNREFUSED, ETIMEDOUT), when there was one. */
  | { type: typeof LAN_MESSAGE; id: string; ok: false; error: string; code?: string };

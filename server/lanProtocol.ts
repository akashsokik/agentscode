import type { LocalNetworkStatus } from '../shared/remote.ts';

/**
 * How the server asks the desktop app's main process for LAN access (ACH-89). macOS grants Local
 * Network per code identity: the user's "PodCode" switch covers the app (com.agentscode.app), not
 * the PodCode Helper the server runs in (Electron utilityProcess). So in the desktop app, every
 * connection to a paired machine goes through a relay main opens on 127.0.0.1, and the Local
 * Network check runs in main, measuring the app the user can allow. Outside the desktop app
 * (npm run dev, tests) the server connects directly, as before.
 *
 * Messages travel through podcode-core's desktop channel (ACH-397); main answers only its own server.
 */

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

// Machines (ACH-88, docs/ACH-88-client-api.md): other Macs this PodCode is paired with (their
// ACH-85 remote listener), whose agents appear here next to the local ones (ACH-D122).
//
// The laptop's server holds the connection and the device token; the page never sees the token
// and never talks to another Mac itself. Every object from a machine reaches the page with its id
// namespaced, `<machineId>--<id>`, and the page calls the usual routes with that id
// (/api/agents/<id>/messages and so on); the server forwards them to the right machine.

import type { RemoteCapability, RemoteCreateAgentRequest, RemoteServerBuild } from './remote.ts';
import type { EngineInfo, EngineKind, EngineModels } from './types.ts';

/**
 * - `connecting`: saying hello or opening the event feed.
 * - `connected`: the feed is open; its agents are live.
 * - `unreachable`: no answer (asleep, off, Tailscale down, wrong address). Retried with backoff.
 * - `local-network-blocked`: macOS refuses PodCode the local network (EHOSTUNREACH/ENETUNREACH;
 *   or a VPN that blocks LAN traffic). Retried; the page offers Local Network settings (ACH-D124).
 * - `update-needed`: the other Mac's remote API version differs from this one's. Not retried
 *   until the user reconnects (after updating one of them).
 * - `revoked`: the other Mac refused this device's token (removed there). Not retried; pair again.
 */
export type MachineState = 'connecting' | 'connected' | 'unreachable' | 'local-network-blocked' | 'update-needed' | 'revoked';

/** On every object that came from a machine: which one. */
export interface MachineRef {
  id: string;
  name: string;
}

/** A paired machine, as GET /api/machines, the snapshot's `machines` and the `machines` event show it. Never its token. */
export interface MachineView {
  /** `mach_` and 8 hex digits; the prefix of every id from this machine. */
  id: string;
  /** What this Mac calls it; the other Mac's host name until renamed. */
  name: string;
  /** The address and port from the pairing link. */
  host: string;
  port: number;
  state: MachineState;
  /** One sentence for any state but connected: what is wrong and what to do. */
  message: string | null;
  /** The other Mac's host name, from its hello. */
  machine: string | null;
  /** This Mac's device id over there, to find it in that Mac's Settings > Remote access. */
  deviceId: string;
  /** The other Mac's remote API version and build, from its hello; null before the first hello. */
  apiVersion: number | null;
  server: RemoteServerBuild | null;
  addedAt: number;
  /** When the current connection opened; null while not connected. */
  connectedAt: number | null;
  /** When it last answered. */
  lastSeenAt: number | null;
  /** When it is tried again (unreachable, local-network-blocked); null otherwise. */
  retryAt: number | null;
  /** How many of its agents are listed. */
  agents: number;
  /** Its engines' model lists, for the composer's picker on its agents; null until connected once. */
  models: Record<EngineKind, EngineModels> | null;
  /** Its engines (path, version, sign-in) as its snapshot has them, for the New agent dialog; null until connected once (ACH-92). */
  engines: Record<EngineKind, EngineInfo> | null;
  /**
   * What it can do beyond the base (ACH-92): offer New agent, Delete, Add project and the folder
   * picker only where listed. Null until its hello has answered once; [] from a PodCode before ACH-92.
   */
  capabilities: RemoteCapability[] | null;
}

/**
 * POST /api/agents on this Mac, for an agent on another Mac (ACH-92, ACH-D127, ACH-D129): every
 * field of a local create, plus `machineId` naming the machine. Ids in it (projectIds, projectId,
 * mentionHints' ids) are that machine's namespaced ids; projectIds null is all of its projects.
 * The answer is the new agent, namespaced. Delete: DELETE /api/agents/<namespaced id> with
 * `?worktree=keep` (the default), `remove` or `discard`, as for a local agent; never its SuperAgent.
 */
export type MachineCreateAgentRequest = RemoteCreateAgentRequest & { machineId: string };

/** POST /api/projects on this Mac with `machineId`: a folder that already exists in that Mac's home. */
export interface MachineAddProjectRequest {
  machineId: string;
  path: string;
  name?: string;
}

/** POST /api/machines. */
export interface AddMachineRequest {
  /** The pairing link from the other Mac's Settings > Remote access (podcode://host:port/pair#code). */
  link: string;
  /** What to call it here; the other Mac's host name when left out. */
  name?: string;
}

/** Why adding a machine failed: 400, 403, 409, 429 or 502 with `{ error, code }`. */
export type AddMachineError =
  | 'bad-link'
  | 'unreachable'
  | 'local-network-blocked'
  | 'pairing-refused'
  | 'rate-limited'
  | 'machine-full'
  | 'pairing-failed';

/** Why renaming a machine failed: 400 `{ error, code }`. */
export type MachineEditError = 'bad-name';

/** A route refused because its target is on another Mac and the route is not remote (403 `{ error, code }`). */
export const REMOTE_NOT_ALLOWED = 'remote-not-allowed';

/**
 * Why a request for a machine's object could not be passed on: 502 `{ error, code }` (404 for
 * `machine-gone`, 403 for `remote-not-allowed`, 409 for `not-supported`: its PodCode is from
 * before the route, as its hello's `capabilities` says (ACH-92); 502 `machine-unreachable` while
 * its first hello has not answered). The other Mac's own 401 is never passed to the
 * page, which would read it as its own key failing: it becomes `machine-revoked`.
 */
export type MachineRequestError = 'machine-unreachable' | 'local-network-blocked' | 'machine-revoked' | 'update-needed' | 'machine-gone' | 'not-supported' | typeof REMOTE_NOT_ALLOWED;

export const MACHINE_ID = /^mach_[0-9a-f]{8}$/;
const NAMESPACED = /^(mach_[0-9a-f]{8})--(.+)$/s;

/** A machine's id for a local one: `<machineId>--<id>`. */
export function remoteId(machineId: string, id: string): string {
  return `${machineId}--${id}`;
}

/** The machine and the other Mac's own id, or null for a local id. */
export function splitRemoteId(id: unknown): { machineId: string; id: string } | null {
  if (typeof id !== 'string') return null;
  const match = NAMESPACED.exec(id);
  return match ? { machineId: match[1], id: match[2] } : null;
}

/** Whether an id names an object on another machine. */
export function isRemoteId(id: unknown): boolean {
  return splitRemoteId(id) !== null;
}

/** macOS System Settings > Privacy & Security > Local Network. */
export const LOCAL_NETWORK_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork';

/**
 * window.podcodeDesktop.onPairingLink, in the desktop app only (ACH-90): podcode:// pairing links
 * opened from outside the app, already checked by main. Returns an unsubscribe.
 */
export interface DesktopPairing {
  onPairingLink(callback: (link: string) => void): () => void;
}

/** window.podcodeDesktop.system, in the desktop app only (electron/preload.cts). */
export interface DesktopSystem {
  /** Opens Local Network settings (macOS); resolves false where there is none. */
  openLocalNetworkSettings(): Promise<boolean>;
}

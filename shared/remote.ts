// Remote access (ACH-85, docs/ACH-85-remote-api.md): what the Settings page reads, and the
// pairing link and socket protocols a paired PodCode uses to reach this one.

import type { AgentPatch, CreateAgentRequest, Delegation, Report, Settings, Snapshot } from './types.ts';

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

/**
 * What this PodCode's remote API can do beyond version 1's base, listed in hello as `capabilities`,
 * so a client can offer an action only where the other Mac has it (an older one answers 404).
 * ACH-92 (ACH-D127): create and delete agents, add a project by path, pick a folder.
 * ACH-93 (ACH-D128, ACH-D129, ACH-D132): change any of an agent's settings (`agents:edit`; before
 * it, only model, effort and service tier), rename and remove projects, delete walkthroughs, clean
 * up worktrees and branches, refresh the model lists.
 * ACH-94 (ACH-D128): list its removed agents' archive (`archive`).
 * ACH-112 (ACH-D128): its agents take messages, delegations and answers from this device's agents
 * (`messages`).
 * ACH-97 (ACH-D133): its Pull requests, read with its GitHub login (`prs`), and its engines'
 * subscription usage (`usage`); results only, never the credentials they were read with.
 * ACH-96 (ACH-D131, ACH-D140): its agents' live browser tabs (`browser`): the tab list, and each
 * tab's stream at /ws/browser/:tabId, watched, or driven after Take over. Never its SuperAgent's
 * tabs or its user's own.
 */
export const REMOTE_CAPABILITIES = [
  'agents:create', 'agents:delete', 'projects:add', 'folders',
  'agents:edit', 'projects:edit', 'walkthroughs:delete', 'work:cleanup', 'models:refresh',
  'archive',
  'prs', 'usage',
  'browser',
  'messages',
] as const;
export type RemoteCapability = (typeof REMOTE_CAPABILITIES)[number];

/**
 * POST /api/agents on the remote listener takes what a local create takes, every field
 * (ACH-D128, ACH-D129: full parity, so a device can set autonomy, role, instructions, a worktree,
 * MCP servers and a first task). Exactly the keys of CreateAgentRequest; any other key is 403, so
 * a new field stays off remote creates until it is listed here (the type below fails to compile
 * when the two differ). The host still checks every value as for a local create: its projects
 * exist, a worktree only in a git project, no "super" role.
 */
const CREATE_KEYS: Record<keyof CreateAgentRequest, true> = {
  name: true, engine: true, projectIds: true, projectId: true, model: true, effort: true, serviceTier: true,
  autonomy: true, useMcp: true, role: true, instructions: true, avatar: true, worktree: true, branch: true,
  task: true, mentionHints: true,
};
export const REMOTE_CREATE_FIELDS = Object.keys(CREATE_KEYS) as readonly (keyof CreateAgentRequest)[];

/** The body of a remote create: the host's own project ids, null for all of its projects. */
export type RemoteCreateAgentRequest = CreateAgentRequest;

/**
 * PATCH /api/agents/:id on the remote listener takes what a local PATCH takes, every field (ACH-93,
 * ACH-D128, ACH-D129): name, autonomy, role, instructions, avatar, projects, dreaming, engine (ACH-154),
 * model, effort and service tier, checked as locally. Exactly the keys of AgentPatch; any other key is
 * 403 `field-not-allowed`. A worktree is chosen at create only, here as locally.
 */
const PATCH_KEYS: Record<keyof AgentPatch, true> = {
  name: true, autonomy: true, engine: true, model: true, effort: true, serviceTier: true, role: true, instructions: true,
  dreaming: true, avatar: true, projectIds: true,
};
export const REMOTE_AGENT_FIELDS = Object.keys(PATCH_KEYS) as readonly (keyof AgentPatch)[];

/**
 * The SuperAgent's settings a paired device may change: what the composer's picker changes, and no
 * more. Anything else on it is 403 `super-not-allowed`; it is set up on its own Mac.
 */
export const REMOTE_SUPER_FIELDS: readonly (keyof AgentPatch)[] = ['model', 'effort', 'serviceTier'];

/** PATCH /api/projects/:id on the remote listener: a new name only, as locally (ACH-93). */
export const REMOTE_PROJECT_PATCH_FIELDS: readonly string[] = ['name'];

/**
 * Why the remote listener refused one of the ACH-92 requests, as `code` beside `error`:
 * a field outside the allowlist (403), removing the SuperAgent (403), a PR detail for a repo that
 * is none of this Mac's projects' (403 `repo-not-allowed`, ACH-97), or a folder the device may not
 * name (RemoteFolderError: 400, or 404 for `folder-not-found`).
 * Other failures (no such project, a worktree in a folder that is not git, a taken name) are the
 * local create's own 400s, `{ error }` only.
 */
export type RemoteRefusal = 'field-not-allowed' | 'super-not-allowed' | 'repo-not-allowed' | 'too-many-conversations' | RemoteFolderError;

/** Why a folder was refused for a project or the folder picker (server/remoteFolders.ts). */
export type RemoteFolderError =
  | 'path-not-absolute'
  | 'folder-not-found'
  | 'not-a-folder'
  | 'folder-unreadable'
  | 'folder-outside-home'
  | 'folder-is-home'
  | 'folder-hidden'
  | 'folder-library'
  | 'folder-data-dir';

/**
 * POST /api/projects on the remote listener: an existing folder in the host user's home, never
 * created; only these two keys (`create` and anything else is 403 `field-not-allowed`).
 */
export interface RemoteAddProjectRequest {
  path: string;
  name?: string;
}

/** GET /api/remote/folders?path=: the folders (never files) in one folder of the host user's home. */
export interface RemoteFolderListing {
  /** The folder listed, resolved (real path). */
  path: string;
  /** Its parent while that is still in the home folder; null at the home folder. */
  parent: string | null;
  dirs: { name: string; path: string }[];
  /** More folders than the listing holds (REMOTE_FOLDERS_MAX). */
  truncated: boolean;
}

export const REMOTE_FOLDERS_MAX = 500;
export const REMOTE_PROJECT_FIELDS: readonly (keyof RemoteAddProjectRequest)[] = ['path', 'name'];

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
  /** What it can do beyond the base (REMOTE_CAPABILITIES); absent on a PodCode from before ACH-92. */
  capabilities?: RemoteCapability[];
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

/**
 * An agent on a paired device, as this Mac's mailbox knows it (ACH-112): `remote:<device id>:<its own
 * agent id>`. Never an agent here; mail to it waits until that device collects it. The device is
 * the one whose token sent the message, never one named in a request.
 */
export const PEER_PREFIX = 'remote:';

export function peerId(deviceId: string, agentId: string): string {
  return `${PEER_PREFIX}${deviceId}:${agentId}`;
}

export function splitPeerId(id: string): { deviceId: string; agentId: string } | null {
  if (typeof id !== 'string' || !id.startsWith(PEER_PREFIX)) return null;
  const rest = id.slice(PEER_PREFIX.length);
  const at = rest.indexOf(':');
  if (at <= 0 || at === rest.length - 1) return null;
  return { deviceId: rest.slice(0, at), agentId: rest.slice(at + 1) };
}

export const isPeerId = (id: string): boolean => splitPeerId(id) !== null;

/**
 * POST /api/remote/messages: a message from an agent on the paired device to an agent here
 * (ACH-112): a new message or delegation, or an answer (`replyTo`, a report when `report` is set)
 * to one of this Mac's messages to that agent.
 */
export interface RemoteMessageRequest {
  /** The device's own id for the message: the same id sent again is the same message (a retry). */
  id: string;
  /** The sending agent on the device. */
  fromAgentId: string;
  fromName: string;
  /** An agent here. */
  toAgentId: string;
  text: string;
  expectsReply: boolean;
  replyTo?: string;
  delegation?: Delegation;
  report?: Report;
}


/** The device's agents' mail routes on the remote listener (ACH-112). */
export const REMOTE_MESSAGES_PATH = '/api/remote/messages';
export const REMOTE_PENDING_PATH = '/api/remote/messages/pending';
export const remoteCollectedPath = (id: string): string => `/api/remote/messages/${encodeURIComponent(id)}/collected`;

/**
 * POST /api/remote/messages/:id/collected: the device has the answer. `cancelled` when it could
 * not take it (its agent is gone, or the answer did not fit any message it sent).
 */
export interface RemoteCollected {
  status: 'delivered' | 'cancelled';
}

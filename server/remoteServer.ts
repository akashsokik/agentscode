import express, { type NextFunction, type Request, type Response } from 'express';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import { buildId } from '../shared/buildInfo.ts';
import { z } from 'zod';
import { REMOTE_AGENT_FIELDS, REMOTE_API_VERSION, REMOTE_CAPABILITIES, REMOTE_CREATE_FIELDS, REMOTE_MESSAGES_PATH, REMOTE_PENDING_PATH, REMOTE_PROJECT_FIELDS, REMOTE_PROJECT_PATCH_FIELDS, REMOTE_SUPER_FIELDS, REMOTE_PROTOCOL, REMOTE_TOKEN_PROTOCOL_PREFIX, type RemoteAddProjectRequest, type RemoteCreateAgentRequest, type RemoteHello, type RemoteMessageRequest, type RemotePairResponse, type RemoteRefusal, type RemoteServerBuild } from '../shared/remote.ts';
import { apiError, apiRoutes, mountRoute } from './app.ts';
import { readBuildInfo } from './buildStamp.ts';
import { DATA_DIR, ROOT_DIR } from './config.ts';
import { HttpError } from './errors.ts';
import { isDetailRepo } from './github.ts';
import type { Hub } from './hub.ts';
import type { AgentManager } from './manager.ts';
import type { CoreMail } from './coreClient.ts';
import type { RemoteAccess, RemoteDevice } from './remoteAccess.ts';
import { hostFor } from './remoteAddress.ts';
import { checkRemoteFolder, listRemoteFolders, type FolderRules } from './remoteFolders.ts';
import { normalizeDir } from './projects.ts';
import { isRemoteRoute, remoteDream, remoteDreams, remoteEvent, remoteSnapshot, routeKey } from './remoteRoutes.ts';
import { remoteBrowserTabs, remoteTabAllowed, STREAM } from '../shared/remoteBrowser.ts';
import { friendlyMachineName } from '../shared/machineName.ts';
import { sliceUnits } from '../shared/clip.ts';
import { BrowserStreams, bridgeStreamPort } from './browserStreams.ts';
import type { Agent, ServerEvent, Snapshot } from '../shared/types.ts';
import type { Terminals } from './terminals.ts';
import { UsageTracker } from './usage.ts';
import { sendId } from '../shared/sendId.ts';
import type { UserAuth } from './userAuth.ts';

/**
 * The remote listener (ACH-85, docs/ACH-85-threat-model.md, docs/ACH-85-remote-api.md): a second
 * HTTP and WebSocket server, bound to one private-network address, for paired devices. It has its
 * own Express app and never mounts the local one, whose guard trusts the Host header because its
 * socket is loopback. Here:
 *
 * - Host must be exactly this listener's `address:port` (blocks DNS rebinding), and an Origin, when
 *   a browser sends one, must be this listener's own (blocks other pages, sockets included).
 * - Every request needs a device token in `Authorization: Bearer`, and every socket one there or in
 *   its subprotocol; never in the query string or a cookie. Checked on every request, so a revoke
 *   stops a kept-alive connection too. Only the pairing exchange goes without, with its own code.
 * - It serves only REMOTE_ROUTES (server/remoteRoutes.ts). Any other route is not registered here,
 *   so it is 404 whatever the token. No CORS headers are ever sent.
 * - Sockets: the feed (/ws), terminals (/ws/terminal/:id) and agents' browser tabs
 *   (/ws/browser/:tabId, ACH-96, server/browserStreams.ts); never /browser-bridge.
 */

export const PAIR_PATH = '/api/remote/pair';
export const HELLO_PATH = '/api/remote/hello';
/** A paired client asks this PodCode to prove it holds another of its devices (ACH-88, RemoteAccess.prove). */
export const PROVE_PATH = '/api/remote/prove';
/**
 * An agent's memory, dreams and soul routes (ACH-100, ACH-D130), which a paired device may not use
 * on the SuperAgent: they are 403 `super-not-allowed` for it, and its events of the same kinds never
 * reach a remote socket.
 */
export const SUPER_LOCAL_ROUTES: readonly ['get' | 'post' | 'patch' | 'delete', string][] = [
  ['get', '/api/agents/:id/memory'],
  ['patch', '/api/agents/:id/memory/:entryId'],
  ['delete', '/api/agents/:id/memory/:entryId'],
  ['get', '/api/agents/:id/dreams'],
  ['post', '/api/agents/:id/dream'],
  ['post', '/api/agents/:id/dreams/:dreamId/undo'],
  ['post', '/api/agents/:id/soul-proposal'],
];
const SUPER_LOCAL_EVENTS: ReadonlySet<string> = new Set(['memory', 'dream', 'soulProposal']);

/** The folder picker for adding a project from another Mac (ACH-92): folders in this Mac user's home. */
export const FOLDERS_PATH = '/api/remote/folders';

const agentId = z.string().min(1).max(100);
/**
 * A message from one of a device's agents (ACH-112), as tight as the agent's own tools take it
 * (server/comms/tools.ts). Who sent it is the device's token; `fromAgentId` only names which of
 * its agents. A delegation's project code and issue are the device's own, so they are not kept.
 */
export const remoteMessageInput = z.object({
  id: z.string().regex(/^[\w-]{1,100}$/),
  fromAgentId: agentId,
  fromName: z.string().trim().min(1).max(80),
  toAgentId: agentId,
  text: z.string().trim().min(1).max(10_000),
  expectsReply: z.boolean(),
  replyTo: agentId.optional(),
  delegation: z.object({
    kind: z.enum(['implementation', 'testing', 'validation', 'review']),
    task: z.string().trim().min(1).max(1000),
    acceptanceCriteria: z.string().trim().min(1).max(3000),
    context: z.string().trim().max(3000).optional(),
    project: z.string().max(200).optional(),
    issue: z.object({ id: z.string().max(100), key: z.string().max(40), title: z.string().max(500) }).strict().optional(),
  }).strict().optional(),
  report: z.object({
    outcome: z.enum(['passed', 'failed', 'blocked', 'done']),
    summary: z.string().trim().min(1).max(2000),
    evidence: z.string().trim().min(1).max(5000),
    lesson: z.object({ id: z.string().max(40), text: z.string().max(1000) }).strict().optional(),
  }).strict().optional(),
}).strict();
const collectedInput = z.object({ status: z.enum(['delivered', 'cancelled']).default('delivered') }).strict();

/**
 * New conversations a device's agents may start with this machine's agents (ACH-105): each starts a
 * turn here, so a runaway or stolen device cannot queue turns without end. Answers and retries are
 * not counted. Generous for an agent's real work (a SuperAgent handing out a batch of tasks).
 */
export const NEW_CONVERSATIONS: { max: number; windowMs: number } = { max: 30, windowMs: 10 * 60_000 };

/**
 * The cap on new conversations from one device (ACH-105), as a pure check (ACH-330: the Rust port
 * replays it). `recent` is when that device's agents started conversations, already cut to the
 * window. Null when one more may start; else the wait in seconds and the refusal text.
 */
export function conversationCapRefusal(recent: readonly number[], now: number, cap: { max: number; windowMs: number }): { wait: number; message: string } | null {
  if (recent.length < cap.max) return null;
  const wait = Math.max(1, Math.ceil((recent[0] + cap.windowMs - now) / 1000));
  const minutes = Math.max(1, Math.round(cap.windowMs / 60_000));
  return { wait, message: `Too many new conversations from that machine's agents: at most ${cap.max} every ${minutes === 1 ? 'minute' : `${minutes} minutes`}. Answers still go through. Try again in ${wait} s.` };
}

/**
 * A device's agent's validated message as this Mac keeps it (ACH-112, ACH-D128, ACH-D134), as a
 * pure step (ACH-330: the Rust port replays it). The SuperAgent here takes mail only from its own
 * machine. The sender's name gets its machine's name when one of this Mac's agents has the same
 * name. A delegation keeps only its kind, task, criteria and context: its project code and issue
 * are the device's own.
 */
export function frameRemoteMessage(input: z.infer<typeof remoteMessageInput>, agents: readonly { id: string; name: string; role?: string }[], deviceName: string): { ok: true; message: RemoteMessageRequest } | { ok: false; status: 403; code: 'super-not-allowed'; message: string } {
  const { delegation, ...rest } = input;
  if (agents.some(agent => agent.id === rest.toAgentId && agent.role === 'super')) return { ok: false, status: 403, code: 'super-not-allowed', message: 'The SuperAgent takes messages only from agents on its own machine.' };
  const clash = agents.some(agent => agent.name.toLowerCase() === rest.fromName.toLowerCase());
  // At most 120 UTF-16 units, an emoji the cut lands in dropped whole (ACH-337).
  const fromName = clash ? sliceUnits(`${rest.fromName} (${friendlyMachineName(deviceName)})`, 120) : rest.fromName;
  return {
    ok: true,
    message: {
      ...rest, fromName,
      ...(delegation ? { delegation: { kind: delegation.kind, task: delegation.task, acceptanceCriteria: delegation.acceptanceCriteria, ...(delegation.context ? { context: delegation.context } : {}) } } : {}),
    },
  };
}

export interface RemoteBinding {
  /** Canonical, as checkBindAddress returns it. */
  address: string;
  port: number;
}

export interface RemoteServerDeps {
  manager: AgentManager;
  hub: Hub;
  terminals: Terminals;
  access: RemoteAccess;
  usage?: UsageTracker;
  /** Where build.json is, for the version handshake. */
  distDir?: string;
  /** Which folders a device may add as a project or list (ACH-92); this Mac user's home and PodCode's data folder by default. */
  folders?: FolderRules;
  /** The cap on new conversations per device (ACH-105); NEW_CONVERSATIONS by default. */
  newConversations?: { max: number; windowMs: number };
  now?: () => number;
  /** Under "core": "rust" (ACH-355): paired mail goes to the Rust core, never this server's Mailbox. */
  core?: CoreMail;
  /**
   * Under "core": "rust" (ACH-427): a device's feed is the core's, so a change in the agents' browser
   * tabs (Electron's bridge reports them here until R13) is told to the core, which sends devices
   * their part. `opened`: the tab just opened, if any.
   */
  coreTabs?: (opened?: string) => void;
}

export interface RemoteServer {
  readonly http: http.Server;
  readonly binding: RemoteBinding;
  /** Bind the address and port; rejects with the listen error (EADDRINUSE, EADDRNOTAVAIL). */
  listen(): Promise<void>;
  /** Called when the listener fails after it started. */
  onError(listener: (err: Error) => void): void;
  /** Stop listening and end every remote connection, socket and device terminal. */
  close(): Promise<void>;
  /** End one device's connections, sockets and the terminals it opened (on revoke). */
  closeDevice(deviceId: string): void;
}

/** The token from an `Authorization: Bearer <token>` header. */
export function bearerToken(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  return /^Bearer ([A-Za-z0-9._-]{1,200})$/.exec(header)?.[1] ?? null;
}

/** This server's package version: its own package.json, or the packaged app's beside out/. */
function packageVersion(): string | null {
  for (const dir of [ROOT_DIR, path.dirname(ROOT_DIR)]) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
      if (pkg.name === 'agentscode' && typeof pkg.version === 'string') return pkg.version;
    } catch { /* look further up */ }
  }
  return null;
}

/** Which build answers, for a client to compare with its own (read on each call: a rebuild changes it). */
export function serverBuild(distDir: string | undefined): RemoteServerBuild {
  const info = readBuildInfo(distDir);
  return {
    version: (typeof info?.version === 'string' && info.version) || packageVersion(),
    commit: (typeof info?.commit === 'string' && info.commit) || null,
    build: buildId(info),
  };
}

function offeredProtocols(header: unknown): string[] {
  return typeof header === 'string' ? header.split(',').map(p => p.trim()).filter(Boolean) : [];
}

/** Sockets, connections and terminals per device, so revoking a device ends them all at once. */
class DeviceConnections {
  private open = new Map<string, Set<() => void>>();
  private sockets = new WeakMap<net.Socket | Duplex, Set<string>>();
  private owned = new Map<string, Set<string>>();

  private add(deviceId: string, end: () => void): () => void {
    let set = this.open.get(deviceId);
    if (!set) this.open.set(deviceId, (set = new Set()));
    set.add(end);
    return () => { this.open.get(deviceId)?.delete(end); };
  }

  /** An HTTP connection a device's request came on (once per connection). */
  trackSocket(deviceId: string, socket: net.Socket | Duplex): void {
    let ids = this.sockets.get(socket);
    if (ids?.has(deviceId)) return;
    if (!ids) this.sockets.set(socket, (ids = new Set()));
    ids.add(deviceId);
    const remove = this.add(deviceId, () => socket.destroy());
    socket.once('close', remove);
  }

  trackWebSocket(deviceId: string, ws: WebSocket): void {
    const remove = this.add(deviceId, () => ws.terminate());
    ws.once('close', remove);
  }

  ownTerminal(deviceId: string, terminalId: string): void {
    let set = this.owned.get(deviceId);
    if (!set) this.owned.set(deviceId, (set = new Set()));
    set.add(terminalId);
  }

  closeDevice(deviceId: string, terminals: Terminals): void {
    const ends = [...(this.open.get(deviceId) ?? [])];
    this.open.delete(deviceId);
    for (const end of ends) end();
    for (const id of this.owned.get(deviceId) ?? []) if (terminals.has(id)) terminals.close(id);
    this.owned.delete(deviceId);
  }

  devices(): string[] {
    return [...new Set([...this.open.keys(), ...this.owned.keys()])];
  }
}

/** The device header podcode-core puts on what it forwards from the LAN listener (ACH-373). */
export const DEVICE_HEADER = 'x-podcode-device';
/** Where the internal remote app is mounted on the local server when podcode-core owns the listener. */
export const INTERNAL_REMOTE_PREFIX = '/__remote';
const REVOKED_PATH = /^\/revoked\/(dev_[0-9a-f]{16})$/;
/** podcode-core asks once who answers its devices' hello and pairing (ACH-373): GET, with the user key. */
export const IDENTITY_PATH = '/identity';

/** os.hostname(), process.platform and serverBuild(): who answers a paired device, as hello says it. */
export function remoteIdentity(distDir: string | undefined): { machine: string; platform: NodeJS.Platform; server: RemoteServerBuild } {
  return { machine: os.hostname(), platform: process.platform, server: serverBuild(distDir) };
}

/**
 * A device as remote.json has it, read fresh and read only (ACH-373): with the "remote" family on,
 * podcode-core is remote.json's one writer, so this server never loads it into a RemoteAccess (whose
 * load moves a bad file aside) and never verifies a token (which records when the device was seen).
 */
export function deviceFromFile(dataDir: string, id: unknown): RemoteDevice | null {
  if (typeof id !== 'string' || !/^dev_[0-9a-f]{16}$/.test(id)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dataDir, 'remote.json'), 'utf8')) as { devices?: unknown };
    const found = (Array.isArray(data.devices) ? data.devices : []).find((d: { id?: unknown }) => d && d.id === id) as Record<string, unknown> | undefined;
    if (!found) return null;
    return {
      id,
      name: typeof found.name === 'string' ? found.name : '',
      createdAt: Number(found.createdAt) || 0,
      lastSeenAt: typeof found.lastSeenAt === 'number' ? found.lastSeenAt : null,
      lastAddress: typeof found.lastAddress === 'string' ? found.lastAddress.slice(0, 64) : null,
    };
  } catch {
    return null;
  }
}

/** The remote app behind podcode-core's LAN listener (ACH-373): mounted at INTERNAL_REMOTE_PREFIX on the local server. */
export interface InternalRemote {
  readonly app: express.Express;
  /** A socket podcode-core forwards, its path without the prefix. */
  upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void;
  close(): Promise<void>;
}

/**
 * The remote app alone, for podcode-core's LAN listener (ACH-373, R12d). podcode-core checks Host,
 * Origin and the device token, answers pairing, hello and prove, and forwards only remote routes,
 * as the device. Here every request and socket must carry the user key and the device's id in
 * DEVICE_HEADER, the device must be in remote.json, or it is 403: nothing is ever served as a
 * device without both (fail closed). `POST /revoked/:id` (the user key alone) ends a device's
 * connections, terminals, tabs and mail state when podcode-core revokes it.
 */
export function createInternalRemote(deps: RemoteServerDeps, internal: { auth: UserAuth; dataDir: string }): InternalRemote {
  return listener(deps, { address: '127.0.0.1', port: 0 }, internal) as InternalRemote;
}

export function createRemoteServer(deps: RemoteServerDeps, binding: RemoteBinding): RemoteServer {
  return listener(deps, binding, null) as RemoteServer;
}

function listener(deps: RemoteServerDeps, binding: RemoteBinding, internal: { auth: UserAuth; dataDir: string } | null): RemoteServer | InternalRemote {
  const { manager, hub, terminals, access } = deps;
  const expectedHost = hostFor(binding.address, binding.port).toLowerCase();
  const ownOrigin = `http://${expectedHost}`;
  const hostOk = (host: unknown) => typeof host === 'string' && host.toLowerCase() === expectedHost;
  // No Origin: Node, Electron's main process, curl. A browser page only from this listener itself.
  const originOk = (origin: unknown) => origin === undefined || (typeof origin === 'string' && origin.toLowerCase() === ownOrigin);
  const peerOf = (socket: net.Socket | Duplex): string | null => (socket as net.Socket).remoteAddress ?? null;
  const connections = new DeviceConnections();
  const clock = deps.now ?? Date.now;
  const newConversations = deps.newConversations ?? NEW_CONVERSATIONS;
  /** When each device's agents last started conversations here, within the cap's window (ACH-105). */
  const started = new Map<string, number[]>();
  const deviceOf = (res: Response): RemoteDevice => res.locals.device as RemoteDevice;

  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.set('case sensitive routing', true);
  if (internal) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!internal.auth.allows(req.headers)) {
        res.status(403).json({ error: 'Only PodCode\u2019s own front door may forward a paired device\u2019s request.' });
        return;
      }
      const revoked = req.method === 'POST' ? REVOKED_PATH.exec(req.path)?.[1] : undefined;
      if (revoked) {
        revokeDevice(revoked);
        res.status(204).end();
        return;
      }
      if (req.method === 'GET' && req.path === IDENTITY_PATH) {
        res.json(remoteIdentity(deps.distDir));
        return;
      }
      const device = deviceFromFile(internal.dataDir, req.headers[DEVICE_HEADER]);
      if (!device) {
        res.status(403).json({ error: 'No paired device named on this forwarded request.' });
        return;
      }
      res.locals.device = device;
      connections.trackSocket(device.id, req.socket);
      next();
    });
  } else app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!hostOk(req.headers.host)) {
      res.status(403).json({ error: 'This PodCode answers only on its own address.' });
      return;
    }
    if (!originOk(req.headers.origin)) {
      res.status(403).json({ error: 'Cross-origin request refused.' });
      return;
    }
    // The pairing exchange carries a pairing code instead; exactly this method and path.
    if (req.method === 'POST' && req.path === PAIR_PATH) {
      next();
      return;
    }
    const device = access.verify(bearerToken(req.headers.authorization), peerOf(req.socket));
    if (!device) {
      res.status(401).setHeader('WWW-Authenticate', 'Bearer realm="PodCode"').json({ error: 'This device is not paired with this PodCode, or was removed. Pair it again.' });
      return;
    }
    res.locals.device = device;
    connections.trackSocket(device.id, req.socket);
    next();
  });

  // The pairing exchange: rate-limited per peer address (the socket's, never a forwarded header) and in total.
  if (!internal) app.post(PAIR_PATH, (req: Request, res: Response, next: NextFunction) => {
    const wait = access.pairAttempt(peerOf(req.socket) ?? 'unknown');
    if (wait === null) return next();
    res.status(429).setHeader('Retry-After', String(wait)).json({ error: `Too many pairing attempts. Try again in ${wait} s.` });
  }, express.json({ limit: '4kb' }), (req: Request, res: Response) => {
    const result = access.redeem(req.body?.code, req.body?.name, peerOf(req.socket));
    if (!result.ok) {
      const status = result.reason === 'full' ? 409 : 403;
      const error = result.reason === 'full' ? 'This PodCode has too many paired devices. Remove one first.' : 'That pairing link was used, expired or replaced. Make a new one on the machine you are pairing with.';
      res.status(status).json({ error });
      return;
    }
    const body: RemotePairResponse = { token: result.token, device: result.device, machine: os.hostname(), instanceId: access.instanceId(), apiVersion: REMOTE_API_VERSION, server: serverBuild(deps.distDir) };
    res.status(201).json(body);
  });

  app.use(express.json({ limit: '2mb' }));
  // A paired client checks its token and learns which Mac it reached.
  if (!internal) app.get(HELLO_PATH, (_req: Request, res: Response) => {
    const hello: RemoteHello = { device: deviceOf(res), machine: os.hostname(), capabilities: [...REMOTE_CAPABILITIES], instanceId: access.instanceId(), platform: process.platform, apiVersion: REMOTE_API_VERSION, server: serverBuild(deps.distDir) };
    res.json(hello);
  });
  // Proof that this PodCode holds another device's secret, answered as this listener's own address,
  // so a client can tell a machine that moved address from one that merely claims its instance id.
  if (!internal) app.post(PROVE_PATH, (req: Request, res: Response) => {
    const proof = access.prove(req.body?.deviceId, expectedHost, req.body?.nonce);
    if (!proof) {
      res.status(404).json({ error: 'No such device here.' });
      return;
    }
    res.json({ proof });
  });
  // An agent's settings: every field a local PATCH takes, checked by the shared route as locally
  // (ACH-93, ACH-D129); on the SuperAgent only what the composer's picker changes.
  app.patch('/api/agents/:id', async (req: Request, res: Response, next: NextFunction) => {
    const body: unknown = req.body;
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : null;
    if (!fields) {
      res.status(400).json({ error: 'Send the change as a JSON object.' });
      return;
    }
    const refused = fields.filter(field => !(REMOTE_AGENT_FIELDS as readonly string[]).includes(field));
    if (refused.length) {
      res.status(403).json({ error: `Not accepted from a paired machine: ${refused.slice(0, 5).join(', ')}.`, code: 'field-not-allowed' });
      return;
    }
    const isSuper = (await manager.coreReads.load()).agents().some(agent => agent.id === req.params.id && agent.role === 'super');
    const beyond = fields.filter(field => !(REMOTE_SUPER_FIELDS as readonly string[]).includes(field));
    if (isSuper && beyond.length) {
      res.status(403).json({ error: `The SuperAgent's ${beyond.slice(0, 5).join(', ')} can only be changed on its own machine.`, code: 'super-not-allowed' });
      return;
    }
    next();
  });
  // A project's new name, and nothing else (ACH-93).
  app.patch('/api/projects/:id', (req: Request, res: Response, next: NextFunction) => {
    const body: unknown = req.body;
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : null;
    if (!fields) {
      res.status(400).json({ error: 'Send the change as a JSON object.' });
      return;
    }
    const refused = fields.filter(field => !REMOTE_PROJECT_PATCH_FIELDS.includes(field));
    if (refused.length) {
      res.status(403).json({ error: `Not accepted from a paired machine: ${refused.slice(0, 5).join(', ')}.`, code: 'field-not-allowed' });
      return;
    }
    next();
  });
  // Terminals a device opens are its own: revoking it ends them.
  app.post('/api/terminals', (_req: Request, res: Response, next: NextFunction) => {
    const device = deviceOf(res);
    const json = res.json.bind(res);
    res.json = ((body: unknown) => {
      const id = (body as { id?: unknown } | null)?.id;
      if (res.statusCode === 201 && typeof id === 'string') connections.ownTerminal(device.id, id);
      return json(body);
    }) as Response['json'];
    next();
  });
  // The snapshot without the profile and the SuperAgent's state; it stands in for the shared route.
  // Under core=rust the core's snapshot, read now (ACH-410): a 503 when it can't answer, never the boot copy.
  app.get('/api/state', async (_req: Request, res: Response) => {
    res.json(remoteSnapshot((await manager.coreReads.load()).snapshot(), deviceOf(res).id));
  });

  // Creating and deleting agents and adding a project (ACH-92, ACH-D127, ACH-D128, ACH-D129). Each
  // stands in for the shared route, which is never mounted here (`replaced`).
  const folderRules: FolderRules = deps.folders ?? { home: os.homedir(), dataDir: DATA_DIR };
  const refuse = (res: Response, status: number, code: RemoteRefusal, error: string) => { res.status(status).json({ error, code }); };
  /** The body's keys outside `allowed`; null when the body is not a JSON object. `__proto__` is an own key after JSON.parse, so it counts. */
  const extraKeys = (body: unknown, allowed: readonly string[]): string[] | null => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    return Object.keys(body).filter(key => !allowed.includes(key));
  };
  // Worded for the Mac that shows it, not the one that sends it: never "this Mac" (the other Mac's page shows these as they are).
  const notAllowed = (extra: string[]) => `Not accepted from a paired machine: ${extra.slice(0, 5).join(', ')}.`;

  // A new agent: every field a local create takes, checked as a local create checks it; nothing else.
  app.post('/api/agents', async (req: Request, res: Response) => {
    const body: unknown = req.body ?? {};
    const extra = extraKeys(body, REMOTE_CREATE_FIELDS);
    if (!extra) throw new HttpError(400, 'Send the new agent as a JSON object.');
    if (extra.length) return refuse(res, 403, 'field-not-allowed', notAllowed(extra));
    res.status(201).json(await manager.create(body as RemoteCreateAgentRequest, { origin: 'device' }));
  });
  // A message to an agent, as the composer sends it locally, except that its @mentions name only this
  // machine's agents and projects, never those of machines paired with this one (ACH-105).
  app.post('/api/agents/:id/messages', async (req: Request, res: Response) => {
    await manager.send(String(req.params.id), req.body?.text, req.body?.images, req.body?.mentionHints, 'device', req.body?.sendId);
    const id = sendId(req.body?.sendId);
    res.status(202).json({ ok: true, ...(id ? { id } : {}) });
  });
  // Removing an agent with every worktree option a local remove has (kept by default), but never the SuperAgent.
  app.delete('/api/agents/:id', async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const raw = req.query.worktree;
    const cleanup = raw === undefined || raw === '' ? 'keep' : raw;
    if (cleanup !== 'keep' && cleanup !== 'remove' && cleanup !== 'discard') throw new HttpError(400, 'Unknown worktree option.');
    if ((await manager.coreReads.load()).agents().some(agent => agent.id === id && agent.role === 'super')) return refuse(res, 403, 'super-not-allowed', 'The SuperAgent can only be removed on its own machine.');
    await manager.remove(id, cleanup);
    res.status(204).end();
  });
  // A project: an existing folder in this Mac user's home, by its real path; never created.
  app.post('/api/projects', (req: Request, res: Response) => {
    const body: unknown = req.body ?? {};
    const extra = extraKeys(body, REMOTE_PROJECT_FIELDS);
    if (!extra) throw new HttpError(400, 'Send the project as a JSON object.');
    if (extra.length) return refuse(res, 403, 'field-not-allowed', notAllowed(extra));
    const { path: folder, name } = body as Partial<RemoteAddProjectRequest>;
    if (name !== undefined && typeof name !== 'string') throw new HttpError(400, 'A project\u2019s name is text.');
    const check = checkRemoteFolder(folder, folderRules);
    if (!check.ok) return refuse(res, check.status, check.code, check.error);
    // addProject trims and resolves the path again: it must name the very folder checked.
    if (normalizeDir(check.path) !== check.path) return refuse(res, 400, 'not-a-folder', 'That folder\u2019s name cannot be used for a project.');
    res.status(201).json(manager.addProject({ path: check.path, name, create: false }));
  });
  // The folder picker: folder names and real paths only, in this Mac user's home.
  app.get(FOLDERS_PATH, (req: Request, res: Response) => {
    const raw = req.query.path;
    if (raw !== undefined && typeof raw !== 'string') return refuse(res, 400, 'path-not-absolute', 'Give one folder\u2019s full path.');
    const listing = listRemoteFolders(raw, folderRules);
    if ('ok' in listing) return refuse(res, listing.status, listing.code, listing.error);
    res.json(listing);
  });
  // The SuperAgent's memory, dreams and soul stay on this Mac: 403 for each of these routes, as its removal is.
  const superIn = (agents: { id: string; role: string }[], id: unknown) => typeof id === 'string' && agents.some(agent => agent.id === id && agent.role === 'super');
  // For each event, as last read (an event can't wait for a read): when nothing could be read yet,
  // every agent counts as the SuperAgent, so its local events never leak (ACH-365).
  const isSuper = (id: unknown) => {
    try { return superIn(manager.coreReads.agents(), id); } catch { return true; }
  };
  // The agents as last read, for what can't wait for a read (a tab list, a stream's admit): none before
  // the first read under core=rust, so no agent's tab shows from the boot copy (ACH-410).
  const readAgents = (): Agent[] => {
    try { return manager.coreReads.agents(); } catch { return []; }
  };
  // core=ts checks at once, as before; core=rust reads the core first (a 503 when it can't answer).
  const notTheSuper = (req: Request, res: Response, next: NextFunction) => {
    const check = (agents: { id: string; role: string }[]) => {
      if (superIn(agents, req.params.id)) return refuse(res, 403, 'super-not-allowed', 'The SuperAgent\u2019s memory, dreams and soul are kept on its own machine.');
      next();
    };
    if (!manager.coreIsRust) return check(manager.coreReads.agents());
    manager.coreReads.load().then(view => check(view.agents()), next);
  };
  for (const [method, route] of SUPER_LOCAL_ROUTES) app[method](route, notTheSuper);
  // An agent's dreams without what they learned about the user (ACH-100, ACH-D130; user.md stays here).
  app.get('/api/agents/:id/dreams', (req: Request, res: Response) => {
    res.json(remoteDreams(manager.dreams(String(req.params.id))));
  });
  app.post('/api/agents/:id/dreams/:dreamId/undo', (req: Request, res: Response) => {
    res.json(remoteDream(manager.undoDream(String(req.params.id), String(req.params.dreamId))));
  });
  // A PR's files and commits only for a repo of this Mac's projects, as the list maps them (ACH-97,
  // ACH-D133). A malformed repo, a '.' or '..' part included (ACH-102), goes on to the shared route's own 400.
  app.get('/api/github/prs/detail', async (req: Request, res: Response, next: NextFunction) => {
    const repo = typeof req.query.repo === 'string' ? req.query.repo : '';
    if (isDetailRepo(repo) && !(await manager.prs.isProjectRepo(repo))) {
      return refuse(res, 403, 'repo-not-allowed', 'Only the pull requests of the projects\u2019 own repositories can be read from a paired machine.');
    }
    next();
  });
  // A device's agents messaging this Mac's agents (ACH-112, ACH-D128): new messages and
  // delegations, and answers to what this Mac's agents sent them. The sender is always one of the
  // token's device's agents (peerId), and the SuperAgent here takes mail from this Mac only.
  app.post(REMOTE_MESSAGES_PATH, async (req: Request, res: Response) => {
    const parsed = remoteMessageInput.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, 'Send a message id, the sending and receiving agents, 1 to 10,000 characters of text and whether it expects a reply, within the tool limits.');
    const input = parsed.data;
    const device = deviceOf(res);
    // A new conversation counts against the device's cap; an answer or a retry never does (ACH-105).
    const starts = !input.replyTo && !manager.peerSent(device.id, input.id);
    if (starts) {
      const now = clock();
      const recent = (started.get(device.id) ?? []).filter(at => now - at < newConversations.windowMs);
      started.set(device.id, recent);
      const capped = conversationCapRefusal(recent, now, newConversations);
      if (capped) {
        res.setHeader('Retry-After', String(capped.wait));
        return refuse(res, 429, 'too-many-conversations', capped.message);
      }
    }
    const framed = frameRemoteMessage(input, (await manager.coreReads.load()).agents(), device.name);
    if (!framed.ok) return refuse(res, framed.status, framed.code, framed.message);
    const message = framed.message;
    const sent = deps.core ? await deps.core.peerMessage(device.id, message) : manager.peerMessage(device.id, message);
    if (starts) started.get(device.id)!.push(clock());
    res.status(201).json(sent);
  });
  // What this Mac's agents answered and the device has not collected yet (after it was away).
  app.get(REMOTE_PENDING_PATH, async (_req: Request, res: Response) => {
    res.json(deps.core ? await deps.core.peerPending(deviceOf(res).id) : manager.peerPending(deviceOf(res).id));
  });
  app.post('/api/remote/messages/:id/collected', async (req: Request, res: Response) => {
    const parsed = collectedInput.safeParse(req.body ?? {});
    if (!parsed.success) throw new HttpError(400, 'Say delivered or cancelled.');
    const device = deviceOf(res).id;
    res.json(deps.core ? await deps.core.peerCollected(device, String(req.params.id), parsed.data.status) : manager.peerCollected(device, String(req.params.id), parsed.data.status));
  });
  // Removed agents' archive without the SuperAgent's, which stays on this Mac (ACH-94).
  app.get('/api/archive/agents', (_req: Request, res: Response) => {
    res.json(manager.archivedAgents().filter(agent => agent.role !== 'super'));
  });
  const replaced = new Set(['GET /api/state', 'POST /api/agents', 'POST /api/agents/:id/messages', 'DELETE /api/agents/:id', 'POST /api/projects', 'GET /api/agents/:id/dreams', 'POST /api/agents/:id/dreams/:dreamId/undo', 'GET /api/archive/agents']);
  const usage = deps.usage ?? new UsageTracker(() => manager.engineInfo());
  for (const route of apiRoutes(manager, terminals, usage)) {
    if (isRemoteRoute(route.method, route.path) && !replaced.has(routeKey(route.method, route.path))) mountRoute(app, route);
  }
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found.' });
  });
  app.use(apiError);

  const server = http.createServer(app);
  const pick = (protocols: Set<string>) => (protocols.has(REMOTE_PROTOCOL) ? REMOTE_PROTOCOL : false);
  const feed = new WebSocketServer({ noServer: true, handleProtocols: pick });
  const terminalWss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024, handleProtocols: pick });
  // A viewer sends only small JSON (STREAM.inputBytes each); anything over 64 KB closes it.
  const browserWss = new WebSocketServer({ noServer: true, maxPayload: STREAM.maxPayload, handleProtocols: pick });
  const streams = new BrowserStreams({
    port: bridgeStreamPort(manager.browser),
    tab: id => manager.browser.tab(id),
    // As last read (ACH-410): before any read, no agent, so no tab is admitted rather than one from the boot copy.
    agents: () => readAgents(),
    available: () => manager.browser.available,
  });
  const stopFrames = manager.browser.onFrame((tabId, bytes) => streams.frame(tabId, bytes));
  const stopNotices = manager.browser.onNotice((tabId, text) => streams.notice(tabId, text));

  const onUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const refuse = (status: number, body?: object) => {
      const text = body ? JSON.stringify(body) : '';
      socket.once('finish', () => socket.destroy());
      socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n${body ? 'Content-Type: application/json\r\n' : ''}Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
    };
    // The query string is never read: a token there is no token.
    const { pathname } = new URL(req.url ?? '/', 'http://remote.invalid');
    const terminalId = /^\/ws\/terminal\/([\w-]{1,64})$/.exec(pathname)?.[1];
    const browserTabId = /^\/ws\/browser\/([\w-]{1,64})$/.exec(pathname)?.[1];
    // The event feed, terminals and agents' browser tabs only; never /browser-bridge or anything else.
    if (pathname !== '/ws' && !terminalId && !browserTabId) return refuse(404);
    let device: RemoteDevice | null;
    if (internal) {
      // Forwarded by podcode-core, which checked Host, Origin and the token: the user key and the device, or nothing.
      if (!internal.auth.allows(req.headers)) return refuse(403);
      device = deviceFromFile(internal.dataDir, req.headers[DEVICE_HEADER]);
      if (!device) return refuse(403);
    } else {
      if (!hostOk(req.headers.host) || !originOk(req.headers.origin)) return refuse(403);
      const offered = offeredProtocols(req.headers['sec-websocket-protocol']);
      const inProtocol = offered.find(p => p.startsWith(REMOTE_TOKEN_PROTOCOL_PREFIX))?.slice(REMOTE_TOKEN_PROTOCOL_PREFIX.length) ?? null;
      // The server must answer with a protocol the client offered, and never echoes the token one.
      if (inProtocol !== null && !offered.includes(REMOTE_PROTOCOL)) return refuse(400);
      device = access.verify(bearerToken(req.headers.authorization) ?? inProtocol, peerOf(socket));
      if (!device) return refuse(401);
    }
    if (browserTabId) {
      const open = (who: RemoteDevice) => {
        // Only an agent's tab, not the SuperAgent's, within the per-device limits: before the socket opens.
        const refusal = streams.admit(browserTabId, who.id);
        if (refusal) return refuse(refusal.status, { error: refusal.error, code: refusal.code });
        browserWss.handleUpgrade(req, socket, head, ws => {
          connections.trackWebSocket(who.id, ws);
          ws.on('error', () => ws.terminate());
          streams.attach(browserTabId, { id: who.id, name: friendlyMachineName(who.name) }, ws);
        });
      };
      // Under core=rust whose tab it is comes from the core, read now (ACH-410).
      if (!manager.coreIsRust) return open(device);
      const who = device;
      manager.coreReads.load().then(() => open(who), () => refuse(503, { error: 'The Rust core cannot answer right now.', code: 'core-unavailable' }));
      return;
    }
    const wss = terminalId ? terminalWss : feed;
    wss.handleUpgrade(req, socket, head, ws => {
      connections.trackWebSocket(device.id, ws);
      if (terminalId) {
        terminals.attach(terminalId, ws);
        return;
      }
      // The snapshot first, then the events: it joins the hub as it is greeted (ACH-415).
      const greet = (snapshot: Snapshot) => {
        // Not the SuperAgent's memory, dreams or soul proposal either.
        // Nor another device's agents' mail with this Mac's agents (ACH-112).
        hub.add(ws, event => ('agentId' in event && SUPER_LOCAL_EVENTS.has(event.type) && isSuper(event.agentId) ? null : remoteEvent(event, device.id)));
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'snapshot', data: remoteSnapshot(snapshot, device.id) }));
        hub.send(ws, { type: 'terminals', terminals: terminals.list() });
        hub.send(ws, browserTabs());
      };
      // Under core=rust the core's snapshot, read now (ACH-410); a socket the core can't greet is closed.
      if (!manager.coreIsRust) greet(manager.snapshot());
      else manager.coreReads.load().then(view => greet(view.snapshot()), () => ws.close(1011, 'The Rust core cannot answer right now.'));
    });
  };
  server.on('upgrade', onUpgrade);

  // A revoked device's tabs go back to their agents first, so closing its sockets starts no 60 s wait.
  function revokeDevice(id: string): void {
    streams.deviceRevoked(id);
    // What its agents had not collected yet will never be (ACH-112). Under core=rust the mail is the
    // core's, which cancels it itself when podcode-core revokes the device (ACH-420).
    if (!manager.coreIsRust) manager.peerDeviceRevoked(id);
    started.delete(id);
    connections.closeDevice(id, terminals);
  }
  // Behind podcode-core, it revokes (remote.json is its own) and says so on POST /revoked/:id.
  const stopRevokes = internal ? () => undefined : access.onRevoke(revokeDevice);
  // Agents' browser tabs (ACH-96): the whole list after any change, to paired devices only.
  const browserTabs = (opened?: string): ServerEvent => {
    const agents = readAgents();
    const tab = opened ? manager.browser.tab(opened) : undefined;
    return { type: 'browserTabs', tabs: remoteBrowserTabs(manager.browser.tabList(), agents), ...(tab && remoteTabAllowed(tab, agents) === 'ok' ? { opened } : {}) };
  };
  const stopTabs = manager.browser.onTabs(change => {
    // Closed tabs end their streams and a hand-back at this Mac ends a device's control at once, the
    // core answering or not (ACH-422): its agent checks fail closed, as readAgents is [] until a read.
    streams.tabsChanged();
    // Whose tab it is under core=rust comes from the core, read now (ACH-415); unread, no list goes out.
    const send = () => hub.broadcastRemote(browserTabs(change.opened));
    if (!manager.coreIsRust) send();
    else manager.coreReads.load().then(send, () => undefined);
    deps.coreTabs?.(change.opened);
  });
  const ping = setInterval(() => {
    for (const ws of [...feed.clients, ...terminalWss.clients, ...browserWss.clients]) ws.ping();
  }, 30_000);
  ping.unref();

  let closed: Promise<void> | null = null;
  const closeAll = () => {
    closed ??= new Promise<void>(resolve => {
      clearInterval(ping);
      stopRevokes();
      stopTabs();
      stopFrames();
      stopNotices();
      streams.closeAll();
      for (const id of connections.devices()) connections.closeDevice(id, terminals);
      for (const ws of [...feed.clients, ...terminalWss.clients, ...browserWss.clients]) ws.terminate();
      feed.close();
      terminalWss.close();
      browserWss.close();
      if (!server.listening) return resolve();
      server.close(() => resolve());
      server.closeAllConnections();
    });
    return closed;
  };
  if (internal) return { app, upgrade: onUpgrade, close: closeAll };
  return {
    http: server,
    binding,
    listen: () => new Promise<void>((resolve, reject) => {
      const fail = (err: Error) => { server.off('listening', ok); reject(err); };
      const ok = () => { server.off('error', fail); resolve(); };
      server.once('error', fail);
      server.once('listening', ok);
      server.listen({ host: binding.address, port: binding.port, exclusive: true });
    }),
    onError: listener => { server.on('error', listener); },
    closeDevice: id => {
      streams.deviceRevoked(id);
      connections.closeDevice(id, terminals);
    },
    close: closeAll,
  };
}

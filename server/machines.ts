import express, { type Express, type NextFunction, type Request, type Response, type Router } from 'express';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import WebSocket from 'ws';
import { REMOTE_NOT_ALLOWED, remoteId, splitRemoteId, type AddMachineError, type MachineEditError, type MachineRef, type MachineRequestError, type MachineState, type MachineView } from '../shared/machines.ts';
import { parsePairingLink, REMOTE_API_VERSION, REMOTE_CAPABILITIES, REMOTE_MESSAGES_PATH, REMOTE_PENDING_PATH, REMOTE_PROTOCOL, REMOTE_SUPER_FIELDS, remoteCollectedPath, splitPeerId, type RemoteCapability, type RemoteCollected, type RemoteHello, type RemoteMessageRequest, type RemotePairResponse, type RemoteServerBuild, type RemoteSnapshot } from '../shared/remote.ts';
import type { Agent, Approval, Conversation, EngineInfo, EngineKind, EngineModels, EngineUsage, Entry, PeerMessage, Project, ServerEvent, Snapshot, TerminalInfo } from '../shared/types.ts';
import type { Hub } from './hub.ts';
import { cleanMachineName, INSTANCE_ID, newMachineId, validToken, type MachineRecord, type MachineStore } from './machineStore.ts';
import { BODY_ID_FIELDS, namespaceIds, remoteAgent, remoteApproval, remoteBrowserTab, remoteConversation, remoteEntry, remoteMessage, remoteProject, remoteTerminal, stripPrefix } from './machineView.ts';
import { checkBindAddress, hostFor } from './remoteAddress.ts';
import { LOCAL_ONLY_ROUTES, REMOTE_ROUTES } from './remoteRoutes.ts';
import { FOLDERS_PATH, HELLO_PATH, PAIR_PATH, PROVE_PATH } from './remoteServer.ts';
import type { MachineRoute, MachineTarget } from './lanClient.ts';
import type { ArchivedAgent } from '../shared/archive.ts';
import type { PrPageData } from '../shared/prs.ts';
import { deviceProof, tokenSecretHash } from './remoteAccess.ts';
import { friendlyMachineName } from '../shared/machineName.ts';
import type { BrowserTabState } from '../shared/browser.ts';
import { STREAM } from '../shared/remoteBrowser.ts';

/**
 * The laptop side of remote access (ACH-88, docs/ACH-88-client-api.md): the machines this PodCode
 * is paired with, one connection to each, their agents merged into this Mac's state, and every
 * request for one of their objects passed on to the right machine.
 *
 * Only this server talks to another Mac, never the page (ACH-85's Origin rule). Each machine gets
 * fresh headers: its Host, the device token as a Bearer, and the body's type; never the page's
 * own headers, which carry this Mac's user key. A machine's events go to this Mac's own windows
 * only (Hub.broadcastLocal), never on to devices paired with this Mac.
 */

export interface MachineTimings {
  /** Hello, pairing and opening sockets. */
  connectTimeoutMs: number;
  /** A request passed on for the page. */
  requestTimeoutMs: number;
  /** No ping or event for this long and the feed counts as dropped (the other Mac pings every 30 s). */
  feedSilenceMs: number;
  /**
   * One try at an agent's message to a machine's agent, or at reading its transcript (ACH-112).
   * A message is tried twice with the same id, so both tries fit an agent's 10 s tool call.
   */
  mailTimeoutMs: number;
  /** Delay before retry number `attempt` (1, 2, ...). */
  backoff(attempt: number): number;
}

export const DEFAULT_TIMINGS: MachineTimings = {
  connectTimeoutMs: 5000,
  requestTimeoutMs: 20_000,
  feedSilenceMs: 90_000,
  mailTimeoutMs: 4000,
  backoff: attempt => Math.min(60_000, 2000 * 2 ** Math.max(0, attempt - 1)),
};

/** Where to open a connection for a machine's address (tests send it to 127.0.0.1). */
export type Dial = (host: string, port: number) => { host: string; port: number };

/** This Mac's own snapshot and terminals, without any machine. */
export interface LocalView {
  snapshot(): Snapshot;
  terminals(): TerminalInfo[];
}

/**
 * Where a machine's mail for this Mac's agents goes (ACH-112): the manager, which keeps its own
 * copy of each message between one of its agents and a machine's agent (server/pairedMail.ts).
 */
export interface MailSink {
  /** An answer from a machine's agent to one of this Mac's agents: delivered here, or refused (cancelled). Called again for the same message, it changes nothing. */
  receive(machine: MachineRef, message: PeerMessage): 'delivered' | 'cancelled' | Promise<'delivered' | 'cancelled'>;
  /** How a message from one of this Mac's agents is doing there (queued, delivering, delivered, failed). */
  status(machine: MachineRef, message: PeerMessage): void | Promise<void>;
}

export interface MachinesDeps {
  store: MachineStore;
  hub: Pick<Hub, 'broadcastLocal'>;
  local: LocalView & { busy(ids: string[]): Record<string, string> };
  /** The Local Network check (server/localNetwork.ts), to tell a blocked LAN from a dead host. */
  localNetwork?: () => Promise<'granted' | 'blocked' | 'unknown'>;
  /**
   * Where connections to a machine are opened (ACH-89): in the desktop app, a relay in its main
   * process (server/lanClient.ts), so macOS counts the LAN socket as PodCode's. Without one, `dial`
   * (tests), else the machine's own address.
   */
  route?: MachineRoute;
  dial?: Dial;
  timings?: Partial<MachineTimings>;
  /** How this Mac is listed on the other one. */
  deviceName?: () => string;
  now?: () => number;
}

/** Above this many bytes waiting to go out on one side of a terminal relay, reading the other side pauses. */
export const RELAY_HIGH_WATER = 1024 * 1024;
/** Reading resumes once the waiting bytes drop below this. */
export const RELAY_LOW_WATER = 256 * 1024;
/** For a browser tab's frames (ACH-96): a few frames, not a megabyte, before the machine is held back. */
export const BROWSER_RELAY_HIGH_WATER = 512 * 1024;

function frameSize(data: WebSocket.RawData): number {
  if (Array.isArray(data)) return data.reduce((total, part) => total + part.length, 0);
  return data instanceof ArrayBuffer ? data.byteLength : data.length;
}

/** The parts of a WebSocket a relay uses; a fake in tests. */
export interface RelaySide {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: WebSocket.RawData, options: { binary: boolean }): void;
  pause(): void;
  resume(): void;
  on(event: 'message', listener: (data: WebSocket.RawData, isBinary: boolean) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
}

/**
 * Pass frames from one socket to the other, open sockets only. When `to` has more than `high`
 * bytes waiting (a slow page, a slow LAN), stop reading `from`, so TCP pushes back to the sender
 * (and on the machine, its terminal pauses its shell); read again once `to` drains below `low`.
 */
export function relayFrames(from: RelaySide, to: RelaySide, high = RELAY_HIGH_WATER, low = RELAY_LOW_WATER, pollMs = 25): void {
  let timer: NodeJS.Timeout | null = null;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };
  from.on('message', (data, isBinary) => {
    if (to.readyState !== WebSocket.OPEN) return;
    to.send(data, { binary: isBinary });
    if (timer || to.bufferedAmount <= high) return;
    from.pause();
    timer = setInterval(() => {
      if (to.readyState !== WebSocket.OPEN) return stop();
      if (to.bufferedAmount > low) return;
      stop();
      from.resume();
    }, pollMs);
    timer.unref();
  });
  from.on('close', stop);
  to.on('close', stop);
}

/**
 * Keystrokes a page sends before the machine's terminal has opened wait, up to `cap` bytes; more
 * closes the page's socket with 1009 rather than growing memory. They go out in order on open.
 */
export function holdUntilOpen(
  client: Pick<RelaySide, 'on'> & { close(code: number, reason: string): void },
  upstream: Pick<RelaySide, 'readyState' | 'send'> & { on(event: 'open', listener: () => void): unknown },
  cap = RELAY_HIGH_WATER,
): void {
  const pending: [WebSocket.RawData, boolean][] = [];
  let bytes = 0;
  let over = false;
  client.on('message', (data, isBinary) => {
    if (upstream.readyState !== WebSocket.CONNECTING || over) return;
    bytes += frameSize(data);
    if (bytes > cap) {
      over = true;
      pending.length = 0;
      client.close(1009, 'Too much input before the terminal opened.');
    } else pending.push([data, isBinary]);
  });
  upstream.on('open', () => {
    for (const [data, isBinary] of pending.splice(0)) upstream.send(data, { binary: isBinary });
  });
}

export class MachineError extends Error {
  readonly status: number;
  readonly code: AddMachineError | MachineEditError | MachineRequestError;

  constructor(status: number, code: AddMachineError | MachineEditError | MachineRequestError, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface CallResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

interface CallOptions {
  method: string;
  path: string;
  token?: string;
  body?: Buffer;
  contentType?: string;
  fileName?: string;
  timeoutMs: number;
  agent?: http.Agent;
}

const MAX_RESPONSE = 32 * 1024 * 1024;
const MESSAGES_KEPT = 300;
/** A feed that drops sooner than this after opening is retried with backoff, not at once. */
const STABLE_MS = 10_000;
const RAW_UPLOADS = new Set(['POST /api/agents/:id/attachments', 'POST /api/channels/:id/attachments']);
/** Query keys that hold the id of the request's target (`?agent=`, `?project=`, `?ids=a,b`). */
const QUERY_ID_KEYS: ReadonlySet<string> = new Set(['agent', 'project', 'ids']);
/**
 * Routes whose body may name the machine as `machineId`: a new agent or project has no id of that
 * machine's yet (ACH-92), and a models refresh names nothing else (ACH-93).
 */
const MACHINE_ID_ROUTES: ReadonlySet<string> = new Set(['POST /api/agents', 'POST /api/projects', 'POST /api/models/refresh']);
/** Routes a machine has only from ACH-92 on, by the capability its hello lists. */
const ROUTE_CAPABILITY: ReadonlyMap<string, RemoteCapability> = new Map<string, RemoteCapability>([
  ['POST /api/agents', 'agents:create'],
  ['DELETE /api/agents/:id', 'agents:delete'],
  ['POST /api/projects', 'projects:add'],
  [`GET ${FOLDERS_PATH}`, 'folders'],
  // ACH-93.
  ['PATCH /api/projects/:id', 'projects:edit'],
  ['DELETE /api/projects/:id', 'projects:edit'],
  ['DELETE /api/agents/:id/walkthroughs/:wid', 'walkthroughs:delete'],
  ['POST /api/work/cleanup', 'work:cleanup'],
  ['POST /api/models/refresh', 'models:refresh'],
  // ACH-94.
  ['GET /api/archive/agents', 'archive'],
  // ACH-97.
  ['GET /api/github/prs', 'prs'],
  ['GET /api/github/prs/detail', 'prs'],
  ['GET /api/usage/:engine', 'usage'],
  ['POST /api/usage/:engine/refresh', 'usage'],
]);

/** The capability a request needs: by its route, and for an agent PATCH beyond the model picker's fields, `agents:edit`. */
function neededCapability(key: string, body: unknown): RemoteCapability | undefined {
  if (key === 'PATCH /api/agents/:id') {
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
    return fields.some(field => !(REMOTE_SUPER_FIELDS as readonly string[]).includes(field)) ? 'agents:edit' : undefined;
  }
  return ROUTE_CAPABILITY.get(key);
}

/** A body without its `machineId`, which only chose the machine and is not the other Mac's field. */
function withoutMachineId(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Buffer.isBuffer(body)) return body;
  const { machineId: _machineId, ...rest } = body as Record<string, unknown>;
  return rest;
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * A socket to `target` that opens with its relay secret when it has one (ACH-89), before any HTTP
 * or WebSocket bytes; for the HTTP client and both WebSocket clients alike.
 */
function connectTo(target: MachineTarget): net.Socket {
  const socket = net.connect({ host: target.host, port: target.port });
  if (target.prefix) socket.write(target.prefix);
  return socket;
}

function wsHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

function defaultDeviceName(): string {
  return cleanMachineName(os.hostname().replace(/\.local$/i, '')) || 'PodCode';
}

class Connection {
  readonly id: string;
  name: string;
  readonly host: string;
  readonly port: number;
  readonly deviceId: string;
  readonly addedAt: number;
  state: MachineState = 'connecting';
  message: string | null = null;
  hostName: string | null = null;
  apiVersion: number | null = null;
  server: RemoteServerBuild | null = null;
  connectedAt: number | null = null;
  lastSeenAt: number | null = null;
  retryAt: number | null = null;
  models: Record<EngineKind, EngineModels> | null = null;
  engines: Record<EngineKind, EngineInfo> | null = null;
  /** From its hello (ACH-92): null until one answered, [] from a PodCode before ACH-92. Kept across a reconnect. */
  capabilities: RemoteCapability[] | null = null;
  agents = new Map<string, Agent>();
  projects = new Map<string, Project>();
  approvals = new Map<string, Approval>();
  conversations = new Map<string, Conversation>();
  messages: PeerMessage[] = [];
  terminals: TerminalInfo[] = [];
  /** Its agents' browser tabs, as it last listed them (ACH-96), ids namespaced. */
  browserTabs: BrowserTabState[] = [];
  /** Its list came at least once (an empty one too): a window that connects is told it, so its next tab opens beside. */
  browserTabsListed = false;
  readonly relays = new Set<WebSocket>();
  readonly agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  private ws: WebSocket | null = null;
  private retry: NodeJS.Timeout | null = null;
  private silence: NodeJS.Timeout | null = null;
  private attempt = 0;
  private closed = false;
  private readonly owner: Machines;

  constructor(owner: Machines, record: MachineRecord) {
    this.owner = owner;
    this.id = record.id;
    this.name = record.name;
    this.host = record.host;
    this.port = record.port;
    this.deviceId = record.deviceId;
    this.addedAt = record.addedAt;
  }

  ref(): MachineRef {
    return { id: this.id, name: this.name };
  }

  view(): MachineView {
    return {
      id: this.id,
      name: this.name,
      host: this.host,
      port: this.port,
      state: this.state,
      message: this.message,
      machine: this.hostName,
      deviceId: this.deviceId,
      apiVersion: this.apiVersion,
      server: this.server,
      addedAt: this.addedAt,
      connectedAt: this.state === 'connected' ? this.connectedAt : null,
      lastSeenAt: this.lastSeenAt,
      retryAt: this.retryAt,
      agents: this.agents.size,
      models: this.models,
      engines: this.engines,
      capabilities: this.capabilities,
    };
  }

  private clearTimers(): void {
    if (this.retry) clearTimeout(this.retry);
    if (this.silence) clearTimeout(this.silence);
    this.retry = null;
    this.silence = null;
    this.retryAt = null;
  }

  private setState(state: MachineState, message: string | null): void {
    this.state = state;
    this.message = message;
    this.owner.changed();
  }

  /** Say hello, then open the event feed. */
  async connect(): Promise<void> {
    if (this.closed) return;
    this.clearTimers();
    this.closeFeed();
    this.setState('connecting', null);
    const token = await this.owner.store.token(this.id);
    if (this.closed) return;
    if (!token) {
      // Sealed by the desktop app, which did not answer (busy at start, or not running this server): try again later.
      this.retryLater('unreachable', 'Its key is sealed by the PodCode desktop app and could not be opened yet. Open PodCode from the app to use this machine.');
      return;
    }
    let hello: CallResult;
    try {
      hello = await this.owner.call(this, { method: 'GET', path: HELLO_PATH, token, timeoutMs: this.owner.timings.connectTimeoutMs, agent: this.agent });
    } catch (err) {
      if (!this.closed) await this.fail(err as NodeJS.ErrnoException);
      return;
    }
    if (this.closed) return;
    if (hello.status === 401) return this.revoked();
    const body = parseJson(hello.body) as Partial<RemoteHello> | null;
    if (hello.status !== 200 || !body || typeof body.apiVersion !== 'number') {
      await this.fail(Object.assign(new Error(`It answered ${hello.status}.`), { code: 'EBADANSWER' }));
      return;
    }
    this.lastSeenAt = this.owner.now();
    if (typeof body.instanceId === 'string') this.owner.store.setInstance(this.id, body.instanceId);
    this.hostName = typeof body.machine === 'string' ? body.machine : this.hostName;
    this.apiVersion = body.apiVersion;
    this.server = body.server ?? null;
    this.capabilities = Array.isArray(body.capabilities) ? REMOTE_CAPABILITIES.filter(c => body.capabilities?.includes(c)) : [];
    if (body.apiVersion !== REMOTE_API_VERSION) {
      this.dropLive();
      this.setState('update-needed', `${this.name} runs a PodCode with remote API ${body.apiVersion}; this one has ${REMOTE_API_VERSION}. Update the older one, then reconnect.`);
      return;
    }
    let target: MachineTarget;
    try {
      target = await this.owner.target(this);
    } catch (err) {
      if (!this.closed) await this.fail(err as NodeJS.ErrnoException);
      return;
    }
    if (this.closed) return;
    this.openFeed(token, target);
  }

  private openFeed(token: string, target: MachineTarget): void {
    const ws = new WebSocket(`ws://${wsHost(target.host)}:${target.port}/ws`, [REMOTE_PROTOCOL], {
      headers: { Host: hostFor(this.host, this.port), Authorization: `Bearer ${token}` },
      createConnection: () => connectTo(target),
      handshakeTimeout: this.owner.timings.connectTimeoutMs,
      maxPayload: 64 * 1024 * 1024,
    });
    this.ws = ws;
    let lost = false;
    const lose = (err: NodeJS.ErrnoException | null) => {
      if (lost || ws !== this.ws) return;
      lost = true;
      void this.feedLost(err);
    };
    ws.on('unexpected-response', (req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      req.destroy();
      if (ws !== this.ws) return;
      lost = true;
      this.ws = null;
      if (status === 401) this.revoked();
      else void this.fail(Object.assign(new Error(`It answered ${status}.`), { code: 'EBADANSWER' }));
    });
    ws.on('open', () => this.heard());
    ws.on('ping', () => this.heard());
    ws.on('message', data => {
      this.heard();
      const event = parseJson(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)) as ServerEvent | null;
      if (event && typeof event === 'object') this.onEvent(event);
    });
    ws.on('error', err => lose(err as NodeJS.ErrnoException));
    ws.on('close', () => lose(null));
  }

  private heard(): void {
    this.lastSeenAt = this.owner.now();
    if (this.silence) clearTimeout(this.silence);
    this.silence = setTimeout(() => this.ws?.terminate(), this.owner.timings.feedSilenceMs);
    this.silence.unref();
  }

  private closeFeed(): void {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners('close');
      ws.on('error', () => undefined);
      ws.terminate();
    }
  }

  browserTabsEvent(opened?: string): ServerEvent {
    return { type: 'browserTabs', machineId: this.id, tabs: this.browserTabs, ...(opened && this.browserTabs.some(tab => tab.id === opened) ? { opened } : {}) };
  }

  /** Approvals and terminals only make sense while connected. */
  private dropLive(): void {
    const approvals = [...this.approvals.values()];
    this.approvals.clear();
    for (const a of approvals) this.owner.broadcast({ type: 'approvalResolved', id: `${this.id}--${a.id}`, agentId: `${this.id}--${a.agentId}` });
    const hadTerminals = this.terminals.length > 0;
    this.terminals = [];
    if (hadTerminals) this.owner.broadcastTerminals();
    for (const relay of this.relays) relay.close(4404, 'The machine went away.');
  }

  private async feedLost(err: NodeJS.ErrnoException | null): Promise<void> {
    if (this.closed) return;
    const wasConnected = this.state === 'connected';
    const lasted = this.connectedAt ? this.owner.now() - this.connectedAt : 0;
    this.ws = null;
    if (this.silence) clearTimeout(this.silence);
    this.dropLive();
    // A feed that was up a while is retried at once: one hello tells a revoke (401) from a blip.
    if (wasConnected && lasted >= STABLE_MS) {
      this.attempt = 0;
      await this.connect();
      return;
    }
    await this.fail(err ?? Object.assign(new Error('The connection closed.'), { code: 'ECONNRESET' }));
  }

  private async fail(err: NodeJS.ErrnoException): Promise<void> {
    const { state, message } = await this.owner.classify(err, this);
    if (this.closed) return;
    this.retryLater(state, message);
  }

  private retryLater(state: 'unreachable' | 'local-network-blocked', message: string): void {
    this.closeFeed();
    this.dropLive();
    this.attempt += 1;
    const delay = this.owner.timings.backoff(this.attempt);
    this.retryAt = this.owner.now() + delay;
    this.retry = setTimeout(() => { void this.connect(); }, delay);
    this.retry.unref();
    this.setState(state, message);
  }

  revoked(): void {
    this.clearTimers();
    this.closeFeed();
    this.dropLive();
    this.setState('revoked', `${this.name} no longer accepts this machine (it was removed there). Pair again with a new link.`);
  }

  private onEvent(event: ServerEvent): void {
    const m = this.id;
    const ns = (id: string) => `${m}--${id}`;
    switch (event.type) {
      case 'snapshot': return this.applySnapshot(event.data as unknown as RemoteSnapshot);
      case 'agent':
        this.agents.set(event.agent.id, event.agent);
        return this.owner.broadcast({ type: 'agent', agent: remoteAgent(event.agent, this.ref()) });
      case 'agentRemoved':
        this.agents.delete(event.id);
        return this.owner.broadcast({ type: 'agentRemoved', id: ns(event.id) });
      case 'project':
        this.projects.set(event.project.id, event.project);
        return this.owner.broadcast({ type: 'project', project: remoteProject(event.project, this.ref()) });
      case 'projectRemoved':
        this.projects.delete(event.id);
        return this.owner.broadcast({ type: 'projectRemoved', id: ns(event.id) });
      case 'entry':
        return this.owner.broadcast({ type: 'entry', entry: remoteEntry(event.entry, m) });
      case 'message':
        // Mail with this Mac's own agents (ACH-112) shows as their own copies, not as the machine's.
        if (this.owner.ownMail(this, event.message)) return undefined;
        this.messages = [...this.messages.filter(x => x.id !== event.message.id), event.message].slice(-MESSAGES_KEPT);
        return this.owner.broadcast({ type: 'message', message: remoteMessage(event.message, m) });
      case 'conversation':
        if (this.ownsPeer(event.conversation.startedBy)) return undefined;
        this.conversations.set(event.conversation.id, event.conversation);
        return this.owner.broadcast({ type: 'conversation', conversation: remoteConversation(event.conversation, m) });
      case 'approval':
        this.approvals.set(event.approval.id, event.approval);
        return this.owner.broadcast({ type: 'approval', approval: remoteApproval(event.approval, m) });
      case 'approvalResolved':
        this.approvals.delete(event.id);
        return this.owner.broadcast({ type: 'approvalResolved', id: ns(event.id), agentId: ns(event.agentId) });
      case 'terminals':
        this.terminals = event.terminals;
        return this.owner.broadcastTerminals();
      case 'browserTabs':
        // Kept while it is away, so its tabs say why they do not show; dropped when it is removed here.
        this.browserTabs = (Array.isArray(event.tabs) ? event.tabs : []).filter(tab => tab && typeof tab.id === 'string').map(tab => remoteBrowserTab(tab, m));
        this.browserTabsListed = true;
        return this.owner.broadcast(this.browserTabsEvent(event.opened ? ns(event.opened) : undefined));
      case 'models':
        this.models = event.models;
        return this.owner.changed();
      // An agent's memory, dreams and soul proposal (ACH-100, ACH-D130), so its panels stay live here.
      case 'memory':
        return this.owner.broadcast({ type: 'memory', agentId: ns(event.agentId), entries: event.entries });
      case 'dream':
        return this.owner.broadcast({ type: 'dream', agentId: ns(event.agentId), dream: namespaceIds(event.dream, m) });
      case 'soulProposal':
        return this.owner.broadcast({ type: 'soulProposal', agentId: ns(event.agentId), proposal: event.proposal });
      default:
        return undefined; // channels, notes: not merged (docs/ACH-88-client-api.md)
    }
  }

  private applySnapshot(data: RemoteSnapshot): void {
    this.agents = new Map((data.agents ?? []).map(a => [a.id, a]));
    this.projects = new Map((data.projects ?? []).map(p => [p.id, p]));
    this.approvals = new Map((data.approvals ?? []).map(a => [a.id, a]));
    this.conversations = new Map((data.conversations ?? []).filter(c => !this.ownsPeer(c.startedBy)).map(c => [c.id, c]));
    this.messages = (data.messages ?? []).filter(m => !this.ownsPeer(m.fromAgentId) && !this.ownsPeer(m.toAgentId)).slice(-MESSAGES_KEPT);
    this.models = data.models ?? this.models;
    this.engines = data.engines ?? this.engines;
    this.attempt = 0;
    this.connectedAt = this.owner.now();
    this.retryAt = null;
    this.state = 'connected';
    this.message = null;
    // One merged snapshot to this Mac's windows: it adds, updates and drops this machine's objects at once.
    this.owner.broadcastSnapshot();
    this.owner.changed();
    // Answers that waited there while this Mac was away (ACH-112).
    void this.owner.collectPending(this);
  }

  /** One of this Mac's agents as that machine knows it (`remote:<this device>:<agent>`, ACH-112). */
  ownsPeer(id: string): boolean {
    return splitPeerId(id)?.deviceId === this.deviceId;
  }

  /** Remove for good: close everything; the store is the caller's. */
  stop(): void {
    this.closed = true;
    this.clearTimers();
    this.closeFeed();
    for (const relay of this.relays) relay.close(4404, 'The machine was removed.');
    this.relays.clear();
    this.agent.destroy();
  }

  /** Try now, from the start (reconnect, or after pairing again). */
  restart(): Promise<void> {
    this.attempt = 0;
    return this.connect();
  }
}

export class Machines {
  readonly store: MachineStore;
  readonly timings: MachineTimings;
  readonly dial: Dial;
  readonly now: () => number;
  private readonly deps: MachinesDeps;
  private readonly conns = new Map<string, Connection>();

  constructor(deps: MachinesDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.timings = { ...DEFAULT_TIMINGS, ...deps.timings };
    this.dial = deps.dial ?? ((host, port) => ({ host, port }));
    this.now = deps.now ?? Date.now;
    for (const record of this.store.list()) this.conns.set(record.id, new Connection(this, record));
  }

  /** Connect to every paired machine (at start). */
  start(): void {
    this.pushRoutes();
    for (const conn of this.conns.values()) void conn.connect();
  }

  /** Where to open a connection: the route's relay (desktop app), `dial` (tests), or the machine itself. */
  async target(machine: { id?: string | null; host: string; port: number }): Promise<MachineTarget> {
    if (this.deps.route) return this.deps.route.target({ id: machine.id ?? null, host: machine.host, port: machine.port });
    return this.dial(machine.host, machine.port);
  }

  /** Tell the route which machines may be relayed to, at which address, and which were revoked. */
  private pushRoutes(): void {
    this.deps.route?.machines?.([...this.conns.values()].map(c => ({ id: c.id, host: c.host, port: c.port, active: c.state !== 'revoked' })));
  }

  close(): void {
    for (const conn of this.conns.values()) conn.stop();
  }

  list(): MachineView[] {
    return [...this.conns.values()].map(c => c.view()).sort((a, b) => a.addedAt - b.addedAt);
  }

  // ---- what this Mac's windows see ------------------------------------------

  changed(): void {
    this.pushRoutes();
    this.deps.hub.broadcastLocal({ type: 'machines', machines: this.list() });
  }

  broadcast(event: ServerEvent): void {
    this.deps.hub.broadcastLocal(event);
  }

  broadcastSnapshot(): void {
    this.deps.hub.broadcastLocal({ type: 'snapshot', data: this.snapshot(this.deps.local.snapshot()) });
  }

  broadcastTerminals(): void {
    this.deps.hub.broadcastLocal({ type: 'terminals', terminals: this.terminals(this.deps.local.terminals()) });
  }

  /** This Mac's snapshot with every machine's agents, projects, messages and (while connected) approvals. */
  /** Every machine's agents and projects as this Mac knows them: ids namespaced, tagged with the machine. */
  paired(): { agents: Agent[]; projects: Project[] } {
    const conns = [...this.conns.values()];
    return {
      agents: conns.flatMap(c => [...c.agents.values()].map(a => remoteAgent(a, c.ref()))),
      projects: conns.flatMap(c => [...c.projects.values()].map(p => remoteProject(p, c.ref()))),
    };
  }

  snapshot(local: Snapshot): Snapshot {
    const conns = [...this.conns.values()];
    const paired = this.paired();
    return {
      ...local,
      agents: [...local.agents, ...paired.agents],
      projects: [...local.projects, ...paired.projects],
      approvals: [...local.approvals, ...conns.filter(c => c.state === 'connected').flatMap(c => [...c.approvals.values()].map(a => remoteApproval(a, c.id)))],
      messages: [...local.messages, ...conns.flatMap(c => c.messages.map(m => remoteMessage(m, c.id)))],
      conversations: [...local.conversations, ...conns.flatMap(c => [...c.conversations.values()].map(x => remoteConversation(x, c.id)))],
      machines: this.list(),
    };
  }

  /** Each paired machine's browser tabs, for a window that just connected (ACH-96). */
  browserTabEvents(): ServerEvent[] {
    return [...this.conns.values()].filter(c => c.browserTabsListed).map(c => c.browserTabsEvent());
  }

  terminals(local: TerminalInfo[]): TerminalInfo[] {
    return [...local, ...[...this.conns.values()].filter(c => c.state === 'connected').flatMap(c => c.terminals.map(t => remoteTerminal(t, c.ref())))];
  }

  /** The view createApp and createServer use for this Mac's own windows. */
  merged(): LocalView {
    return { snapshot: () => this.snapshot(this.deps.local.snapshot()), terminals: () => this.terminals(this.deps.local.terminals()) };
  }

  // ---- talking to a machine --------------------------------------------------

  /** `machine.id`: a paired machine at its stored address; none while pairing with a link's address. */
  async call(machine: { id?: string | null; host: string; port: number }, options: CallOptions): Promise<CallResult> {
    const target = await this.target(machine);
    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = { Host: hostFor(machine.host, machine.port) };
      if (options.token) headers.Authorization = `Bearer ${options.token}`;
      if (options.body) {
        headers['Content-Type'] = options.contentType ?? 'application/octet-stream';
        headers['Content-Length'] = options.body.length;
      }
      if (options.fileName) headers['x-file-name'] = options.fileName;
      // Through a relay, one connection per request, each opening with the relay's secret. No `agent`
      // key at all: Node uses createConnection only then (agent: false would make a fresh Agent).
      const via = target.prefix ? { createConnection: () => connectTo(target) } : { agent: options.agent ?? false };
      const req = http.request({ host: target.host, port: target.port, method: options.method, path: options.path, headers, ...via }, res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE) req.destroy(Object.assign(new Error('The answer was too large.'), { code: 'ETOOBIG' }));
          else chunks.push(chunk);
        });
        res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }); });
        res.on('error', err => { clearTimeout(timer); reject(err); });
      });
      const timer = setTimeout(() => req.destroy(Object.assign(new Error('No answer in time.'), { code: 'ETIMEDOUT' })), options.timeoutMs);
      timer.unref();
      req.on('error', err => { clearTimeout(timer); reject(err); });
      req.end(options.body);
    });
  }

  /** A failed connection as a state: a blocked LAN only when the host is on the LAN and the check does not say granted. */
  async classify(err: NodeJS.ErrnoException, machine: { host: string; port: number; name?: string }): Promise<{ state: 'unreachable' | 'local-network-blocked'; message: string }> {
    const who = machine.name ? friendlyMachineName(machine.name) : hostFor(machine.host, machine.port);
    const code = err?.code ?? '';
    if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
      const check = checkBindAddress(machine.host);
      const lan = check.ok && check.kind === 'lan';
      const probe = lan ? await this.deps.localNetwork?.().catch(() => 'unknown' as const) ?? 'unknown' : 'granted';
      if (lan && probe !== 'granted') {
        return { state: 'local-network-blocked', message: `macOS is blocking PodCode from the local network, so ${who} cannot be reached. Allow PodCode in System Settings > Privacy & Security > Local Network (or check for a VPN that blocks LAN traffic).` };
      }
      return { state: 'unreachable', message: `${who} cannot be reached (no route to it). Is it awake and on the same network or tailnet?` };
    }
    if (code === 'ECONNREFUSED') return { state: 'unreachable', message: `Nothing answers at ${hostFor(machine.host, machine.port)}. Is PodCode running there with remote access on?` };
    if (code === 'ETIMEDOUT') return { state: 'unreachable', message: `${who} did not answer in time. It may be asleep or off.` };
    if (code === 'EBADANSWER') return { state: 'unreachable', message: `${who} gave an answer PodCode does not understand. ${err.message}` };
    return { state: 'unreachable', message: `${who} cannot be reached right now.` };
  }

  // ---- this Mac's agents' mail with a machine's agents (ACH-112) ---------------

  private mail: MailSink | null = null;
  private readonly collecting = new Set<string>();

  /** Where answers for this Mac's agents go; set once the manager is up. Collects what waits on connected machines. */
  setMail(sink: MailSink): void {
    this.mail = sink;
    for (const conn of this.conns.values()) if (conn.state === 'connected') void this.collectPending(conn);
  }

  /** Whether this Mac's agents can message that machine's agents now: connected, and its PodCode takes their mail. */
  canMessage(machineId: string): boolean {
    const conn = this.conns.get(machineId);
    return Boolean(conn && conn.state === 'connected' && conn.capabilities?.includes('messages'));
  }

  /** Why mail cannot go to that machine now, worded for the agent that sends it; null when it can. */
  private mailBlocked(conn: Connection): MachineError | null {
    const name = friendlyMachineName(conn.name);
    const blocked = this.unavailable(conn);
    if (blocked) return blocked;
    if (conn.state !== 'connected' || conn.capabilities === null) return new MachineError(502, 'machine-unreachable', `${name} is not connected yet. Try again in a moment.`);
    if (!conn.capabilities.includes('messages')) return new MachineError(409, 'not-supported', `${name} runs an older PodCode whose agents cannot take messages from another machine. Update PodCode there.`);
    return null;
  }

  /**
   * A message from one of this Mac's agents to a machine's agent: that machine's own record of it
   * (its ids), or a MachineError (unreachable, revoked, older PodCode) or its refusal (status and
   * error). A lost answer is tried once more with the same id, which the machine takes as the same message.
   */
  async sendMail(machineId: string, body: RemoteMessageRequest): Promise<PeerMessage> {
    const conn = this.conn(machineId);
    const blocked = this.mailBlocked(conn);
    if (blocked) throw blocked;
    const token = await this.store.token(conn.id);
    if (!token) throw new MachineError(502, 'machine-unreachable', 'This machine\'s key cannot be opened here.');
    const payload = Buffer.from(JSON.stringify(body));
    let answer: CallResult | null = null;
    let failure: NodeJS.ErrnoException | null = null;
    for (let attempt = 0; attempt < 2 && !answer; attempt++) {
      try {
        answer = await this.call(conn, { method: 'POST', path: REMOTE_MESSAGES_PATH, token, body: payload, contentType: 'application/json', timeoutMs: this.timings.mailTimeoutMs, agent: conn.agent });
      } catch (err) {
        failure = err as NodeJS.ErrnoException;
      }
    }
    if (!answer) {
      const { state, message } = await this.classify(failure!, conn);
      throw new MachineError(502, state === 'local-network-blocked' ? 'local-network-blocked' : 'machine-unreachable', message);
    }
    if (answer.status === 401) {
      conn.revoked();
      throw new MachineError(502, 'machine-revoked', conn.message ?? 'The other machine refused this device.');
    }
    const data = parseJson(answer.body) as (PeerMessage & { error?: unknown }) | null;
    if (answer.status !== 200 && answer.status !== 201) {
      const error = typeof data?.error === 'string' ? data.error : `${friendlyMachineName(conn.name)} refused the message (${answer.status}).`;
      throw Object.assign(new Error(error), { status: answer.status >= 400 && answer.status < 500 ? answer.status : 502 });
    }
    if (!data || typeof data.id !== 'string' || typeof data.conversationId !== 'string') {
      throw new MachineError(502, 'machine-unreachable', `${friendlyMachineName(conn.name)} gave an answer PodCode does not understand.`);
    }
    return data;
  }

  /** A machine's agent's transcript, newest last, for read_transcript (ACH-112). */
  /** Paired machines that can tell their engines' usage now (ACH-203): connected, with the capability, and their installed engines. */
  usageMachines(): { id: string; name: string; engines: EngineKind[] }[] {
    return [...this.conns.values()]
      .filter(conn => conn.state === 'connected' && Boolean(conn.capabilities?.includes('usage')))
      .map(conn => ({
        id: conn.id, name: friendlyMachineName(conn.name),
        engines: (Object.entries(conn.engines ?? {}) as [EngineKind, EngineInfo][]).filter(([, info]) => info?.available).map(([kind]) => kind),
      }));
  }

  /** A paired machine's usage for one engine (ACH-203), read there with its logins: its GET /api/usage/:engine. */
  async usage(machineId: string, engine: EngineKind): Promise<EngineUsage> {
    const conn = this.conn(machineId);
    const key = 'GET /api/usage/:engine';
    const blocked = this.unavailable(conn) ?? this.lacks(conn, key, undefined) ?? (conn.state !== 'connected' ? new MachineError(502, 'machine-unreachable', `${friendlyMachineName(conn.name)} is not connected yet. Try again in a moment.`) : null);
    if (blocked) throw blocked;
    const token = await this.store.token(conn.id);
    if (!token) throw new MachineError(502, 'machine-unreachable', 'This machine\'s key cannot be opened here.');
    let answer: CallResult;
    try {
      answer = await this.call(conn, { method: 'GET', path: `/api/usage/${encodeURIComponent(engine)}`, token, timeoutMs: this.timings.mailTimeoutMs, agent: conn.agent });
    } catch (err) {
      const { state, message } = await this.classify(err as NodeJS.ErrnoException, conn);
      throw new MachineError(502, state === 'local-network-blocked' ? 'local-network-blocked' : 'machine-unreachable', message);
    }
    if (answer.status === 401) {
      conn.revoked();
      throw new MachineError(502, 'machine-revoked', conn.message ?? 'The other machine refused this device.');
    }
    const data = parseJson(answer.body) as EngineUsage | { error?: unknown } | null;
    if (answer.status !== 200 || !data || !Array.isArray((data as EngineUsage).windows)) {
      const error = (data as { error?: unknown } | null)?.error;
      throw Object.assign(new Error(typeof error === 'string' ? error : `${friendlyMachineName(conn.name)} could not tell its ${engine} usage (${answer.status}).`), { status: answer.status === 404 ? 404 : 502 });
    }
    return data as EngineUsage;
  }

  async entries(machineId: string, agentId: string): Promise<Entry[]> {
    const conn = this.conn(machineId);
    const blocked = this.unavailable(conn) ?? (conn.state !== 'connected' ? new MachineError(502, 'machine-unreachable', `${friendlyMachineName(conn.name)} is not connected yet. Try again in a moment.`) : null);
    if (blocked) throw blocked;
    const token = await this.store.token(conn.id);
    if (!token) throw new MachineError(502, 'machine-unreachable', 'This machine\'s key cannot be opened here.');
    let answer: CallResult;
    try {
      answer = await this.call(conn, { method: 'GET', path: `/api/agents/${encodeURIComponent(agentId)}/entries`, token, timeoutMs: this.timings.mailTimeoutMs, agent: conn.agent });
    } catch (err) {
      const { state, message } = await this.classify(err as NodeJS.ErrnoException, conn);
      throw new MachineError(502, state === 'local-network-blocked' ? 'local-network-blocked' : 'machine-unreachable', message);
    }
    if (answer.status === 401) {
      conn.revoked();
      throw new MachineError(502, 'machine-revoked', conn.message ?? 'The other machine refused this device.');
    }
    const data = parseJson(answer.body);
    if (answer.status !== 200 || !Array.isArray(data)) {
      const error = (data as { error?: unknown } | null)?.error;
      throw Object.assign(new Error(typeof error === 'string' ? error : `${friendlyMachineName(conn.name)} could not show that transcript (${answer.status}).`), { status: answer.status === 404 ? 404 : 502 });
    }
    return data as Entry[];
  }

  /**
   * A machine's message involving one of this Mac's agents (its id there is `remote:<this
   * device>:…`): an answer waiting for it is collected, one it sent has its status passed on.
   * True when it was such a message, which this Mac shows as its own copy instead.
   */
  ownMail(conn: Connection, message: PeerMessage): boolean {
    if (conn.ownsPeer(message.toAgentId)) {
      if (message.status === 'queued') void this.collect(conn, message);
      return true;
    }
    if (conn.ownsPeer(message.fromAgentId)) {
      // Under "core": "rust" this goes to the core (server/coreClient.ts): a failure is logged, and the next status says it again.
      void Promise.resolve(this.mail?.status(conn.ref(), message)).catch(err => console.error(`[machines] a status from ${friendlyMachineName(conn.name)} could not be passed on: ${(err as Error).message}`));
      return true;
    }
    return false;
  }

  /** Everything waiting there for this Mac's agents (after a connect: what came while it was away). */
  async collectPending(conn: Connection): Promise<void> {
    if (!this.mail || !conn.capabilities?.includes('messages')) return;
    const token = await this.store.token(conn.id);
    if (!token) return;
    try {
      const answer = await this.call(conn, { method: 'GET', path: REMOTE_PENDING_PATH, token, timeoutMs: this.timings.requestTimeoutMs, agent: conn.agent });
      const list = answer.status === 200 ? parseJson(answer.body) : null;
      if (!Array.isArray(list)) return;
      for (const message of list as PeerMessage[]) {
        if (message && typeof message.id === 'string' && conn.ownsPeer(message.toAgentId)) await this.collect(conn, message);
      }
    } catch {
      // Unreachable again: the next connect asks again.
    }
  }

  /**
   * Hand an answer to this Mac's agent, then tell the machine it was collected. Taking the same
   * message again changes nothing here, so a collect whose acknowledgement was lost is safe to repeat.
   */
  private async collect(conn: Connection, message: PeerMessage): Promise<void> {
    if (!this.mail) return; // nothing here takes mail yet: it waits there
    const key = `${conn.id}:${message.id}`;
    if (this.collecting.has(key)) return;
    this.collecting.add(key);
    try {
      let status: RemoteCollected['status'];
      try {
        status = await this.mail.receive(conn.ref(), message);
      } catch (err) {
        // The Rust core cannot take it now ("core": "rust", ACH-355): left uncollected there, so it is
        // collected again on the next connect, never refused for good.
        if ((err as { retryLater?: boolean }).retryLater) {
          console.error(`[machines] an answer from ${friendlyMachineName(conn.name)} waits there: ${(err as Error).message}`);
          return;
        }
        console.error(`[machines] an answer from ${friendlyMachineName(conn.name)} could not be delivered: ${(err as Error).message}`);
        status = 'cancelled';
      }
      const token = await this.store.token(conn.id);
      if (!token) return;
      const body: RemoteCollected = { status };
      await this.call(conn, { method: 'POST', path: remoteCollectedPath(message.id), token, body: Buffer.from(JSON.stringify(body)), contentType: 'application/json', timeoutMs: this.timings.requestTimeoutMs, agent: conn.agent }).catch(() => undefined);
    } finally {
      this.collecting.delete(key);
    }
  }

  // ---- the machine routes (local only) ----------------------------------------

  private conn(id: string): Connection {
    const conn = this.conns.get(id);
    if (!conn) throw new MachineError(404, 'machine-gone', 'No paired machine with that id.');
    return conn;
  }

  /** Pair with the machine a pairing link names, and connect. */
  async add(body: unknown): Promise<MachineView> {
    let pairing: { host: string; port: number } | null = null;
    try {
      return await this.pair(body, machine => { pairing = machine; });
    } finally {
      if (pairing) this.deps.route?.done?.(pairing);
    }
  }

  private async pair(body: unknown, pairingWith: (machine: { host: string; port: number }) => void): Promise<MachineView> {
    const input = (body && typeof body === 'object' ? body : {}) as { link?: unknown; name?: unknown };
    const link = typeof input.link === 'string' ? parsePairingLink(input.link) : null;
    if (!link) throw new MachineError(400, 'bad-link', 'That is not a PodCode pairing link. Copy it again from the other machine\'s Settings > Remote access.');
    const check = checkBindAddress(link.host);
    if (!check.ok) throw new MachineError(400, 'bad-link', 'That link points at an address PodCode does not pair with: only Tailscale and private LAN addresses.');
    const machine = { host: check.address, port: link.port };
    pairingWith(machine);
    let res: CallResult;
    try {
      res = await this.call(machine, {
        method: 'POST',
        path: PAIR_PATH,
        body: Buffer.from(JSON.stringify({ code: link.code, name: (this.deps.deviceName ?? defaultDeviceName)() })),
        contentType: 'application/json',
        timeoutMs: this.timings.requestTimeoutMs,
      });
    } catch (err) {
      const { state, message } = await this.classify(err as NodeJS.ErrnoException, machine);
      throw new MachineError(502, state === 'local-network-blocked' ? 'local-network-blocked' : 'unreachable', message);
    }
    const answer = parseJson(res.body) as Partial<RemotePairResponse> & { error?: unknown } | null;
    if (res.status === 403) throw new MachineError(403, 'pairing-refused', 'That pairing link was used, expired or replaced. Make a new one on the other machine.');
    if (res.status === 429) throw new MachineError(429, 'rate-limited', typeof answer?.error === 'string' ? answer.error.slice(0, 200) : 'Too many pairing attempts. Try again in a minute.');
    if (res.status === 409) throw new MachineError(409, 'machine-full', 'The other machine has too many paired devices. Remove one there first.');
    if (res.status !== 201 || !answer || !validToken(answer.token) || typeof answer.device?.id !== 'string') {
      throw new MachineError(502, 'pairing-failed', `The other machine answered ${res.status}. Is it running PodCode with remote access on?`);
    }
    const instanceId = typeof answer.instanceId === 'string' && INSTANCE_ID.test(answer.instanceId) ? answer.instanceId : undefined;
    const existing = await this.samePodCode(machine, instanceId, answer.token);
    const record: MachineRecord = {
      id: existing?.id ?? newMachineId(),
      name: cleanMachineName(input.name) || existing?.name || this.uniqueName(cleanMachineName(answer.machine) || machine.host, machine.host),
      host: machine.host,
      port: machine.port,
      deviceId: answer.device.id,
      addedAt: existing?.addedAt ?? this.now(),
      ...(instanceId ? { instanceId } : {}),
    };
    await this.store.put(record, answer.token);
    this.conns.get(record.id)?.stop();
    const conn = new Connection(this, record);
    conn.hostName = typeof answer.machine === 'string' ? answer.machine : null;
    conn.apiVersion = typeof answer.apiVersion === 'number' ? answer.apiVersion : null;
    conn.server = answer.server ?? null;
    this.conns.set(record.id, conn);
    this.changed();
    void conn.connect();
    return conn.view();
  }

/**
   * The machine a new pairing is, if it is one already in the list; else null (a new machine).
   * An instance id is only a claim (every paired device hears it), so it never merges on its own:
   * - the same instance at the same address: the same machine (paired again, after a revoke say);
   * - the same instance at another address (LAN, then Tailscale): only if the new address proves,
   *   with deviceProof, that it holds the stored machine's device secret. The stored token never
   *   leaves this Mac; an unproven claim becomes a new machine, and the stored one is untouched;
   * - the same address with another instance id: another PodCode there now, a new machine;
   * - the same address where either side has no instance id (paired before ids): the same machine.
   */
  private async samePodCode(machine: { host: string; port: number }, instanceId: string | undefined, newToken: string): Promise<MachineRecord | null> {
    const byInstance = instanceId ? this.store.findByInstance(instanceId) : null;
    if (byInstance) {
      if (byInstance.host === machine.host && byInstance.port === machine.port) return byInstance;
      return (await this.proves(byInstance, machine, newToken)) ? byInstance : null;
    }
    const byAddress = this.store.findByAddress(machine.host, machine.port);
    if (!byAddress) return null;
    return byAddress.instanceId && instanceId && byAddress.instanceId !== instanceId ? null : byAddress;
  }

  /** Whether the PodCode at `machine` holds `record`'s device secret (asked with the new pairing's token). */
  private async proves(record: MachineRecord, machine: { host: string; port: number }, newToken: string): Promise<boolean> {
    const stored = await this.store.token(record.id);
    if (!stored || !record.deviceId) return false;
    const nonce = randomBytes(24).toString('base64url');
    let res: CallResult;
    try {
      res = await this.call(machine, { method: 'POST', path: PROVE_PATH, token: newToken, body: Buffer.from(JSON.stringify({ deviceId: record.deviceId, nonce })), contentType: 'application/json', timeoutMs: this.timings.connectTimeoutMs });
    } catch {
      return false;
    }
    const proof = res.status === 200 ? (parseJson(res.body) as { proof?: unknown } | null)?.proof : null;
    const expected = Buffer.from(deviceProof(tokenSecretHash(stored), hostFor(machine.host, machine.port), nonce));
    return typeof proof === 'string' && proof.length === expected.length && timingSafeEqual(Buffer.from(proof), expected);
  }

  /** A name no other machine has: the address is added when it would repeat one. */
  private uniqueName(name: string, host: string): string {
    const taken = new Set([...this.conns.values()].map(c => c.name));
    return taken.has(name) ? cleanMachineName(`${name} (${host})`) : name;
  }

  rename(id: string, name: unknown): MachineView {
    const conn = this.conn(id);
    const clean = cleanMachineName(name);
    if (!clean) throw new MachineError(400, 'bad-name', 'Give the machine a name.');
    conn.name = clean;
    this.store.rename(id, clean);
    this.broadcastSnapshot();
    this.broadcastTerminals();
    this.changed();
    return conn.view();
  }

  /** Forget a machine here: its connection, its objects and its token. It stays paired on the other Mac until revoked there. */
  remove(id: string): void {
    const conn = this.conn(id);
    conn.stop();
    this.conns.delete(id);
    this.store.remove(id);
    this.broadcastSnapshot();
    this.broadcastTerminals();
    if (conn.browserTabs.length) this.broadcast({ type: 'browserTabs', machineId: id, tabs: [] });
    this.changed();
  }

  async reconnect(id: string): Promise<MachineView> {
    const conn = this.conn(id);
    await conn.restart();
    return conn.view();
  }

  registerRoutes(app: Express): void {
    const answer = (res: Response, err: unknown) => {
      if (!(err instanceof MachineError)) throw err;
      res.status(err.status).json({ error: err.message, code: err.code });
    };
    app.get('/api/machines', (_req, res) => { res.json(this.list()); });
    app.post('/api/machines', async (req, res) => {
      try { res.status(201).json(await this.add(req.body)); } catch (err) { answer(res, err); }
    });
    app.patch('/api/machines/:id', (req, res) => {
      try { res.json(this.rename(String(req.params.id), req.body?.name)); } catch (err) { answer(res, err); }
    });
    app.delete('/api/machines/:id', (req, res) => {
      try { this.remove(String(req.params.id)); res.status(204).end(); } catch (err) { answer(res, err); }
    });
    app.post('/api/machines/:id/reconnect', async (req, res) => {
      try { res.json(await this.reconnect(String(req.params.id))); } catch (err) { answer(res, err); }
    });
    // A machine's archive of removed agents (ACH-94): passed on to its GET /api/archive/agents, namespaced.
    app.get('/api/machines/:id/archive', async (req, res) => {
      try {
        const conn = this.conn(String(req.params.id));
        const key = 'GET /api/archive/agents';
        const blocked = this.unavailable(conn) ?? this.lacks(conn, key, undefined);
        if (blocked) throw blocked;
        await this.forward(conn, req, res, key, '/api/archive/agents');
      } catch (err) { answer(res, err); }
    });
    // A machine's Pull requests and its engines' usage (ACH-97, ACH-D133): passed on to its own
    // routes, which read them with its GitHub and engine logins; only the results come back.
    const passOn = (key: string, target: (req: Request) => string) => async (req: Request, res: Response) => {
      try {
        const conn = this.conn(String(req.params.id));
        const blocked = this.unavailable(conn) ?? this.lacks(conn, key, undefined);
        if (blocked) throw blocked;
        await this.forward(conn, req, res, key, target(req));
      } catch (err) { answer(res, err); }
    };
    const only = (req: Request, keys: string[]) => {
      const query = new URLSearchParams();
      for (const key of keys) if (typeof req.query[key] === 'string') query.set(key, String(req.query[key]));
      return query.size ? `?${query}` : '';
    };
    const engine = (req: Request) => encodeURIComponent(String(req.params.engine));
    app.get('/api/machines/:id/prs', passOn('GET /api/github/prs', req => `/api/github/prs${only(req, ['refresh'])}`));
    app.get('/api/machines/:id/prs/detail', passOn('GET /api/github/prs/detail', req => `/api/github/prs/detail${only(req, ['repo', 'number', 'refresh'])}`));
    app.get('/api/machines/:id/usage/:engine', passOn('GET /api/usage/:engine', req => `/api/usage/${engine(req)}`));
    app.post('/api/machines/:id/usage/:engine/refresh', passOn('POST /api/usage/:engine/refresh', req => `/api/usage/${engine(req)}/refresh`));
    // A machine's folder picker (ACH-92): passed on to its GET /api/remote/folders; its paths, folders only.
    app.get('/api/machines/:id/folders', async (req, res) => {
      try {
        const conn = this.conn(String(req.params.id));
        const key = `GET ${FOLDERS_PATH}`;
        const blocked = this.unavailable(conn) ?? this.lacks(conn, key, undefined);
        if (blocked) throw blocked;
        const folder = req.query.path;
        if (folder !== undefined && typeof folder !== 'string') {
          res.status(400).json({ error: 'Give one folder\u2019s full path.', code: 'path-not-absolute' });
          return;
        }
        await this.forward(conn, req, res, key, folder === undefined ? FOLDERS_PATH : `${FOLDERS_PATH}?path=${encodeURIComponent(folder)}`);
      } catch (err) { answer(res, err); }
    });
  }

  // ---- passing the page's requests on -----------------------------------------

  /**
   * Sits in front of the API's routes (createApp). For a request whose target (a route parameter,
   * `agent`, `project` or `ids` in the query, `projectId` in the body) is a machine's object: a
   * remote route (REMOTE_ROUTES) is passed on; any other is refused here. Everything else goes on
   * to this Mac's own routes.
   */
  router(): Router {
    const router = express.Router({ caseSensitive: true });
    const routes: [string, boolean][] = [...REMOTE_ROUTES.map(key => [key, true] as [string, boolean]), ...Object.keys(LOCAL_ONLY_ROUTES).map(key => [key, false] as [string, boolean])];
    for (const [key, remote] of routes) {
      const [method, route] = key.split(' ');
      if (!route.startsWith('/api/') || route.startsWith('/api/machines') || route.startsWith('/api/remote')) continue;
      const handler = (req: Request, res: Response, next: NextFunction) => { this.handle(req, res, next, key, remote).catch(next); };
      if (method === 'GET') router.get(route, handler);
      else if (method === 'POST') router.post(route, handler);
      else if (method === 'PATCH') router.patch(route, handler);
      else if (method === 'DELETE') router.delete(route, handler);
    }
    return router;
  }

/**
   * Every id a request names its target with: route parameters, the query's id keys
   * (QUERY_ID_KEYS), and the body's top-level id fields (BODY_ID_FIELDS, strings or lists).
   * Nested ids (an @mention's hint in a message) never choose the machine. A route that names its
   * target anywhere else fails closed: it goes to this Mac's route, which knows no namespaced id.
   */
  private targets(req: Request): string[] {
    const ids = Object.values(req.params ?? {}).map(String);
    const url = new URL(req.originalUrl, 'http://local.invalid');
    for (const [key, value] of url.searchParams) {
      if (QUERY_ID_KEYS.has(key)) ids.push(...(key === 'ids' ? value.split(',') : [value]));
    }
    const body = req.body as Record<string, unknown> | undefined;
    if (body && typeof body === 'object' && !Buffer.isBuffer(body) && !Array.isArray(body)) {
      for (const field of BODY_ID_FIELDS) {
        const value = body[field];
        if (typeof value === 'string') ids.push(value);
        else if (Array.isArray(value)) ids.push(...value.filter((v): v is string => typeof v === 'string'));
      }
    }
    return ids;
  }

  private refuse(res: Response, error: MachineError): void {
    res.status(error.status).json({ error: error.message, code: error.code });
  }

  private async handle(req: Request, res: Response, next: NextFunction, key: string, remote: boolean): Promise<void> {
    if (key === 'GET /api/terminals/busy') return this.busy(req, res, next);
    const ids = this.targets(req);
    const machineIds = new Set(ids.map(id => splitRemoteId(id)?.machineId).filter((id): id is string => Boolean(id)));
    // A new agent or project names its machine (ACH-92): it goes there or is refused, never on to
    // this Mac's own route; every id it names must be that machine's.
    const body = req.body as Record<string, unknown> | undefined;
    if (MACHINE_ID_ROUTES.has(key) && body && typeof body === 'object' && !Array.isArray(body) && Object.hasOwn(body, 'machineId')) {
      const named = body.machineId;
      if (typeof named !== 'string' || !named) return this.refuse(res, new MachineError(400, REMOTE_NOT_ALLOWED, 'machineId names a paired machine.'));
      if (!ids.every(id => splitRemoteId(id)?.machineId === named)) return this.refuse(res, new MachineError(400, REMOTE_NOT_ALLOWED, 'Those ids belong to different machines.'));
      machineIds.add(named);
    }
    if (!machineIds.size) return next();
    if (machineIds.size > 1) return this.refuse(res, new MachineError(400, REMOTE_NOT_ALLOWED, 'Those ids belong to different machines.'));
    const machineId = [...machineIds][0];
    const conn = this.conns.get(machineId);
    if (!conn) return this.refuse(res, new MachineError(404, 'machine-gone', 'That machine is no longer paired here.'));
    if (!remote) return this.refuse(res, new MachineError(403, REMOTE_NOT_ALLOWED, `That can't be done from here on ${friendlyMachineName(conn.name)}'s agents and projects. Use PodCode on ${friendlyMachineName(conn.name)}.`));
    const blocked = this.unavailable(conn) ?? this.lacks(conn, key, req.body);
    if (blocked) return this.refuse(res, blocked);
    await this.forward(conn, req, res, key);
  }

  /** A route the machine's PodCode does not have yet (ACH-92, ACH-93): refused here, rather than its 404 or 403 read as "not found" or "not allowed". */
  private lacks(conn: Connection, key: string, body: unknown): MachineError | null {
    const capability = neededCapability(key, body);
    if (!capability) return null;
    if (conn.capabilities === null) return new MachineError(502, 'machine-unreachable', `${friendlyMachineName(conn.name)} has not answered yet. Try again in a moment.`);
    if (!conn.capabilities.includes(capability)) return new MachineError(409, 'not-supported', `${friendlyMachineName(conn.name)} runs an older PodCode that cannot do this from another machine. Update PodCode there.`);
    return null;
  }

  private unavailable(conn: Connection): MachineError | null {
    if (conn.state === 'revoked') return new MachineError(502, 'machine-revoked', conn.message ?? `${friendlyMachineName(conn.name)} no longer accepts this machine.`);
    if (conn.state === 'update-needed') return new MachineError(502, 'update-needed', conn.message ?? `${friendlyMachineName(conn.name)} needs an update.`);
    if (conn.state === 'local-network-blocked') return new MachineError(502, 'local-network-blocked', conn.message ?? 'macOS is blocking the local network.');
    if (conn.state === 'unreachable') return new MachineError(502, 'machine-unreachable', conn.message ?? `${friendlyMachineName(conn.name)} cannot be reached.`);
    return null;
  }

  /** Pass a request on to the machine; `target` replaces its path and query (a route of this Mac's own, such as the folder picker). */
  private async forward(conn: Connection, req: Request, res: Response, key: string, target?: string): Promise<void> {
    const token = await this.store.token(conn.id);
    if (!token) return this.refuse(res, new MachineError(502, 'machine-unreachable', 'This machine\'s key cannot be opened here.'));
    const prefix = `${conn.id}--`;
    const strip = (s: string) => (s.startsWith(prefix) ? s.slice(prefix.length) : s);
    const url = new URL(req.originalUrl, 'http://local.invalid');
    const pathname = url.pathname.split('/').map(segment => encodeURIComponent(strip(decodeURIComponent(segment)))).join('/');
    const query = new URLSearchParams();
    // Only the query's id keys lose the prefix; a path, a branch name or search text never does.
    for (const [k, v] of url.searchParams) query.append(k, !QUERY_ID_KEYS.has(k) ? v : k === 'ids' ? v.split(',').map(strip).join(',') : strip(v));
    const path = target ?? (query.size ? `${pathname}?${query}` : pathname);

    let body: Buffer | undefined;
    let contentType: string | undefined;
    let fileName: string | undefined;
    if (RAW_UPLOADS.has(key)) {
      await new Promise<void>((resolve, reject) => express.raw({ type: () => true, limit: '4mb' })(req, res, err => (err ? reject(err) : resolve())));
      body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : 'application/octet-stream';
      fileName = typeof req.headers['x-file-name'] === 'string' ? req.headers['x-file-name'].slice(0, 200) : undefined;
    } else if (req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined) {
      body = Buffer.from(JSON.stringify(stripPrefix(MACHINE_ID_ROUTES.has(key) ? withoutMachineId(req.body) : req.body, conn.id)));
      contentType = 'application/json';
    }

    let answer: CallResult;
    try {
      answer = await this.call(conn, { method: req.method, path, token, body, contentType, fileName, timeoutMs: this.timings.requestTimeoutMs, agent: conn.agent });
    } catch (err) {
      const { state, message } = await this.classify(err as NodeJS.ErrnoException, conn);
      return this.refuse(res, new MachineError(502, state === 'local-network-blocked' ? 'local-network-blocked' : 'machine-unreachable', message));
    }
    if (answer.status === 401) {
      conn.revoked();
      return this.refuse(res, new MachineError(502, 'machine-revoked', conn.message ?? 'The other machine refused this device.'));
    }
    const type = String(answer.headers['content-type'] ?? '');
    if (type.includes('application/json')) {
      const data = parseJson(answer.body);
      res.status(answer.status).json(this.translate(key, data, conn));
      return;
    }
    res.status(answer.status);
    if (type) res.setHeader('Content-Type', type);
    for (const name of ['cache-control', 'x-content-type-options'] as const) {
      const value = answer.headers[name];
      if (typeof value === 'string') res.setHeader(name, value);
    }
    res.end(answer.body);
  }

  /** A machine's answer with its ids namespaced as the page knows them. */
  private translate(key: string, data: unknown, conn: Connection): unknown {
    if (!data || typeof data !== 'object') return data;
    // Its PRs: the agent and the projects each one names, as the page knows them here.
    if (key === 'GET /api/github/prs' && Array.isArray((data as PrPageData).pullRequests)) {
      const page = data as PrPageData;
      return { ...page, pullRequests: page.pullRequests.map(pr => ({ ...namespaceIds(pr, conn.id), projects: (pr.projects ?? []).map(p => ({ ...p, id: remoteId(conn.id, p.id) })) })) };
    }
    if (key === 'GET /api/archive/agents' && Array.isArray(data)) {
      return (data as ArchivedAgent[]).map(entry => ({ ...namespaceIds(entry, conn.id), id: remoteId(conn.id, entry.id), machine: conn.ref() }));
    }
    const withId = (data as { id?: unknown }).id;
    if (typeof withId === 'string') {
      if (key === 'PATCH /api/agents/:id' || key === 'POST /api/agents') return remoteAgent(data as Agent, conn.ref());
      if (key === 'POST /api/projects' || key === 'PATCH /api/projects/:id') return remoteProject(data as Project, conn.ref());
      if (key === 'POST /api/terminals') return remoteTerminal(data as TerminalInfo, conn.ref());
      if (key === 'POST /api/conversations/:id/stop') return remoteConversation(data as Conversation, conn.id);
    }
    return namespaceIds(data, conn.id);
  }

  /** GET /api/terminals/busy with ids of this Mac and of machines: each asked, the answers merged. */
  private async busy(req: Request, res: Response, next: NextFunction): Promise<void> {
    const ids = (new URL(req.originalUrl, 'http://local.invalid').searchParams.get('ids') ?? '').split(',').filter(Boolean).slice(0, 64);
    const groups = new Map<string, string[]>();
    const local: string[] = [];
    for (const id of ids) {
      const split = splitRemoteId(id);
      if (!split) local.push(id);
      else groups.set(split.machineId, [...(groups.get(split.machineId) ?? []), split.id]);
    }
    if (!groups.size) return next();
    const result: Record<string, string> = { ...this.deps.local.busy(local) };
    for (const [machineId, list] of groups) {
      const conn = this.conns.get(machineId);
      if (!conn || conn.state !== 'connected') continue;
      const token = await this.store.token(conn.id);
      if (!token) continue;
      try {
        const answer = await this.call(conn, { method: 'GET', path: `/api/terminals/busy?ids=${encodeURIComponent(list.join(','))}`, token, timeoutMs: this.timings.requestTimeoutMs, agent: conn.agent });
        const data = answer.status === 200 ? parseJson(answer.body) : null;
        if (data && typeof data === 'object') for (const [id, program] of Object.entries(data as Record<string, unknown>)) if (typeof program === 'string') result[`${machineId}--${id}`] = program;
      } catch { /* unknown: not listed as busy */ }
    }
    res.json(result);
  }

  // ---- terminals ----------------------------------------------------------------

  /** Relay a page's terminal socket to the machine's terminal, byte for byte. */
  async attachTerminal(id: string, client: WebSocket): Promise<void> {
    const split = splitRemoteId(id);
    const conn = split && this.conns.get(split.machineId);
    if (!split || !conn || conn.state !== 'connected') {
      client.close(4404, 'That terminal is not reachable.');
      return;
    }
    const token = await this.store.token(conn.id);
    if (!token) {
      client.close(4404, 'That terminal is not reachable.');
      return;
    }
    let target: MachineTarget;
    try {
      target = await this.target(conn);
    } catch {
      client.close(4404, 'That terminal is not reachable.');
      return;
    }
    const upstream = new WebSocket(`ws://${wsHost(target.host)}:${target.port}/ws/terminal/${encodeURIComponent(split.id)}`, [REMOTE_PROTOCOL], {
      headers: { Host: hostFor(conn.host, conn.port), Authorization: `Bearer ${token}` },
      createConnection: () => connectTo(target),
      handshakeTimeout: this.timings.connectTimeoutMs,
      maxPayload: 4 * 1024 * 1024,
    });
    conn.relays.add(client);
    const closeCode = (code: number) => (code === 1000 || (code >= 3000 && code <= 4999) ? code : 1011);
    holdUntilOpen(client, upstream);
    // Both ways with flow control: a slow page or a slow LAN never grows memory without bound.
    relayFrames(client, upstream);
    relayFrames(upstream, client);
    upstream.on('unexpected-response', (request, response) => {
      const status = response.statusCode ?? 0;
      response.resume();
      request.destroy();
      if (status === 401) conn.revoked();
      if (client.readyState === WebSocket.OPEN) client.close(4404, 'That terminal is not reachable.');
    });
    upstream.on('close', (code, reason) => {
      if (client.readyState === WebSocket.OPEN) client.close(closeCode(code), reason.toString('utf8').slice(0, 100));
    });
    upstream.on('error', () => {
      if (client.readyState === WebSocket.OPEN) client.close(1011, 'The machine closed the terminal.');
    });
    client.on('close', () => {
      conn.relays.delete(client);
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
    });
    client.on('error', () => client.terminate());
  }

  // ---- browser tabs ---------------------------------------------------------------

  /**
   * Relay a page's view of a machine's agent tab (ACH-96) to /ws/browser/:tabId there, both ways,
   * as terminals are: the page's input as JSON, the machine's frames as binary. Only where the
   * machine's hello lists `browser`; an older PodCode is never asked. The machine decides what may
   * be watched and driven; this side only passes it on.
   */
  async attachBrowser(id: string, client: WebSocket): Promise<void> {
    const split = splitRemoteId(id);
    const conn = split && this.conns.get(split.machineId);
    if (!split || !conn || conn.state !== 'connected') {
      client.close(4404, 'That machine is not reachable.');
      return;
    }
    if (!conn.capabilities?.includes('browser')) {
      client.close(4409, `${friendlyMachineName(conn.name)} runs an older PodCode that cannot show its browser here.`);
      return;
    }
    const token = await this.store.token(conn.id);
    let target: MachineTarget | null = null;
    if (token) {
      try { target = await this.target(conn); } catch { target = null; }
    }
    if (!token || !target) {
      client.close(4404, 'That machine is not reachable.');
      return;
    }
    const to = target;
    const upstream = new WebSocket(`ws://${wsHost(to.host)}:${to.port}/ws/browser/${encodeURIComponent(split.id)}`, [REMOTE_PROTOCOL], {
      headers: { Host: hostFor(conn.host, conn.port), Authorization: `Bearer ${token}` },
      createConnection: () => connectTo(to),
      handshakeTimeout: this.timings.connectTimeoutMs,
      // Frames: one JPEG of at most 1600x1200 each.
      maxPayload: 8 * 1024 * 1024,
    });
    conn.relays.add(client);
    holdUntilOpen(client, upstream, STREAM.maxPayload);
    relayFrames(client, upstream);
    // A slow page pushes back early, so the machine stops acking frames instead of queueing them.
    relayFrames(upstream, client, BROWSER_RELAY_HIGH_WATER, STREAM.viewerBuffer / 4);
    upstream.on('unexpected-response', (request, response) => {
      const status = response.statusCode ?? 0;
      response.resume();
      request.destroy();
      if (status === 401) conn.revoked();
      const code = status === 403 ? 4403 : status === 429 ? 4429 : status === 503 ? 4503 : 4404;
      const reason = status === 403 ? 'That tab does not show on other machines.' : status === 429 ? 'Too many views of that machine\u2019s tabs are open.' : status === 503 ? 'That machine\u2019s browser is not running.' : 'That tab is not reachable.';
      if (client.readyState === WebSocket.OPEN) client.close(code, reason);
    });
    upstream.on('close', (code, reason) => {
      const passed = code === 1000 || code === 1001 || (code >= 3000 && code <= 4999) ? code : 1011;
      if (client.readyState === WebSocket.OPEN) client.close(passed, reason.toString('utf8').slice(0, 100));
    });
    upstream.on('error', () => {
      if (client.readyState === WebSocket.OPEN) client.close(1011, 'That machine closed the tab\u2019s stream.');
    });
    client.on('close', code => {
      conn.relays.delete(client);
      if (upstream.readyState === WebSocket.OPEN) upstream.close(code === 1000 ? 1000 : 1001);
      else if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
    });
    client.on('error', () => client.terminate());
  }
}


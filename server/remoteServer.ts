import express, { type NextFunction, type Request, type Response } from 'express';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import { buildId } from '../shared/buildInfo.ts';
import { REMOTE_API_VERSION, REMOTE_PROTOCOL, REMOTE_TOKEN_PROTOCOL_PREFIX, type RemoteHello, type RemotePairResponse, type RemoteServerBuild } from '../shared/remote.ts';
import { apiError, apiRoutes, mountRoute } from './app.ts';
import { readBuildInfo } from './buildStamp.ts';
import { ROOT_DIR } from './config.ts';
import type { Hub } from './hub.ts';
import type { AgentManager } from './manager.ts';
import type { RemoteAccess, RemoteDevice } from './remoteAccess.ts';
import { hostFor } from './remoteAddress.ts';
import { isRemoteRoute, remoteEvent, remoteSnapshot, REMOTE_AGENT_FIELDS, routeKey } from './remoteRoutes.ts';
import type { Terminals } from './terminals.ts';
import { UsageTracker } from './usage.ts';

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
 */

export const PAIR_PATH = '/api/remote/pair';
export const HELLO_PATH = '/api/remote/hello';
/** A paired client asks this PodCode to prove it holds another of its devices (ACH-88, RemoteAccess.prove). */
export const PROVE_PATH = '/api/remote/prove';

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

export function createRemoteServer(deps: RemoteServerDeps, binding: RemoteBinding): RemoteServer {
  const { manager, hub, terminals, access } = deps;
  const expectedHost = hostFor(binding.address, binding.port).toLowerCase();
  const ownOrigin = `http://${expectedHost}`;
  const hostOk = (host: unknown) => typeof host === 'string' && host.toLowerCase() === expectedHost;
  // No Origin: Node, Electron's main process, curl. A browser page only from this listener itself.
  const originOk = (origin: unknown) => origin === undefined || (typeof origin === 'string' && origin.toLowerCase() === ownOrigin);
  const peerOf = (socket: net.Socket | Duplex): string | null => (socket as net.Socket).remoteAddress ?? null;
  const connections = new DeviceConnections();
  const deviceOf = (res: Response): RemoteDevice => res.locals.device as RemoteDevice;

  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.set('case sensitive routing', true);
  app.use((req: Request, res: Response, next: NextFunction) => {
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
  app.post(PAIR_PATH, (req: Request, res: Response, next: NextFunction) => {
    const wait = access.pairAttempt(peerOf(req.socket) ?? 'unknown');
    if (wait === null) return next();
    res.status(429).setHeader('Retry-After', String(wait)).json({ error: `Too many pairing attempts. Try again in ${wait} s.` });
  }, express.json({ limit: '4kb' }), (req: Request, res: Response) => {
    const result = access.redeem(req.body?.code, req.body?.name, peerOf(req.socket));
    if (!result.ok) {
      const status = result.reason === 'full' ? 409 : 403;
      const error = result.reason === 'full' ? 'This PodCode has too many paired devices. Remove one first.' : 'That pairing link was used, expired or replaced. Make a new one on the Mac you are pairing with.';
      res.status(status).json({ error });
      return;
    }
    const body: RemotePairResponse = { token: result.token, device: result.device, machine: os.hostname(), instanceId: access.instanceId(), apiVersion: REMOTE_API_VERSION, server: serverBuild(deps.distDir) };
    res.status(201).json(body);
  });

  app.use(express.json({ limit: '2mb' }));
  // A paired client checks its token and learns which Mac it reached.
  app.get(HELLO_PATH, (_req: Request, res: Response) => {
    const hello: RemoteHello = { device: deviceOf(res), machine: os.hostname(), instanceId: access.instanceId(), platform: process.platform, apiVersion: REMOTE_API_VERSION, server: serverBuild(deps.distDir) };
    res.json(hello);
  });
  // Proof that this PodCode holds another device's secret, answered as this listener's own address,
  // so a client can tell a machine that moved address from one that merely claims its instance id.
  app.post(PROVE_PATH, (req: Request, res: Response) => {
    const proof = access.prove(req.body?.deviceId, expectedHost, req.body?.nonce);
    if (!proof) {
      res.status(404).json({ error: 'No such device here.' });
      return;
    }
    res.json({ proof });
  });
  // An agent's model, effort and service tier only: nothing that changes what it may do (REMOTE_AGENT_FIELDS).
  app.patch('/api/agents/:id', (req: Request, res: Response, next: NextFunction) => {
    const body: unknown = req.body;
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : null;
    const refused = fields?.filter(field => !REMOTE_AGENT_FIELDS.includes(field)) ?? [];
    if (!fields || refused.length) {
      res.status(403).json({ error: `Only an agent's model, effort and service tier can be changed from another Mac.${refused.length ? ` Not allowed: ${refused.slice(0, 5).join(', ')}.` : ''}` });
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
  app.get('/api/state', (_req: Request, res: Response) => {
    res.json(remoteSnapshot(manager.snapshot()));
  });
  const replaced = new Set(['GET /api/state']);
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

  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const refuse = (status: number) => {
      socket.once('finish', () => socket.destroy());
      socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    // The query string is never read: a token there is no token.
    const { pathname } = new URL(req.url ?? '/', 'http://remote.invalid');
    const terminalId = /^\/ws\/terminal\/([\w-]{1,64})$/.exec(pathname)?.[1];
    // The event feed and terminals only; never /browser-bridge or anything else.
    if (pathname !== '/ws' && !terminalId) return refuse(404);
    if (!hostOk(req.headers.host) || !originOk(req.headers.origin)) return refuse(403);
    const offered = offeredProtocols(req.headers['sec-websocket-protocol']);
    const inProtocol = offered.find(p => p.startsWith(REMOTE_TOKEN_PROTOCOL_PREFIX))?.slice(REMOTE_TOKEN_PROTOCOL_PREFIX.length) ?? null;
    // The server must answer with a protocol the client offered, and never echoes the token one.
    if (inProtocol !== null && !offered.includes(REMOTE_PROTOCOL)) return refuse(400);
    const device = access.verify(bearerToken(req.headers.authorization) ?? inProtocol, peerOf(socket));
    if (!device) return refuse(401);
    const wss = terminalId ? terminalWss : feed;
    wss.handleUpgrade(req, socket, head, ws => {
      connections.trackWebSocket(device.id, ws);
      if (terminalId) {
        terminals.attach(terminalId, ws);
        return;
      }
      hub.add(ws, remoteEvent);
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'snapshot', data: remoteSnapshot(manager.snapshot()) }));
      hub.send(ws, { type: 'terminals', terminals: terminals.list() });
    });
  });

  const stopRevokes = access.onRevoke(id => connections.closeDevice(id, terminals));
  const ping = setInterval(() => {
    for (const ws of [...feed.clients, ...terminalWss.clients]) ws.ping();
  }, 30_000);
  ping.unref();

  let closed: Promise<void> | null = null;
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
    closeDevice: id => connections.closeDevice(id, terminals),
    close: () => {
      closed ??= new Promise<void>(resolve => {
        clearInterval(ping);
        stopRevokes();
        for (const id of connections.devices()) connections.closeDevice(id, terminals);
        for (const ws of [...feed.clients, ...terminalWss.clients]) ws.terminate();
        feed.close();
        terminalWss.close();
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closed;
    },
  };
}

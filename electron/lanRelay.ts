import { randomBytes, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import type { LocalNetworkStatus } from '../shared/remote.ts';
import { LAN_MESSAGE, type LanMachine, type LanReply, type LanRequest } from '../shared/desktopMessages.ts';
import { checkBindAddress } from './remoteAddress.ts';

/**
 * LAN relays in the desktop app's main process (ACH-89, shared/desktopMessages.ts). The server runs as
 * PodCode Helper, a code identity of its own that the user's "PodCode" Local Network switch does
 * not cover, so it never opens a LAN socket itself: it asks main for a relay, and main (the app,
 * com.agentscode.app) makes the connection.
 *
 * - A relay listens on 127.0.0.1:0 only and pipes each accepted socket to one machine's address,
 *   with backpressure both ways (stream pipes).
 * - It is only ever made to a paired machine at its stored address, or, while pairing, to the
 *   link's address; the address must pass checkBindAddress (Tailscale or private LAN).
 * - On every accept main checks again: the machine is still paired and not revoked, its address is
 *   unchanged and still passes. Otherwise the socket is refused and the relay closed.
 * - A relay with no open socket closes after idleMs, and is made again on demand. A machine the
 *   server removes, revokes or moves loses its relay at once.
 * - Each relay has its own 32-byte secret, given to the server with the port (over podcode-core's desktop channel only, ACH-397).
 *   A connection must start with it, within SECRET_TIMEOUT_MS; otherwise it is dropped before main
 *   dials anything. So another process on this Mac, even one macOS denies Local Network, cannot use
 *   an open relay as a tunnel on PodCode's grant.
 * - Nothing here is logged, the relay's port and secret least of all.
 */

export const RELAY_IDLE_MS = 60_000;
export const PAIR_IDLE_MS = 15_000;
export const RELAY_CONNECT_TIMEOUT_MS = 5000;
/** The secret every connection to a relay opens with, and how long it may take to arrive. */
export const RELAY_SECRET_BYTES = 32;
export const SECRET_TIMEOUT_MS = 2000;
const MAX_RELAYS = 64;

interface Relay {
  key: string;
  machineId: string | null;
  host: string;
  port: number;
  server: net.Server;
  listenPort: number;
  /** The first bytes of every connection the relay carries; never logged. */
  secret: Buffer;
  sockets: Set<net.Socket>;
  idle: NodeJS.Timeout | null;
  /** The last connection to the machine failed: the next request checks it first again. */
  failed: boolean;
}

export interface LanRelayOptions {
  idleMs?: number;
  pairIdleMs?: number;
  connectTimeoutMs?: number;
  secretTimeoutMs?: number;
  /** Opens the connection to the machine (tests send it to a local server). */
  connect?: (host: string, port: number) => net.Socket;
  /** The Local Network check, run here so it measures this app (electron/localNetwork.ts). */
  probe?: (fresh: boolean) => Promise<LocalNetworkStatus>;
}

class RelayRefused extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

export class LanRelays {
  private machines = new Map<string, LanMachine>();
  private relays = new Map<string, Relay>();
  /** Relays being made: concurrent requests for one key share one, never two listeners. */
  private creating = new Map<string, Promise<Relay>>();
  private readonly idleMs: number;
  private readonly pairIdleMs: number;
  private readonly connectTimeoutMs: number;
  private readonly secretTimeoutMs: number;
  private readonly connect: (host: string, port: number) => net.Socket;
  private readonly probe?: (fresh: boolean) => Promise<LocalNetworkStatus>;

  constructor(options: LanRelayOptions = {}) {
    this.idleMs = options.idleMs ?? RELAY_IDLE_MS;
    this.pairIdleMs = options.pairIdleMs ?? PAIR_IDLE_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? RELAY_CONNECT_TIMEOUT_MS;
    this.secretTimeoutMs = options.secretTimeoutMs ?? SECRET_TIMEOUT_MS;
    this.connect = options.connect ?? ((host, port) => net.connect({ host, port }));
    this.probe = options.probe;
  }

  /** Answer one message from the server. Anything malformed is ignored. */
  async handle(message: unknown, send: (reply: LanReply) => void): Promise<void> {
    // Read loosely: whatever arrives is checked field by field.
    const request = message as { type?: unknown; op?: LanRequest['op']; id?: unknown; machineId?: unknown; host?: unknown; port?: unknown; machines?: unknown; fresh?: unknown } | null;
    if (!request || request.type !== LAN_MESSAGE) return;
    if (request.op === 'machines') {
      if (Array.isArray(request.machines)) this.setMachines(request.machines as LanMachine[]);
      return;
    }
    if (request.op === 'done') {
      if (typeof request.host === 'string' && typeof request.port === 'number') this.close(pairKey(request.host, request.port));
      return;
    }
    if (typeof request.id !== 'string') return;
    const id = request.id;
    if (request.op === 'probe') {
      if (!this.probe) return send({ type: LAN_MESSAGE, id, ok: false, error: 'No Local Network check here.' });
      try {
        send({ type: LAN_MESSAGE, id, ok: true, status: await this.probe(request.fresh === true) });
      } catch (err) {
        send({ type: LAN_MESSAGE, id, ok: false, error: (err as Error).message });
      }
      return;
    }
    if (request.op === 'relay') {
      try {
        const relay = await this.open(typeof request.machineId === 'string' ? request.machineId : null, request.host, request.port);
        send({ type: LAN_MESSAGE, id, ok: true, port: relay.port, secret: relay.secret.toString('base64url') });
      } catch (err) {
        send({ type: LAN_MESSAGE, id, ok: false, error: (err as Error).message, ...((err as RelayRefused).code ? { code: (err as RelayRefused).code } : {}) });
      }
    }
  }

  /** The machines the server has now; relays to any other machine or to a changed address close at once. */
  setMachines(list: LanMachine[]): void {
    this.machines = new Map(list
      .filter(m => m && typeof m.id === 'string' && typeof m.host === 'string' && typeof m.port === 'number')
      .map(m => [m.id, { id: m.id, host: m.host, port: m.port, active: m.active === true }]));
    for (const relay of [...this.relays.values()]) if (relay.machineId !== null && !this.allowed(relay)) this.closeRelay(relay);
  }

  /** Whether a relay may carry a connection now. */
  private allowed(relay: Pick<Relay, 'machineId' | 'host' | 'port'>): boolean {
    const check = checkBindAddress(relay.host);
    if (!check.ok || check.address !== relay.host || !validPort(relay.port)) return false;
    if (relay.machineId === null) return true;
    const machine = this.machines.get(relay.machineId);
    return Boolean(machine && machine.active && machine.host === relay.host && machine.port === relay.port);
  }

  /** The loopback port and secret of a relay to this machine (made, or the one already open). */
  async open(machineId: string | null, host: unknown, port: unknown): Promise<{ port: number; secret: Buffer }> {
    if (typeof host !== 'string' || !validPort(port)) throw new RelayRefused('Not an address and port.');
    const check = checkBindAddress(host);
    if (!check.ok) throw new RelayRefused('Only Tailscale and private LAN addresses are relayed.');
    const target = { machineId, host: check.address, port };
    if (!this.allowed(target)) throw new RelayRefused('That is not a paired machine at that address.');
    const key = machineId ?? pairKey(target.host, target.port);
    let relay = await this.relayFor(key, target);
    if (relay.host !== target.host || relay.port !== target.port) {
      // Made for the machine's old address: replaced by one to the address asked for now.
      this.closeRelay(relay);
      relay = await this.relayFor(key, target);
    }
    // A new relay, or one whose last connection failed: try the machine first, so the server gets
    // the real reason (EHOSTUNREACH for a blocked LAN, ECONNREFUSED, ETIMEDOUT) and not a reset.
    try {
      if (relay.failed) await this.reach(relay);
    } finally {
      this.touch(relay);
    }
    return { port: relay.listenPort, secret: relay.secret };
  }

  /** The relay for `key`: the open one, the one being made, or a new one. */
  private relayFor(key: string, target: { machineId: string | null; host: string; port: number }): Promise<Relay> {
    const open = this.relays.get(key);
    if (open) return Promise.resolve(open);
    const pending = this.creating.get(key);
    if (pending) return pending;
    if (this.relays.size + this.creating.size >= MAX_RELAYS) return Promise.reject(new RelayRefused('Too many relays open.'));
    const made = this.listen(key, target.machineId, target.host, target.port).finally(() => this.creating.delete(key));
    this.creating.set(key, made);
    return made;
  }

  private async listen(key: string, machineId: string | null, host: string, port: number): Promise<Relay> {
    const server = net.createServer();
    const relay: Relay = { key, machineId, host, port, server, listenPort: 0, secret: randomBytes(RELAY_SECRET_BYTES), sockets: new Set(), idle: null, failed: true };
    server.on('connection', socket => this.accept(relay, socket));
    server.on('error', () => this.closeRelay(relay));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    relay.listenPort = (server.address() as net.AddressInfo).port;
    this.relays.set(key, relay);
    return relay;
  }

  /** One connection to the machine and straight back, to learn whether it can be reached. */
  private reach(relay: Relay): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = this.connect(relay.host, relay.port);
      const timer = setTimeout(() => finish(Object.assign(new Error('No answer in time.'), { code: 'ETIMEDOUT' })), this.connectTimeoutMs);
      timer.unref();
      const finish = (err: NodeJS.ErrnoException | null) => {
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.on('error', () => undefined);
        socket.destroy();
        relay.failed = err !== null;
        if (err) reject(new RelayRefused(err.message, err.code ?? 'ECONNRESET'));
        else resolve();
      };
      socket.once('connect', () => finish(null));
      socket.once('error', err => finish(err as NodeJS.ErrnoException));
    });
  }

  private accept(relay: Relay, client: net.Socket): void {
    // Checked on every accept: still paired, not revoked, the same address, still private.
    if (!this.allowed(relay) || this.relays.get(relay.key) !== relay) {
      client.destroy();
      this.closeRelay(relay);
      return;
    }
    relay.sockets.add(client);
    if (relay.idle) clearTimeout(relay.idle);
    relay.idle = null;
    client.on('close', () => {
      relay.sockets.delete(client);
      if (!relay.sockets.size) this.touch(relay);
    });
    client.on('error', () => client.destroy());
    // The relay's secret first, exactly, in time; nothing is dialed before it has arrived.
    let head = Buffer.alloc(0);
    const timer = setTimeout(() => client.destroy(), this.secretTimeoutMs);
    timer.unref();
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      if (head.length < RELAY_SECRET_BYTES) return;
      clearTimeout(timer);
      client.pause();
      client.removeListener('data', onData);
      if (!timingSafeEqual(head.subarray(0, RELAY_SECRET_BYTES), relay.secret) || this.relays.get(relay.key) !== relay) {
        client.destroy();
        return;
      }
      this.pipe(relay, client, head.subarray(RELAY_SECRET_BYTES));
    };
    client.on('data', onData);
  }

  /** Connect the machine and pipe both ways; `rest` is what came after the secret. */
  private pipe(relay: Relay, client: net.Socket, rest: Buffer): void {
    const upstream = this.connect(relay.host, relay.port);
    let connected = false;
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    upstream.once('connect', () => { connected = true; relay.failed = false; });
    upstream.on('error', () => { if (!connected) relay.failed = true; end(); });
    client.on('error', end);
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    if (rest.length) upstream.write(rest);
    // Stream pipes: each side stops reading while the other cannot take more (backpressure).
    client.pipe(upstream);
    upstream.pipe(client);
  }

  /** Restart the idle clock; a relay with open sockets never idles out. */
  private touch(relay: Relay): void {
    if (relay.idle) clearTimeout(relay.idle);
    relay.idle = null;
    if (relay.sockets.size) return;
    relay.idle = setTimeout(() => this.closeRelay(relay), relay.machineId === null ? this.pairIdleMs : this.idleMs);
    relay.idle.unref();
  }

  close(key: string): void {
    const relay = this.relays.get(key);
    if (relay) this.closeRelay(relay);
  }

  /** Close this relay (and only this one: a newer relay for the same key stays). */
  private closeRelay(relay: Relay): void {
    if (this.relays.get(relay.key) === relay) this.relays.delete(relay.key);
    if (relay.idle) clearTimeout(relay.idle);
    relay.idle = null;
    relay.server.close();
    for (const socket of relay.sockets) socket.destroy();
    relay.sockets.clear();
  }

  closeAll(): void {
    for (const key of [...this.relays.keys()]) this.close(key);
  }

  /** For tests: the open relays' keys. */
  openRelays(): string[] {
    return [...this.relays.keys()];
  }
}

function validPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function pairKey(host: string, port: number): string {
  return `pair|${host}|${port}`;
}

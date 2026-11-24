import type { Express } from 'express';
import os from 'node:os';
import { pairingLink, type RemoteErrorCode, type RemotePairing, type RemoteStatus } from '../shared/remote.ts';
import { HttpError } from './errors.ts';
import { validPort, type RemoteAccess, type RemoteConfig } from './remoteAccess.ts';
import { LocalNetworkCheck } from './localNetwork.ts';
import { candidateAddresses, checkBindAddress, hostFor } from './remoteAddress.ts';
import type { RemoteBinding, RemoteServer } from './remoteServer.ts';

/**
 * Turns the remote listener on and off (ACH-85) and answers Settings > Remote access. It is off by
 * default; when on, it binds the chosen private-network address (server/remoteAddress.ts), or the
 * Mac's Tailscale address when none is chosen. A failure to listen is a state the page shows
 * (port in use, address not on this Mac), never a crash, and is tried again every RETRY_MS, so a
 * Tailscale that comes up after PodCode still gets its listener.
 *
 * Its routes are local only: registered on the local app, behind its loopback and user-key guards,
 * and never on the remote listener, so a paired device cannot pair others or change any of this.
 */

const RETRY_MS = 30 * 1000;

/** A refusal Settings shows by its code: 400, `{ error, code }`. */
export class RemoteRefusal extends Error {
  readonly code: RemoteErrorCode;

  constructor(code: RemoteErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type MakeRemoteServer = (binding: RemoteBinding) => Pick<RemoteServer, 'listen' | 'close' | 'onError'>;

function listenError(err: NodeJS.ErrnoException, binding: RemoteBinding): { code: RemoteErrorCode; message: string } {
  if (err.code === 'EADDRINUSE') return { code: 'port-in-use', message: `Port ${binding.port} is in use on ${binding.address}. Choose another port.` };
  if (err.code === 'EADDRNOTAVAIL') return { code: 'address-not-on-machine', message: `${binding.address} is not an address of this machine right now.` };
  return { code: 'listen-failed', message: `Remote access could not start: ${err.message}` };
}

export class RemoteControl {
  private server: Pick<RemoteServer, 'listen' | 'close' | 'onError'> | null = null;
  private bound: RemoteBinding | null = null;
  private error: { code: RemoteErrorCode; message: string } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private retry: NodeJS.Timeout | null = null;
  private stopped = false;

  readonly access: RemoteAccess;
  /** macOS Local Network permission (ACH-D124): probed only when Settings asks. */
  readonly localNetwork: Pick<LocalNetworkCheck, 'check'>;
  private readonly make: MakeRemoteServer;
  private readonly interfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;

  /** `interfaces` and `localNetwork` stand in for the real network in tests. */
  constructor(access: RemoteAccess, make: MakeRemoteServer, interfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces, localNetwork: Pick<LocalNetworkCheck, 'check'> = new LocalNetworkCheck()) {
    this.access = access;
    this.make = make;
    this.interfaces = interfaces;
    this.localNetwork = localNetwork;
  }

  status(): RemoteStatus {
    const config = this.access.settings();
    const listening = this.server && this.bound && !this.error ? this.bound : null;
    return {
      enabled: config.enabled,
      address: config.address,
      port: config.port,
      state: this.error ? 'error' : listening ? 'listening' : 'off',
      error: this.error,
      url: listening ? `http://${hostFor(listening.address, listening.port)}` : null,
      addresses: candidateAddresses(this.interfaces()),
      devices: this.access.devices(),
      pairing: listening ? this.access.pairingInfo() : null,
    };
  }

  /** One change at a time: two quick toggles must not race two listeners. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** At launch: listen if the user turned remote access on before. */
  start(): Promise<RemoteStatus> {
    this.stopped = false;
    return this.serial(() => this.apply());
  }

  /** PATCH /api/remote: `{ enabled?, address?, port? }`; anything missing keeps its value. */
  update(body: unknown): Promise<RemoteStatus> {
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    // Checked now, applied in turn: each change lands on the settings as the one before left them.
    const changes: Partial<RemoteConfig> = {};
    if ('enabled' in input) {
      if (typeof input.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false.');
      changes.enabled = input.enabled;
    }
    if ('address' in input) {
      if (input.address === null) changes.address = null;
      else {
        const check = checkBindAddress(input.address);
        if (!check.ok) throw new RemoteRefusal('address-refused', check.reason);
        changes.address = check.address;
      }
    }
    if ('port' in input) {
      if (!validPort(input.port)) throw new HttpError(400, 'Choose a port from 1024 to 65535.');
      changes.port = input.port;
    }
    return this.serial(async () => {
      const now = this.access.settings();
      const next = { ...now, ...changes };
      if (now.enabled !== next.enabled || now.address !== next.address || now.port !== next.port) this.access.configure(next);
      return this.apply();
    });
  }

  private async apply(): Promise<RemoteStatus> {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const config = this.access.settings();
    if (!config.enabled || this.stopped) {
      await this.closeServer();
      this.error = null;
      return this.status();
    }
    const candidates = candidateAddresses(this.interfaces());
    let address = config.address;
    if (!address) {
      const tailscale = candidates.find(c => c.kind === 'tailscale');
      if (!tailscale) {
        return this.fail({
          code: 'no-private-address',
          message: candidates.length
            ? 'This machine has no Tailscale address. Start Tailscale, or choose one of its LAN addresses.'
            : 'This machine has no Tailscale or private LAN address. Start Tailscale, or join a private network.',
        });
      }
      address = tailscale.address;
      this.access.configure({ ...config, address });
    }
    if (!candidates.some(c => c.address === address)) {
      return this.fail({ code: 'address-not-on-machine', message: `${address} is not an address of this machine right now. Is Tailscale running?` });
    }
    const binding = { address, port: config.port };
    if (this.server && this.bound && !this.error && this.bound.address === binding.address && this.bound.port === binding.port) return this.status();
    await this.closeServer();
    const server = this.make(binding);
    try {
      await server.listen();
    } catch (err) {
      await server.close().catch(() => undefined);
      return this.fail(listenError(err as NodeJS.ErrnoException, binding));
    }
    server.onError(err => {
      this.error = listenError(err as NodeJS.ErrnoException, binding);
      console.error(`[remote] ${this.error.message}`);
    });
    this.server = server;
    this.bound = binding;
    this.error = null;
    // The address and port only: never a pairing code or token.
    console.log(`[remote] Remote access is on at ${hostFor(binding.address, binding.port)}.`);
    return this.status();
  }

  private async fail(error: { code: RemoteErrorCode; message: string }): Promise<RemoteStatus> {
    await this.closeServer();
    this.error = error;
    console.error(`[remote] ${error.message}`);
    if (error.code !== 'listen-failed' && !this.stopped) {
      this.retry = setTimeout(() => { void this.serial(() => this.apply()); }, RETRY_MS);
      this.retry.unref();
    }
    return this.status();
  }

  private async closeServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.bound = null;
    this.access.cancelPairing();
    if (server) await server.close();
  }

  /** When PodCode stops: close the listener, keep the setting for next time. */
  stop(): Promise<void> {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    return this.serial(() => this.closeServer());
  }

  /** A new pairing link; the last one stops working. Only while listening. */
  createPairing(): RemotePairing {
    if (!this.server || !this.bound || this.error) throw new HttpError(409, 'Turn remote access on first.');
    const { code, expiresAt } = this.access.createPairing();
    return { link: pairingLink(this.bound.address, this.bound.port, code), expiresAt };
  }

  cancelPairing(): void {
    this.access.cancelPairing();
  }

  revoke(id: string): void {
    if (!this.access.revoke(id)) throw new HttpError(404, 'No paired device with that id.');
  }
}

/** Settings > Remote access. Register on the local app only (createApp), behind its guards. */
export function registerRemoteAdminRoutes(app: Express, control: RemoteControl): void {
  app.get('/api/remote', (_req, res) => {
    res.json(control.status());
  });
  app.patch('/api/remote', async (req, res) => {
    try {
      res.json(await control.update(req.body));
    } catch (err) {
      if (!(err instanceof RemoteRefusal)) throw err;
      res.status(400).json({ error: err.message, code: err.code });
    }
  });
  app.post('/api/remote/pairing', (_req, res) => {
    // Shown once: never cached, never logged, never kept on disk.
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json(control.createPairing());
  });
  app.delete('/api/remote/pairing', (_req, res) => {
    control.cancelPairing();
    res.status(204).end();
  });
  // ACH-D124: whether macOS lets PodCode reach the local network. ?fresh=1 checks again (after System Settings).
  app.get('/api/remote/local-network', async (req, res) => {
    res.json(await control.localNetwork.check(req.query.fresh === '1'));
  });
  app.get('/api/remote/devices', (_req, res) => {
    res.json(control.access.devices());
  });
  app.delete('/api/remote/devices/:id', (req, res) => {
    control.revoke(String(req.params.id));
    res.status(204).end();
  });
}

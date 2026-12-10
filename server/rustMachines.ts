import type { Express } from 'express';
import { HttpError } from './errors.ts';
// Types only: machines.ts imports remoteServer.ts, which app.ts loads after this module (an import cycle).
import type { MachineError, MailSink } from './machines.ts';
import type { MachineRoute } from './lanClient.ts';
import type { Sealer } from './machineStore.ts';
import type { UserAuth } from './userAuth.ts';
import type { MachineRef } from '../shared/machines.ts';
import type { LocalNetworkStatus, RemoteMessageRequest } from '../shared/remote.ts';
import type { Agent, EngineKind, EngineUsage, Entry, PeerMessage, Project } from '../shared/types.ts';

/**
 * Paired machines in podcode-core (ACH-376, R12e2). With rust.json's front door and "remote" family
 * on Rust and the core in TypeScript, podcode-core holds the paired machines (its src/machines and
 * families/machines.rs): their connections, the machine routes, the page's requests for their objects
 * and the merged views. This server holds none of them. Two things stay here:
 *
 * - RustMachines, the part of Machines the manager uses (server/pairedMail.ts, the usage board). What
 *   it reads synchronously comes from a mirror podcode-core pushes on every change; what it asks
 *   (a message, a transcript, a machine's usage) goes to podcode-core's /api/internal/rust-machines/*.
 * - POST /api/internal/machines/:operation, for podcode-core only (the run key): the desktop app's
 *   safeStorage and LAN relays, which only this server reaches until R13 gives podcode-core its own
 *   channel to the app (electron/main.ts answers over podcode-core's desktop channel, ACH-397); a machine's mail for this server's
 *   manager; and the mirror. Device tokens pass through `open` and `seal`: nothing here logs a body.
 */

/** An error as Machines throws it: a MachineError's status, code and message (the manager reads only these). */
function machineError(status: number, code: string | undefined, message: string): Error & { status: number; code?: MachineError['code'] } {
  return Object.assign(new Error(message), { status, ...(code ? { code: code as MachineError['code'] } : {}) });
}

/** What the manager reads synchronously: Machines.paired(), canMessage() and usageMachines(). */
export interface MachinesMirror {
  paired: { agents: Agent[]; projects: Project[] };
  messageable: string[];
  usage: { id: string; name: string; engines: EngineKind[] }[];
}

const EMPTY: MachinesMirror = { paired: { agents: [], projects: [] }, messageable: [], usage: [] };

/** The routes podcode-core answers for this server (families/machines.rs). */
export const RUST_MACHINES_ROUTES = {
  send: '/api/internal/rust-machines/send',
  entries: '/api/internal/rust-machines/entries',
  usage: '/api/internal/rust-machines/usage',
} as const;

export interface RustMachinesOptions {
  /** The front door: http://127.0.0.1:<public port>. */
  base: string;
  /** The user's key (x-podcode-user). */
  key: () => string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** The machines as pairedMail.ts and the usage board use them, from podcode-core. */
export class RustMachines {
  mirror: MachinesMirror = EMPTY;
  /** Where a machine's mail for this server's agents goes (linkMachines sets it). */
  sink: MailSink | null = null;
  private readonly options: RustMachinesOptions;

  constructor(options: RustMachinesOptions) {
    this.options = options;
  }

  paired(): { agents: Agent[]; projects: Project[] } {
    return this.mirror.paired;
  }

  canMessage(machineId: string): boolean {
    return this.mirror.messageable.includes(machineId);
  }

  usageMachines(): { id: string; name: string; engines: EngineKind[] }[] {
    return this.mirror.usage;
  }

  setMail(sink: MailSink): void {
    this.sink = sink;
  }

  sendMail(machineId: string, body: RemoteMessageRequest): Promise<PeerMessage> {
    return this.ask(RUST_MACHINES_ROUTES.send, { machineId, body }) as Promise<PeerMessage>;
  }

  entries(machineId: string, agentId: string): Promise<Entry[]> {
    return this.ask(RUST_MACHINES_ROUTES.entries, { machineId, agentId }) as Promise<Entry[]>;
  }

  usage(machineId: string, engine: EngineKind): Promise<EngineUsage> {
    return this.ask(RUST_MACHINES_ROUTES.usage, { machineId, engine }) as Promise<EngineUsage>;
  }

  /** podcode-core's answer, or its error as Machines would have thrown it (status, and code when it has one). */
  private async ask(route: string, body: unknown): Promise<unknown> {
    const request = this.options.fetch ?? fetch;
    let response: Response;
    try {
      response = await request(`${this.options.base}${route}`, {
        method: 'POST',
        headers: { 'x-podcode-user': this.options.key(), 'Content-Type': 'application/json', Origin: this.options.base },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      });
    } catch (err) {
      throw machineError(502, 'machine-unreachable', `podcode-core did not answer: ${(err as Error).message}`);
    }
    const text = await response.text();
    let json: unknown;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    if (response.ok) return json;
    const { error, code } = (json && typeof json === 'object' ? json : {}) as { error?: unknown; code?: unknown };
    const message = typeof error === 'string' ? error : `podcode-core refused it (${response.status}).`;
    throw machineError(response.status, typeof code === 'string' ? code : undefined, message);
  }
}

/**
 * A contract run's dial for paired machines (PODCODE_CONTRACT_MACHINES_DIAL, `<address>=<port>` pairs,
 * comma separated): each address is reached on 127.0.0.1 at that port, as tests/machines.test.ts's
 * `dial` does, so a contract laptop pairs with a mini on loopback. podcode-core reads the same
 * variable (families/machines.rs). Undefined without one; server/index.ts asks only in a contract run.
 */
export function contractMachinesDial(value: string | undefined): ((host: string, port: number) => { host: string; port: number }) | undefined {
  if (!value) return undefined;
  const map = new Map<string, number>();
  for (const pair of value.split(',')) {
    const [address, port] = pair.split('=').map(part => part.trim());
    if (address && /^\d+$/.test(port ?? '')) map.set(address, Number(port));
  }
  return (host, port) => (map.has(host) ? { host: '127.0.0.1', port: map.get(host)! } : { host, port });
}

/** What the internal route reaches: the desktop app's seams, and the machines (none unless podcode-core holds them). */
export interface RustMachinesBridge {
  machines: RustMachines;
  sealer: Sealer;
  /** The desktop app's relays and Local Network check; null without the app (connections go direct). */
  lan: (MachineRoute & { probe(fresh: boolean): Promise<LocalNetworkStatus> }) | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const machineRef = (value: unknown): MachineRef | null => (isObject(value) && typeof value.id === 'string' && typeof value.name === 'string' ? { id: value.id, name: value.name } : null);

/**
 * POST /api/internal/machines/:operation for podcode-core (the run key). Always mounted, so the route
 * is classified (server/remoteRoutes.ts); without a bridge (podcode-core does not hold the machines) 404.
 */
export function mountRustMachines(app: Express, auth: UserAuth, bridge?: RustMachinesBridge): void {
  app.post('/api/internal/machines/:operation', async (req, res) => {
    if (!auth.allowsCore?.(req.headers)) throw new HttpError(403, 'The machines bridge requires the run key.');
    if (!bridge) throw new HttpError(404, 'podcode-core does not hold the paired machines.');
    res.setHeader('Cache-Control', 'no-store');
    const body = (isObject(req.body) ? req.body : {}) as Record<string, unknown>;
    switch (req.params.operation) {
      case 'seal':
      case 'open': {
        if (typeof body.data !== 'string') throw new HttpError(400, 'Give the text.');
        const data = req.params.operation === 'seal' ? await bridge.sealer.seal(body.data) : await bridge.sealer.open(body.data);
        res.json({ data: data ?? null });
        return;
      }
      case 'relay': {
        const { machineId, host, port } = body;
        if ((machineId !== null && typeof machineId !== 'string') || typeof host !== 'string' || typeof port !== 'number') throw new HttpError(400, 'Give the machine and its address.');
        // Without the desktop app this server connects directly, and so does podcode-core.
        if (!bridge.lan) { res.json({ direct: true }); return; }
        try {
          const target = await bridge.lan.target({ id: machineId, host, port });
          res.json({ host: target.host, port: target.port, ...(target.prefix ? { secret: target.prefix.toString('base64url') } : {}) });
        } catch (err) {
          res.json({ error: (err as Error).message, code: (err as NodeJS.ErrnoException).code ?? 'ERELAYREFUSED' });
        }
        return;
      }
      case 'probe': {
        if (!bridge.lan) { res.json({ direct: true }); return; }
        res.json({ status: await bridge.lan.probe(body.fresh === true) });
        return;
      }
      case 'machines': {
        if (Array.isArray(body.machines)) bridge.lan?.machines?.(body.machines as never);
        res.status(204).end();
        return;
      }
      case 'done': {
        if (typeof body.host === 'string' && typeof body.port === 'number') bridge.lan?.done?.({ host: body.host, port: body.port });
        res.status(204).end();
        return;
      }
      case 'mail': {
        const machine = machineRef(body.machine);
        const message = body.message as PeerMessage;
        if (!machine || !isObject(message) || (body.kind !== 'receive' && body.kind !== 'status')) throw new HttpError(400, 'Give the kind, the machine and the message.');
        const sink = bridge.machines.sink;
        // Nothing here takes mail yet: it waits there, collected on a later connect.
        if (!sink) { res.json({ error: 'The manager is not up yet.', retryLater: true }); return; }
        try {
          if (body.kind === 'receive') res.json({ status: await sink.receive(machine, message) });
          else { await sink.status(machine, message); res.json({ ok: true }); }
        } catch (err) {
          res.json({ error: (err as Error).message, ...((err as { retryLater?: boolean }).retryLater ? { retryLater: true } : {}) });
        }
        return;
      }
      case 'mirror': {
        const mirror = body.mirror as MachinesMirror | undefined;
        if (!isObject(mirror) || !isObject(mirror.paired) || !Array.isArray(mirror.messageable) || !Array.isArray(mirror.usage)) throw new HttpError(400, 'Give the mirror.');
        bridge.machines.mirror = mirror;
        res.status(204).end();
        return;
      }
      default:
        throw new HttpError(400, 'Unknown machines bridge operation.');
    }
  });
}

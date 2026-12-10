import { randomUUID } from 'node:crypto';
import type { LocalNetworkStatus } from '../shared/remote.ts';
import { LAN_MESSAGE, type LanMachine, type LanReply, type LanRequest } from './lanProtocol.ts';

/**
 * Where the server opens a connection to a paired machine (ACH-89). The default is the machine's
 * own address. In the desktop app it is a relay the app's main process opens on 127.0.0.1
 * (electron/lanRelay.ts), so the LAN socket belongs to PodCode, the identity macOS Local Network
 * permission is granted to, and not to the PodCode Helper this server runs in. Either way the HTTP
 * Host header and the token stay the machine's own (server/machines.ts).
 */
export interface MachineRoute {
  /** `id`: the paired machine at its stored address; null while pairing with a link's address. */
  target(machine: { id: string | null; host: string; port: number }): Promise<MachineTarget>;
  /** The paired machines now (relays to any other, or to a changed address, close). */
  machines?(list: LanMachine[]): void;
  /** Pairing with this address is over. */
  done?(machine: { host: string; port: number }): void;
}

/** Where to connect: an address, and for a relay the bytes each connection must open with. */
export interface MachineTarget {
  host: string;
  port: number;
  prefix?: Buffer;
}

/** Direct: the machine's own address (npm run dev, tests, a server the app did not start). */
export const directRoute: MachineRoute = { target: async ({ host, port }) => ({ host, port }) };

interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data?: unknown }) => void): void;
}

export const LAN_TIMEOUT_MS = 8000;

type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;

/** The desktop app's relays and Local Network check, asked through podcode-core (parentPort's message shape, ACH-397). */
export function parentPortLan(port: ParentPortLike, timeoutMs = LAN_TIMEOUT_MS): MachineRoute & { probe(fresh: boolean): Promise<LocalNetworkStatus> } {
  const waiting = new Map<string, (reply: LanReply | null) => void>();
  port.on('message', event => {
    const reply = event?.data as Partial<LanReply> | undefined;
    if (reply?.type !== LAN_MESSAGE || typeof reply.id !== 'string') return;
    const done = waiting.get(reply.id);
    if (!done) return;
    waiting.delete(reply.id);
    done(reply as LanReply);
  });
  const ask = (request: WithoutId<Extract<LanRequest, { id: string }>>) => new Promise<LanReply | null>(resolve => {
    const id = randomUUID();
    const timer = setTimeout(() => { waiting.delete(id); resolve(null); }, timeoutMs);
    timer.unref();
    waiting.set(id, reply => { clearTimeout(timer); resolve(reply); });
    port.postMessage({ ...request, id });
  });
  return {
    async target(machine) {
      const reply = await ask({ type: LAN_MESSAGE, op: 'relay', machineId: machine.id, host: machine.host, port: machine.port });
      // No answer in time: fail, and let the machine back off. Never fall back to connecting from
      // this process, the PodCode Helper, which macOS does not let onto the LAN (the bug this fixes).
      if (!reply) throw Object.assign(new Error('The PodCode app did not answer in time.'), { code: 'ETIMEDOUT' });
      if (!reply.ok) throw Object.assign(new Error(reply.error), { code: reply.code ?? 'ERELAYREFUSED' });
      const prefix = typeof reply.secret === 'string' ? Buffer.from(reply.secret, 'base64url') : null;
      if (typeof reply.port !== 'number' || !prefix || prefix.length !== 32) throw Object.assign(new Error('No relay port.'), { code: 'ERELAYREFUSED' });
      return { host: '127.0.0.1', port: reply.port, prefix };
    },
    machines(list) {
      port.postMessage({ type: LAN_MESSAGE, op: 'machines', machines: list } satisfies LanRequest);
    },
    done(machine) {
      port.postMessage({ type: LAN_MESSAGE, op: 'done', host: machine.host, port: machine.port } satisfies LanRequest);
    },
    async probe(fresh) {
      const reply = await ask({ type: LAN_MESSAGE, op: 'probe', fresh });
      if (reply?.ok && reply.status) return reply.status;
      return { state: 'unknown', reason: 'ambiguous', message: 'The check could not tell whether PodCode may reach the local network.', checkedAt: Date.now() };
    },
  };
}

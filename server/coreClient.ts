import { HttpError } from './errors.ts';
import type { MachineRef } from '../shared/machines.ts';
import type { PeerMessage } from '../shared/types.ts';

// Paired mail under "core": "rust" (ACH-355, R11-12; docs/rust-migration/R11.md). The Mailbox is the
// Rust core's then, so the parts this server keeps (R12 remote: the paired machines and the remote
// listener) hand mail to it over loopback, through the front door's core routes with the user's key,
// and never touch their own Store. The routes sit outside the TypeScript lane (router::TYPESCRIPT),
// so the front door never forwards them back here, and an answer counts only when the core gave it
// (`x-podcode-core: rust`). Until a wiring slice (ACH-276) ports a route the core answers 503, and the
// mail waits: nothing is written here, and nothing is refused for good.

/** The core routes paired mail goes through. */
export const CORE_MAIL_ROUTES = {
  receive: '/api/core/paired-mail/receive',
  status: '/api/core/paired-mail/status',
  peerMessage: '/api/core/peer-message',
  peerPending: '/api/core/peer-pending',
  peerCollected: '/api/core/peer-collected',
} as const;

/** The core could not take it now (not running, not ported yet, or not the core answering): try again later. */
export class CoreUnavailable extends HttpError {
  readonly retryLater = true;
  constructor(message: string) {
    super(503, message);
    this.name = 'CoreUnavailable';
  }
}

/** Paired mail as the manager's methods handle it under "core": "ts", here through the core. */
export interface CoreMail {
  /** manager.receivePaired: an answer from a paired Mac's agent. */
  receive(machine: MachineRef, message: PeerMessage): Promise<'delivered' | 'cancelled'>;
  /** manager.pairedStatus: how a message this Mac's agent sent there is doing. */
  status(machine: MachineRef, message: PeerMessage): Promise<void>;
  /** manager.peerMessage: a message from an agent on a paired device. */
  peerMessage(deviceId: string, message: unknown): Promise<PeerMessage>;
  /** manager.peerPending: what this Mac's agents answered and the device has not collected. */
  peerPending(deviceId: string): Promise<unknown>;
  /** manager.peerCollected: the device took an answer (or refused it). */
  peerCollected(deviceId: string, id: string, status: string): Promise<unknown>;
}

export interface CoreClientOptions {
  /** The front door: http://127.0.0.1:<public port>. */
  base: string;
  /** The user's key (x-podcode-user). */
  key: () => string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** The core's answer, or the error it gave (with its status), or CoreUnavailable. */
export async function callCore(options: CoreClientOptions, method: 'GET' | 'POST', route: string, body?: unknown): Promise<unknown> {
  const request = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await request(`${options.base}${route}`, {
      method,
      headers: { 'x-podcode-user': options.key(), ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: options.base }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
  } catch (err) {
    throw new CoreUnavailable(`The Rust core did not answer ${method} ${route}: ${(err as Error).message}`);
  }
  const text = await response.text();
  if (response.headers.get('x-podcode-core') !== 'rust') throw new CoreUnavailable(`${method} ${route} was not answered by the Rust core (status ${response.status})`);
  let json: unknown;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  if (response.status === 503) throw new CoreUnavailable(`The Rust core cannot take ${method} ${route} yet: ${errorText(json) ?? text.slice(0, 200)}`);
  if (response.status < 200 || response.status >= 300) throw new HttpError(response.status, errorText(json) ?? `The Rust core refused ${method} ${route} (${response.status}).`);
  return json;
}

const errorText = (json: unknown): string | undefined => (json && typeof json === 'object' && typeof (json as { error?: unknown }).error === 'string' ? (json as { error: string }).error : undefined);

/** Paired mail through the core's routes. */
export function coreMail(options: CoreClientOptions): CoreMail {
  return {
    async receive(machine, message) {
      const answer = await callCore(options, 'POST', CORE_MAIL_ROUTES.receive, { machine, message }) as { result?: unknown } | undefined;
      if (answer?.result !== 'delivered' && answer?.result !== 'cancelled') throw new CoreUnavailable('The Rust core gave no delivery result for paired mail');
      return answer.result;
    },
    async status(machine, message) {
      await callCore(options, 'POST', CORE_MAIL_ROUTES.status, { machine, message });
    },
    async peerMessage(deviceId, message) {
      return await callCore(options, 'POST', CORE_MAIL_ROUTES.peerMessage, { deviceId, message }) as PeerMessage;
    },
    async peerPending(deviceId) {
      return await callCore(options, 'GET', `${CORE_MAIL_ROUTES.peerPending}?deviceId=${encodeURIComponent(deviceId)}`);
    },
    async peerCollected(deviceId, id, status) {
      return await callCore(options, 'POST', CORE_MAIL_ROUTES.peerCollected, { deviceId, id, status });
    },
  };
}

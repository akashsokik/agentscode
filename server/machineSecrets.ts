import { randomUUID } from 'node:crypto';
import type { Sealer } from './machineStore.ts';

/**
 * Sealing machine tokens with Electron safeStorage (ACH-88). safeStorage lives in the desktop app's
 * main process, so the server asks main through podcode-core's desktop channel (ACH-397) and main answers
 * (electron/main.ts). On macOS the key is held in the Keychain under the app's signature: the
 * sealed token in machines.json is useless to anything else, PodCode's own agents included
 * (ALL-N14). Without an answer within SEAL_TIMEOUT_MS, the token is kept unsealed.
 */

export const SECRET_MESSAGE = 'podcode:secret';
export const SEAL_TIMEOUT_MS = 3000;

export interface SecretRequest {
  type: typeof SECRET_MESSAGE;
  id: string;
  op: 'seal' | 'open';
  data: string;
}

export interface SecretReply {
  type: typeof SECRET_MESSAGE;
  id: string;
  ok: boolean;
  data?: string;
}

interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data?: unknown }) => void): void;
}

export function parentPortSealer(port: ParentPortLike, timeoutMs = SEAL_TIMEOUT_MS): Sealer {
  const waiting = new Map<string, (reply: SecretReply | null) => void>();
  port.on('message', event => {
    const reply = event?.data as Partial<SecretReply> | undefined;
    if (reply?.type !== SECRET_MESSAGE || typeof reply.id !== 'string') return;
    const done = waiting.get(reply.id);
    if (!done) return;
    waiting.delete(reply.id);
    done(reply as SecretReply);
  });
  const ask = (op: 'seal' | 'open', data: string) => new Promise<string | null>(resolve => {
    const id = randomUUID();
    const timer = setTimeout(() => { waiting.delete(id); resolve(null); }, timeoutMs);
    timer.unref();
    waiting.set(id, reply => {
      clearTimeout(timer);
      resolve(reply?.ok && typeof reply.data === 'string' && reply.data ? reply.data : null);
    });
    const request: SecretRequest = { type: SECRET_MESSAGE, id, op, data };
    port.postMessage(request);
  });
  return { kind: 'safeStorage', seal: text => ask('seal', text), open: sealed => ask('open', sealed) };
}

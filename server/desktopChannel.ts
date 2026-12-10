import type { Express } from 'express';
import type { Readable } from 'node:stream';
import { RENDERER_ERROR_MESSAGE, rendererErrorFrom, type RendererError } from '../shared/rendererErrors.ts';
import { HttpError } from './errors.ts';
import { USER_HEADER, type UserAuth } from './userAuth.ts';

/**
 * R13a (ACH-397): this server under the desktop app, with no parentPort. The desktop app starts
 * podcode-core over its desktop channel (electron/core-protocol.ts), and this server as a plain
 * child with a stdin pipe (PODCODE_DESKTOP_STDIN=1, which marks the mode and carries no secret):
 *
 * - Main writes one JSON line on stdin, `{"userKey","bridgeToken","relayKey"}`: the key the core made
 *   and published, which this server accepts, the token its browser bridge connects with, and the
 *   core's relay key (ACH-421), which only this server holds: main adds the user's key to its windows'
 *   requests, so the relay asks for this one too. A later line (the core started again with new keys)
 *   replaces both keys. Stdin's end means main is gone.
 *   Only an inherited pipe can carry the key: the agents run as the same user, so they could read
 *   it from the environment (for this server's whole life), from a file, or race a loopback
 *   registration for it.
 * - LAN relays and sealing go to the core, which asks main over the channel
 *   ([`coreRelayPort`]): the same messages as over parentPort, so parentPortLan and
 *   parentPortSealer keep their timeouts and refusals exactly.
 * - The renderer error comes from the core (POST /api/internal/renderer-error, the key only).
 */

export const DESKTOP_STDIN_ENV = 'PODCODE_DESKTOP_STDIN';
/** The header the core's desktop relay reads the relay key from (rust/podcode-core/src/desktop.rs). */
export const RELAY_HEADER = 'x-podcode-relay';
const HEX64 = /^[0-9a-f]{64}$/;

export interface DesktopLine { userKey: string; bridgeToken: string; relayKey: string }

export function desktopMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[DESKTOP_STDIN_ENV] === '1';
}

function lineOf(text: string): DesktopLine | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  const v = value as Partial<DesktopLine> | null;
  const hex = (key: unknown): key is string => typeof key === 'string' && HEX64.test(key);
  return v && hex(v.userKey) && hex(v.bridgeToken) && hex(v.relayKey)
    ? { userKey: v.userKey, bridgeToken: v.bridgeToken, relayKey: v.relayKey } : null;
}

/**
 * Main's first line, then each later one to `onLine` and stdin's end to `onEnd`. Rejects when stdin
 * ends (or the first line is not a key and a token) before a first line arrived: no key, no server.
 */
export function readDesktopLines(stdin: Readable, onLine: (line: DesktopLine) => void, onEnd: () => void): Promise<DesktopLine> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let first = true;
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const text = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!text) continue;
        const line = lineOf(text);
        if (first) {
          first = false;
          if (!line) { reject(new Error('The desktop app\'s first line was not a key, a bridge token and a relay key.')); return; }
          resolve(line);
        } else if (line) {
          // After the awaited first line has been taken (ACH-421): main's lines may arrive in one read,
          // before the code awaiting the first one has run (server/index.ts declares its key after it).
          setImmediate(() => onLine(line));
        }
      }
      if (buffer.length > 4096) buffer = '';
    });
    stdin.on('end', () => {
      if (first) reject(new Error('The desktop app closed stdin before giving the user\'s key.'));
      else onEnd();
    });
  });
}

type Listener = (event: { data?: unknown }) => void;

/**
 * parentPort's two methods, over the front door: each message is POSTed to /__core/desktop with the
 * user's key; a request's reply comes back as a message, as parentPort delivered it. A message the
 * core cannot pass on is dropped, and the asker's own timeout answers, as before.
 */
export function coreRelayPort(options: { base: string; key: () => string; relayKey: () => string; fetch?: typeof fetch }) {
  const listeners: Listener[] = [];
  const send = options.fetch ?? fetch;
  return {
    postMessage(message: unknown): void {
      void (async () => {
        try {
          const res = await send(`${options.base}/__core/desktop`, { method: 'POST', headers: { 'Content-Type': 'application/json', [USER_HEADER]: options.key(), [RELAY_HEADER]: options.relayKey() }, body: JSON.stringify(message) });
          if (res.status !== 200) return;
          const reply: unknown = await res.json();
          if (reply && typeof reply === 'object') for (const listener of listeners) listener({ data: reply });
        } catch { /* the core is gone: the asker times out */ }
      })();
    },
    on(_event: 'message', listener: Listener): void {
      listeners.push(listener);
    },
  };
}

/**
 * POST /api/internal/renderer-error: the window's current renderer error as main told the core
 * (`{error}`, null to clear), checked as parentPort's was (rendererErrorFrom). The user's key only.
 */
export function mountRendererError(app: Express, auth: UserAuth, onError: (error: RendererError | null) => void): void {
  app.post('/api/internal/renderer-error', (req, res) => {
    if (!auth.allowsCore?.(req.headers)) throw new HttpError(403, 'The core bridge requires the run key.');
    const error = rendererErrorFrom({ type: RENDERER_ERROR_MESSAGE, error: (req.body as { error?: unknown } | undefined)?.error });
    if (error === undefined) throw new HttpError(400, 'Not a renderer error.');
    onError(error);
    res.status(204).end();
  });
}

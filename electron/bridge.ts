/**
 * How the server's agent tools reach the browser in main. The server sends
 * {type:'browser:request', id, agentId, op, args}; main answers {type:'browser:response', id, ok,
 * result | error}. Main says {type:'browser:hello', version} when it connects, and again when the
 * server sends {type:'browser:ping'}. The server may send {type:'browser:agent-removed', agentId}.
 *
 * Version 2 (ACH-96): after each hello main sends {type:'browser:tabs', tabs}, every tab it has,
 * then {type:'browser:event', event} as a tab opens, changes or closes, so the server can list
 * agents' tabs to a paired Mac. For a paired Mac's view of an agent's tab (ACH-96) the server sends
 * {type:'browser:stream', id, op, tabId, args} and main answers as for requests; main sends each
 * screencast frame as {type:'browser:frame', tabId, data} (on the socket transport, one binary
 * message: packFrame) and notes for the viewers as {type:'browser:notice', tabId, text}. A server
 * that connects anew has no viewers, so main hands back every tab a paired Mac had taken over.
 *
 * Two transports carry the same JSON:
 * - the utility process main started: its postMessage and process.parentPort;
 * - a server main did not start (`npm run dev`): a WebSocket to /browser-bridge, authenticated by
 *   the token the server writes to DATA_DIR/browser-bridge.token.
 */
import { resolveDataDir } from '../server/dataDir.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UtilityProcess } from 'electron';
import WebSocket from 'ws';
import type { BrowserEvent, BrowserTabState } from '../shared/browser.ts';
import { BrowserError, type BrowserHost } from './browser.ts';
import { packFrame } from '../server/browserBridge.ts';

export const BRIDGE_VERSION = 2;
const RECONNECT_MS = 3000;

type Inbound =
  | { type: 'browser:request'; id: string; agentId: string; op: string; args?: Record<string, unknown> }
  | { type: 'browser:agent-removed'; agentId: string }
  | { type: 'browser:stream'; id: string; op: string; tabId: string; args?: Record<string, unknown> }
  | { type: 'browser:ping' };

export type Outbound =
  | { type: 'browser:hello'; version: number }
  | { type: 'browser:tabs'; tabs: BrowserTabState[] }
  | { type: 'browser:event'; event: Extract<BrowserEvent, { type: 'opened' | 'state' | 'closed' }> }
  | { type: 'browser:frame'; tabId: string; data: Uint8Array }
  | { type: 'browser:notice'; tabId: string; text: string }
  | { type: 'browser:response'; id: string; ok: true; result: unknown }
  | { type: 'browser:response'; id: string; ok: false; error: string };

function tokenFile(): string {
  // The same folder the server uses (server/dataDir.ts): ~/.podcode, or PODCODE_HOME.
  return path.join(resolveDataDir(), 'browser-bridge.token');
}

export class BrowserBridge {
  private socket: WebSocket | null = null;
  private retry: NodeJS.Timeout | undefined;
  private wantSocket = false;

  private host: BrowserHost;
  private port: number;
  private appShot: ((args: Record<string, unknown>) => Promise<unknown>) | null = null;
  /** Sends to the server on the transport in use, for what main says unasked. */
  private push: ((message: Outbound) => void) | null = null;
  /** Sends a frame on the transport in use: as is over parentPort, packed as one binary message on a socket. */
  private pushFrame: ((tabId: string, bytes: Buffer) => void) | null = null;

  /** How app_screenshot captures the app's windows; set by main once it can. */
  onAppShot(capture: (args: Record<string, unknown>) => Promise<unknown>): void {
    this.appShot = capture;
  }

  constructor(host: BrowserHost, port: number) {
    this.host = host;
    this.port = port;
    host.onTabEvent(event => {
      try { this.push?.({ type: 'browser:event', event }); } catch { /* the server is going away; it asks again on its next start */ }
    });
    host.onFrame((tabId, bytes) => {
      try { this.pushFrame?.(tabId, bytes); } catch { /* as above */ }
    });
    host.onNotice((tabId, text) => {
      try { this.push?.({ type: 'browser:notice', tabId, text }); } catch { /* as above */ }
    });
  }

  /** Hello, then every tab (bridge v2), so the server's list starts whole. */
  private hello(reply: (message: Outbound) => void): void {
    reply({ type: 'browser:hello', version: BRIDGE_VERSION });
    reply({ type: 'browser:tabs', tabs: this.host.list() });
  }

  /** Handles one message from the server; `reply` sends back on the transport it came by. */
  handle(raw: unknown, reply: (message: Outbound) => void): void {
    const message = raw as Inbound | null;
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') return;
    if (message.type === 'browser:ping') {
      this.hello(reply);
      return;
    }
    if (message.type === 'browser:agent-removed') {
      if (typeof message.agentId === 'string') this.host.agentRemoved(message.agentId);
      return;
    }
    if (message.type === 'browser:stream') {
      if (typeof message.id !== 'string' || typeof message.op !== 'string') return;
      const { id } = message;
      const args = message.args && typeof message.args === 'object' ? message.args : {};
      this.host.stream(message.op, message.tabId, args).then(
        result => reply({ type: 'browser:response', id, ok: true, result }),
        (err: unknown) => reply({ type: 'browser:response', id, ok: false, error: err instanceof BrowserError ? err.message : 'The browser could not do that.' }),
      );
      return;
    }
    if (message.type !== 'browser:request' || typeof message.id !== 'string' || typeof message.agentId !== 'string' || typeof message.op !== 'string') return;
    const { id, agentId, op } = message;
    const args = message.args && typeof message.args === 'object' ? message.args : {};
    // A capture of PodCode's own window rides the same bridge (electron/appShot.ts).
    const work = op === 'app_screenshot'
      ? (this.appShot ? this.appShot(args) : Promise.reject(new BrowserError('Screenshots of the app need the PodCode desktop app.')))
      : this.host.agent(agentId, op, args);
    work.then(
      result => reply({ type: 'browser:response', id, ok: true, result }),
      (err: unknown) => {
        const error = err instanceof BrowserError ? err.message : `The browser failed: ${err instanceof Error ? err.message : String(err)}`;
        reply({ type: 'browser:response', id, ok: false, error });
      },
    );
  }

  /** The server is main's own utility process: talk over its message port. */
  useUtility(server: UtilityProcess): void {
    this.stopSocket();
    const reply = (message: Outbound) => server.postMessage(message);
    this.push = reply;
    this.pushFrame = (tabId, bytes) => server.postMessage({ type: 'browser:frame', tabId, data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
    this.host.releaseRemote();
    server.on('message', message => this.handle(message, reply));
    this.hello(reply);
  }

  /** The server is someone else's (say `npm run dev`): connect to it, and keep reconnecting. */
  useSocket(): void {
    this.wantSocket = true;
    if (this.socket || this.retry) return;
    this.connect();
  }

  stopSocket(): void {
    this.wantSocket = false;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.socket?.close();
    this.socket = null;
  }

  private connect(): void {
    this.retry = undefined;
    if (!this.wantSocket) return;
    let token: string;
    try {
      token = fs.readFileSync(tokenFile(), 'utf8').trim();
    } catch {
      this.retry = setTimeout(() => this.connect(), RECONNECT_MS);
      return;
    }
    const socket = new WebSocket(`ws://127.0.0.1:${this.port}/browser-bridge`, { headers: { 'x-podcode-bridge': token } });
    this.socket = socket;
    const reply = (message: Outbound) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    };
    socket.on('open', () => {
      this.push = reply;
      this.pushFrame = (tabId, bytes) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(packFrame(tabId, bytes), { binary: true });
      };
      this.host.releaseRemote();
      this.hello(reply);
    });
    socket.on('message', data => {
      try {
        this.handle(JSON.parse(String(data)), reply);
      } catch {
        // not JSON: ignore
      }
    });
    socket.on('error', () => {
      // 'close' follows and schedules the retry
    });
    socket.on('close', () => {
      if (this.push === reply) {
        this.push = null;
        this.pushFrame = null;
      }
      if (this.socket === socket) this.socket = null;
      if (this.wantSocket && !this.retry) this.retry = setTimeout(() => this.connect(), RECONNECT_MS);
    });
  }
}

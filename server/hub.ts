import type { WebSocket } from 'ws';
import type { ServerEvent } from '../shared/types.ts';

export interface Broadcaster {
  broadcast(event: ServerEvent): void;
}

/** Fan-out of server events to every connected browser tab. */
export class Hub implements Broadcaster {
  /** Each socket with the events it may receive: every one for the app's own windows. */
  private clients = new Map<WebSocket, ((event: ServerEvent) => boolean) | null>();

  /** `only`: a remote device's socket gets just the events this allows (server/remoteRoutes.ts REMOTE_EVENTS). */
  add(ws: WebSocket, only: ((event: ServerEvent) => boolean) | null = null): void {
    this.clients.set(ws, only);
    ws.on('close', () => this.clients.delete(ws));
    // An unhandled 'error' (e.g. a malformed frame) would crash the server.
    ws.on('error', () => ws.terminate());
  }

  send(ws: WebSocket, event: ServerEvent): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
  }

  broadcast(event: ServerEvent): void {
    const payload = JSON.stringify(event);
    for (const [ws, only] of this.clients) {
      if (ws.readyState === ws.OPEN && (!only || only(event))) ws.send(payload);
    }
  }
}

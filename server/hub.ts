import type { WebSocket } from 'ws';
import type { ServerEvent } from '../shared/types.ts';

export interface Broadcaster {
  broadcast(event: ServerEvent): void;
}

/** Fan-out of server events to every connected browser tab. */
export class Hub implements Broadcaster {
  /** Each socket with what it sees of an event: everything, for the app's own windows. */
  private clients = new Map<WebSocket, ((event: ServerEvent) => object | null) | null>();

  /**
   * `view`: what a remote device's socket gets of each event, or null for nothing
   * (server/remoteRoutes.ts remoteEvent: listed events only, without the SuperAgent's state).
   */
  add(ws: WebSocket, view: ((event: ServerEvent) => object | null) | null = null): void {
    this.clients.set(ws, view);
    ws.on('close', () => this.clients.delete(ws));
    // An unhandled 'error' (e.g. a malformed frame) would crash the server.
    ws.on('error', () => ws.terminate());
  }

  send(ws: WebSocket, event: ServerEvent): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
  }

  /** `forLocal`: what this Mac's own windows get instead (the terminals with the machines', ACH-88). */
  broadcast(event: ServerEvent, forLocal?: ServerEvent): void {
    const payload = JSON.stringify(event);
    const localPayload = forLocal ? JSON.stringify(forLocal) : payload;
    for (const [ws, view] of this.clients) {
      if (ws.readyState !== ws.OPEN) continue;
      if (!view) {
        ws.send(localPayload);
        continue;
      }
      const seen = view(event);
      if (seen) ws.send(seen === event ? payload : JSON.stringify(seen));
    }
  }

  /** To paired devices only, never this Mac's own windows, through each device's view (ACH-96: its tab list). */
  broadcastRemote(event: ServerEvent): void {
    const payload = JSON.stringify(event);
    for (const [ws, view] of this.clients) {
      if (!view || ws.readyState !== ws.OPEN) continue;
      const seen = view(event);
      if (seen) ws.send(seen === event ? payload : JSON.stringify(seen));
    }
  }

  /** To this Mac's own windows only, never to a paired device: what a paired machine sent (ACH-88). */
  broadcastLocal(event: ServerEvent): void {
    const payload = JSON.stringify(event);
    for (const [ws, view] of this.clients) if (!view && ws.readyState === ws.OPEN) ws.send(payload);
  }
}

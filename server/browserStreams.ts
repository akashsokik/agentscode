import { createHash } from 'node:crypto';
import type { BrowserTabState } from '../shared/browser.ts';
import type { BrowserBridge } from './browserBridge.ts';
import { INPUT_TYPES, parseViewerMessage, remoteTabAllowed, remoteTabState, STREAM, streamSize, type Controller, type HostMessage, type RemoteInput, type StreamMode, type TabOwner } from '../shared/remoteBrowser.ts';

/**
 * A Mac's agent browser tabs streamed to paired devices (ACH-96 S9.2, ACH-D131, ACH-D140;
 * docs/ACH-96-remote-browser.md sections 4 and 6). The remote listener hands each /ws/browser/:tabId
 * socket here; main (electron/browser.ts) runs the screencast and the input, through the bridge.
 *
 * - Only an agent's tab, never the user's own or the SuperAgent's (remoteTabAllowed), checked
 *   before the socket opens; main refuses a tab with no agent again.
 * - A socket starts watching. Its input is dropped, and counted, until its device takes the tab
 *   over; that pauses the agent there, as the local Take over does, and names the device in the
 *   host's driver bar. Hand back, from that device or from the person at this Mac, ends it.
 * - Revoking the device hands its tabs back at once; a device with no socket left on a tab it
 *   drives hands it back after 60 s.
 * - Frames: one in flight, acked at most every 66 ms (about 15 fps) and only once every viewer
 *   socket has less than 256 KB waiting; with no frame for 2 s, a screenshot every 2 s that is sent
 *   only when it changed. The stream shows as screenshots only when one changed while the
 *   screencast stayed quiet: a still page stays live.
 * - Never logged: frames, typed text, URLs. Only counts.
 */

/** What main does for a stream, over the bridge (server/browserBridge.ts `stream`). */
export interface StreamPort {
  start(tabId: string, size: { maxWidth: number; maxHeight: number }): Promise<unknown>;
  stop(tabId: string): Promise<unknown>;
  /** Ack the frame main sent last, so Chromium sends the next. */
  ack(tabId: string): void;
  /** A JPEG of the viewport at most this size, or null. */
  shot(tabId: string, size: { maxWidth: number; maxHeight: number }): Promise<Buffer | null>;
  input(tabId: string, input: RemoteInput): Promise<unknown>;
  /** Pause the agent for a device (its name, for the host's driver bar), or hand back (null). */
  control(tabId: string, takenBy: string | null): Promise<unknown>;
  /** The driving viewer's pane in CSS pixels: the tab lays out to it while no pane shows it here. */
  viewport(tabId: string, w: number, h: number): void;
}

/** The parts of a WebSocket a stream uses; a fake in tests. */
export interface ViewerSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | Buffer, options: { binary: boolean }): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): unknown;
  on(event: 'close', listener: (code: number) => void): unknown;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimeout: timer => clearTimeout(timer as NodeJS.Timeout),
};

export interface StreamDevice {
  id: string;
  /** As this Mac lists it ("M3 laptop"), for the driver bar here. */
  name: string;
}

export interface StreamDeps {
  port: StreamPort;
  tab(id: string): BrowserTabState | undefined;
  agents(): readonly TabOwner[];
  /** Whether main is there to stream at all. */
  available(): boolean;
  clock?: Clock;
}

export interface Refusal {
  status: number;
  code: string;
  error: string;
}

const OPEN = 1;
/** How long a resize settles before the screencast restarts at the new size. */
const RESIZE_MS = 200;
/** How long a new stream waits for its viewer's size before it starts at the default. */
const SIZE_WAIT_MS = 500;
/** How often a frame held for a full socket checks again. */
const DRAIN_POLL_MS = 25;

interface Viewer {
  ws: ViewerSocket;
  device: StreamDevice;
  size: { w: number; h: number; dpr: number } | null;
  /** Input it sent while not driving. */
  dropped: number;
}

interface Stream {
  tabId: string;
  viewers: Set<Viewer>;
  started: boolean;
  size: { maxWidth: number; maxHeight: number } | null;
  startTimer?: unknown;
  resizeTimer?: unknown;
  ackTimer?: unknown;
  fallbackTimer?: unknown;
  /** A frame was sent and not yet acked. */
  pendingAck: boolean;
  lastAckAt: number;
  lastFrameAt: number;
  /** The last image sent, for a viewer that joins a still page; in memory only. */
  lastImage: Buffer | null;
  /** The last fallback screenshot's hash; null since the last screencast frame. */
  lastShot: string | null;
  shooting: boolean;
  mode: StreamMode;
}

interface Control {
  device: StreamDevice;
  /** Main has paused the agent for it; until then a state that says not paused is from before. */
  confirmed: boolean;
  handBackTimer?: unknown;
}

export class BrowserStreams {
  private streams = new Map<string, Stream>();
  private controls = new Map<string, Control>();
  /** Tabs handed back here whose pause main has not lifted yet: nobody drives them, not the person there. */
  private releasing = new Set<string>();
  private readonly deps: StreamDeps;
  private readonly clock: Clock;

  constructor(deps: StreamDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? realClock;
  }

  /** Why a device may not open a stream on this tab now, or null when it may. */
  admit(tabId: string, deviceId: string): Refusal | null {
    if (!this.deps.available()) return { status: 503, code: 'browser-unavailable', error: 'The browser needs the PodCode desktop app on that machine.' };
    const tab = this.deps.tab(tabId);
    if (!tab) return { status: 404, code: 'tab-closed', error: 'That browser tab is closed.' };
    const allowed = remoteTabAllowed(tab, this.deps.agents());
    if (allowed === 'not-an-agent-tab') return { status: 403, code: allowed, error: 'Only agents’ tabs show on other machines.' };
    if (allowed === 'super-not-allowed') return { status: 403, code: allowed, error: 'The SuperAgent’s tabs stay on its own machine.' };
    let onTab = 0;
    let onDevice = 0;
    for (const stream of this.streams.values()) {
      for (const viewer of stream.viewers) {
        if (viewer.device.id !== deviceId) continue;
        onDevice++;
        if (stream.tabId === tabId) onTab++;
      }
    }
    if (onTab >= STREAM.perTabPerDevice || onDevice >= STREAM.perDevice) return { status: 429, code: 'too-many-views', error: 'Too many views of that machine’s tabs are open here. Close one first.' };
    return null;
  }

  /** A viewer socket the remote listener accepted (after admit). */
  attach(tabId: string, device: StreamDevice, ws: ViewerSocket): void {
    let stream = this.streams.get(tabId);
    if (!stream) {
      stream = { tabId, viewers: new Set(), started: false, size: null, pendingAck: false, lastAckAt: 0, lastFrameAt: this.clock.now(), lastImage: null, lastShot: null, shooting: false, mode: 'live' };
      this.streams.set(tabId, stream);
      const s = stream;
      s.startTimer = this.clock.setTimeout(() => this.start(s), SIZE_WAIT_MS);
    }
    const viewer: Viewer = { ws, device, size: null, dropped: 0 };
    stream.viewers.add(viewer);
    // Back within 60 s: still driving.
    const control = this.controls.get(tabId);
    if (control?.device.id === device.id && control.handBackTimer !== undefined) {
      this.clock.clearTimeout(control.handBackTimer);
      control.handBackTimer = undefined;
    }
    this.sendState(stream, viewer);
    if (stream.lastImage) this.sendImage(viewer, stream.lastImage);
    const s = stream;
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data).toString('utf8');
      const message = parseViewerMessage(text);
      if (message) this.onMessage(s, viewer, message);
    });
    ws.on('close', () => this.detach(s, viewer));
  }

  /** A frame from main's screencast for this tab: to every viewer, then acked when they can take more. */
  frame(tabId: string, bytes: Buffer): void {
    const stream = this.streams.get(tabId);
    if (!stream) {
      this.deps.port.ack(tabId); // a stream that just ended: let main's screencast stop cleanly
      return;
    }
    stream.lastFrameAt = this.clock.now();
    stream.lastShot = null;
    stream.lastImage = bytes;
    stream.pendingAck = true;
    if (stream.mode !== 'live') {
      stream.mode = 'live';
      this.broadcastState(stream);
    }
    for (const viewer of stream.viewers) this.sendImage(viewer, bytes);
    this.scheduleAck(stream);
  }

  /** A note from main for this tab's viewers: a refused file chooser, a download. */
  notice(tabId: string, text: string): void {
    const stream = this.streams.get(tabId);
    if (stream) for (const viewer of stream.viewers) this.send(viewer, { t: 'notice', text });
  }

  /** Main's tabs changed: closed tabs end their streams, and a hand back at the host ends remote control. */
  tabsChanged(): void {
    for (const [tabId, control] of [...this.controls]) {
      const tab = this.deps.tab(tabId);
      if (!tab) {
        this.dropControl(tabId, control);
      } else if (control.confirmed && !tab.paused) {
        // The person at this Mac handed it back (or main started over): no longer that device's.
        this.dropControl(tabId, control);
      }
    }
    for (const stream of [...this.streams.values()]) {
      const tab = this.deps.tab(stream.tabId);
      if (!tab || remoteTabAllowed(tab, this.deps.agents()) !== 'ok') {
        for (const viewer of stream.viewers) {
          this.send(viewer, { t: 'closed' });
          viewer.ws.close(1000, 'The tab closed.');
        }
        this.end(stream);
        continue;
      }
      this.broadcastState(stream);
    }
  }

  /** A device was revoked: its tabs go back to their agents now, not after 60 s. Its sockets are closed by the listener. */
  deviceRevoked(deviceId: string): void {
    for (const [tabId, control] of [...this.controls]) {
      if (control.device.id === deviceId) this.handBack(tabId);
    }
  }

  /** Remote access turned off: every tab back to its agent, every stream ended. */
  closeAll(): void {
    for (const tabId of [...this.controls.keys()]) this.handBack(tabId);
    for (const stream of [...this.streams.values()]) {
      for (const viewer of stream.viewers) viewer.ws.close(1001, 'Remote access was turned off.');
      this.end(stream);
    }
  }

  /** Dropped input per tab, for a test or a log line (counts only). */
  droppedInput(tabId: string): number {
    let n = 0;
    for (const viewer of this.streams.get(tabId)?.viewers ?? []) n += viewer.dropped;
    return n;
  }

  // ---- viewers' messages ----

  private onMessage(stream: Stream, viewer: Viewer, message: NonNullable<ReturnType<typeof parseViewerMessage>>): void {
    switch (message.t) {
      case 'size':
        viewer.size = { w: message.w, h: message.h, dpr: message.dpr };
        this.resized(stream, viewer);
        return;
      case 'take-over':
        void this.takeOver(stream, viewer);
        return;
      case 'hand-back':
        if (this.controls.get(stream.tabId)?.device.id === viewer.device.id) this.handBack(stream.tabId);
        return;
      default:
        if (!INPUT_TYPES.has(message.t)) return;
        if (this.controls.get(stream.tabId)?.device.id !== viewer.device.id) {
          viewer.dropped++;
          return;
        }
        this.deps.port.input(stream.tabId, message).catch((err: unknown) => {
          // A refused address or a gone tab: say so to the one driving. Other failures stay quiet.
          if (message.t === 'nav') this.send(viewer, { t: 'notice', text: err instanceof Error ? err.message : 'That did not work.' });
        });
    }
  }

  private async takeOver(stream: Stream, viewer: Viewer): Promise<void> {
    const tabId = stream.tabId;
    const current = this.controls.get(tabId);
    if (current?.device.id === viewer.device.id) {
      this.sendState(stream, viewer);
      return;
    }
    const tab = this.deps.tab(tabId);
    if (!tab) return;
    if (current || (tab.paused && !this.releasing.has(tabId))) {
      this.send(viewer, { t: 'notice', text: current ? 'Another machine has this tab now. It goes back to its agent when they hand it back.' : 'Someone on that machine has this tab now. Wait for them to hand it back.' });
      return;
    }
    const control: Control = { device: viewer.device, confirmed: false };
    this.controls.set(tabId, control);
    this.broadcastState(stream);
    try {
      await this.deps.port.control(tabId, viewer.device.name);
      if (this.controls.get(tabId) !== control) return; // handed back meanwhile
      control.confirmed = true;
      if (viewer.size) this.deps.port.viewport(tabId, viewer.size.w, viewer.size.h);
      const s = this.streams.get(tabId);
      if (s) this.broadcastState(s);
    } catch (err) {
      if (this.controls.get(tabId) === control) this.controls.delete(tabId);
      this.send(viewer, { t: 'notice', text: err instanceof Error ? err.message : 'Could not take over that tab.' });
      const s = this.streams.get(tabId);
      if (s) this.broadcastState(s);
    }
  }

  /** The tab goes back to its agent, there and on every viewer. */
  private handBack(tabId: string): void {
    const control = this.controls.get(tabId);
    if (!control) return;
    this.releasing.add(tabId);
    this.dropControl(tabId, control);
    this.deps.port.control(tabId, null).catch(() => {}).finally(() => {
      this.releasing.delete(tabId);
      const stream = this.streams.get(tabId);
      if (stream) this.broadcastState(stream);
    });
  }

  private dropControl(tabId: string, control: Control): void {
    if (control.handBackTimer !== undefined) this.clock.clearTimeout(control.handBackTimer);
    if (this.controls.get(tabId) === control) this.controls.delete(tabId);
    const stream = this.streams.get(tabId);
    if (stream) this.broadcastState(stream);
  }

  private detach(stream: Stream, viewer: Viewer): void {
    if (!stream.viewers.delete(viewer)) return;
    const control = this.controls.get(stream.tabId);
    const stillThere = [...stream.viewers].some(v => v.device.id === viewer.device.id);
    if (control?.device.id === viewer.device.id && !stillThere && control.handBackTimer === undefined) {
      const tabId = stream.tabId;
      control.handBackTimer = this.clock.setTimeout(() => {
        control.handBackTimer = undefined;
        if (this.controls.get(tabId) === control) this.handBack(tabId);
      }, STREAM.handBackMs);
    }
    if (!stream.viewers.size) this.end(stream);
    else this.resized(stream, null);
  }

  // ---- the screencast ----

  private start(stream: Stream): void {
    if (this.streams.get(stream.tabId) !== stream) return;
    if (stream.startTimer !== undefined) this.clock.clearTimeout(stream.startTimer);
    stream.startTimer = undefined;
    stream.size = streamSize([...stream.viewers].flatMap(v => (v.size ? [v.size] : [])));
    stream.started = true;
    stream.lastFrameAt = this.clock.now();
    this.deps.port.start(stream.tabId, stream.size).catch(() => {
      // Main refused (the tab closed, or it is not an agent's): nothing to show.
      if (this.streams.get(stream.tabId) !== stream) return;
      for (const viewer of stream.viewers) {
        this.send(viewer, { t: 'closed' });
        viewer.ws.close(1000, 'The tab cannot be shown.');
      }
      this.end(stream);
    });
    this.armFallback(stream);
  }

  private resized(stream: Stream, viewer: Viewer | null): void {
    if (!stream.started) {
      if (viewer) this.start(stream);
      return;
    }
    const control = this.controls.get(stream.tabId);
    if (viewer && control?.confirmed && control.device.id === viewer.device.id && viewer.size) {
      this.deps.port.viewport(stream.tabId, viewer.size.w, viewer.size.h);
    }
    const size = streamSize([...stream.viewers].flatMap(v => (v.size ? [v.size] : [])));
    if (stream.size && size.maxWidth === stream.size.maxWidth && size.maxHeight === stream.size.maxHeight) return;
    if (stream.resizeTimer !== undefined) this.clock.clearTimeout(stream.resizeTimer);
    stream.resizeTimer = this.clock.setTimeout(() => {
      stream.resizeTimer = undefined;
      if (this.streams.get(stream.tabId) !== stream) return;
      stream.size = size;
      stream.pendingAck = false;
      this.deps.port.start(stream.tabId, size).catch(() => {});
    }, RESIZE_MS);
  }

  /** Ack once at least 66 ms have passed since the last and every viewer has room; check again until then. */
  private scheduleAck(stream: Stream): void {
    if (stream.ackTimer !== undefined) return;
    const check = () => {
      stream.ackTimer = undefined;
      if (this.streams.get(stream.tabId) !== stream || !stream.pendingAck) return;
      const now = this.clock.now();
      const wait = stream.lastAckAt + STREAM.minAckMs - now;
      const full = [...stream.viewers].some(v => v.ws.readyState === OPEN && v.ws.bufferedAmount >= STREAM.viewerBuffer);
      if (wait <= 0 && !full) {
        stream.pendingAck = false;
        stream.lastAckAt = now;
        this.deps.port.ack(stream.tabId);
        return;
      }
      stream.ackTimer = this.clock.setTimeout(check, full ? DRAIN_POLL_MS : Math.max(wait, 1));
    };
    check();
  }

  /** Every 2 s: when no frame came for 2 s, a screenshot, sent only when it changed. */
  private armFallback(stream: Stream): void {
    stream.fallbackTimer = this.clock.setTimeout(() => {
      if (this.streams.get(stream.tabId) !== stream) return;
      this.armFallback(stream);
      if (stream.shooting || this.clock.now() - stream.lastFrameAt < STREAM.fallbackMs) return;
      if ([...stream.viewers].every(v => v.ws.readyState === OPEN && v.ws.bufferedAmount >= STREAM.viewerBuffer)) return;
      stream.shooting = true;
      this.deps.port.shot(stream.tabId, stream.size ?? streamSize([])).then(bytes => {
        if (!bytes || this.streams.get(stream.tabId) !== stream) return;
        // A frame came while the screenshot was taken: the screencast is fine.
        if (this.clock.now() - stream.lastFrameAt < STREAM.fallbackMs) return;
        const hash = createHash('sha1').update(bytes).digest('hex');
        if (hash === stream.lastShot) return;
        const changed = stream.lastShot !== null;
        stream.lastShot = hash;
        stream.lastImage = bytes;
        if (changed && stream.mode !== 'screenshots') {
          stream.mode = 'screenshots';
          this.broadcastState(stream);
        }
        for (const viewer of stream.viewers) if (viewer.ws.bufferedAmount < STREAM.viewerBuffer) this.sendImage(viewer, bytes);
      }, () => {}).finally(() => { stream.shooting = false; });
    }, STREAM.fallbackMs);
  }

  private end(stream: Stream): void {
    if (this.streams.get(stream.tabId) !== stream) return;
    this.streams.delete(stream.tabId);
    for (const timer of [stream.startTimer, stream.resizeTimer, stream.ackTimer, stream.fallbackTimer]) if (timer !== undefined) this.clock.clearTimeout(timer);
    stream.lastImage = null;
    if (stream.started) this.deps.port.stop(stream.tabId).catch(() => {});
  }

  // ---- sending ----

  private controller(tabId: string, viewer: Viewer, tab: BrowserTabState): Controller {
    const control = this.controls.get(tabId);
    if (control) return control.device.id === viewer.device.id ? 'you' : 'device';
    return tab.paused && !this.releasing.has(tabId) ? 'host' : null;
  }

  private sendState(stream: Stream, viewer: Viewer): void {
    const tab = this.deps.tab(stream.tabId);
    if (!tab) return;
    this.send(viewer, { t: 'state', tab: remoteTabState(tab), controller: this.controller(stream.tabId, viewer, tab), stream: stream.mode });
  }

  private broadcastState(stream: Stream): void {
    for (const viewer of stream.viewers) this.sendState(stream, viewer);
  }

  private send(viewer: Viewer, message: HostMessage): void {
    if (viewer.ws.readyState === OPEN) viewer.ws.send(JSON.stringify(message), { binary: false });
  }

  private sendImage(viewer: Viewer, bytes: Buffer): void {
    if (viewer.ws.readyState === OPEN) viewer.ws.send(bytes, { binary: true });
  }
}

/** The stream ops main runs, over the browser bridge. */
export function bridgeStreamPort(bridge: Pick<BrowserBridge, 'stream'>): StreamPort {
  return {
    start: (tabId, size) => bridge.stream('start', tabId, size),
    stop: tabId => bridge.stream('stop', tabId),
    ack: tabId => { bridge.stream('ack', tabId).catch(() => {}); },
    shot: async (tabId, size) => {
      const result = await bridge.stream('shot', tabId, size) as { data?: unknown } | null;
      return result && typeof result.data === 'string' ? Buffer.from(result.data, 'base64') : null;
    },
    input: (tabId, input) => bridge.stream('input', tabId, { input }),
    control: (tabId, takenBy) => bridge.stream('control', tabId, { takenBy }),
    viewport: (tabId, w, h) => { bridge.stream('viewport', tabId, { w, h }).catch(() => {}); },
  };
}

/**
 * R13a (ACH-397): Electron main's side of the desktop channel to podcode-core, over the stdin and
 * stdout main spawned it with (`--desktop-channel`). It replaces the utility process's parentPort.
 * The protocol is docs/rust-migration/desktop-channel.md (ACH-331); the core's side is
 * podcode_core::desktop_channel.
 *
 * Every frame is one JSON object and a LF, at most 64 KiB: `{v:1, kind, id?, payload}`, `kind`
 * request, reply or event; requests and replies carry an id of at most 128 bytes (main's are
 * `main-N`), events none. A payload keeps its parentPort fields except `id`, which is the envelope's:
 * a handler here gets the payload with the id put back, as parentPort gave it, and its reply has the
 * id moved back out. Unknown versions or envelope fields, a payload with its own `id`, malformed JSON
 * or an oversized frame close the channel. Unknown, late or duplicate replies are ignored.
 *
 * No Electron here, so a plain Node test runs it against a real podcode-core
 * (tests/coreProtocol.test.ts). Never logged: frames, keys, sealed data, relay secrets.
 */
import type { Readable, Writable } from 'node:stream';

export const MAX_FRAME_BYTES = 64 * 1024;
const MAX_ID_BYTES = 128;
const MAX_PENDING = 128;

type Kind = 'request' | 'reply' | 'event';
export type Payload = { type: string } & Record<string, unknown>;

/** What main does with what the core asks or says. A request's reply is its payload, with the id. */
export interface CoreHandlers {
  /** A request (the user's key, a LAN relay, sealing): answer once with `reply`, or never (the core times out). */
  request(payload: Payload & { id: string }, reply: (answer: Payload & { id?: string }) => void): void;
  /** An event (the paired machines, a pairing relay done). */
  event?(payload: Payload): void;
}

export class ChannelClosed extends Error {
  constructor(why: string) { super(`The desktop channel closed: ${why}`); }
}

export class CoreChannel {
  private buffer = Buffer.alloc(0);
  private next = 0;
  private readonly pending = new Map<string, { type: string; resolve: (payload: Payload) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  private ended: ChannelClosed | null = null;
  private readonly done: Promise<ChannelClosed>;
  private finish!: (why: ChannelClosed) => void;

  private readonly from: Readable;
  private readonly to: Writable;
  private readonly handlers: CoreHandlers;

  constructor(from: Readable, to: Writable, handlers: CoreHandlers) {
    this.from = from;
    this.to = to;
    this.handlers = handlers;
    this.done = new Promise(resolve => { this.finish = resolve; });
    from.on('data', (chunk: Buffer) => this.read(chunk));
    from.on('end', () => this.close('the core ended its side'));
    from.on('error', () => this.close('the core\'s pipe failed'));
    to.on('error', () => this.close('the pipe to the core failed'));
  }

  /** Resolves when the channel ends, for any reason. */
  closed(): Promise<ChannelClosed> { return this.done; }

  /** Asks the core; its reply's payload, or a rejection on timeout or the channel's end. */
  request(payload: Payload, timeoutMs: number): Promise<Payload> {
    if (this.ended) return Promise.reject(this.ended);
    if (this.pending.size >= MAX_PENDING) return Promise.reject(new Error('The desktop channel is busy.'));
    const id = `main-${++this.next}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`The core did not answer ${payload.type} in time.`)); }, timeoutMs);
      timer.unref?.();
      // A key query is answered on the key's own channel (desktop-channel.md).
      const answers = payload.type === 'podcode:user-token?' ? 'podcode:user-token' : payload.type;
      this.pending.set(id, { type: answers, resolve, reject, timer });
      this.write('request', id, payload);
    });
  }

  /** Tells the core something that needs no answer (the renderer error). */
  notify(payload: Payload): void {
    if (!this.ended) this.write('event', undefined, payload);
  }

  close(why = 'closed by main'): void {
    if (this.ended) return;
    this.ended = new ChannelClosed(why);
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(this.ended); }
    this.pending.clear();
    this.from.removeAllListeners('data');
    this.finish(this.ended);
  }

  private write(kind: Kind, id: string | undefined, payload: Payload): void {
    const { id: _ignored, ...rest } = payload as Payload & { id?: unknown };
    const line = `${JSON.stringify({ v: 1, kind, ...(id === undefined ? {} : { id }), payload: rest })}\n`;
    if (Buffer.byteLength(line) - 1 > MAX_FRAME_BYTES) return this.close('a frame too large to send');
    try { this.to.write(line); } catch { this.close('the pipe to the core failed'); }
  }

  private read(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const at = this.buffer.indexOf(0x0a);
      if (at < 0) {
        if (this.buffer.length > MAX_FRAME_BYTES) this.close('a frame over 64 KiB');
        return;
      }
      if (at > MAX_FRAME_BYTES) return this.close('a frame over 64 KiB');
      const line = this.buffer.subarray(0, at).toString('utf8');
      this.buffer = this.buffer.subarray(at + 1);
      if (!this.frame(line)) return;
      if (this.ended) return;
    }
  }

  /** One frame; false when it closed the channel. */
  private frame(line: string): boolean {
    let envelope: unknown;
    try { envelope = JSON.parse(line); } catch { this.close('a frame that is not JSON'); return false; }
    const e = envelope as { v?: unknown; kind?: unknown; id?: unknown; payload?: unknown } | null;
    const keys = e && typeof e === 'object' && !Array.isArray(e) ? Object.keys(e) : null;
    const known = keys?.every(k => k === 'v' || k === 'kind' || k === 'id' || k === 'payload');
    const kind = e?.kind;
    const payload = e?.payload as Payload | undefined;
    const idOk = kind === 'event' ? e?.id === undefined : typeof e?.id === 'string' && e.id.length > 0 && Buffer.byteLength(e.id) <= MAX_ID_BYTES;
    if (!known || e?.v !== 1 || (kind !== 'request' && kind !== 'reply' && kind !== 'event') || !idOk
      || !payload || typeof payload !== 'object' || Array.isArray(payload) || typeof payload.type !== 'string' || 'id' in payload) {
      this.close('a frame outside the protocol');
      return false;
    }
    const id = e!.id as string | undefined;
    if (kind === 'reply') {
      const waiting = this.pending.get(id!);
      // Only a reply to one of main's requests, of the same channel; anything else is ignored.
      if (waiting && waiting.type === payload.type) {
        this.pending.delete(id!);
        clearTimeout(waiting.timer);
        waiting.resolve(payload);
      }
      return true;
    }
    if (kind === 'event') {
      this.handlers.event?.(payload);
      return true;
    }
    let answered = false;
    this.handlers.request({ ...payload, id: id! }, answer => {
      if (answered || this.ended) return;
      answered = true;
      this.write('reply', id, answer as Payload);
    });
    return true;
  }
}

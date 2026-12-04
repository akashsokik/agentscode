/**
 * The composers' outbox (ACH-228, ACH-D190). A message shows the moment Enter is pressed and goes
 * to the server in the background: in order per agent or channel, one at a time, with retries and
 * backoff. One that cannot go is kept, marked, with Retry. Each send carries an id picked here,
 * which the server uses as the entry's or post's own id (shared/sendId.ts): a retry is taken once,
 * and the message shown at once and the one the server writes are the same row.
 *
 * Pure: storage, delivery and locks are handed in, so it is tested directly (tests/outbox.test.ts).
 * web/sendQueue.ts binds it to the page. Every change is written through to storage at once, one
 * key per send, so a reload (or a crash) loses nothing and two windows never overwrite each other.
 */
import type { ChannelPost, Entry, ImageAttachment } from '../shared/types.ts';
import type { MentionHint } from '../shared/mentions.ts';

export type SendTarget =
  | { kind: 'agent'; agentId: string }
  | { kind: 'channel'; channelId: string; threadId?: string };

export interface SendPayload {
  text: string;
  /** Uploaded already (the composer waits for its images), so only their ids travel. */
  images?: ImageAttachment[];
  mentionHints?: MentionHint[];
  /** A channel post's recipients: the agents it starts, as they were when Enter was pressed. */
  recipients?: string[];
}

/** queued: waiting its turn, or a retry's backoff; sending: on the wire; sent: the server took it; failed: kept, for Retry. */
export type SendState = 'queued' | 'sending' | 'sent' | 'failed';

export interface PendingSend {
  /** A UUID picked here; the server's id for the entry or post too. */
  id: string;
  target: SendTarget;
  payload: SendPayload;
  /** When Enter was pressed. */
  at: number;
  /** Place in line among the sends to the same target. */
  order: number;
  state: SendState;
  /** Tries so far, this round (Retry starts a new round). */
  attempts: number;
  /** After a try that may work later: not before then. */
  retryAt?: number;
  /** Why the last try failed, short and plain. */
  error?: string;
  /** Failed only because the server could not be reached: it goes again by itself once the connection is back. */
  unreachable?: boolean;
  /** When the server took it. It shows until its entry or post arrives, or SENT_GRACE_MS after. */
  sentAt?: number;
}

/** What the outbox needs of localStorage; tests hand in a Map-backed one. */
export interface OutboxStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface OutboxDeps {
  /** Sends one; `taken` when the server said back its id, so the entry or post will carry it. */
  deliver(send: PendingSend, signal: AbortSignal): Promise<{ taken: boolean }>;
  storage: OutboxStorage | null;
  /** Keys this outbox's sends live under in storage. */
  prefix: string;
  newId(): string;
  now?(): number;
  /** One sender at a time per target across windows (the Web Locks API); absent, this window's own order is enough. */
  lock?(name: string, run: () => Promise<void>): Promise<void>;
  /** A server too old to take the id: its entry or post has another id, so the page reloads that list. */
  untaken?(send: PendingSend): void;
}

/** Tries before a send that may still go is marked failed: about half a minute of backoff in all. */
export const MAX_ATTEMPTS = 6;
/** A try the server has not answered by then is given up and tried again; the id keeps it from going twice. */
export const SEND_TIMEOUT_MS = 20_000;
/** How long a sent message stays shown while its entry or post has not arrived (a dropped connection). */
export const SENT_GRACE_MS = 15_000;

/** Wait before try `attempts + 1`: 1 s, 2 s, 4 s, 8 s, then 16 s. */
export function backoff(attempts: number): number {
  return Math.min(16_000, 1000 * 2 ** Math.max(0, attempts - 1));
}

/** The line a send waits in: one per agent, one per channel (its threads included). */
export function queueKey(target: SendTarget): string {
  return target.kind === 'agent' ? `agent:${target.agentId}` : `channel:${target.channelId}`;
}

const STATES: ReadonlySet<string> = new Set(['queued', 'sending', 'sent', 'failed']);

/** Whether a try that failed this way may work later, and what to say about it. */
export function failure(error: unknown): { transient: boolean; reason: string } {
  const status = (error as { status?: unknown } | null)?.status;
  const message = String((error as { message?: unknown } | null)?.message ?? '').trim().replace(/\.$/, '');
  // No status: the request never got an answer (offline, refused, or given up after SEND_TIMEOUT_MS).
  if (typeof status !== 'number') return { transient: true, reason: "server didn't answer" };
  // Busy, restarting, an engine switching, a paired Mac out of reach: worth another try.
  if (status >= 500 || status === 408 || status === 409 || status === 429) return { transient: true, reason: message || "server didn't answer" };
  return { transient: false, reason: message || `refused (${status})` };
}

function parse(raw: string | null): PendingSend | null {
  try {
    const send = JSON.parse(raw ?? '') as PendingSend;
    const target = send?.target as SendTarget | undefined;
    const aimed = target?.kind === 'agent' ? typeof target.agentId === 'string' : target?.kind === 'channel' && typeof target.channelId === 'string';
    if (typeof send.id !== 'string' || !aimed || typeof send.payload?.text !== 'string') return null;
    if (typeof send.order !== 'number' || typeof send.at !== 'number' || !STATES.has(send.state)) return null;
    return { ...send, attempts: typeof send.attempts === 'number' ? send.attempts : 0 };
  } catch {
    return null;
  }
}

const NONE: readonly PendingSend[] = Object.freeze([]);

/** A timer that does not keep Node running on its own (tests); the browser's have no unref. */
function later(run: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(run, ms);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

export class Outbox {
  private sends = new Map<string, PendingSend>();
  /** Each send as last written or read, so a re-read keeps the same object for one nothing changed. */
  private raw = new Map<string, string>();
  /** Sends storage would not keep (full, or private mode): kept here, never dropped by a reload of storage. */
  private unsaved = new Set<string>();
  /** Each queue's sends in line, cached so a reader gets the same array until that queue changes. */
  private lists = new Map<string, readonly PendingSend[]>();
  private listeners = new Set<() => void>();
  private running = new Set<string>();
  private again = new Set<string>();
  private drains = new Set<Promise<void>>();
  private pruneTimer: ReturnType<typeof setTimeout> | null = null;

  private deps: OutboxDeps;

  constructor(deps: OutboxDeps) {
    this.deps = deps;
    this.load();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  // ---- reading ----

  /** The sends to one target, in line; the same array until that line changes (for useSyncExternalStore). */
  list(key: string): readonly PendingSend[] {
    const cached = this.lists.get(key);
    if (cached) return cached;
    const list = [...this.sends.values()].filter(s => queueKey(s.target) === key).sort((a, b) => a.order - b.order || a.at - b.at);
    const value = list.length ? list : NONE;
    this.lists.set(key, value);
    return value;
  }

  get(id: string): PendingSend | undefined {
    return this.sends.get(id);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  // ---- what the composers and the page do ----

  /** Puts a message in line and starts sending; it is in list() before this returns. */
  enqueue(target: SendTarget, payload: SendPayload): PendingSend {
    this.load();
    const key = queueKey(target);
    const now = this.now();
    const last = this.list(key).at(-1)?.order ?? 0;
    const send: PendingSend = { id: this.deps.newId(), target, payload, at: now, order: Math.max(now, last + 1), state: 'queued', attempts: 0 };
    this.write(send);
    this.changed([key]);
    void this.drain(key);
    return send;
  }

  /** A failed send goes back in line, with a fresh round of tries. */
  retry(id: string): void {
    const send = this.sends.get(id);
    if (!send || send.state !== 'failed') return;
    this.patch(id, { state: 'queued', attempts: 0, retryAt: undefined, error: undefined, unreachable: undefined });
    void this.drain(queueKey(send.target));
  }

  /** The connection to the server is back: what failed only for want of it goes again, in its place in line. */
  reconnected(): void {
    this.load();
    for (const send of [...this.sends.values()]) if (send.state === 'failed' && send.unreachable) this.retry(send.id);
  }

  /** The user put a failed send away. */
  remove(id: string): void {
    this.drop([id]);
  }

  /** Their entries or posts arrived: the real rows show now. */
  settle(ids: Iterable<string>): void {
    this.drop([...ids].filter(id => this.sends.has(id)));
  }

  /** The agent or channel is gone, and its line with it. */
  dropTarget(key: string): void {
    this.drop(this.list(key).map(s => s.id));
  }

  /** Every line with something to send: after a reload, or another window's change, sending goes on. */
  resume(): void {
    for (const send of this.sends.values()) {
      if (send.state === 'queued' || send.state === 'sending') void this.drain(queueKey(send.target));
    }
    this.schedulePrune();
  }

  /** Re-reads storage, where other windows write; what this window could not save stays. */
  load(): void {
    const storage = this.deps.storage;
    if (!storage) return;
    const found = new Map<string, PendingSend>();
    const broken: string[] = [];
    try {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(this.deps.prefix)) continue;
        const text = storage.getItem(key);
        const id = key.slice(this.deps.prefix.length);
        const known = this.sends.get(id);
        if (known && text !== null && this.raw.get(id) === text) {
          found.set(id, known);
          continue;
        }
        const send = parse(text);
        if (send && send.id === id) {
          found.set(id, send);
          this.raw.set(id, text!);
        } else broken.push(key);
      }
    } catch {
      return; // storage cannot be read now: keep what is in memory
    }
    for (const key of broken) this.unstore(key);
    for (const id of this.unsaved) {
      const send = this.sends.get(id);
      if (send && !found.has(id)) found.set(id, send);
    }
    const before = this.sends;
    this.sends = found;
    for (const id of [...this.raw.keys()]) if (!found.has(id)) this.raw.delete(id);
    const touched = new Set<string>();
    for (const [id, send] of before) if (found.get(id) !== send) touched.add(queueKey(send.target));
    for (const [id, send] of found) if (before.get(id) !== send) touched.add(queueKey(send.target));
    if (touched.size) this.changed(touched);
  }

  /** Resolves once no line is sending or waiting to retry (for tests). */
  async idle(): Promise<void> {
    while (this.drains.size) await Promise.all([...this.drains]);
  }

  // ---- sending ----

  private drain(key: string): Promise<void> {
    if (this.running.has(key)) {
      this.again.add(key);
      return Promise.resolve();
    }
    this.running.add(key);
    const run = (async () => {
      try {
        for (;;) {
          this.again.delete(key);
          const wait = await this.step(key);
          if (wait === null) {
            if (this.again.has(key)) continue;
            return;
          }
          if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
        }
      } finally {
        this.running.delete(key);
      }
    })();
    this.drains.add(run);
    void run.finally(() => this.drains.delete(run)).catch(() => {});
    return run;
  }

  /** Tries the line's next send. Returns how long to wait before the next step, or null when nothing is left to send. */
  private async step(key: string): Promise<number | null> {
    let wait: number | null = null;
    const turn = async () => {
      this.load();
      const head = this.list(key).find(s => s.state === 'queued' || s.state === 'sending');
      if (!head) return;
      const now = this.now();
      if (head.retryAt !== undefined && head.retryAt > now) {
        wait = head.retryAt - now;
        return;
      }
      wait = 0;
      const attempts = head.attempts + 1;
      this.patch(head.id, { state: 'sending', attempts, retryAt: undefined });
      const controller = new AbortController();
      const timer = later(() => controller.abort(), SEND_TIMEOUT_MS);
      try {
        const { taken } = await this.deps.deliver(this.sends.get(head.id) ?? head, controller.signal);
        if (taken) {
          this.patch(head.id, { state: 'sent', sentAt: this.now(), error: undefined });
          this.schedulePrune();
        } else {
          this.drop([head.id]);
          this.deps.untaken?.(head);
        }
      } catch (error) {
        const { transient, reason } = failure(error);
        if (transient && attempts < MAX_ATTEMPTS) this.patch(head.id, { state: 'queued', retryAt: this.now() + backoff(attempts), error: reason });
        else this.patch(head.id, { state: 'failed', error: reason, ...(transient ? { unreachable: true } : {}) });
      } finally {
        clearTimeout(timer);
      }
    };
    if (this.deps.lock) await this.deps.lock(`podcode-outbox:${this.deps.prefix}${key}`, turn);
    else await turn();
    return wait;
  }

  // ---- keeping ----

  /** Changes a send that is still here; one settled or removed meanwhile stays gone. */
  private patch(id: string, change: Partial<PendingSend>): void {
    const send = this.sends.get(id);
    if (!send) return;
    const next: Partial<PendingSend> = { ...send, ...change };
    // A field cleared is left out, so storage holds no `undefined`s.
    for (const key of Object.keys(change) as (keyof PendingSend)[]) if (change[key] === undefined) delete next[key];
    this.write(next as PendingSend);
    this.changed([queueKey(send.target)]);
  }

  private write(send: PendingSend): void {
    this.sends.set(send.id, send);
    try {
      if (!this.deps.storage) throw new Error('no storage');
      const text = JSON.stringify(send);
      this.deps.storage.setItem(this.deps.prefix + send.id, text);
      this.raw.set(send.id, text);
      this.unsaved.delete(send.id);
    } catch {
      this.unsaved.add(send.id);
    }
  }

  private drop(ids: string[]): void {
    const touched = new Set<string>();
    for (const id of ids) {
      const send = this.sends.get(id);
      if (!send) continue;
      this.sends.delete(id);
      this.raw.delete(id);
      this.unsaved.delete(id);
      this.unstore(this.deps.prefix + id);
      touched.add(queueKey(send.target));
    }
    if (touched.size) this.changed(touched);
  }

  private unstore(key: string): void {
    try { this.deps.storage?.removeItem(key); } catch { /* private mode */ }
  }

  private changed(keys: Iterable<string>): void {
    for (const key of keys) this.lists.delete(key);
    for (const listener of this.listeners) listener();
  }

  /** Sent sends whose rows never arrived go after SENT_GRACE_MS; the list reloaded by then shows the real ones. */
  private schedulePrune(): void {
    const now = this.now();
    const stale = [...this.sends.values()].filter(s => s.state === 'sent' && now - (s.sentAt ?? 0) >= SENT_GRACE_MS).map(s => s.id);
    this.drop(stale);
    const next = Math.min(...[...this.sends.values()].filter(s => s.state === 'sent').map(s => (s.sentAt ?? 0) + SENT_GRACE_MS - now));
    if (this.pruneTimer) clearTimeout(this.pruneTimer);
    this.pruneTimer = Number.isFinite(next) ? later(() => { this.pruneTimer = null; this.schedulePrune(); }, Math.max(0, next)) : null;
  }
}

// ---- what the transcript and the channel show --------------------------------

/** What the caption under a pending message says (ACH-D190): the first in line is sending, the rest are queued. */
export type SendCaption = 'sending' | 'queued' | 'failed';

export interface ShownSend<T> {
  /** The row as it will look once the server has it, with the same id. */
  row: T;
  send: PendingSend;
  caption: SendCaption;
}

function captions<T>(sends: readonly PendingSend[], present: ReadonlySet<string>, busy: boolean, row: (send: PendingSend) => T): ShownSend<T>[] {
  let first = !busy;
  return sends.filter(send => !present.has(send.id)).map(send => {
    const caption: SendCaption = send.state === 'failed' ? 'failed' : first ? 'sending' : 'queued';
    if (send.state !== 'failed') first = false;
    return { row: row(send), send, caption };
  });
}

/**
 * The agent's sends not in its transcript yet, as the user entries they become. One whose entry
 * has arrived is left out, so a message never shows twice. While the agent is busy, all are queued.
 */
export function pendingEntries(sends: readonly PendingSend[], entries: readonly Entry[] | undefined, agentId: string, busy: boolean): ShownSend<Entry>[] {
  const present = new Set((entries ?? []).map(e => e.id));
  return captions(sends, present, busy, send => ({
    id: send.id, agentId, ts: send.at, kind: 'user', text: send.payload.text,
    ...(send.payload.images?.length ? { images: send.payload.images } : {}),
  }));
}

/** The channel's sends not posted yet, top-level ones or one thread's (`threadId`), as the posts they become. */
export function pendingPosts(sends: readonly PendingSend[], posts: readonly ChannelPost[] | undefined, channelId: string, threadId?: string): ShownSend<ChannelPost>[] {
  const present = new Set((posts ?? []).map(p => p.id));
  const here = sends.filter(s => s.target.kind === 'channel' && s.target.threadId === threadId);
  return captions(here, present, false, send => ({
    id: send.id, channelId, ts: send.at, from: 'user', fromName: 'You', kind: 'post', text: send.payload.text, to: [],
    ...(threadId ? { threadId } : {}),
    ...(send.payload.images?.length ? { images: send.payload.images } : {}),
  }));
}

/** The caption's words; a failed one is followed by Retry and Remove. */
export function captionText(shown: Pick<ShownSend<unknown>, 'caption' | 'send'>): string {
  if (shown.caption === 'failed') return `Not sent: ${shown.send.error ?? "server didn't answer"}`;
  return shown.caption === 'sending' ? 'Sending' : 'Queued';
}

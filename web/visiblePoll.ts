// ACH-188: one settled-request timer per visible data source. No React or payload cache here.
export interface PollEnvironment {
  visible(): boolean;
  focused(): boolean;
  onVisibility(listener: () => void): () => void;
  onFocus(listener: () => void): () => void;
  now(): number;
  timeout(callback: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}
const browserEnvironment: PollEnvironment = {
  visible: () => document.visibilityState !== 'hidden',
  focused: () => document.hasFocus(),
  onVisibility: listener => { document.addEventListener('visibilitychange', listener); return () => document.removeEventListener('visibilitychange', listener); },
  onFocus: listener => { window.addEventListener('focus', listener); window.addEventListener('blur', listener); return () => { window.removeEventListener('focus', listener); window.removeEventListener('blur', listener); }; },
  now: () => Date.now(),
  timeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>),
};
export interface VisiblePollOptions {
  /** Return semantic content, or undefined on failure; signatures affect cadence only. */
  read(fresh: boolean): Promise<string | undefined>;
  interval: number | (() => number);
  /** Default 4x; callers can preserve stricter product freshness limits. */
  maxInterval?: number | (() => number);
  requiresFocus?: boolean;
  initial?: boolean;
  /**
   * An invalidate while a read is in flight that started at most this many ms ago is served by that
   * read (ACH-199): no trailing read. 0 (the default) always queues one, since the change may have
   * landed after the read began.
   */
  coalesceMs?: number;
  environment?: PollEnvironment;
}
export interface VisiblePoll {
  /** Explicit user action: allowed while hidden, with one coalesced forced follow-up. */
  refresh(fresh?: boolean): Promise<void>;
  /** Automatic invalidation: defer while hidden, reset backoff and read once when eligible. */
  invalidate(): void;
  stop(): void;
}

export function createVisiblePoll(options: VisiblePollOptions): VisiblePoll {
  const env = options.environment ?? browserEnvironment;
  const value = (v: number | (() => number)) => typeof v === 'function' ? v() : v;
  const base = () => Math.max(1, value(options.interval));
  const max = () => Math.max(base(), options.maxInterval === undefined ? base() * 4 : value(options.maxInterval));
  let stopped = false, timer: unknown | null = null, signature: string | undefined;
  let multiplier = 1, due = env.now() + base(), needsRead = options.initial !== false;
  let visible = env.visible(), generation = 0;
  let running: Promise<void> | null = null, runningFresh = false, runGeneration = -1, runStartedAt = 0;
  let pending = false, pendingFresh = false, pendingManual = false;
  const eligible = () => env.visible() && (!options.requiresFocus || env.focused());
  const clear = () => { if (timer !== null) env.clearTimeout(timer); timer = null; };
  const schedule = () => {
    clear();
    if (stopped || running || !eligible()) return;
    timer = env.timeout(() => { timer = null; void request(false, false, false); }, Math.max(0, due - env.now()));
  };
  const request = (fresh: boolean, manual: boolean, trailing: boolean): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (!manual && !eligible()) { needsRead = true; clear(); return running ?? Promise.resolve(); }
    if (running) {
      if ((fresh && !runningFresh) || trailing || runGeneration !== generation) {
        pending = true; pendingFresh ||= fresh; pendingManual ||= manual;
      }
      return running;
    }
    clear(); needsRead = false; runningFresh = fresh; runGeneration = generation; runStartedAt = env.now();
    running = (async () => {
      // Await once before calling read, so synchronous/throwing test readers also share the gate.
      await Promise.resolve();
      try {
        const next = await options.read(fresh);
        if (next === undefined) multiplier = 1;
        else { multiplier = signature !== undefined && next === signature ? Math.min(4, multiplier * 2) : 1; signature = next; }
      } catch { multiplier = 1; /* load owners publish errors; polling never leaks rejections */ }
      due = env.now() + Math.min(max(), base() * multiplier);
      running = null;
      if (stopped) return;
      if (pending) {
        const forced = pendingFresh, explicit = pendingManual;
        pending = pendingFresh = pendingManual = false;
        if (explicit || eligible()) await request(forced, explicit, false);
        else needsRead = true;
      }
      if (needsRead && eligible()) await request(false, false, false);
      else schedule();
    })();
    return running;
  };
  const invalidate = () => {
    if (stopped) return;
    multiplier = 1;
    // A read that just began already sees the change (ACH-199): several invalidates at once, or one just
    // after the mount read, make one read, not one plus a trailing one.
    if (options.coalesceMs && running && runGeneration === generation && env.now() - runStartedAt <= options.coalesceMs) return;
    needsRead = true;
    void request(false, false, true);
  };
  const offVisibility = env.onVisibility(() => {
    const next = env.visible();
    if (next === visible) return;
    visible = next; clear();
    if (!next) { needsRead = true; return; }
    generation++; multiplier = 1;
    // An old in-flight response is not a revalidation of this visible generation.
    void request(false, false, false);
  });
  const offFocus = options.requiresFocus ? env.onFocus(() => {
    if (!eligible()) { clear(); return; }
    if (needsRead || due <= env.now()) void request(false, false, false);
    else schedule();
  }) : () => {};
  if (needsRead) void request(false, false, false); else schedule();
  return {
    refresh(fresh = false) { multiplier = 1; return request(fresh, true, false); },
    invalidate,
    stop() { stopped = true; clear(); offVisibility(); offFocus(); pending = false; },
  };
}

/** A mount-time read which is not a poller. Its visibility listener is removed on load or cleanup. */
export function whenVisible(read: () => void): () => void {
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') { read(); return () => {}; }
  const visible = () => { if (document.visibilityState === 'hidden') return; document.removeEventListener('visibilitychange', visible); read(); };
  document.addEventListener('visibilitychange', visible);
  return () => document.removeEventListener('visibilitychange', visible);
}

/** Strip only volatile read metadata at a known DTO boundary, never nested commit/event times. */
export function pollSignature(value: unknown, omittedRootKeys: readonly string[] = []): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return JSON.stringify(value);
  return JSON.stringify(Object.fromEntries(Object.entries(value).filter(([key]) => !omittedRootKeys.includes(key))));
}

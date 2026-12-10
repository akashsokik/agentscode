import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { NextFunction, Request, Response } from 'express';

// The server's stall logger (ACH-230). On 2026-12-04 the event loop was pegged for most of an hour:
// /api/health timed out at 10 s and MCP calls hung, and nothing named the handler, because the
// installed app drops the server's stdout and stderr (ACH-N170). This keeps, under <dataDir>/logs:
//   stalls.log    a line per event-loop stall over 1 s, and per 10 s window the loop was busy for
//                 at least 90% of, naming the HTTP routes and MCP tools in flight and how long each ran;
//   profiles/     an in-process CPU profile (node:inspector, no debug port, sampling every 1 ms) after
//                 the first stall over 3 s, or busy window, in an hour, a few files at most;
//   server.log    the server's own stdout and stderr, rotated by size.
// stalls.log also gets an hourly line (ACH-257): how many stalls of 200 ms and longer, by length, and
// the server's memory (RSS, its peak, the V8 heap, and the private footprint where Electron gives it).
// When calm it costs a 100 ms timer and a map entry per request.

/** One unit of work the log can name: an HTTP request or an MCP tool call. */
interface Op { label: string; started: number; ended?: number }

/** What is running now, and what ended recently, so a stall names its handler even after it returned. */
export class InFlight {
  private seq = 0;
  private open = new Map<number, Op>();
  private ended: Op[] = [];
  /** Per label, for the current busy window: how many ended and their total time. */
  private window = new Map<string, { count: number; ms: number }>();
  private readonly now: () => number;

  constructor(now: () => number = () => performance.now()) { this.now = now; }

  /** Starts an op; the returned function ends it (calling it again does nothing). */
  begin(label: string): () => void {
    const id = ++this.seq;
    // One line per entry in the log: a tool name from a request body may hold a newline.
    const op: Op = { label: label.replace(/\s+/g, ' ').slice(0, 200), started: this.now() };
    this.open.set(id, op);
    return () => {
      if (!this.open.delete(id)) return;
      op.ended = this.now();
      this.ended.push(op);
      if (this.ended.length > 400) this.ended = this.ended.slice(-200);
      const sum = this.window.get(op.label) ?? { count: 0, ms: 0 };
      sum.count++;
      sum.ms += op.ended - op.started;
      this.window.set(op.label, sum);
    };
  }

  /** Runs an async job as an op. */
  async track<T>(label: string, job: () => Promise<T>): Promise<T> {
    const end = this.begin(label);
    try { return await job(); } finally { end(); }
  }

  /** Ops running at `at`, longest first, with how long each has run. */
  running(at = this.now()): { label: string; ms: number }[] {
    return [...this.open.values()].map(op => ({ label: op.label, ms: at - op.started })).sort((a, b) => b.ms - a.ms);
  }

  /** Ops that ended at or after `since`, longest first. */
  endedSince(since: number): { label: string; ms: number }[] {
    return this.ended.filter(op => op.ended! >= since).map(op => ({ label: op.label, ms: op.ended! - op.started })).sort((a, b) => b.ms - a.ms);
  }

  /** The labels that ended since the last call, by total time, and starts a new window. */
  takeWindow(): { label: string; count: number; ms: number }[] {
    const list = [...this.window].map(([label, sum]) => ({ label, ...sum })).sort((a, b) => b.ms - a.ms);
    this.window.clear();
    return list;
  }
}

/** The server's registry: app.ts's request middleware and the comms route write to it. */
export const inFlight = new InFlight();

/**
 * Express middleware: each request is an op, by method and path (never the query, which may hold a
 * sign-in code), or by what `label` names it (an MCP call by its tool and agent).
 */
export function trackRequests(registry: InFlight = inFlight, label: (req: Request) => string | null = () => null) {
  return (req: Request, res: Response, next: NextFunction): void => {
    let name: string | null = null;
    try { name = label(req); } catch { /* the path will do */ }
    const end = registry.begin(name ?? `${req.method} ${req.path}`);
    res.once('close', end);
    next();
  };
}

/** A log file that starts over (the old one kept as <name>.1) once it would pass `maxBytes`. */
export class RotatingFile {
  private size: number | null = null;
  readonly file: string;
  private readonly maxBytes: number;

  constructor(file: string, maxBytes: number) {
    this.file = file;
    this.maxBytes = maxBytes;
  }

  append(text: string): void {
    if (this.size === null) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      try { this.size = fs.statSync(this.file).size; } catch { this.size = 0; }
    }
    const bytes = Buffer.byteLength(text);
    if (this.size > 0 && this.size + bytes > this.maxBytes) {
      const ext = path.extname(this.file);
      fs.renameSync(this.file, `${this.file.slice(0, this.file.length - ext.length)}.1${ext}`);
      this.size = 0;
    }
    fs.appendFileSync(this.file, text);
    this.size += bytes;
  }
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const hours = (ms: number) => (ms % 3_600_000 === 0 ? `${ms / 3_600_000} h` : seconds(ms));
const mb = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;
/** STALL_BUCKETS_MS's buckets as the hourly line names them. */
const BUCKET_LABELS = ['200-500 ms', '0.5-1 s', '1-3 s', '3-10 s', 'over 10 s'] as const;
const list = (ops: { label: string; ms: number }[], max = 8) =>
  ops.length ? ops.slice(0, max).map(op => `${op.label} (${seconds(op.ms)})`).join(', ') + (ops.length > max ? `, and ${ops.length - max} more` : '') : 'none';

export type Profiler = (ms: number) => Promise<object>;

/** The server's memory at one moment, in bytes; `footprint` only where the runtime gives it (Electron). */
export interface MemoryReading { rss: number; peakRss: number; heapUsed: number; heapTotal: number; external: number; footprint?: number }

/** Stall lengths counted for the hourly line, from 200 ms (ACH-257): each bucket is [from, next from). */
export const STALL_BUCKETS_MS = [200, 500, 1000, 3000, 10_000] as const;

export interface StallWatchdogOptions {
  /** <dataDir>/logs */
  dir: string;
  registry?: InFlight;
  /** A stall: the loop blocked this long (default 1 s). */
  thresholdMs?: number;
  /** A stall this long may start a CPU profile (default 3 s). */
  profileOverMs?: number;
  /** At most one profile per this long (default 1 h). */
  profileEveryMs?: number;
  /** How long a profile records (default 20 s): the stall has ended, so it records what follows, as bursts repeat. */
  profileMs?: number;
  /** Profiles kept (default 3); older ones are deleted. */
  maxProfiles?: number;
  /** The drift timer's period (default 100 ms). */
  intervalMs?: number;
  /** The busy check's window (default 10 s) and the share of it the loop must be busy (default 0.9). */
  busyWindowMs?: number;
  busyAbove?: number;
  /** stalls.log's size before it rotates (default 1 MB). */
  maxBytes?: number;
  now?: () => number;
  wallClock?: () => Date;
  /**
   * The main thread's CPU time so far, in ms (default: process.threadCpuUsage). It tells a loop busy in
   * JS from one held by a synchronous wait or a timer macOS throttled. (eventLoopUtilization reads 0 in
   * Electron's utility process, where Chromium's message loop drives libuv: measured on Electron 45.)
   */
  cpuMs?: () => number;
  profiler?: Profiler;
  /** The hourly line's period (default 1 h). */
  statsEveryMs?: number;
  /** Reads the server's memory for the hourly line (default: process.memoryUsage, resourceUsage, Electron's private memory). */
  memory?: () => Promise<MemoryReading>;
}

/**
 * Watches the event loop with a drift timer: a tick that comes late by more than the threshold means
 * the loop was held that long. The line names what was running and what ended meanwhile, and whether
 * the main thread was on the CPU. Every busy window it also checks the main thread's CPU share, for a
 * loop saturated by many shorter blocks.
 */
export class StallWatchdog {
  private readonly o: Required<Omit<StallWatchdogOptions, 'registry' | 'now' | 'wallClock' | 'cpuMs' | 'profiler' | 'memory'>>;
  private readonly registry: InFlight;
  private readonly now: () => number;
  private readonly wallClock: () => Date;
  private readonly cpuMs: () => number;
  private readonly profiler: Profiler;
  private readonly memory: () => Promise<MemoryReading>;
  private readonly log: RotatingFile;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTick = 0;
  private lastCpu = 0;
  private windowStart = 0;
  private windowCpu = 0;
  private lastProfileAt = -Infinity;
  private profiling: Promise<void> | null = null;
  /** Stalls of 200 ms and longer since the last hourly line, per STALL_BUCKETS_MS bucket, and the longest. */
  private counts = STALL_BUCKETS_MS.map(() => 0);
  private longest = 0;
  private statsStart = 0;
  private reading: Promise<void> | null = null;

  constructor(options: StallWatchdogOptions) {
    this.o = {
      dir: options.dir, thresholdMs: options.thresholdMs ?? 1000, profileOverMs: options.profileOverMs ?? 3000,
      profileEveryMs: options.profileEveryMs ?? 60 * 60_000, profileMs: options.profileMs ?? 20_000, maxProfiles: options.maxProfiles ?? 3,
      intervalMs: options.intervalMs ?? 100, busyWindowMs: options.busyWindowMs ?? 10_000, busyAbove: options.busyAbove ?? 0.9,
      maxBytes: options.maxBytes ?? 1024 * 1024, statsEveryMs: options.statsEveryMs ?? 60 * 60_000,
    };
    this.registry = options.registry ?? inFlight;
    this.now = options.now ?? (() => performance.now());
    this.wallClock = options.wallClock ?? (() => new Date());
    this.cpuMs = options.cpuMs ?? mainThreadCpuMs;
    this.profiler = options.profiler ?? inspectorProfile;
    this.memory = options.memory ?? readMemory;
    this.log = new RotatingFile(path.join(this.o.dir, 'stalls.log'), this.o.maxBytes);
  }

  start(): this {
    if (this.timer) return this;
    this.lastTick = this.windowStart = this.statsStart = this.now();
    this.lastCpu = this.windowCpu = this.cpuMs();
    this.write(`watchdog started (pid ${process.pid}): stalls over ${seconds(this.o.thresholdMs)}, busy over ${Math.round(this.o.busyAbove * 100)}% of ${seconds(this.o.busyWindowMs)}; every ${hours(this.o.statsEveryMs)} the stalls from ${STALL_BUCKETS_MS[0]} ms and the memory`);
    this.writeMemory('memory at start');
    this.timer = setInterval(() => this.tick(), this.o.intervalMs);
    this.timer.unref?.();
    return this;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The profile running now, if any (tests wait for it). */
  get profileDone(): Promise<void> { return this.profiling ?? Promise.resolve(); }

  /** The memory line being written now, if any (tests wait for it). */
  get memoryDone(): Promise<void> { return this.reading ?? Promise.resolve(); }

  /** One timer tick; public for tests. */
  tick(): void {
    const now = this.now();
    const cpu = this.cpuMs();
    const late = now - this.lastTick - this.o.intervalMs;
    const used = cpu - this.lastCpu;
    const since = this.lastTick;
    this.lastTick = now;
    this.lastCpu = cpu;
    if (late >= Math.min(STALL_BUCKETS_MS[0], this.o.thresholdMs)) {
      const running = this.registry.running(now);
      const ended = this.registry.endedSince(since);
      // On the CPU for most of it: JS held the loop. Off it: a synchronous wait (spawnSync, a slow
      // disk) held it, or macOS throttled the timer while the loop slept; worth a line only when a
      // request or tool call was there to wait. The hourly counts use the same rule, so sleep and
      // App Nap do not fill them.
      const onCpu = used >= late / 2;
      if (onCpu || running.length || ended.length) {
        if (late >= STALL_BUCKETS_MS[0]) this.count(late);
        if (late >= this.o.thresholdMs) {
          const why = onCpu ? `the event loop was busy (${seconds(used)} on the CPU)` : `the event loop was held but not on the CPU (${seconds(used)}): a synchronous wait, or a throttled timer`;
          this.write(`stall ${seconds(late)}: ${why}. In flight: ${list(running)}. Ended during it: ${list(ended)}.`);
        }
      }
      if (onCpu && late >= this.o.thresholdMs && late >= this.o.profileOverMs) this.maybeProfile(`a ${seconds(late)} stall`);
    }
    if (now - this.windowStart >= this.o.busyWindowMs) {
      const share = Math.min(1, (cpu - this.windowCpu) / (now - this.windowStart));
      const ended = this.registry.takeWindow();
      if (share >= this.o.busyAbove) {
        const most = ended.slice(0, 8).map(e => `${e.label} x${e.count} (${seconds(e.ms)})`).join(', ') || 'none';
        this.write(`busy ${Math.round(share * 100)}% of the last ${seconds(now - this.windowStart)}. In flight: ${list(this.registry.running(now))}. Ended in it, by total time: ${most}.`);
        // A loop saturated by many shorter blocks is the same trouble as one long one.
        this.maybeProfile(`a busy window (${Math.round(share * 100)}%)`);
      }
      this.windowStart = now;
      this.windowCpu = cpu;
    }
    if (now - this.statsStart >= this.o.statsEveryMs) {
      const counted = this.counts.map((n, i) => `${BUCKET_LABELS[i]} x${n}`).join(', ');
      this.write(`hourly: stalls ${counted}; longest ${this.longest ? seconds(this.longest) : 'none'}`);
      this.writeMemory('memory');
      this.counts = STALL_BUCKETS_MS.map(() => 0);
      this.longest = 0;
      this.statsStart = now;
    }
  }

  private count(late: number): void {
    let bucket = 0;
    while (bucket + 1 < STALL_BUCKETS_MS.length && late >= STALL_BUCKETS_MS[bucket + 1]) bucket++;
    this.counts[bucket]++;
    this.longest = Math.max(this.longest, late);
  }

  /** A line with the memory now; reading it may wait (Electron's private memory), so the line follows. */
  private writeMemory(label: string): void {
    if (this.reading) return;
    this.reading = (async () => {
      try {
        const m = await this.memory();
        const footprint = m.footprint === undefined ? 'footprint not readable in this process' : `private (footprint) ${mb(m.footprint)}`;
        this.write(`${label}: rss ${mb(m.rss)} (peak ${mb(m.peakRss)}), heap ${mb(m.heapUsed)} used of ${mb(m.heapTotal)}, external ${mb(m.external)}, ${footprint}`);
      } catch (error) {
        this.write(`${label}: could not be read: ${(error as Error).message}`);
      } finally {
        this.reading = null;
      }
    })();
  }

  private write(text: string): void {
    try { this.log.append(`${this.wallClock().toISOString()} ${text}\n`); } catch { /* a full disk must not take the server down */ }
  }

  private maybeProfile(reason: string): void {
    const now = this.now();
    if (this.profiling || now - this.lastProfileAt < this.o.profileEveryMs) return;
    this.lastProfileAt = now;
    const dir = path.join(this.o.dir, 'profiles');
    const file = path.join(dir, `stall-${this.wallClock().toISOString().replace(/[:.]/g, '-')}.cpuprofile`);
    this.write(`cpu profile: recording ${seconds(this.o.profileMs)} after ${reason}`);
    this.profiling = (async () => {
      try {
        const profile = await this.profiler(this.o.profileMs);
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(file, JSON.stringify(profile));
        const kept = (await fs.promises.readdir(dir)).filter(n => n.endsWith('.cpuprofile')).sort();
        for (const old of kept.slice(0, Math.max(0, kept.length - this.o.maxProfiles))) await fs.promises.rm(path.join(dir, old), { force: true });
        this.write(`cpu profile written: ${path.relative(this.o.dir, file)} (open it in Chrome DevTools, Performance)`);
      } catch (error) {
        this.write(`cpu profile failed: ${(error as Error).message}`);
      } finally {
        this.profiling = null;
      }
    })();
  }
}

/**
 * The server's memory: Node's RSS, peak RSS and V8 heap, and the private memory Electron reports
 * (process.getProcessMemoryInfo, in KB) where this process has it: the closest to macOS's footprint.
 */
async function readMemory(): Promise<MemoryReading> {
  const usage = process.memoryUsage();
  const reading: MemoryReading = { rss: usage.rss, peakRss: process.resourceUsage().maxRSS * 1024, heapUsed: usage.heapUsed, heapTotal: usage.heapTotal, external: usage.external };
  const electron = (process as { getProcessMemoryInfo?: () => Promise<{ private?: number }> }).getProcessMemoryInfo;
  if (typeof electron === 'function') {
    const info = await electron.call(process);
    if (typeof info?.private === 'number') reading.footprint = info.private * 1024;
  }
  return reading;
}

/** The main thread's CPU time in ms; the whole process's where Node has no per-thread reading. */
function mainThreadCpuMs(): number {
  const thread = (process as { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage;
  const usage = thread ? thread.call(process) : process.cpuUsage();
  return (usage.user + usage.system) / 1000;
}

/** What inspectorProfile asks of node:inspector's Session; a test gives its own (ACH-395). */
export interface ProfilerSession {
  connect(): void;
  disconnect(): void;
  post(method: string, params: object, callback: (error: Error | null, result?: unknown) => void): void;
}

/** The stall profile's sampling interval, in microseconds: every 1 ms (ACH-257). */
export const PROFILE_INTERVAL_US = 1000;

const inspectorSession = async (): Promise<ProfilerSession> => new (await import('node:inspector')).Session() as unknown as ProfilerSession;

/**
 * A CPU profile of this process's main thread for `ms`, through an in-process inspector session (no port is opened),
 * sampling every `intervalUs` microseconds.
 */
export async function inspectorProfile(ms: number, intervalUs = PROFILE_INTERVAL_US, open: () => Promise<ProfilerSession> = inspectorSession): Promise<object> {
  const session = await open();
  session.connect();
  const post = <T>(method: string, params: object = {}) => new Promise<T>((resolve, reject) => {
    session.post(method, params, (error: Error | null, result?: unknown) => (error ? reject(error) : resolve(result as T)));
  });
  try {
    await post('Profiler.enable');
    // Every 1 ms by default (the interval is in microseconds), as scripts/stall-repro does: the one profile the
    // installed app wrote before this had a sample every ~140 ms (ACH-257, measurements (a)).
    await post('Profiler.setSamplingInterval', { interval: intervalUs });
    await post('Profiler.start');
    await new Promise(resolve => setTimeout(resolve, ms));
    const { profile } = await post<{ profile: object }>('Profiler.stop');
    return profile;
  } finally {
    session.disconnect();
  }
}

type Writable = { write: (...args: never[]) => boolean };

/**
 * What must never reach a file agents can read: the one-time sign-in link `npm run dev` prints
 * (/login?code=...), shown only in that terminal (server/userAuth.ts), and any token or key.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/([?&](?:code|token|key|secret|password)=)[^&\s"'<>]+/gi, '$1<redacted>')
    .replace(/(\bBearer\s+)[^\s"'<>]+/gi, '$1<redacted>');
}

/**
 * Copies what the server writes to stdout and stderr into <dir>/server.log, rotated by size and with
 * secrets redacted, as well as passing it on unchanged (the installed app's main process drops it).
 * Returns a function that undoes it.
 */
export function keepServerOutput(dir: string, options: { maxBytes?: number; streams?: { out: Writable; err: Writable }; wallClock?: () => Date } = {}): () => void {
  const log = new RotatingFile(path.join(dir, 'server.log'), options.maxBytes ?? 2 * 1024 * 1024);
  const streams = options.streams ?? { out: process.stdout, err: process.stderr };
  const clock = options.wallClock ?? (() => new Date());
  const undo: (() => void)[] = [];
  for (const [name, stream] of [['out', streams.out], ['err', streams.err]] as const) {
    const original = stream.write;
    const wrapped = function (this: unknown, chunk: unknown, ...rest: unknown[]): boolean {
      try {
        const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) || chunk instanceof Uint8Array ? Buffer.from(chunk).toString('utf8') : String(chunk);
        const stamp = clock().toISOString();
        const lines = redactSecrets(text).replace(/\n$/, '').split('\n').map(line => `${stamp} ${name}: ${line}\n`).join('');
        log.append(lines);
      } catch { /* logging must never break the write itself */ }
      return (original as (...args: unknown[]) => boolean).call(this ?? stream, chunk, ...rest);
    };
    (stream as { write: unknown }).write = wrapped;
    undo.push(() => { (stream as { write: unknown }).write = original; });
  }
  return () => { for (const u of undo) u(); };
}

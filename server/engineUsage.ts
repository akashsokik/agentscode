import { ALL_ENGINES, type EngineKind, type EngineUsage, type UsageWindow } from '../shared/types.ts';
import { fullWindow, limitName } from '../shared/usageLimit.ts';

// Engine usage for agents (ACH-203, part (a) of ACH-202, ACH-D185): every engine's usage windows on this
// machine and on paired machines, so the SuperAgent and leads can see which engines have room before
// they hand out work. Read from the same source as the footer (UsageTracker, cached, never polled
// here) and from paired machines' own readers (their GET /api/usage/:engine).

/** How an engine's usage reads: a reading, or why there is none. */
export type UsageState = 'ok' | 'unread' | 'no-reader' | 'signed-out' | 'error' | 'unreachable';

/** One usage window as agents read it. */
export interface UsageWindowView {
  /** "Weekly limit", "5-hour limit", "Fable weekly limit". */
  limit: string;
  minutes: number;
  usedPercent: number;
  /** When it resets (ISO), when the engine says. */
  resetsAt: string | null;
  /** The model it counts alone, for a model's own limit. */
  model?: string;
  /** Its reset time has passed since it was read: the percent is from before the reset. */
  resetPassed?: true;
}

/** One engine's usage on one machine (ACH-203). */
export interface EngineUsageSummary {
  engine: EngineKind;
  /** null for this machine; else the paired machine's name. */
  machine: string | null;
  machineId?: string;
  state: UsageState;
  windows: UsageWindowView[];
  /** The highest percent among windows that have not reset since; null with no reading. */
  worstPercent: number | null;
  /** A window is at 100% and has not reset: a turn on this engine would fail now. */
  atLimit: boolean;
  /** When the limit lifts (ISO): the full window's reset, when known. */
  resetsAt: string | null;
  /** When it was read (ISO). */
  updatedAt: string | null;
  /** Why the latest read failed, or why there is no reading. */
  error?: string;
}

const iso = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString());

/**
 * One engine's reading as agents see it. `reading` undefined: nothing read yet. An engine with no
 * reader (OrcaCode has none) or one signed out says so; neither reads as 0%.
 */
export function summarize(engine: EngineKind, reading: EngineUsage | undefined, now: number, where: { machine?: string | null; machineId?: string; hasReader?: boolean } = {}): EngineUsageSummary {
  const base = { engine, machine: where.machine ?? null, ...(where.machineId ? { machineId: where.machineId } : {}) };
  const empty = (state: UsageState, error?: string): EngineUsageSummary => ({ ...base, state, windows: [], worstPercent: null, atLimit: false, resetsAt: null, updatedAt: iso(reading?.updatedAt), ...(error ? { error } : {}) });
  if (where.hasReader === false) return empty('no-reader', 'No usage reader for this engine.');
  if (!reading) return empty('unread');
  if (reading.unavailable) return empty('signed-out', reading.error ?? 'Signed out, or no subscription usage on this account.');
  const windows: UsageWindow[] = reading.windows ?? [];
  if (!windows.length) return empty(reading.error ? 'error' : 'ok', reading.error);
  const current = windows.filter(w => w.resetsAt === undefined || w.resetsAt > now);
  const full = fullWindow(windows, now);
  return {
    ...base,
    state: 'ok',
    windows: windows.map(w => ({
      limit: limitName(w.minutes, w.model), minutes: w.minutes, usedPercent: w.usedPercent, resetsAt: iso(w.resetsAt),
      ...(w.model ? { model: w.model } : {}),
      ...(w.resetsAt !== undefined && w.resetsAt <= now ? { resetPassed: true as const } : {}),
    })),
    worstPercent: current.length ? Math.max(...current.map(w => w.usedPercent)) : null,
    atLimit: Boolean(full),
    resetsAt: iso(full?.resetsAt),
    updatedAt: iso(reading.updatedAt),
    // A failed read that keeps the last windows: they may be stale.
    ...(reading.error ? { error: reading.error } : {}),
  };
}

/** list_agents' compact field: the engine's worst percent and whether it is at its limit, or why it is unknown. */
export function usageField(summary: EngineUsageSummary): { percent: number | null; atLimit: boolean; resetsAt?: string } | { state: UsageState } {
  if (summary.state !== 'ok' || summary.worstPercent === null) return { state: summary.state === 'ok' ? 'unread' : summary.state };
  return { percent: Math.round(summary.worstPercent), atLimit: summary.atLimit, ...(summary.resetsAt ? { resetsAt: summary.resetsAt } : {}) };
}

/** Where readings come from: this machine's UsageTracker and the paired machines (wired in server/index.ts). */
export interface UsageSource {
  /** Engines installed on this machine. */
  installed(): EngineKind[];
  /** Whether this machine can read the engine's usage (installed, with a reader). */
  hasReader(engine: EngineKind): boolean;
  /** The engine's usage here, read again only when the tracker's copy is stale. */
  read(engine: EngineKind): Promise<EngineUsage>;
  /** What the tracker last read, without reading. */
  cached(engine: EngineKind): EngineUsage | undefined;
  /** Paired machines that can tell their usage now, with the engines installed there. */
  paired(): { id: string; name: string; engines: EngineKind[] }[];
  /** A paired machine's usage for one engine, read with its logins. */
  readPaired(machineId: string, engine: EngineKind): Promise<EngineUsage>;
}

/**
 * Engine usage on this machine and its paired machines (ACH-203). summaries() reads (through the
 * tracker's cache, and each paired machine once); atLimit() and summaryNow() never read: they use what
 * was last read, so callers on hot paths (list_agents, the claim prompt, ACH-204) cost nothing.
 */
export class EngineUsageBoard {
  private source: UsageSource;
  private clock: () => number;
  /** Each paired machine's last reading per engine, from summaries(). */
  private pairedReadings = new Map<string, { usage: EngineUsage; name: string }>();
  /** When summaries() last asked each paired machine about each engine, answered or not (ACH-204). */
  private pairedAskedAt = new Map<string, number>();

  constructor(source: UsageSource, clock: () => number = Date.now) {
    this.source = source;
    this.clock = clock;
  }

  /** Every installed engine here, then each paired machine that can tell its usage; `engine` narrows it. */
  async summaries(engine?: EngineKind): Promise<EngineUsageSummary[]> {
    const wanted = (e: EngineKind) => !engine || e === engine;
    const here = ALL_ENGINES.filter(e => wanted(e) && this.source.installed().includes(e));
    const local = await Promise.all(here.map(async e => {
      if (!this.source.hasReader(e)) return summarize(e, undefined, this.clock(), { hasReader: false });
      try {
        return summarize(e, await this.source.read(e), this.clock());
      } catch (err) {
        return summarize(e, { windows: [], error: (err as Error).message || 'Could not read usage.' }, this.clock());
      }
    }));
    return [...local, ...await this.pairedSummaries(engine)];
  }

  /** Each paired machine's engines only, never this machine's readers (ACH-210, Rhea's N1 on ACH-204). */
  async pairedSummaries(engine?: EngineKind): Promise<EngineUsageSummary[]> {
    const wanted = (e: EngineKind) => !engine || e === engine;
    return Promise.all(this.source.paired().flatMap(m => m.engines.filter(wanted).map(async e => {
      const where = { machine: m.name, machineId: m.id };
      this.pairedAskedAt.set(`${m.id}:${e}`, this.clock());
      try {
        const usage = await this.source.readPaired(m.id, e);
        this.pairedReadings.set(`${m.id}:${e}`, { usage, name: m.name });
        return summarize(e, usage, this.clock(), where);
      } catch (err) {
        const status = (err as { status?: number }).status;
        // No reader for that engine there (its 404) is not the machine being unreachable.
        if (status === 404) return summarize(e, undefined, this.clock(), { ...where, hasReader: false });
        return { ...summarize(e, undefined, this.clock(), where), state: 'unreachable' as const, error: (err as Error).message || `${m.name} did not answer.` };
      }
    })));
  }

  /** The engine's usage as last read, without reading: this machine's tracker, or a paired machine's last answer. */
  summaryNow(engine: EngineKind, machineId?: string): EngineUsageSummary {
    if (machineId) {
      const known = this.pairedReadings.get(`${machineId}:${engine}`);
      return summarize(engine, known?.usage, this.clock(), { machine: known?.name ?? null, machineId });
    }
    if (!this.source.hasReader(engine)) return summarize(engine, undefined, this.clock(), { hasReader: false });
    return summarize(engine, this.source.cached(engine), this.clock());
  }

  /**
   * This machine's reading of one engine, through the tracker (which reads again only when its copy is
   * stale); a failed read keeps what was there. For a reading at its limit that may have lifted (ACH-210).
   */
  async readLocal(engine: EngineKind): Promise<EngineUsageSummary> {
    if (!this.source.hasReader(engine)) return this.summaryNow(engine);
    try { await this.source.read(engine); } catch { /* the last reading stands */ }
    return this.summaryNow(engine);
  }

  /** How long ago summaries() last asked the paired machine about the engine; undefined if never (ACH-204). */
  pairedAge(machineId: string, engine: EngineKind): number | undefined {
    const at = this.pairedAskedAt.get(`${machineId}:${engine}`);
    return at === undefined ? undefined : this.clock() - at;
  }

  /** Whether the engine is at a usage limit now (ACH-202 b calls this), from the last reading; false when unknown. */
  atLimit(engine: EngineKind, machineId?: string): boolean {
    return this.summaryNow(engine, machineId).atLimit;
  }
}

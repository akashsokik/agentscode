/**
 * What the soak measures (ACH-367, R11-10a), from outside the server so it reads the same for
 * core=ts and core=rust:
 * - the server's processes (found from its listening port, then their descendants; the stand-in
 *   engines counted apart): RSS and CPU time, every few seconds, with the load average;
 * - stalls: how long /api/health takes, once a second (a probe over 200 ms is a stall), and the
 *   TypeScript server's own logs/stalls.log when there is one;
 * - the app socket's events: how many, of what type, and how big.
 */
import { execFileSync } from 'node:child_process';
import os from 'node:os';

export interface ProcRow { pid: number; ppid: number; rssKb: number; cpuSec: number; command: string }

/** `ps` time ([[dd-]hh:]mm:ss[.cc]) in seconds. */
export function cpuSeconds(text: string): number {
  const [days, rest] = text.includes('-') ? text.split('-') : ['0', text];
  const parts = rest.split(':').map(Number);
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + part;
  return Number(days) * 86_400 + seconds;
}

export function readProcesses(): ProcRow[] {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,time=,command='], { encoding: 'utf8', timeout: 10_000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } });
  return out.split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), rssKb: Number(m[3]), cpuSec: cpuSeconds(m[4]), command: m[5] }] : [];
  });
}

/** The pid listening on a loopback port. */
export function listener(port: number): number | null {
  try {
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 10_000 }).trim();
    const pid = Number(out.split('\n')[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** A stand-in engine (tests/contract/engine), or a shell one started: not the server's own memory. */
export const isEngine = (command: string) => /tests\/contract\/engine|stub\.mjs|\/bin\/(claude|codex|orcacode|agy)\b/.test(command);

/** The process and every descendant, by ppid. */
export function tree(rows: ProcRow[], root: number): ProcRow[] {
  const children = new Map<number, ProcRow[]>();
  for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  const out: ProcRow[] = [];
  const top = rows.find(r => r.pid === root);
  if (!top) return out;
  const walk = (row: ProcRow) => { out.push(row); for (const c of children.get(row.pid) ?? []) walk(c); };
  walk(top);
  return out;
}

export interface Sample {
  at: number;
  load1: number;
  /** The server's processes: podcode-core and the TypeScript server behind it, or the one server. */
  server: { pids: number[]; rssKb: number; cpuSec: number; byName: Record<string, number> };
  engines: { count: number; rssKb: number; cpuSec: number };
  /** Short-lived children the server runs (ps, git, shells): counted apart, so they never read as the server's memory. */
  helpers?: { count: number; rssKb: number };
}

/**
 * podcode-core, the TypeScript server, or podcode-core's engine host; null for anything else the
 * server started. Under core=rust the engine host (podcode-engines, ACH-346) runs the engine adapters
 * that live inside the TypeScript server under core=ts, so its memory is the server's (ACH-349).
 */
export const serverName = (command: string): string | null => {
  if (/podcode-core/.test(command)) return 'podcode-core';
  if (/podcode-engines/.test(command)) return 'podcode-engines';
  if (/server\/index\.ts/.test(command)) return 'ts-server';
  return null;
};

/**
 * One sample of the server rooted at `rootPid`. The root is the process the harness started: for a
 * child target, the one listening on its port, whose descendants include the TS server behind
 * podcode-core and the stand-in engines.
 */
export function sample(rootPid: number, rows = readProcesses()): Sample {
  const all = tree(rows, rootPid);
  const underEngine = (r: ProcRow) => isEngine(r.command) || all.some(p => isEngine(p.command) && isDescendantOf(rows, r.pid, p.pid));
  const engines = all.filter(underEngine);
  const server = all.filter(r => !underEngine(r) && serverName(r.command) !== null);
  const helpers = all.filter(r => !underEngine(r) && serverName(r.command) === null);
  const byName: Record<string, number> = {};
  for (const r of server) byName[serverName(r.command)!] = (byName[serverName(r.command)!] ?? 0) + r.rssKb;
  return {
    at: Date.now(),
    load1: Math.round(os.loadavg()[0] * 100) / 100,
    server: { pids: server.map(r => r.pid), rssKb: sum(server.map(r => r.rssKb)), cpuSec: sum(server.map(r => r.cpuSec)), byName },
    engines: { count: engines.length, rssKb: sum(engines.map(r => r.rssKb)), cpuSec: sum(engines.map(r => r.cpuSec)) },
    helpers: { count: helpers.length, rssKb: sum(helpers.map(r => r.rssKb)) },
  };
}

function isDescendantOf(rows: ProcRow[], pid: number, ancestor: number): boolean {
  const byPid = new Map(rows.map(r => [r.pid, r]));
  let p = byPid.get(pid);
  for (let hops = 0; p && hops < 64; hops++) {
    if (p.ppid === ancestor) return true;
    p = byPid.get(p.ppid);
  }
  return false;
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

/** The value at a fraction of the sorted list (0.5: the median). */
export function quantile(values: number[], q: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

export interface Probe { at: number; ms: number; status: number }
export interface EventSize { at: number; type: string; bytes: number }
export interface OpRow { op: string; status: number; ms: number; error?: string }

export interface Summary {
  minutes: number;
  load1: { min: number; median: number; max: number };
  server: {
    rssMb: { peak: number; steady: number; start: number; end: number };
    byNameMbPeak: Record<string, number>;
    cpuPercent: { mean: number; perHour: number[] };
  };
  engines: { rssMbPeak: number; cpuPercentMean: number };
  /** ps, git and shells the server runs: their RSS peak, never in the server's own figures. */
  helpers: { rssMbPeak: number };
  probes: { count: number; p50: number; p95: number; p99: number; max: number; over200ms: number; failed: number };
  events: { count: number; totalMb: number; byType: Record<string, { count: number; p50Bytes: number; maxBytes: number; totalKb: number }> };
  ops: Record<string, { count: number; byStatus: Record<string, number>; p50: number; p95: number; errors: Record<string, string> }>;
  tsStallLines: number | null;
}

const mb = (kb: number) => Math.round((kb / 1024) * 10) / 10;

/** Steady RSS: the median over the last hour, or the last third of a shorter run. */
export function summarise(samples: Sample[], probes: Probe[], events: EventSize[], ops: OpRow[], tsStallLines: number | null): Summary {
  const first = samples[0];
  const last = samples.at(-1);
  const minutes = first && last ? (last.at - first.at) / 60_000 : 0;
  const tail = samples.filter(s => last && s.at >= Math.max(last.at - 3_600_000, last.at - ((last.at - (first?.at ?? last.at)) / 3)));
  const peaksByName: Record<string, number> = {};
  for (const s of samples) for (const [name, kb] of Object.entries(s.server.byName)) peaksByName[name] = Math.max(peaksByName[name] ?? 0, mb(kb));
  const cpu = (pick: (s: Sample) => number, from?: Sample, to?: Sample) => (from && to && to.at > from.at ? Math.round(((pick(to) - pick(from)) / ((to.at - from.at) / 1000)) * 1000) / 10 : 0);
  const perHour: number[] = [];
  if (first && last) {
    for (let h = first.at; h < last.at; h += 3_600_000) {
      const inHour = samples.filter(s => s.at >= h && s.at <= h + 3_600_000);
      perHour.push(cpu(s => s.server.cpuSec, inHour[0], inHour.at(-1)));
    }
  }
  const byType: Summary['events']['byType'] = {};
  for (const type of new Set(events.map(e => e.type))) {
    const sizes = events.filter(e => e.type === type).map(e => e.bytes);
    byType[type] = { count: sizes.length, p50Bytes: quantile(sizes, 0.5), maxBytes: Math.max(...sizes), totalKb: Math.round(sum(sizes) / 1024) };
  }
  const opSummary: Summary['ops'] = {};
  for (const op of new Set(ops.map(o => o.op))) {
    const rows = ops.filter(o => o.op === op);
    const byStatus: Record<string, number> = {};
    const errors: Record<string, string> = {};
    for (const r of rows) {
      byStatus[String(r.status)] = (byStatus[String(r.status)] ?? 0) + 1;
      if (r.error && !errors[String(r.status)]) errors[String(r.status)] = r.error;
    }
    opSummary[op] = { count: rows.length, byStatus, p50: quantile(rows.map(r => r.ms), 0.5), p95: quantile(rows.map(r => r.ms), 0.95), errors };
  }
  const ok = probes.filter(p => p.status === 200).map(p => p.ms);
  const loads = samples.map(s => s.load1);
  return {
    minutes: Math.round(minutes * 10) / 10,
    load1: { min: Math.min(...loads, Infinity) === Infinity ? 0 : Math.min(...loads), median: quantile(loads, 0.5), max: loads.length ? Math.max(...loads) : 0 },
    server: {
      rssMb: { peak: mb(Math.max(0, ...samples.map(s => s.server.rssKb))), steady: mb(quantile(tail.map(s => s.server.rssKb), 0.5)), start: mb(first?.server.rssKb ?? 0), end: mb(last?.server.rssKb ?? 0) },
      byNameMbPeak: peaksByName,
      cpuPercent: { mean: cpu(s => s.server.cpuSec, first, last), perHour },
    },
    engines: { rssMbPeak: mb(Math.max(0, ...samples.map(s => s.engines.rssKb))), cpuPercentMean: cpu(s => s.engines.cpuSec, first, last) },
    helpers: { rssMbPeak: mb(Math.max(0, ...samples.map(s => s.helpers?.rssKb ?? 0))) },
    probes: { count: probes.length, p50: quantile(ok, 0.5), p95: quantile(ok, 0.95), p99: quantile(ok, 0.99), max: ok.length ? Math.max(...ok) : 0, over200ms: ok.filter(ms => ms > 200).length, failed: probes.length - ok.length },
    events: { count: events.length, totalMb: Math.round((sum(events.map(e => e.bytes)) / 1024 / 1024) * 10) / 10, byType },
    ops: opSummary,
    tsStallLines,
  };
}

/** The summary as the table R11-soak.md quotes. */
export function renderSummary(s: Summary, label: string): string {
  const lines = [
    `### ${label}`,
    '',
    `${s.minutes} minutes; load average (1 min) ${s.load1.min} to ${s.load1.max}, median ${s.load1.median}.`,
    '',
    '| Measure | Value |',
    '| --- | --- |',
    `| Server RSS: peak / steady / start / end | ${s.server.rssMb.peak} / ${s.server.rssMb.steady} / ${s.server.rssMb.start} / ${s.server.rssMb.end} MB |`,
    `| Server RSS peak by process | ${Object.entries(s.server.byNameMbPeak).map(([n, v]) => `${n} ${v} MB`).join(', ')} |`,
    `| Server CPU, mean (one core = 100%) | ${s.server.cpuPercent.mean}%${s.server.cpuPercent.perHour.length > 1 ? `; by hour ${s.server.cpuPercent.perHour.join(', ')}` : ''} |`,
    `| Stand-in engines: RSS peak / CPU mean | ${s.engines.rssMbPeak} MB / ${s.engines.cpuPercentMean}% |`,
    `| Helpers the server runs (ps, git): RSS peak | ${s.helpers.rssMbPeak} MB |`,
    `| /api/health probes: p50 / p95 / p99 / max | ${s.probes.p50} / ${s.probes.p95} / ${s.probes.p99} / ${s.probes.max} ms (${s.probes.count} probes, ${s.probes.failed} failed) |`,
    `| Stalls: probes over 200 ms / TS stalls.log lines | ${s.probes.over200ms} / ${s.tsStallLines ?? 'n/a'} |`,
    `| Socket events: count / total | ${s.events.count} / ${s.events.totalMb} MB |`,
    '',
    '| Event | Count | p50 size | Max size | Total |',
    '| --- | --- | --- | --- | --- |',
    ...Object.entries(s.events.byType).sort((a, b) => b[1].totalKb - a[1].totalKb).map(([type, e]) => `| ${type} | ${e.count} | ${e.p50Bytes} B | ${e.maxBytes} B | ${e.totalKb} KB |`),
    '',
    '| Operation | Count | Statuses | p50 / p95 |',
    '| --- | --- | --- | --- |',
    ...Object.entries(s.ops).sort().map(([op, o]) => `| ${op} | ${o.count} | ${Object.entries(o.byStatus).map(([k, v]) => `${k}: ${v}`).join(', ')} | ${o.p50} / ${o.p95} ms |`),
    '',
  ];
  return lines.join('\n');
}

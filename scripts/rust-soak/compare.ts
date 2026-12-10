/**
 * The paired comparison (ACH-349, R11-10): a core=rust soak against a core=ts soak, side by side.
 *
 *   node --import ./tests/isolate.ts scripts/rust-soak/compare.ts <core=rust out> <core=ts out> [--warmup-minutes 10]
 *
 * It reads each output folder's run.json, summary.json, samples.jsonl and probes.jsonl (run.ts writes
 * them) and prints markdown:
 * - the measures side by side;
 * - the server's RSS by hour and by process;
 * - every probe over 200 ms, with its time and the load then.
 *
 * Stalls are counted twice: over the whole run, and after --warmup-minutes. The second leaves out
 * the start, when the servers boot and parse the home (at the same time, in a paired run), and
 * anything else that ran then. Both counts are always shown.
 *
 * In a paired run, a stall within SHARED_MS of a stall in the other run is marked as shared. The two
 * servers, and their probes, are separate processes, so a pause that both see at once came from the
 * machine (load), not from either core. What only one run saw is counted apart.
 */
import fs from 'node:fs';
import path from 'node:path';
import { quantile, type Probe, type Sample, type Summary } from './sampler.ts';

export interface Loaded {
  label: string;
  run: { options?: { core?: string; minutes?: number; seed?: number }; manifest?: { sha256?: string; bytes?: number; files?: number }; startedAt?: number };
  summary: Summary;
  samples: Sample[];
  probes: Probe[];
}

const jsonl = <T>(file: string): T[] => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as T);

export function load(dir: string, label: string): Loaded {
  return {
    label,
    run: JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')),
    summary: JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8')),
    samples: jsonl<Sample>(path.join(dir, 'samples.jsonl')),
    probes: jsonl<Probe>(path.join(dir, 'probes.jsonl')),
  };
}

const mb = (kb: number) => Math.round((kb / 1024) * 10) / 10;

/** The samples summarise() takes the steady value from: the last hour, or the last third of a shorter run. */
export function tail(samples: Sample[]): Sample[] {
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last) return [];
  return samples.filter(s => s.at >= Math.max(last.at - 3_600_000, last.at - (last.at - first.at) / 3));
}

/** Each server process's steady RSS in MB: its median over the tail. */
export function steadyByName(samples: Sample[]): Record<string, number> {
  const rows = tail(samples);
  const names = new Set(rows.flatMap(s => Object.keys(s.server.byName)));
  return Object.fromEntries([...names].sort().map(name => [name, mb(quantile(rows.map(s => s.server.byName[name] ?? 0), 0.5))]));
}

export interface Hour { hour: number; rssMedian: number; rssMax: number; byName: Record<string, number>; cpuPercent: number; load: number }

/** The run hour by hour: server RSS median and max, each process's median, CPU that hour, the median load. */
export function hourly(samples: Sample[]): Hour[] {
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last) return [];
  const hours: Hour[] = [];
  for (let from = first.at, hour = 1; from < last.at; from += 3_600_000, hour++) {
    const rows = samples.filter(s => s.at >= from && s.at <= from + 3_600_000);
    if (rows.length < 2) continue;
    const names = [...new Set(rows.flatMap(s => Object.keys(s.server.byName)))].sort();
    const [a, b] = [rows[0], rows.at(-1)!];
    hours.push({
      hour,
      rssMedian: mb(quantile(rows.map(s => s.server.rssKb), 0.5)),
      rssMax: mb(Math.max(...rows.map(s => s.server.rssKb))),
      byName: Object.fromEntries(names.map(name => [name, mb(quantile(rows.map(s => s.server.byName[name] ?? 0), 0.5))])),
      cpuPercent: Math.round(((b.server.cpuSec - a.server.cpuSec) / ((b.at - a.at) / 1000)) * 1000) / 10,
      load: quantile(rows.map(s => s.load1), 0.5),
    });
  }
  return hours;
}

export interface Stall { at: number; ms: number; load: number; minute: number }

/** The probes over 200 ms, with the load of the nearest sample and the minute of the run they came in. */
export function stalls(probes: Probe[], samples: Sample[]): Stall[] {
  const start = samples[0]?.at ?? probes[0]?.at ?? 0;
  return probes.filter(p => p.status === 200 && p.ms > 200).map(p => {
    const near = samples.reduce<Sample | null>((best, s) => (!best || Math.abs(s.at - p.at) < Math.abs(best.at - p.at) ? s : best), null);
    return { at: p.at, ms: p.ms, load: near?.load1 ?? 0, minute: Math.floor((p.at - start) / 60_000) };
  });
}

/** How close two stalls in the two runs must be to count as one pause of the machine. */
export const SHARED_MS = 5_000;

/** The stalls of `list` with no stall of `other` within SHARED_MS. */
export function ownStalls(list: Stall[], other: Stall[]): Stall[] {
  return list.filter(s => !other.some(o => Math.abs(o.at - s.at) <= SHARED_MS));
}

const ratio = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : 'n/a');
const time = (at: number) => new Date(at).toISOString().slice(11, 19);

/** The two runs as markdown: `a` is core=rust, `b` the core=ts baseline. */
export function renderComparison(a: Loaded, b: Loaded, options: { warmupMinutes?: number } = {}): string {
  const warmup = options.warmupMinutes ?? 10;
  const [sa, sb] = [a.summary, b.summary];
  const [stA, stB] = [stalls(a.probes, a.samples), stalls(b.probes, b.samples)];
  const after = (list: Stall[]) => list.filter(s => s.minute >= warmup).length;
  const names = [...new Set([...Object.keys(sa.server.byNameMbPeak), ...Object.keys(sb.server.byNameMbPeak)])].sort();
  const [steadyA, steadyB] = [steadyByName(a.samples), steadyByName(b.samples)];
  const row = (label: string, x: string | number, y: string | number, r = '') => `| ${label} | ${x} | ${y} | ${r} |`;
  const lines = [
    `| Measure | ${a.label} | ${b.label} | ${a.label} / ${b.label} |`,
    '| --- | --- | --- | --- |',
    row('Minutes; load (1 min) median, max', `${sa.minutes}; ${sa.load1.median}, ${sa.load1.max}`, `${sb.minutes}; ${sb.load1.median}, ${sb.load1.max}`),
    row('Server RSS steady', `${sa.server.rssMb.steady} MB`, `${sb.server.rssMb.steady} MB`, ratio(sa.server.rssMb.steady, sb.server.rssMb.steady)),
    row('Server RSS peak', `${sa.server.rssMb.peak} MB`, `${sb.server.rssMb.peak} MB`, ratio(sa.server.rssMb.peak, sb.server.rssMb.peak)),
    row('Server RSS start / end', `${sa.server.rssMb.start} / ${sa.server.rssMb.end} MB`, `${sb.server.rssMb.start} / ${sb.server.rssMb.end} MB`),
    ...names.map(name => row(`${name}: steady / peak`, steadyA[name] === undefined ? '-' : `${steadyA[name]} / ${sa.server.byNameMbPeak[name]} MB`, steadyB[name] === undefined ? '-' : `${steadyB[name]} / ${sb.server.byNameMbPeak[name]} MB`)),
    row('Server CPU, mean (one core = 100%)', `${sa.server.cpuPercent.mean}%`, `${sb.server.cpuPercent.mean}%`, ratio(sa.server.cpuPercent.mean, sb.server.cpuPercent.mean)),
    row('Server CPU by hour', sa.server.cpuPercent.perHour.join(', '), sb.server.cpuPercent.perHour.join(', ')),
    row('Stand-in engines: RSS peak / CPU', `${sa.engines.rssMbPeak} MB / ${sa.engines.cpuPercentMean}%`, `${sb.engines.rssMbPeak} MB / ${sb.engines.cpuPercentMean}%`),
    row('/api/health p50 / p95 / p99 / max', `${sa.probes.p50} / ${sa.probes.p95} / ${sa.probes.p99} / ${sa.probes.max} ms`, `${sb.probes.p50} / ${sb.probes.p95} / ${sb.probes.p99} / ${sb.probes.max} ms`),
    row('Probes; failed', `${sa.probes.count}; ${sa.probes.failed}`, `${sb.probes.count}; ${sb.probes.failed}`),
    row('Stalls over 200 ms: all / after the first ' + warmup + ' min', `${stA.length} / ${after(stA)}`, `${stB.length} / ${after(stB)}`),
    row(`Stalls over 200 ms the other run did not have (within ${SHARED_MS / 1000} s): all / after the first ${warmup} min`, `${ownStalls(stA, stB).length} / ${after(ownStalls(stA, stB))}`, `${ownStalls(stB, stA).length} / ${after(ownStalls(stB, stA))}`),
    row('Socket events: count / total', `${sa.events.count} / ${sa.events.totalMb} MB`, `${sb.events.count} / ${sb.events.totalMb} MB`),
    '',
    `| Event | ${a.label}: count, p50, max, total | ${b.label}: count, p50, max, total |`,
    '| --- | --- | --- |',
    ...[...new Set([...Object.keys(sa.events.byType), ...Object.keys(sb.events.byType)])].sort((x, y) => (sb.events.byType[y]?.totalKb ?? 0) - (sb.events.byType[x]?.totalKb ?? 0)).map(type => {
      const cell = (e?: { count: number; p50Bytes: number; maxBytes: number; totalKb: number }) => (e ? `${e.count}, ${e.p50Bytes} B, ${e.maxBytes} B, ${e.totalKb} KB` : '-');
      return `| ${type} | ${cell(sa.events.byType[type])} | ${cell(sb.events.byType[type])} |`;
    }),
    '',
    `| Operation | ${a.label}: count, statuses, p50 / p95 | ${b.label}: count, statuses, p50 / p95 |`,
    '| --- | --- | --- |',
    ...[...new Set([...Object.keys(sa.ops), ...Object.keys(sb.ops)])].sort().map(op => {
      const cell = (o?: Summary['ops'][string]) => (o ? `${o.count}, ${Object.entries(o.byStatus).map(([k, v]) => `${k}: ${v}`).join(' ')}, ${o.p50} / ${o.p95} ms` : '-');
      return `| ${op} | ${cell(sa.ops[op])} | ${cell(sb.ops[op])} |`;
    }),
    '',
  ];
  for (const run of [a, b]) {
    const hours = hourly(run.samples);
    const procs = [...new Set(hours.flatMap(h => Object.keys(h.byName)))].sort();
    lines.push(`**${run.label} by hour.**`, '', `| Hour | Server RSS median / max | ${procs.map(p => `${p} median`).join(' | ')} | CPU | Load median |`, `| --- | --- | ${procs.map(() => '---').join(' | ')} | --- | --- |`);
    for (const h of hours) lines.push(`| ${h.hour} | ${h.rssMedian} / ${h.rssMax} MB | ${procs.map(p => `${h.byName[p] ?? '-'} MB`).join(' | ')} | ${h.cpuPercent}% | ${h.load} |`);
    lines.push('');
  }
  for (const [run, list, other, otherLabel] of [[a, stA, stB, b.label], [b, stB, stA, a.label]] as const) {
    lines.push(`**${run.label}: probes over 200 ms** (${list.length})${list.length ? '' : ': none.'}`, '');
    if (list.length) {
      const own = new Set(ownStalls(list, other));
      lines.push(`| Time (UTC) | Minute | Probe | Load | ${otherLabel} too |`, '| --- | --- | --- | --- | --- |');
      for (const s of list) lines.push(`| ${time(s.at)} | ${s.minute} | ${s.ms} ms | ${s.load} | ${own.has(s) ? 'no' : 'yes'} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

if (process.argv[1]?.endsWith('scripts/rust-soak/compare.ts')) {
  const args = process.argv.slice(2);
  const flag = args.indexOf('--warmup-minutes');
  const warmupMinutes = flag >= 0 ? Number(args[flag + 1]) : 10;
  const dirs = args.filter((arg, i) => !arg.startsWith('--') && (flag < 0 || i !== flag + 1));
  if (dirs.length !== 2) throw new Error('Usage: compare.ts <core=rust out> <core=ts out> [--warmup-minutes 10]');
  console.log(renderComparison(load(dirs[0], 'core=rust'), load(dirs[1], 'core=ts'), { warmupMinutes }));
}

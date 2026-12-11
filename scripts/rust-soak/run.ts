/**
 * The soak (ACH-367, R11-10a; ACH-349 reuses it for core=rust). One command:
 *
 *   PODCODE_RUST_BIN=rust/target/release/podcode-core \
 *     node --import ./tests/isolate.ts scripts/rust-soak/run.ts --minutes 10 [--core ts|rust] [--target rust|ts]
 *       [--scale 1] [--seed 367] [--out <dir>] [--pace-ms 1000] [--detach]
 *
 * It builds (or reuses) the synthetic home in a scratch folder, starts a server on a copy of it
 * (tests/contract/target.ts: a temp run folder, stand-in engines, contract mode, no window), drives
 * traffic, samples it, and writes samples.jsonl, probes.jsonl, events.jsonl, ops.jsonl, summary.json and
 * summary.md to --out (outside the run folder, which is removed at the end). The default target is
 * rust with core ts: podcode-core in front of the TypeScript server, as a build ships, so a core=rust
 * run differs only in the core switch.
 *
 * --detach starts the same run as its own process (not a child of this shell), writes its pid to
 * <out>/soak.pid and its output to <out>/soak.log, and returns. The run stops itself by
 * --minutes plus 15 minutes at the latest, and stops only its own server.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drive, type OpRecord } from './driver.ts';
import { assertScratch, buildTemplate, restoreEnv, seedSoakHome, templateDir } from './home.ts';
import { listener, readProcesses, renderSummary, sample, summarise, type EventSize, type Probe, type Sample } from './sampler.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

export interface SoakOptions {
  minutes: number;
  target: 'rust' | 'ts';
  core: 'ts' | 'rust';
  scale: number;
  seed: number;
  out: string;
  paceMs: number;
  sampleMs: number;
}

/**
 * What a run measured (ACH-499): the source's HEAD and the podcode-core binary's sha256, so a result is
 * tied to its build (a stale binary once measured a fix that was not in it). Null when it cannot say.
 */
export function provenance(root: string, binary: string | undefined): { head: string | null; coreBinary: { path: string; sha256: string } | null } {
  let head: string | null = null;
  try { head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { /* not a checkout */ }
  let coreBinary: { path: string; sha256: string } | null = null;
  if (binary && fs.existsSync(binary)) coreBinary = { path: binary, sha256: createHash('sha256').update(fs.readFileSync(binary)).digest('hex') };
  return { head, coreBinary };
}

export function parseArgs(argv: string[]): SoakOptions & { detach: boolean } {
  const get = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const minutes = Number(get('minutes') ?? 10);
  const options = {
    minutes,
    target: (get('target') ?? 'rust') as 'rust' | 'ts',
    core: (get('core') ?? 'ts') as 'ts' | 'rust',
    scale: Number(get('scale') ?? 1),
    seed: Number(get('seed') ?? 367),
    out: path.resolve(get('out') ?? path.join(os.tmpdir(), `podcode-soak-${new Date().toISOString().replace(/[:.]/g, '-')}`)),
    paceMs: Number(get('pace-ms') ?? 1000),
    sampleMs: Number(get('sample-ms') ?? 5000),
    detach: argv.includes('--detach'),
  };
  if (!(minutes > 0)) throw new Error('--minutes is a positive number.');
  if (!['rust', 'ts'].includes(options.target) || !['ts', 'rust'].includes(options.core)) throw new Error('--target is rust or ts; --core is ts or rust.');
  if (options.core === 'rust' && options.target !== 'rust') throw new Error('--core rust needs --target rust.');
  if (!(options.scale > 0 && options.scale <= 1)) throw new Error('--scale is in (0, 1].');
  return options;
}

export async function soak(options: SoakOptions): Promise<void> {
  assertScratch(options.out);
  fs.mkdirSync(options.out, { recursive: true });
  const log = (line: string) => console.log(`[soak ${new Date().toISOString()}] ${line}`);
  const deadline = setTimeout(() => { log('hard deadline reached; stopping'); stopping.resolve(); }, (options.minutes + 15) * 60_000);
  deadline.unref();
  const stopping = Promise.withResolvers<void>();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { log(`${signal}; stopping`); stopping.resolve(); });

  log(`home: scale ${options.scale}, seed ${options.seed}`);
  const { dir: template, manifest } = await buildTemplate({ scale: options.scale, seed: options.seed }, templateDir({ scale: options.scale, seed: options.seed }));
  log(`home ready: ${template} (${Math.round(manifest.bytes / 1024 / 1024)} MB, sha256 ${manifest.sha256.slice(0, 12)})`);

  const previous = { target: process.env.PODCODE_CONTRACT_TARGET, core: process.env.PODCODE_CONTRACT_CORE };
  process.env.PODCODE_CONTRACT_TARGET = options.target;
  restoreEnv('PODCODE_CONTRACT_CORE', options.core === 'rust' ? 'rust' : undefined);
  if (options.target === 'rust' && !process.env.PODCODE_RUST_BIN) process.env.PODCODE_RUST_BIN = path.join(ROOT, 'rust', 'target', 'release', 'podcode-core');
  const { start } = await import('../../tests/contract/target.ts');
  const t = await start({ seed: seedSoakHome(template) });
  restoreEnv('PODCODE_CONTRACT_TARGET', previous.target);
  restoreEnv('PODCODE_CONTRACT_CORE', previous.core);
  const port = Number(new URL(t.base).port);
  const root = listener(port);
  if (!root) throw new Error(`No process listens on ${t.base}.`);
  log(`server: ${t.base}, pid ${root}, target ${options.target}, core ${options.core}; run folder ${t.run}`);
  const source = provenance(ROOT, options.target === 'rust' ? process.env.PODCODE_RUST_BIN : undefined);
  fs.writeFileSync(path.join(options.out, 'run.json'), `${JSON.stringify({ options, manifest, base: t.base, serverPid: root, startedAt: Date.now(), source }, null, 2)}\n`);

  const files = Object.fromEntries(['samples', 'probes', 'events', 'ops'].map(name => [name, fs.openSync(path.join(options.out, `${name}.jsonl`), 'w')]));
  const write = (name: string, row: unknown) => fs.writeSync(files[name], `${JSON.stringify(row)}\n`);
  const samples: Sample[] = [];
  const probes: Probe[] = [];
  const events: EventSize[] = [];
  const ops: OpRecord[] = [];
  const until = Date.now() + options.minutes * 60_000;
  let running = true;
  stopping.promise.then(() => { running = false; });

  // The server's processes, every sampleMs.
  const sampler = (async () => {
    while (running && Date.now() < until) {
      try { const s = sample(root, readProcesses()); samples.push(s); write('samples', s); } catch (err) { log(`sample failed: ${(err as Error).message}`); }
      await sleep(options.sampleMs, stopping.promise);
    }
  })();
  // A health probe each second: its latency is how long the server's event loop kept a request waiting.
  const prober = (async () => {
    while (running && Date.now() < until) {
      const started = performance.now();
      let status = -1;
      try { status = (await t.http('GET', '/api/health')).status; } catch { /* counted as failed */ }
      const p = { at: Date.now(), ms: Math.round((performance.now() - started) * 10) / 10, status };
      probes.push(p);
      write('probes', p);
      await sleep(1000, stopping.promise);
    }
  })();
  // The app socket's events, as a window gets them: type and size.
  const socket = await t.ws();
  socket.socket.on('message', (data: Buffer | string) => {
    const text = String(data);
    let type = 'unknown';
    try { type = (JSON.parse(text) as { type?: string }).type ?? 'unknown'; } catch { /* not JSON */ }
    const e = { at: Date.now(), type, bytes: Buffer.byteLength(text) };
    events.push(e);
    write('events', e);
  });

  try {
    const seeded = JSON.parse(fs.readFileSync(path.join(t.home, 'state.json'), 'utf8')) as { agents: unknown[]; projects: unknown[]; channels: unknown[] };
    await drive(t, {
      durationMs: Math.max(0, until - Date.now()), paceMs: options.paceMs, seed: options.seed, stopped: stopping.promise,
      roster: { agents: seeded.agents ?? [], projects: seeded.projects ?? [], channels: seeded.channels ?? [] },
      record: op => { ops.push(op); write('ops', op); },
    });
  } catch (err) {
    log(`driver stopped: ${(err as Error).stack ?? err}`);
  }
  running = false;
  stopping.resolve();
  await Promise.all([sampler, prober]);
  try { socket.socket.close(); } catch { /* gone */ }

  let tsStallLines: number | null = null;
  try { tsStallLines = fs.readFileSync(path.join(t.home, 'logs', 'stalls.log'), 'utf8').split('\n').filter(Boolean).length; } catch { /* none written */ }
  await t.stop();
  for (const fd of Object.values(files)) fs.closeSync(fd);
  clearTimeout(deadline);

  const summary = summarise(samples, probes, events, ops, tsStallLines);
  fs.writeFileSync(path.join(options.out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  const label = `target ${options.target}, core ${options.core}, ${options.minutes} min, scale ${options.scale}`;
  fs.writeFileSync(path.join(options.out, 'summary.md'), renderSummary(summary, label));
  log(`done: ${options.out}`);
  console.log(renderSummary(summary, label));
}

function sleep(ms: number, stop: Promise<void>): Promise<void> {
  return new Promise(resolve => { const timer = setTimeout(resolve, ms); stop.then(() => { clearTimeout(timer); resolve(); }); });
}

/** The run as its own process, out of this shell's tree, with a pidfile; it stops itself by its deadline. */
function detach(argv: string[], out: string): void {
  assertScratch(out);
  fs.mkdirSync(out, { recursive: true });
  const logFd = fs.openSync(path.join(out, 'soak.log'), 'a');
  const args = ['--import', './tests/isolate.ts', path.join('scripts', 'rust-soak', 'run.ts'), ...argv.filter(a => a !== '--detach'), '--out', out];
  const child = spawn(process.execPath, args, { cwd: ROOT, detached: true, stdio: ['ignore', logFd, logFd], env: process.env });
  fs.writeFileSync(path.join(out, 'soak.pid'), `${child.pid}\n`);
  child.unref();
  console.log(`soak running as pid ${child.pid}; output in ${out} (soak.log, summary.md at the end). Stop it with: kill ${child.pid}`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('scripts/rust-soak/run.ts')) {
  const options = parseArgs(process.argv.slice(2));
  if (options.detach) detach(process.argv.slice(2).filter((a, i, all) => a !== '--out' && all[i - 1] !== '--out'), options.out);
  else await soak(options);
}

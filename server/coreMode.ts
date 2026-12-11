import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './errors.ts';
import { RUST_LOCK_FILE, RUST_SWITCHES_FILE, readRustSwitches } from './rustSwitches.ts';

// The TypeScript server under "core": "rust" (ACH-355, R11-12; docs/rust-migration/R11.md). Once the
// core is Rust's, podcode-core writes state.json, super.json, issues.json, queued-prompts.json, the
// transcripts, the channel posts and the agents' homes, and this server still runs behind it for the
// lanes it keeps (R12 remote, the process tools, auth). PLAN.md section 4.5 rule 1: one writer per
// file. So in that mode this server reads the core files once, at boot, and never writes them: its
// manager does not start, and each core writer refuses (CoreWriteRefused) rather than write.
//
// "core": "ts", the default, changes nothing: no data dir is in core=rust mode, and every check
// returns at once.

/** What podcode-core's rust-core.lock says (rust/podcode-core/src/switches.rs `Lock`). */
export interface CoreLock {
  pid: number;
  /** When podcode-core took the lock, in ms since the epoch (absent in a lock from before it was written). */
  startedAt?: number;
  /** What it writes: file families by name, and "core" when it runs the core (ACH-339). */
  owns: string[];
}

/** The lock a running podcode-core holds on this data dir, when the file is there and whole. */
export function readCoreLock(dataDir: string): CoreLock | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, RUST_LOCK_FILE), 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || typeof raw.pid !== 'number' || !Array.isArray(raw.owns)) return null;
    return { pid: raw.pid, ...(typeof raw.startedAt === 'number' ? { startedAt: raw.startedAt } : {}), owns: raw.owns.filter((o): o is string => typeof o === 'string') };
  } catch {
    return null;
  }
}

/** What the system says about a running process: its program's name, and when it started (ms), if known. */
export interface ProcessInfo {
  name: string;
  startedAt?: number;
}
export type ProcessProbe = (pid: number) => ProcessInfo | null;

/**
 * The process with this pid, or null when there is none (ACH-359). Unix: one `ps` in the C locale, as
 * lstart follows LC_TIME (ACH-N186). Windows: tasklist, which gives the name but no start time.
 */
export const probeProcess: ProcessProbe = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 5_000, windowsHide: true });
      const name = /^"([^"]+)","(\d+)"/m.exec(out);
      return name && Number(name[2]) === pid ? { name: name[1].replace(/\.exe$/i, '') } : null;
    }
    const ps = (field: string) => execFileSync('ps', ['-o', field, '-p', String(pid)], { encoding: 'utf8', timeout: 5_000, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } }).trim();
    // "Fri Dec  4 22:29:03 2026 /path/to/podcode-core": five fields of start time, then the command.
    const match = /^(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.+)$/.exec(ps('lstart=,comm='));
    if (!match) return null;
    const started = Date.parse(match[1]);
    // On Linux comm is the main thread's name, which Node sets to "MainThread": argv[0] says what ran.
    return { name: programName(match[2].trim(), ps('args=')), ...(Number.isFinite(started) ? { startedAt: started } : {}) };
  } catch {
    return null; // ps exits 1 when there is no such process
  }
};

/**
 * The program's name (ACH-359): podcode-core when ps's comm is podcode-core (macOS gives its path, a
 * Rust binary on Linux its name) or argv[0] is podcode-core or a path to it; else comm's last part.
 * argv[0] is read up to its first space, so another program's argument never counts.
 */
export function programName(comm: string, args = ''): string {
  const name = path.basename(comm);
  const argv0 = args.split(/\s+/)[0] ?? '';
  return name === 'podcode-core' || /(^|\/)podcode-core$/.test(argv0) ? 'podcode-core' : name;
}

/** ps gives the start time to the second, and the core takes the lock just after it starts. */
const START_SLACK_MS = 2_000;

/**
 * Whether the lock's pid is still the podcode-core that wrote it (ACH-359). A crashed core leaves its
 * lock, and the pid is soon another process's (often on macOS): only a process named podcode-core that
 * started no later than the lock was taken still holds it.
 */
export function lockIsLive(lock: CoreLock, probe: ProcessProbe = probeProcess): { live: boolean; why: string } {
  const proc = probe(lock.pid);
  if (!proc) return { live: false, why: `pid ${lock.pid} is not running` };
  if (proc.name !== 'podcode-core') return { live: false, why: `pid ${lock.pid} is ${proc.name}, not podcode-core` };
  if (lock.startedAt !== undefined && proc.startedAt !== undefined && proc.startedAt > lock.startedAt + START_SLACK_MS) {
    return { live: false, why: `pid ${lock.pid} started after the lock was taken, so it is not the core that took it` };
  }
  return { live: true, why: `podcode-core pid ${lock.pid} holds it` };
}

/** Who owns this data dir's core files, and why: logged at boot (ACH-359). */
export function coreOwnership(dataDir: string, probe: ProcessProbe = probeProcess, frontDoor = false): { rust: boolean; why: string } {
  // Read without the front door's default: only what rust.json says.
  if (readRustSwitches(dataDir).core === 'rust') return { rust: true, why: `${RUST_SWITCHES_FILE} says "core": "rust"` };
  if (readRustSwitches(dataDir, { frontDoor }).core === 'rust') return { rust: true, why: `behind podcode-core the core is Rust's by default (ACH-350); "core": "ts" in ${RUST_SWITCHES_FILE} rolls back` };
  const lock = readCoreLock(dataDir);
  if (!lock) return { rust: false, why: `${RUST_SWITCHES_FILE} does not say "core": "rust", and there is no ${RUST_LOCK_FILE}` };
  if (!lock.owns.includes('core')) return { rust: false, why: `${RUST_LOCK_FILE} does not list "core"` };
  const { live, why } = lockIsLive(lock, probe);
  return live ? { rust: true, why: `${RUST_LOCK_FILE} lists "core" and ${why}` } : { rust: false, why: `${RUST_LOCK_FILE} lists "core" but is stale: ${why}` };
}

/**
 * Whether the Rust core owns this data dir's core files: rust.json says "core": "rust", or a running
 * podcode-core's lock lists "core". rust.json is what decides at boot: podcode-core starts this server
 * before it takes the lock. The lock covers a core that runs while rust.json says otherwise.
 */
export function rustOwnsCore(dataDir: string, probe: ProcessProbe = probeProcess, frontDoor = false): boolean {
  return coreOwnership(dataDir, probe, frontDoor).rust;
}

/** Data dirs (resolved) this process runs in core=rust mode. Empty under core=ts. */
const rustCores = new Set<string>();

/** This process treats the data dir's core files as Rust's: it reads them and never writes them. */
export function enterCoreRustMode(dataDir: string): void {
  rustCores.add(path.resolve(dataDir));
}

/** Back to core=ts for the data dir (tests). */
export function leaveCoreRustMode(dataDir: string): void {
  rustCores.delete(path.resolve(dataDir));
}

/** Whether this process runs the data dir in core=rust mode. */
export function coreIsRust(dataDir: string): boolean {
  return rustCores.size > 0 && rustCores.has(path.resolve(dataDir));
}

/** A core file this server must not write: the Rust core owns it (503: the route it came from is not this server's now). */
export class CoreWriteRefused extends HttpError {
  readonly file: string;
  constructor(file: string) {
    super(503, `The Rust core owns ${path.basename(file)} ("core": "rust"); the TypeScript server does not write it (ACH-355).`);
    this.name = 'CoreWriteRefused';
    this.file = file;
  }
}

let guarding = false;

/**
 * Under "core": "rust", a core write reached outside a request (a timer, an event) throws
 * CoreWriteRefused with nothing to catch it. That one error is logged and skipped here, never the end
 * of the server; every other uncaught error or rejection still ends it, as Node would (ACH-359).
 */
export function guardCoreWrites(log: (line: string) => void = line => console.error(line)): void {
  if (guarding) return;
  guarding = true;
  const skip = (err: CoreWriteRefused, where: string) => log(`[core] skipped a write to ${path.basename(err.file)} outside a request (${where}): the Rust core owns it`);
  process.on('unhandledRejection', reason => {
    if (reason instanceof CoreWriteRefused) return skip(reason, 'a rejected promise');
    throw reason; // as without this listener: an uncaught exception, below
  });
  process.on('uncaughtException', err => {
    if (err instanceof CoreWriteRefused) return skip(err, 'a timer or event');
    console.error(err);
    process.exit(1);
  });
}

/** Throws CoreWriteRefused before a write to `file` when its data dir is in core=rust mode; else nothing. */
export function refuseCoreWrite(file: string): void {
  if (rustCores.size === 0) return;
  const abs = path.resolve(file);
  for (const dir of rustCores) {
    if (abs === dir || abs.startsWith(dir + path.sep)) throw new CoreWriteRefused(abs);
  }
}

/**
 * What this server still answers under "core": "rust": its TypeScript lane (matched as
 * rust/podcode-core/src/core/router.rs `TYPESCRIPT` matches: case-insensitive, the prefix itself or
 * anything under it), its own /api/health, and the loopback bridges Rust families call on its port
 * (/api/internal/). Every other /api route is the core's.
 *
 * Wider than router.rs `TYPESCRIPT` on purpose (ACH-494); do not sync the two. With no front door
 * before it (tests/coreRustMode.test.ts) this server keeps answering what the core has since taken
 * behind one: /api/machines (ACH-483), /api/push-guard/ and /api/front/check (ACH-454),
 * /api/update/local (ACH-456). Behind the front door those never reach it.
 */
export const TYPESCRIPT_LANE: readonly string[] = ['/api/remote/', '/api/machines', '/api/push-guard/', '/api/front/check', '/api/update/local', '/api/auth/'];
const ALSO_HERE: readonly string[] = ['/api/health', '/api/internal/'];

/** Whether a path is one this server answers under "core": "rust" (anything outside /api is). */
export function servedUnderCoreRust(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  if (lower !== '/api' && !lower.startsWith('/api/')) return true;
  return [...TYPESCRIPT_LANE, ...ALSO_HERE].some(prefix => lower === prefix.replace(/\/$/, '') || lower.startsWith(prefix));
}

/**
 * Express middleware for "core": "rust": an /api route of the core's that reaches this server anyway
 * (on its own port, past the front door) is refused before any handler runs, as the core refuses one
 * it has not ported, so nothing of the core's is half done here.
 */
export function coreRoutesElsewhere(req: { path: string }, res: { status(code: number): { json(body: unknown): void } }, next: () => void): void {
  if (servedUnderCoreRust(req.path)) return next();
  res.status(503).json({ error: 'The Rust core answers this route ("core": "rust"); the TypeScript server does not (ACH-355).' });
}

import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './errors.ts';
import { RUST_LOCK_FILE, readRustSwitches } from './rustSwitches.ts';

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
  /** What it writes: file families by name, and "core" when it runs the core (ACH-339). */
  owns: string[];
}

/** The lock a running podcode-core holds on this data dir, when the file is there and whole. */
export function readCoreLock(dataDir: string): CoreLock | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, RUST_LOCK_FILE), 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || typeof raw.pid !== 'number' || !Array.isArray(raw.owns)) return null;
    return { pid: raw.pid, owns: raw.owns.filter((o): o is string => typeof o === 'string') };
  } catch {
    return null;
  }
}

/** Whether a process is running (one this user may not signal is running too). */
function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Whether the Rust core owns this data dir's core files: rust.json says "core": "rust", or a running
 * podcode-core's lock lists "core". rust.json is what decides at boot: podcode-core starts this server
 * before it takes the lock. The lock covers a core that runs while rust.json says otherwise.
 */
export function rustOwnsCore(dataDir: string): boolean {
  if (readRustSwitches(dataDir).core === 'rust') return true;
  const lock = readCoreLock(dataDir);
  return Boolean(lock && lock.owns.includes('core') && alive(lock.pid));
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

/** Throws CoreWriteRefused before a write to `file` when its data dir is in core=rust mode; else nothing. */
export function refuseCoreWrite(file: string): void {
  if (rustCores.size === 0) return;
  const abs = path.resolve(file);
  for (const dir of rustCores) {
    if (abs === dir || abs.startsWith(dir + path.sep)) throw new CoreWriteRefused(abs);
  }
}

/**
 * What this server still answers under "core": "rust": the core's TypeScript lane
 * (rust/podcode-core/src/core/router.rs `TYPESCRIPT`, matched as it matches: case-insensitive, the
 * prefix itself or anything under it), its own /api/health, and the loopback bridges Rust families
 * call on its port (/api/internal/). Every other /api route is the core's.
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

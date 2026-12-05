import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

// ACH-253 (spike for ACH-251): the Rust sidecar, podcode-core, started by the Electron main process
// beside the TypeScript server and stopped with the app. For now it only answers GET /healthz; the
// TypeScript server is unchanged. Electron-free, so tests drive it with a real child process.
//
// It never outlives the app: its stdin is a pipe from this process, and podcode-core exits when that
// pipe ends, which happens on stop() and when this process dies in any way (a crash, kill -9).

export const CORE_BINARY = process.platform === 'win32' ? 'podcode-core.exe' : 'podcode-core';

/**
 * Where the binary is: in a packaged app, the bundle's resources (package.json build.extraResources);
 * from source, the Cargo release build. Null when it is not there (a source checkout with no Rust
 * build): the app runs without it.
 */
export function coreBinaryPath(options: { packaged: boolean; resourcesPath: string; appRoot: string }): string | null {
  const file = options.packaged
    ? path.join(options.resourcesPath, CORE_BINARY)
    : path.join(options.appRoot, 'rust', 'target', 'release', CORE_BINARY);
  return fs.existsSync(file) ? file : null;
}

/** A free loopback port, from the kernel. */
export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

export interface CoreSidecar {
  readonly pid: number;
  readonly port: number;
  /** How long from spawn until it said it listens, in ms. */
  readonly startMs: number;
  /** Ends it: closes its stdin (it exits on EOF), then SIGTERM, then SIGKILL. Resolves once it has exited. */
  stop(graceMs?: number): Promise<void>;
  /** Resolves when it exits, by stop() or on its own. */
  readonly exited: Promise<number | null>;
  /**
   * Gives the front door the user's key (ACH-N198) over its stdin, never argv or env, so its Rust
   * families can serve requests they can prove are the user's. Without one they serve nothing.
   */
  sendUserKey(key: string): void;
}

/** Starts podcode-core on `port` and waits until it listens (or fails: it exited, or the timeout). */
export async function startCoreSidecar(binary: string, port: number, options: { timeoutMs?: number; log?: (line: string) => void; args?: string[] } = {}): Promise<CoreSidecar> {
  const started = performance.now();
  const child: ChildProcess = spawn(binary, ['--port', String(port), ...(options.args ?? [])], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  const log = options.log ?? (() => {});
  child.stderr?.on('data', chunk => log(String(chunk).trim()));
  // Its stdin stays open, and never written: closing it is the signal to exit.
  child.stdin?.on('error', () => {});
  const listening = new Promise<void>((resolve, reject) => {
    let out = '';
    child.stdout?.on('data', chunk => {
      out += String(chunk);
      if (out.includes(`listening on 127.0.0.1:${port}`)) resolve();
    });
    child.once('error', reject);
    void exited.then(code => reject(new Error(`podcode-core exited (code ${code}) before it listened.`)));
  });
  const stop = async (graceMs = 2000) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin?.end();
    const timer = (signal: NodeJS.Signals, ms: number) => setTimeout(() => { try { child.kill(signal); } catch { /* gone */ } }, ms);
    const term = timer('SIGTERM', graceMs);
    const kill = timer('SIGKILL', graceMs * 2);
    await exited;
    clearTimeout(term);
    clearTimeout(kill);
  };
  try {
    await Promise.race([
      listening,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('podcode-core did not start in time.')), options.timeoutMs ?? 10_000)),
    ]);
  } catch (err) {
    await stop(200);
    throw err;
  }
  if (child.pid === undefined) throw new Error('podcode-core has no pid.');
  const sendUserKey = (key: string) => {
    if (!/^[a-f0-9]{64}$/.test(key) || child.exitCode !== null || child.signalCode !== null) return;
    child.stdin?.write(`${JSON.stringify({ userKey: key })}\n`);
  };
  return { pid: child.pid, port, startMs: performance.now() - started, stop, exited, sendUserKey };
}

export interface FrontDoorOptions {
  binary: string;
  /** The port clients use (4320 in the app): podcode-core listens here. */
  publicPort: number;
  /** The TypeScript server's own loopback port, behind it. */
  upstreamPort: number;
  /** The data dir whose rust.json it reads and whose rust-core.lock it holds; default as the server resolves it. */
  dataDir?: string;
  timeoutMs?: number;
  log?: (line: string) => void;
}

/**
 * The Rust front door (ACH-258, docs/rust-migration/PLAN.md section 4.1): podcode-core on
 * `publicPort`, passing every request and upgrade to the TypeScript server on `upstreamPort`, which
 * runs with PORT=<upstreamPort> and PODCODE_PUBLIC_PORT=<publicPort>. Electron main and the contract
 * suite's target=rust (tests/contract/target.ts) start it the same way.
 */
export function startFrontDoor(options: FrontDoorOptions): Promise<CoreSidecar> {
  const args = ['--upstream', String(options.upstreamPort), ...(options.dataDir ? ['--data-dir', options.dataDir] : [])];
  return startCoreSidecar(options.binary, options.publicPort, { args, timeoutMs: options.timeoutMs, log: options.log });
}

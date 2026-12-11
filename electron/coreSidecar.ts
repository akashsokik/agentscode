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
 * The upstream port that means no TypeScript server behind podcode-core (R13c, ACH-447): rust.json's
 * "server": "none" under "core": "rust". The core answers what it serves and a 503 naming the route
 * for the rest (proxy.rs NO_TYPESCRIPT); nothing can listen on port 0, so no request, key or token it
 * would pass on ever reaches another process.
 */
export const NO_TYPESCRIPT = 0;

export interface CoreAssetRoots { dist: string; public: string; demos: string }
/** The bundled server lives in out/server; resolve the same roots from Electron's app root. */
export function coreAssetRoots(appRoot: string): CoreAssetRoots {
  const root = path.resolve(appRoot, 'out');
  return { dist: path.join(root, 'dist'), public: path.join(root, 'public'), demos: path.join(root, 'docs', 'demos') };
}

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

/** Attaches main's side of the desktop channel to a core it just spawned (electron/core-protocol.ts). */
export type CoreChannelHook = (from: NodeJS.ReadableStream & import('node:stream').Readable, to: import('node:stream').Writable) => void;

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

/**
 * The environment podcode-core gets from the app: the app's own, without the contract suite's
 * variables (PODCODE_CONTRACT, PODCODE_CONTRACT_KEY and the like), so an app started from a shell
 * that has them never hands the front door a key the user didn't give it (ACH-258 L1, ACH-N198).
 */
export function coreEnv(env: NodeJS.ProcessEnv = process.env, assets?: CoreAssetRoots): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('PODCODE_CONTRACT') && name !== 'PODCODE_ASSET_ROOTS'));
  return { ...clean, ...(assets ? { PODCODE_ASSET_ROOTS: JSON.stringify(assets) } : {}) };
}

/** Starts podcode-core on `port` and waits until it listens (or fails: it exited, or the timeout). */
export async function startCoreSidecar(binary: string, port: number, options: { timeoutMs?: number; log?: (line: string) => void; args?: string[]; assets?: CoreAssetRoots; channel?: CoreChannelHook } = {}): Promise<CoreSidecar> {
  const started = performance.now();
  const args = ['--port', String(port), ...(options.args ?? []), ...(options.channel ? ['--desktop-channel'] : [])];
  const child: ChildProcess = spawn(binary, args, { env: coreEnv(process.env, options.assets), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  const log = options.log ?? (() => {});
  child.stderr?.on('data', chunk => log(String(chunk).trim()));
  // Its stdin stays open: closing it is the signal to exit. Over the desktop channel (ACH-397) stdin
  // and stdout are the protocol, attached now, before the core publishes its key; it binds after.
  child.stdin?.on('error', () => {});
  if (options.channel) options.channel(child.stdout!, child.stdin!);
  // The listening line: on stdout, or on stderr when stdout is the channel's.
  const said = options.channel ? child.stderr : child.stdout;
  const listening = new Promise<void>((resolve, reject) => {
    let out = '';
    said?.on('data', chunk => {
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
  /** This package has no TypeScript backend: override stale switches for this process only (ACH-510). */
  coreOnly?: boolean;
  assets?: CoreAssetRoots;
  /** The port clients use (4320 in the app): podcode-core listens here. */
  publicPort: number;
  /** The TypeScript server's own loopback port, behind it; [`NO_TYPESCRIPT`] when there is none (R13c). */
  upstreamPort: number;
  /** The data dir whose rust.json it reads and whose rust-core.lock it holds; default as the server resolves it. */
  dataDir?: string;
  /**
   * The desktop app's runtime, Electron's executable: what the server gets as PODCODE_NODE. The core's
   * storage cleanup protects the running app from it, as storageAppProtection does (ACH-385).
   */
  desktopRuntime?: string;
  timeoutMs?: number;
  log?: (line: string) => void;
  /** The desktop app (ACH-397): talk over the desktop channel, which this attaches at spawn. */
  channel?: CoreChannelHook;
}

/**
 * The Rust front door (ACH-258, docs/rust-migration/PLAN.md section 4.1): podcode-core on
 * `publicPort`, passing every request and upgrade to the TypeScript server on `upstreamPort`, which
 * runs with PORT=<upstreamPort> and PODCODE_PUBLIC_PORT=<publicPort>. Electron main and the contract
 * suite's target=rust (tests/contract/target.ts) start it the same way.
 */
export function startFrontDoor(options: FrontDoorOptions): Promise<CoreSidecar> {
  const args = [
    '--upstream', String(options.upstreamPort),
    ...(options.coreOnly ? ['--core-only'] : []),
    ...(options.dataDir ? ['--data-dir', options.dataDir] : []),
    ...(options.desktopRuntime ? ['--desktop-runtime', options.desktopRuntime] : []),
  ];
  return startCoreSidecar(options.binary, options.publicPort, { args, timeoutMs: options.timeoutMs, log: options.log, assets: options.assets, ...(options.channel ? { channel: options.channel } : {}) });
}

/**
 * A plain TCP relay from `publicPort` to the TypeScript server on `upstreamPort`, byte for byte
 * (upgrades included): what keeps the public port answering when podcode-core is gone for good
 * (ACH-258 L2). The TypeScript server answers everything a Rust family would, so nothing is lost
 * but the Rust path. Rejects when the port can't be taken.
 */
export async function startRelay(publicPort: number, upstreamPort: number): Promise<net.Server> {
  const relay = net.createServer(client => {
    const upstream = net.connect(upstreamPort, '127.0.0.1');
    const end = () => { client.destroy(); upstream.destroy(); };
    client.on('error', end);
    upstream.on('error', end);
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    relay.once('error', reject);
    relay.listen(publicPort, '127.0.0.1', () => { relay.off('error', reject); resolve(); });
  });
  return relay;
}

export interface FrontDoorWatch {
  /** Starts podcode-core again on the same ports. */
  start(): Promise<CoreSidecar>;
  publicPort: number;
  upstreamPort: number;
  /** True once the app is quitting: nothing is started any more. */
  quitting(): boolean;
  /** The running core, or null while there is none. */
  onCore(core: CoreSidecar | null): void;
  /** The relay, once it took the port. */
  onRelay?(relay: net.Server): void;
  /**
   * The desktop app (ACH-397): when podcode-core cannot be started again, this instead of the relay,
   * since the TypeScript server holds no key of its own there and could not answer the app.
   */
  onGiveUp?(): void;
  log(line: string): void;
  /** Starts tried after an exit before the relay takes over (default 3), and the wait between them. */
  attempts?: number;
  delayMs?: number;
}

/**
 * Keeps the public port answering (ACH-258 L2). When podcode-core exits while the app runs, it is
 * started again on the same ports; when that keeps failing, a plain relay to the TypeScript server
 * takes the port, and the failure is logged. The port never goes dead.
 */
export function watchFrontDoor(first: CoreSidecar, watch: FrontDoorWatch): void {
  const attempts = watch.attempts ?? 3;
  const follow = (core: CoreSidecar) => void core.exited.then(async code => {
    if (watch.quitting()) return;
    watch.onCore(null);
    watch.log(`exited (code ${code}); starting it again`);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (watch.quitting()) return;
      try {
        const next = await watch.start();
        if (watch.quitting()) { await next.stop(); return; }
        watch.onCore(next);
        follow(next);
        return;
      } catch (err) {
        watch.log(`could not start again (${attempt} of ${attempts}): ${(err as Error).message}`);
        if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, watch.delayMs ?? 1000));
      }
    }
    if (watch.quitting()) return;
    if (watch.onGiveUp) {
      watch.log('gave up on podcode-core');
      watch.onGiveUp();
      return;
    }
    // No TypeScript server to relay to (R13c): nothing can answer the port in its place.
    if (watch.upstreamPort === NO_TYPESCRIPT) {
      watch.log(`gave up on podcode-core, and no TypeScript server runs behind it: 127.0.0.1:${watch.publicPort} is not answering`);
      return;
    }
    try {
      const relay = await startRelay(watch.publicPort, watch.upstreamPort);
      watch.onRelay?.(relay);
      watch.log(`gave up on podcode-core; a plain relay passes 127.0.0.1:${watch.publicPort} to the TypeScript server on ${watch.upstreamPort}, so every request is answered by TypeScript`);
    } catch (err) {
      watch.log(`gave up on podcode-core, and the relay could not take 127.0.0.1:${watch.publicPort} either (${(err as Error).message}): the app's port is not answering`);
    }
  });
  follow(first);
}

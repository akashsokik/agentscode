/**
 * The contract-test harness (ACH-256: the Rust migration's R0a; docs/rust-migration/PLAN.md section 5,
 * design in inputs/tests.md (c) with Ivy's corrections in inputs/tests-check.md).
 *
 * A contract test talks to a server only through what any client sees: HTTP, the app's WebSocket, and
 * files in its data folder. Which server is chosen by one variable:
 *
 *   PODCODE_CONTRACT_TARGET = inproc   (default) the TS server built in this process: the same
 *                                       createServer the app runs, without Electron or remote access, no machine paired
 *                           = ts       `node server/index.ts` as a child process: the TS server, black-box
 *                           = rust     PODCODE_RUST_BIN as a child process, started like `ts`
 *                           = url      a server already running: PODCODE_CONTRACT_URL, PODCODE_CONTRACT_KEY,
 *                                       and PODCODE_CONTRACT_HOME for its data folder; no restart or stop
 *
 * Every started server gets a run folder of its own (mkdtemp under the system temp folder; nothing
 * lists that folder, ALL-N39) holding:
 *   home/      HOME for the server, so nothing it reads or writes is the user's own
 *   podcode/   its data folder (PODCODE_HOME)
 *   bin/       claude, codex, orcacode, agy and gh: links to the committed stand-ins in engine/bin/
 *              (ACH-259, ACH-301), with a hub.env giving them this run's engine hub (engine/hub.ts);
 *              first on PATH, so a real engine CLI can never run. They answer the start-up probes
 *              (the 15 s ones in sh, engine/probe.sh), run the turns a test drives through t.engines,
 *              and refuse gh
 * target=rust with core=rust takes PODCODE_CONTRACT_TS_SERVER=none (ACH-446, the R13 gate): podcode-core
 * is started alone, as the front door with no TypeScript server behind it. A stand-in answers where the
 * TypeScript server would listen: every request that reaches it (a route or a bridge still forwarded to
 * TypeScript, an upgrade, the core's own calls) gets a 503 "no TypeScript server behind podcode-core"
 * and a line in the run's typescript-needed.jsonl and in PODCODE_CONTRACT_CORE_LOG, which
 * scripts/contract-core-report.mjs lists.
 *
 * A child server gets a free port the harness picked (with a retry when it was taken meanwhile), the
 * contract key, PODCODE_CONTRACT=1, and no PODCODE_ or AGENTSCODE_ setting of this process. The
 * folder is removed on stop(), unless PODCODE_CONTRACT_KEEP=1.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startEngineHub, STUB_BIN, type EngineHub } from './engine/hub.ts';
import { runPlaceholders } from './normalise.ts';
import { receiveSuperPatch } from '../../shared/superPatch.ts';
import type { SuperState } from '../../shared/types.ts';

export type TargetKind = 'inproc' | 'ts' | 'rust' | 'url';

const KINDS: readonly TargetKind[] = ['inproc', 'ts', 'rust', 'url'];
const ROOT = path.resolve(import.meta.dirname, '..', '..');
/** The engine CLIs the server looks for (config.ts detectEngine): all four always get a stand-in. */
export const ENGINE_BINARIES = ['claude', 'codex', 'orcacode', 'agy'] as const;
/** Other tools a route reaches for: gh (refused, so no test ever calls GitHub) and macOS's security (the usage reader's Keychain stand-in, ACH-304). */
export const OTHER_STUBS = ['gh', 'security'] as const;
/** How long a child server may take to answer /api/health; a ceiling for a loaded machine. */
const START_BUDGET_MS = 60_000;
const START_ATTEMPTS = 5;

export function targetKind(env: NodeJS.ProcessEnv = process.env): TargetKind {
  const kind = (env.PODCODE_CONTRACT_TARGET || 'inproc') as TargetKind;
  if (!KINDS.includes(kind)) throw new Error(`PODCODE_CONTRACT_TARGET must be one of ${KINDS.join(', ')}; got ${kind}.`);
  return kind;
}

/**
 * target=rust only: who serves the core (ACH-340, R11-2). `ts` (the default) is how a build ships:
 * podcode-core is the front door with the TypeScript server behind it. `rust` switches the core to
 * Rust in the run's rust.json (ACH-276); a server that does not take it up fails the start, never a
 * pass measured against TypeScript.
 */
export type CoreKind = 'ts' | 'rust';

/** The header the Rust core puts on every answer of its own, never on one it proxies (ACH-339). */
export const CORE_MARKER = 'x-podcode-core';
/** The Rust core's answer for a core route it does not serve yet (ACH-339). */
export const UNPORTED_ERROR = 'core route not ported';

export function coreKind(env: NodeJS.ProcessEnv = process.env): CoreKind {
  const core = (env.PODCODE_CONTRACT_CORE || 'ts') as CoreKind;
  if (core !== 'ts' && core !== 'rust') throw new Error(`PODCODE_CONTRACT_CORE must be ts or rust; got ${core}.`);
  if (core === 'rust' && targetKind(env) !== 'rust') throw new Error(`PODCODE_CONTRACT_CORE=rust needs PODCODE_CONTRACT_TARGET=rust; got ${targetKind(env)}.`);
  return core;
}

/**
 * Core=rust: the run's rust.json gets front and core on Rust, merged into what the test seeded, so its
 * families (and anything else in it) stay as the test wrote them. The harness explicitly keeps its
 * TS-behind control after ACH-506 changed the app default; no-TS mode supplies the stand-in instead.
 */
export function seedRustCore(data: string): void {
  const file = path.join(data, 'rust.json');
  let seeded: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) seeded = parsed as Record<string, unknown>;
  }
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ server: 'behind', ...seeded, front: 'rust', core: 'rust' })}\n`);
}

/**
 * Core=ts: the run's rust.json says "core": "ts", merged into what the test seeded, unless it names a
 * core itself. Behind podcode-core the core is Rust's by default since R11-11 (ACH-350), so a TypeScript
 * core is now asked for, as a rollback asks for it.
 */
export function seedTsCore(data: string): void {
  const file = path.join(data, 'rust.json');
  let seeded: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) seeded = parsed as Record<string, unknown>;
  }
  if ('core' in seeded) return;
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ ...seeded, core: 'ts' })}\n`);
}

/** PODCODE_CONTRACT_TS_SERVER: `behind` (the default) or `none`, podcode-core alone (ACH-446). */
export type TsServerKind = 'behind' | 'none';

/** The stand-in's answer where the TypeScript server would be (ACH-446). */
export const NO_TS_ERROR = 'no TypeScript server behind podcode-core';

export function tsServerKind(env: NodeJS.ProcessEnv = process.env): TsServerKind {
  const kind = (env.PODCODE_CONTRACT_TS_SERVER || 'behind') as TsServerKind;
  if (kind !== 'behind' && kind !== 'none') throw new Error(`PODCODE_CONTRACT_TS_SERVER must be behind or none; got ${kind}.`);
  if (kind === 'none' && coreKind(env) !== 'rust') throw new Error('PODCODE_CONTRACT_TS_SERVER=none needs PODCODE_CONTRACT_TARGET=rust and PODCODE_CONTRACT_CORE=rust.');
  return kind;
}

/**
 * Where the TypeScript server would listen, under PODCODE_CONTRACT_TS_SERVER=none: every request and
 * upgrade gets a 503 naming its route, and a line `{method, route, needs: "typescript"}` in each log.
 */
async function noTypescript(logs: string[]): Promise<{ port: number; close(): Promise<void> }> {
  const note = (method: string, url: string | undefined) => {
    const route = (url ?? '').split('?')[0];
    const line = `${JSON.stringify({ method, route, needs: 'typescript' })}\n`;
    for (const log of logs) fs.appendFileSync(log, line);
    return JSON.stringify({ error: NO_TS_ERROR, route: `${method} ${route}` });
  };
  const server = http.createServer((req, res) => {
    const body = note(req.method ?? 'GET', req.url);
    req.resume();
    res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' }).end(body);
  });
  server.on('upgrade', (req, socket) => {
    const body = note('WS', req.url);
    socket.end(`HTTP/1.1 503 Service Unavailable\r\ncontent-type: application/json; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/**
 * A 503 "core route not ported" goes on a line of PODCODE_CONTRACT_CORE_LOG, when it is set: the
 * coverage report (scripts/contract-core-report.mjs) lists what each contract file met.
 */
export function noteUnported(method: string, route: string, status: number, json: unknown, env: NodeJS.ProcessEnv = process.env): void {
  const log = env.PODCODE_CONTRACT_CORE_LOG;
  if (!log || status !== 503 || (json as { error?: unknown } | undefined)?.error !== UNPORTED_ERROR) return;
  fs.appendFileSync(log, `${JSON.stringify({ method, route: route.split('?')[0] })}\n`);
}

export interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  /** The body parsed as JSON, or undefined when it is not JSON. */
  json: any;
}

/** A request that did not answer 2xx, from the façade. */
export class ContractHttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(method: string, route: string, result: HttpResult) {
    super(`${method} ${route} answered ${result.status}: ${result.text.slice(0, 300)}`);
    this.status = result.status;
    this.body = result.json ?? result.text;
  }
}

export interface StartOptions {
  /** Disposable static fixtures; TypeScript accepts the override only in gated contract mode. */
  assets?: { dist: string; public: string; demos: string };
  /** Called with the data folder (and the run folder) before the server starts: files to seed. */
  seed?: (home: string, run: string) => void;
  /**
   * More contract-only settings for a child server (ts and rust targets), such as the remote
   * family's PODCODE_CONTRACT_REMOTE_LOOPBACK (ACH-373); names must start with PODCODE_CONTRACT_.
   */
  env?: Record<string, string>;
}

export interface Target {
  kind: TargetKind;
  /** http://127.0.0.1:<port>; it changes on restart() for a child server. */
  base: string;
  /** The server's data folder. */
  home: string;
  /** The run folder: home, data folder, stand-in engines; a place for test files (dir()). */
  run: string;
  /** The user key, sent as x-podcode-user. */
  key: string;
  /** A request with the key; a write also carries this origin, as the app's own page does. */
  http(method: string, route: string, body?: unknown, headers?: Record<string, string>): Promise<HttpResult>;
  /** The app's socket (or another path), signed in the way a browser page is: with a socket ticket. */
  ws(route?: string): Promise<EventStream>;
  /** The manager's verbs as the routes that carry them (tests.md c.6). */
  api: ContractApi;
  /**
   * The run's stub engines (engine/hub.ts, ACH-259): `nextTurn()` hands out each prompt that reaches
   * an engine, for the test to drive; `invocations()` lists every call. Not on a url target.
   */
  engines: EngineHub;
  /** A folder of the run's own, made if missing: for test projects. */
  dir(name: string): string;
  /** This run's folders as the normaliser's placeholders ($DATA, $FILES, $HOME, $RUN, $REPO; normalise.ts). */
  placeholders(): [string, string][];
  /**
   * The browser sign-in code the server printed last (a server with no desktop app prints one at start
   * and the next after each use, server/index.ts). With `after`, waits for one other than that.
   */
  loginCode(after?: string): Promise<string>;
  /** Waits for the server's own async work to settle (GET /__contract/idle). */
  idle(timeoutMs?: number): Promise<void>;
  /** Moves the clock claim leases and quiet hours read (POST /__contract/clock); returns the new now. */
  advanceClock(ms: number): Promise<number>;
  /** Stops the server and starts it again on the same data folder. */
  restart(): Promise<void>;
  stop(): Promise<void>;
  /** The server process's pid, for a child server the harness started (ts, rust); else undefined. */
  readonly pid?: number;
}

// ---- the façade ---------------------------------------------------------------------------------

export class ContractApi {
  private request: Target['http'];
  constructor(request: Target['http']) {
    this.request = request;
  }

  async call(method: string, route: string, body?: unknown): Promise<any> {
    const result = await this.request(method, route, body);
    if (result.status < 200 || result.status >= 300) throw new ContractHttpError(method, route, result);
    return result.json ?? result.text;
  }

  state() { return this.call('GET', '/api/state'); }
  health() { return this.call('GET', '/api/health'); }
  settings(patch: Record<string, unknown>) { return this.call('PATCH', '/api/settings', patch); }
  addProject(input: { path: string; name?: string }) { return this.call('POST', '/api/projects', input); }
  removeProject(id: string) { return this.call('DELETE', `/api/projects/${id}`); }
  setProjectLead(id: string, body: unknown) { return this.call('PATCH', `/api/projects/${id}/lead`, body); }
  createAgent(input: Record<string, unknown>) { return this.call('POST', '/api/agents', input); }
  updateAgent(id: string, patch: Record<string, unknown>) { return this.call('PATCH', `/api/agents/${id}`, patch); }
  removeAgent(id: string, worktree = 'keep') { return this.call('DELETE', `/api/agents/${id}?worktree=${worktree}`); }
  send(id: string, text: string, extra: Record<string, unknown> = {}) { return this.call('POST', `/api/agents/${id}/messages`, { text, ...extra }); }
  stop(id: string) { return this.call('POST', `/api/agents/${id}/stop`); }
  newSession(id: string) { return this.call('POST', `/api/agents/${id}/new-session`); }
  entries(id: string) { return this.call('GET', `/api/agents/${id}/entries`); }
  memory(id: string) { return this.call('GET', `/api/agents/${id}/memory`); }
  createChannel(input: Record<string, unknown>) { return this.call('POST', '/api/channels', input); }
  post(channelId: string, body: Record<string, unknown>) { return this.call('POST', `/api/channels/${channelId}/posts`, body); }
  channelPosts(channelId: string) { return this.call('GET', `/api/channels/${channelId}/posts`); }
  createSuper() { return this.call('POST', '/api/super'); }
  superView() { return this.call('GET', '/api/super'); }
  addIssue(input: Record<string, unknown>) { return this.call('POST', '/api/super/issues', input); }
  updateIssue(id: string, patch: Record<string, unknown>) { return this.call('PATCH', `/api/super/issues/${id}`, patch); }
  removeIssue(id: string) { return this.call('DELETE', `/api/super/issues/${id}`); }
  issueAction(id: string, action: 'move' | 'retry' | 'release' | 'cancel', body: Record<string, unknown> = {}) { return this.call('POST', `/api/super/issues/${id}/${action}`, body); }
  answerSuper(askId: string, body: Record<string, unknown>) { return this.call('POST', `/api/super/asks/${askId}`, body); }
  undoSuper(actionId: string) { return this.call('POST', `/api/super/log/${actionId}/undo`); }
  profile() { return this.call('GET', '/api/profile'); }
  /** An agent's tool call, as its MCP server makes it (`token` is the agent's own). */
  comms(token: string, tool: string, args: Record<string, unknown> = {}) {
    return this.request('POST', '/api/comms', { tool, args }, { Authorization: `Bearer ${token}` });
  }
}

// ---- the app's socket ---------------------------------------------------------------------------

/** One socket: every JSON message it got, in order, and a way to wait for the next that matches. */
export class EventStream {
  readonly socket: WebSocket;
  readonly messages: any[] = [];
  /** Each message as it came, unparsed: the frames byte for byte (ACH-452). */
  readonly raw: string[] = [];
  private waiters: { match: (m: any) => boolean; resolve: (m: any) => void }[] = [];
  /** Set once the socket has closed: its code. */
  closed: number | null = null;

  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on('message', data => {
      let message: unknown;
      try { message = JSON.parse(String(data)); } catch { message = String(data); }
      this.raw.push(String(data));
      this.messages.push(message);
      this.waiters = this.waiters.filter(w => (w.match(message) ? (w.resolve(message), false) : true));
    });
    socket.on('close', code => { this.closed = code; });
  }

  /** The first message (already got, or still to come) that matches. */
  next(match: (message: any) => boolean = () => true, what = 'a socket message', timeoutMs = 20_000): Promise<any> {
    const got = this.messages.find(match);
    if (got !== undefined) return Promise.resolve(got);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs} ms waiting for ${what}.`)), timeoutMs);
      this.waiters.push({ match, resolve: message => { clearTimeout(timer); resolve(message); } });
    });
  }

  /**
   * The SuperAgent's view as a window holds it (ACH-257): the snapshot's, replaced by each `super`
   * event and moved on by each `superPatch` through the app's own reducer (shared/superPatch.ts
   * receiveSuperPatch). Resolves with the first view that matches. A patch the window could not build
   * on (it would fetch GET /api/super again) fails the wait: the server sent a gap.
   */
  async superView(match: (view: SuperState) => boolean, what = 'a SuperAgent view', timeoutMs = 20_000): Promise<SuperState> {
    const deadline = Date.now() + timeoutMs;
    let view: SuperState | null = null;
    for (let seen = 0; ; ) {
      while (seen < this.messages.length) {
        const m = this.messages[seen++];
        if (m?.type === 'snapshot') view = m.data.super;
        else if (m?.type === 'super') view = m.super;
        else if (m?.type === 'superPatch' && view) {
          const next = receiveSuperPatch(view, m);
          if (next === 'refetch') throw new Error(`A superPatch from ${m.from} does not build on the view's version ${view.version}: a window would fetch again.`);
          if (next !== 'stale') view = next;
        } else continue;
        if (view && match(view)) return view;
      }
      const after = this.messages.length;
      await this.next(() => this.messages.length > after, what, Math.max(1, deadline - Date.now()));
    }
  }

  close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise(resolve => { this.socket.once('close', () => resolve()); this.socket.close(); });
  }
}

/** Opens a socket the way the app's page does (web/browserAuth.ts): a one-time ticket as its subprotocol. */
async function openSocket(base: string, request: Target['http'], route: string, origin = base): Promise<EventStream> {
  const ticket = await request('POST', '/api/auth/socket-ticket', { path: route }, { Origin: origin });
  if (ticket.status !== 200 || typeof ticket.json?.ticket !== 'string') throw new Error(`No socket ticket for ${route}: ${ticket.status} ${ticket.text}`);
  const socket = new WebSocket(`${base.replace(/^http/, 'ws')}${route}`, [`podcode-ticket.${ticket.json.ticket}`], { headers: { Origin: origin } });
  // Listening before it opens: the server's first frames can arrive in the same read as the upgrade.
  const stream = new EventStream(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
    socket.once('unexpected-response', (_req, res) => {
      if (res.statusCode === 503 && process.env.PODCODE_CONTRACT_CORE_LOG) fs.appendFileSync(process.env.PODCODE_CONTRACT_CORE_LOG, `${JSON.stringify({ method: 'WS', route: route.split('?')[0] })}\n`);
      reject(new Error(`The socket ${route} was refused: ${res.statusCode}`));
    });
  });
  return stream;
}

// ---- the run folder and the stand-in engines -----------------------------------------------------

export interface Run {
  root: string;
  home: string;
  data: string;
  bin: string;
  /** The stub engines' control socket and invocation log, for this run only. */
  engines: EngineHub;
}

/**
 * A run folder: HOME, data folder and stand-in engines. Each stand-in carries this run's hub in its
 * own script, never in process.env, so two servers in one test process never drive each other's turns.
 */
export async function makeRun(options: { policy?: 'hold' | 'auto' } = {}): Promise<Run> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-contract-'));
  const run = { root, home: path.join(root, 'home'), data: path.join(root, 'podcode'), bin: path.join(root, 'bin'), engines: await startEngineHub({ dir: root, policy: options.policy }) };
  for (const dir of [run.home, run.data, run.bin]) fs.mkdirSync(dir, { recursive: true });
  // Each is a link to the committed stand-in (engine/bin), whose start-up probes answer in sh
  // (engine/probe.sh, ACH-301); a hub.env beside the links gives them this run's hub. Links, not
  // fresh scripts: macOS takes seconds to start a freshly written executable on a loaded machine.
  const env = Object.entries({ ...run.engines.env }).map(([name, value]) => `${name}=${shQuote(value)}; export ${name}`);
  fs.writeFileSync(path.join(run.bin, 'hub.env'), [...env, `PATH=${shQuote(path.dirname(process.execPath))}:"$PATH"; export PATH`, ''].join('\n'));
  for (const name of [...ENGINE_BINARIES, ...OTHER_STUBS]) fs.symlinkSync(path.join(STUB_BIN, name), path.join(run.bin, name));
  return run;
}

/**
 * Gives one run its own stand-in in place of the shared one (say a `gh` that answers a fixture): the
 * link is removed first, so the script lands in the run's bin/ and never in the committed stand-in
 * it linked to (ACH-313). `root` is the run folder, as `seed` gets it.
 */
export function replaceStandIn(root: string, name: string, script: string): string {
  const file = path.join(root, 'bin', name);
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, script, { mode: 0o755 });
  return file;
}

/** The committed stand-ins' bytes, by name: what each run's bin/ links to. */
export function snapshotStandIns(dir = STUB_BIN): Map<string, Buffer> {
  return new Map(fs.readdirSync(dir).map(name => [name, fs.readFileSync(path.join(dir, name))]));
}

/** As this process found them when it loaded the harness. */
const COMMITTED_STAND_INS = snapshotStandIns();

/**
 * A committed stand-in that changed since `committed` was taken was written through a run's link
 * (ACH-313): put back, and an error naming it, so the test that did it fails instead of the checkout
 * keeping a fixture (and every later run in it calling that). Runs in other test processes share
 * the folder, so the run that notices may not be the one that wrote; the message says what to look for.
 */
export function checkStandIns(dir = STUB_BIN, committed = COMMITTED_STAND_INS): void {
  const changed: string[] = [];
  for (const [name, bytes] of committed) {
    const file = path.join(dir, name);
    let now: Buffer | null = null;
    try {
      now = fs.readFileSync(file);
    } catch {
      // removed: put back below
    }
    if (now && now.equals(bytes)) continue;
    fs.writeFileSync(file, bytes, { mode: 0o755 });
    changed.push(name);
  }
  if (changed.length) {
    throw new Error(`The committed stand-in${changed.length > 1 ? 's' : ''} ${changed.map(name => path.join(path.relative(ROOT, dir), name)).join(', ')} changed during a contract run, so a test wrote through a run's bin/ link to ${changed.length > 1 ? 'them' : 'it'}; ${changed.length > 1 ? 'they are' : 'it is'} put back. Give a run its own stand-in with replaceStandIn() (target.ts), which removes the link first.`);
  }
}

/** After a test's seed: its writes stayed in the run. When not, the run is removed and the start fails. */
async function seeded(run: Run, seed: StartOptions['seed']): Promise<void> {
  try {
    seed?.(run.data, run.root);
    checkStandIns();
  } catch (err) {
    await removeRun(run);
    throw err;
  }
}

/** A word for sh, taken literally: single quotes, with any single quote closed, escaped and reopened. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export async function removeRun(run: Run): Promise<void> {
  await run.engines.close();
  if (process.env.PODCODE_CONTRACT_KEEP !== '1') fs.rmSync(run.root, { recursive: true, force: true });
  // Nothing the run did may stay in the checkout's stand-ins (ACH-313).
  checkStandIns();
}

/** A port free just now on 127.0.0.1. Another process may take it before the server does: start() retries. */
export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

function requester(getBase: () => string, key: string): Target['http'] {
  return async (method, route, body, headers = {}) => {
    const base = getBase();
    const isWrite = method !== 'GET' && method !== 'HEAD';
    const raw = Buffer.isBuffer(body) || body instanceof Uint8Array;
    const response = await fetch(`${base}${route}`, {
      method,
      headers: {
        'x-podcode-user': key,
        ...(isWrite ? { Origin: base } : {}),
        ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? (body as Uint8Array) : JSON.stringify(body),
    });
    const text = await response.text();
    let json: unknown;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    noteUnported(method, route, response.status, json);
    return { status: response.status, headers: response.headers, text, json };
  };
}

function common(kind: TargetKind, run: Run | null, key: string, getBase: () => string): Pick<Target, 'http' | 'ws' | 'api' | 'engines' | 'dir' | 'idle' | 'advanceClock'> {
  const http = requester(getBase, key);
  return {
    http,
    get engines(): EngineHub {
      if (!run) throw new Error(`The ${kind} target runs its own engines, not this harness's stubs.`);
      return run.engines;
    },
    ws: (route = '/ws') => openSocket(getBase(), http, route),
    api: new ContractApi(http),
    dir: (name: string) => {
      if (!run) throw new Error(`The ${kind} target has no run folder of this harness's own.`);
      const dir = path.join(run.root, 'files', name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    idle: async (timeoutMs = 10_000) => {
      const result = await http('GET', `/__contract/idle?timeoutMs=${timeoutMs}`);
      if (result.status !== 200) throw new Error(`The server did not settle within ${timeoutMs} ms: ${result.text}`);
    },
    advanceClock: async (ms: number) => {
      const result = await http('POST', '/__contract/clock', { advanceMs: ms });
      if (result.status !== 200) throw new Error(`Could not move the clock: ${result.status} ${result.text}`);
      return result.json.now as number;
    },
  };
}

/** The latest code `read` gives, once it is one other than `after`; fails after a few seconds. */
async function waitForCode(read: () => string, after?: string): Promise<string> {
  const until = Date.now() + 10_000;
  for (;;) {
    const code = read();
    if (code && code !== after) return code;
    if (Date.now() > until) throw new Error(after ? 'The server printed no new sign-in code.' : 'The server printed no sign-in code.');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

// ---- inproc --------------------------------------------------------------------------------------

/**
 * This process's HOME and data folder, set once before the first server module loads: several of them
 * read the data folder at import (config.ts DATA_DIR). Each inproc server still keeps its own data
 * folder (its Store's); this one only takes what those modules write.
 */
let inprocShared: Run | null = null;
async function pinInprocProcess(): Promise<Run> {
  if (inprocShared) return inprocShared;
  // Its stand-ins are only on PATH, for a lookup that misses the engines map: a turn there ends at once.
  inprocShared = await makeRun({ policy: 'auto' });
  process.env.HOME = inprocShared.home;
  process.env.PODCODE_HOME = inprocShared.data;
  delete process.env.AGENTSCODE_HOME;
  process.env.PATH = `${inprocShared.bin}${path.delimiter}${process.env.PATH ?? ''}`;
  const shared = inprocShared;
  // Its hub's socket must not keep the test process alive; the folder goes when the process does.
  process.once('exit', () => { if (process.env.PODCODE_CONTRACT_KEEP !== '1') fs.rmSync(shared.root, { recursive: true, force: true }); });
  return shared;
}

async function startInproc(options: StartOptions): Promise<Target> {
  const shared = await pinInprocProcess();
  const run = await makeRun();
  await seeded(run, options.seed);
  const key = randomBytes(32).toString('hex');
  const [{ Store }, { Hub }, { AgentManager }, { createServer }, { Terminals }, { UsageTracker }, { UserKey }, { ContractClock, contractClockStart }, { MachineStore, plainSealer }, { Machines }, { linkMachines }, { writeBridgeToken }] = await Promise.all([
    import('../../server/store.ts'), import('../../server/hub.ts'), import('../../server/manager.ts'), import('../../server/app.ts'),
    import('../../server/terminals.ts'), import('../../server/usage.ts'), import('../../server/userAuth.ts'), import('../../server/contract.ts'),
    import('../../server/machineStore.ts'), import('../../server/machines.ts'), import('../../server/pairedMail.ts'), import('../../server/browserBridge.ts'),
  ]);
  // This run's stand-ins, by absolute path: never a real engine, wherever this process's PATH points,
  // and each server's turns reach its own hub (t.engines).
  const hubEngines = run.engines.engines();
  const engines = Object.fromEntries(Object.entries(hubEngines).map(([kind, info]) => [kind, { ...info, path: path.join(run.bin, path.basename(info.path!)) }])) as typeof hubEngines;
  let base = '';
  let server: import('node:http').Server | null = null;
  let manager: InstanceType<typeof AgentManager> | null = null;
  // Every connection, upgraded sockets included (closeAllConnections misses those), so stop() ends them all.
  const sockets = new Set<import('node:net').Socket>();
  let terminals: InstanceType<typeof Terminals> | null = null;
  let machines: InstanceType<typeof Machines> | null = null;
  // PODCODE_CONTRACT_CLOCK_MS: where this run's clock starts, as the child servers take it (ACH-441).
  const clock = new ContractClock(contractClockStart(options.env ?? {}));
  let latestCode = '';
  const boot = async () => {
    const store = new Store(run.data);
    store.load();
    const hub = new Hub();
    // PODCODE_CONTRACT_IDLE_MS: a shorter idle close, as the child servers take it (ACH-416).
    const idleMs = Number(options.env?.PODCODE_CONTRACT_IDLE_MS);
    manager = new AgentManager(store, hub, engines, { claimClock: clock.now, clock: clock.now, ...(idleMs > 0 ? { idleProcessMs: idleMs } : {}) });
    manager.init();
    // No model discovery here: the Claude probe's 45 s timeout (models.ts) would hold this test
    // process open long after its tests. The ts target, a whole server, still runs it at start.
    const m = manager;
    const t = new Terminals(id => m.project(id));
    terminals = t;
    const usage = new UsageTracker(() => m.engineInfo(), {});
    // As server/index.ts does without a desktop app: a sign-in code now, and the next after each use.
    const auth = new UserKey(key);
    latestCode = auth.newLoginCode();
    auth.onLoginUsed = () => { latestCode = auth.newLoginCode(); };
    // Paired machines as server/index.ts has them without the desktop app: none paired, so nothing
    // connects, but the routes and the state's `machines` list are the same as a child server's.
    const machineStore = new MachineStore(store.dataDir, plainSealer);
    machineStore.load();
    machines = new Machines({
      store: machineStore,
      hub,
      local: { snapshot: () => m.snapshot(), terminals: () => t.list(), busy: ids => t.busy(ids) },
      localNetwork: async () => 'unknown',
    });
    linkMachines(m, machines);
    // ACH-456: update preflights use the same disposable build stamp as the served page.
    m.buildInfo = () => {
      try { return options.assets ? JSON.parse(fs.readFileSync(path.join(options.assets.dist, 'build.json'), 'utf8')) : null; }
      catch { return null; }
    };
    // As server/index.ts does without a desktop app: a bridge token in the data folder for main (ACH-445).
    const bridgeToken = writeBridgeToken(store.dataDir);
    server = createServer(m, hub, { assetRoots: options.assets, distDir: options.assets?.dist, terminals: t, usage, auth, machines, bridgeToken, contract: { clock, tick: () => m.superTick(), idle: () => m.idle(), pending: () => m.pendingWork() } });
    machines.start();
    const s = server;
    s.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    await new Promise<void>((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', () => resolve()); });
    base = `http://127.0.0.1:${(s.address() as net.AddressInfo).port}`;
    // The push guard's pre-push asks its server about an approved push's token. The manager wrote it
    // for the configured port (config.ts PUBLIC_PORT: 4320 in a test process, where the user's own
    // PodCode may be listening), before this server had a port; point it at this one (ACH-294).
    const { installPushGuard } = await import('../../server/pushGuard.ts');
    installPushGuard(path.join(run.data, 'git-hooks'), { url: base });
  };
  const halt = async () => {
    // The shells it started end with it, as a child server's do with its process group.
    terminals?.closeAll();
    terminals = null;
    machines?.close();
    machines = null;
    const s = server;
    server = null;
    if (s) {
      const closed = new Promise<void>(resolve => s.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await closed;
    }
    await manager?.shutdown?.();
    manager = null;
  };
  await boot();
  return {
    kind: 'inproc', get base() { return base; }, home: run.data, run: run.root, key,
    ...common('inproc', run, key, () => base),
    // HOME is this process's, pinned once for every inproc server (pinInprocProcess).
    placeholders: () => [...runPlaceholders({ root: run.root, home: shared.home, data: run.data }, ROOT), ...runPlaceholders({ root: shared.root, home: shared.home, data: shared.data }, ROOT)],
    loginCode: (after?: string) => waitForCode(() => latestCode, after),
    restart: async () => { await halt(); await boot(); },
    stop: async () => { await halt(); await removeRun(run); },
  };
}

// ---- ts and rust: a child server -----------------------------------------------------------------

/** This process's environment without anything that would change the child server's paths or mode. */
export function childEnv(run: Run, port: number, key: string, assets?: StartOptions['assets'], extra: StartOptions['env'] = {}): NodeJS.ProcessEnv {
  for (const name of Object.keys(extra)) if (!name.startsWith('PODCODE_CONTRACT_')) throw new Error(`StartOptions.env takes contract settings only (PODCODE_CONTRACT_*), not ${name}.`);
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(PODCODE|AGENTSCODE)_/.test(name)));
  for (const name of ['NODE_TEST_CONTEXT', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) delete env[name];
  return {
    ...env,
    PORT: String(port),
    HOME: run.home,
    PODCODE_HOME: run.data,
    PATH: `${run.bin}${path.delimiter}${process.env.PATH ?? ''}`,
    PODCODE_CONTRACT: '1',
    PODCODE_CONTRACT_KEY: key,
    // The usage readers' stand-ins (ACH-304): macOS's security tool, and Claude's usage endpoint on the hub.
    PODCODE_CONTRACT_SECURITY: path.join(run.bin, 'security'),
    PODCODE_CONTRACT_CLAUDE_USAGE_URL: run.engines.claudeUsageUrl,
    // ACH-456: the spawner supplies explicit roots even when the TS server is absent.
    PODCODE_ASSET_ROOTS: JSON.stringify(assets ?? { dist: path.join(ROOT, 'dist'), public: path.join(ROOT, 'public'), demos: path.join(ROOT, 'docs/demos') }),
    ...extra,
  };
}

function command(kind: 'ts' | 'rust'): { file: string; args: string[] } {
  if (kind === 'ts') return { file: process.execPath, args: [path.join(ROOT, 'server', 'index.ts')] };
  const bin = process.env.PODCODE_RUST_BIN;
  if (!bin) throw new Error('PODCODE_CONTRACT_TARGET=rust needs PODCODE_RUST_BIN: the Rust server binary to start.');
  // A missing or stale path fails the run with what to do, never a skip or a spawn error mid-suite (ACH-300).
  try {
    fs.accessSync(bin, fs.constants.X_OK);
  } catch {
    throw new Error(`PODCODE_RUST_BIN=${bin} is not an executable file. Build it first: (cd rust && cargo build --release -p podcode-core), then PODCODE_RUST_BIN=${path.join(ROOT, 'rust', 'target', 'release', 'podcode-core')}.`);
  }
  return { file: bin, args: [] };
}

/** Core=rust: whether the server's own /api/health came from the Rust core, by its marker. */
async function rustCoreAnswers(base: string): Promise<boolean> {
  try {
    const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2_000) });
    await response.arrayBuffer();
    return response.headers.get(CORE_MARKER) === 'rust';
  } catch {
    return false;
  }
}

/**
 * Core=rust: the Rust core answers /api/health on its own, so the TypeScript server behind it may not
 * be listening yet, nor have written what it writes at start (the browser bridge's token for a main it
 * did not start, browserBridge.ts writeBridgeToken). Whatever stays in its lane waits for it. A route
 * probe kept drifting as the lanes moved into the core: /api/machines answered TypeScript's 401 until
 * ACH-483 made it the core's, and then this returned before TypeScript had started (ACH-501). So it
 * reads TypeScript's own start line instead, which it prints once it listens (server/index.ts "PodCode
 * is open at ..., served on internal port N"), in this start's part of the log.
 */
function typescriptListening(log: string, marker: string): boolean {
  const said = fs.readFileSync(log, 'utf8').split(marker)[1] ?? '';
  // Or the core says none runs behind it (rust.json "server": "none", ACH-447): nothing to wait for.
  return /PodCode is open at http:\/\/localhost:\d+ .*, served on internal port \d+/.test(said) || /podcode-core: no TypeScript server behind the front door/.test(said);
}

async function healthy(base: string): Promise<boolean> {
  try {
    const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2_000) });
    return response.status === 200;
  } catch {
    return false;
  }
}

/**
 * target=rust: the route families PODCODE_CONTRACT_FAMILIES names (comma-separated, say `terminals`)
 * are switched to Rust in the run's rust.json, with the front door (docs/rust-migration/PLAN.md 4.6),
 * unless the test seeded its own. Without it, every family stays on TypeScript, as a build ships.
 */
export function seedRustFamilies(data: string, families = process.env.PODCODE_CONTRACT_FAMILIES ?? ''): void {
  const names = families.split(',').map(name => name.trim()).filter(Boolean);
  const file = path.join(data, 'rust.json');
  if (!names.length || fs.existsSync(file)) return;
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ front: 'rust', families: Object.fromEntries(names.map(name => [name, 'rust'])) })}\n`);
}

async function startChild(kind: 'ts' | 'rust', options: StartOptions): Promise<Target> {
  const run = await makeRun();
  await seeded(run, options.seed);
  const core = coreKind();
  if (kind === 'rust') seedRustFamilies(run.data);
  if (core === 'rust') seedRustCore(run.data);
  else seedTsCore(run.data);
  const key = randomBytes(32).toString('hex');
  const log = path.join(run.root, 'server.log');
  let child: ChildProcess | null = null;
  let base = '';
  // ACH-446: podcode-core alone, a stand-in where the TypeScript server would listen.
  const alone = kind === 'rust' && tsServerKind() === 'none';
  const standIn = alone ? await noTypescript([path.join(run.root, 'typescript-needed.jsonl'), ...(process.env.PODCODE_CONTRACT_CORE_LOG ? [process.env.PODCODE_CONTRACT_CORE_LOG] : [])]) : null;

  const launch = async () => {
    for (let attempt = 1; attempt <= START_ATTEMPTS; attempt++) {
      const port = await freePort();
      const out = fs.openSync(log, 'a');
      fs.writeSync(out, `--- start ${attempt} on port ${port}\n`);
      const { file, args } = command(kind);
      // Alone: the server mode as always, told the stand-in's port instead of starting TypeScript (a contract run only).
      const env = childEnv(run, port, key, options.assets, { ...options.env, ...(standIn ? { PODCODE_CONTRACT_UPSTREAM: String(standIn.port) } : {}) });
      // podcode-core also gets a pipe whose end tells it this process is gone, however it went: a
      // report's timeout SIGKILLs it, a test may never reach stop() (ACH-495).
      if (kind === 'rust') env.PODCODE_CONTRACT_PARENT_FD = '3';
      const started = spawn(file, args, { cwd: ROOT, env, detached: true, stdio: kind === 'rust' ? ['ignore', out, out, 'pipe'] : ['ignore', out, out] });
      (started.stdio[3] as net.Socket | null | undefined)?.unref();
      track(started);
      fs.closeSync(out);
      let exited: number | null = null;
      started.once('exit', code => { exited = code ?? -1; });
      const url = `http://127.0.0.1:${port}`;
      const until = Date.now() + START_BUDGET_MS;
      while (exited === null && Date.now() < until && !(await healthy(url))) await new Promise(resolve => setTimeout(resolve, 100));
      if (exited === null && Date.now() < until) {
        if (core === 'rust' && !(await rustCoreAnswers(url))) {
          kill(started);
          throw new Error(`core not active: PODCODE_CONTRACT_CORE=rust, but /api/health at ${url} has no ${CORE_MARKER}: rust header, so the Rust core is not serving (ACH-339). Build a podcode-core that takes up "core": "rust" in rust.json.`);
        }
        while (core === 'rust' && !standIn && exited === null && Date.now() < until && !typescriptListening(log, `--- start ${attempt} on port ${port}`)) await new Promise(resolve => setTimeout(resolve, 100));
        if (core === 'rust' && !standIn && (exited !== null || Date.now() >= until)) {
          kill(started);
          throw new Error(`The TypeScript server behind the Rust core did not answer within ${START_BUDGET_MS / 1000} s. Its output:\n${fs.readFileSync(log, 'utf8').slice(-3000)}`);
        }
        child = started;
        base = url;
        return;
      }
      const said = fs.readFileSync(log, 'utf8');
      if (exited === null) {
        kill(started);
        throw new Error(`The ${kind} server did not answer /api/health within ${START_BUDGET_MS / 1000} s. Its output:\n${said.slice(-3000)}`);
      }
      // Taken between freePort() and the server's listen: try another.
      if (/is busy|EADDRINUSE/.test(said.split(`--- start ${attempt} on port ${port}`)[1] ?? '')) continue;
      throw new Error(`The ${kind} server exited with ${exited} before it answered. Its output:\n${said.slice(-3000)}`);
    }
    throw new Error(`The ${kind} server found no free port in ${START_ATTEMPTS} tries.`);
  };

  const halt = async () => {
    const running = child;
    child = null;
    if (running) await stopProcess(running);
  };

  await launch();
  return {
    kind, get base() { return base; }, get pid() { return child?.pid; }, home: run.data, run: run.root, key,
    ...common(kind, run, key, () => base),
    placeholders: () => runPlaceholders(run, ROOT),
    loginCode: (after?: string) => waitForCode(() => [...fs.readFileSync(log, 'utf8').matchAll(/\/login\?code=([A-Za-z0-9_-]+)/g)].at(-1)?.[1] ?? '', after),
    restart: async () => { await halt(); await launch(); },
    stop: async () => { await halt(); await standIn?.close(); await removeRun(run); },
  };
}

function kill(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  try { process.kill(-child.pid!, signal); } catch { /* already gone */ }
}

/**
 * The child servers still running (ACH-495). One a test never stopped (it threw before its try, or
 * the run ends with --test-force-exit) goes, its whole group, when this process exits.
 */
const running = new Set<ChildProcess>();
process.on('exit', () => { for (const child of running) kill(child, 'SIGKILL'); });

function track(child: ChildProcess): void {
  running.add(child);
  child.once('exit', () => running.delete(child));
}

/** The whole process group: the server and anything it started (stand-in engines, shells). TERM, then KILL. */
async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) { kill(child, 'SIGKILL'); return; }
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  kill(child, 'SIGTERM');
  const timer = new Promise<'late'>(resolve => setTimeout(() => resolve('late'), 5_000));
  if ((await Promise.race([exited, timer])) === 'late') {
    kill(child, 'SIGKILL');
    await exited;
  }
  // Anything left in the group (a shell a terminal started) goes too.
  kill(child, 'SIGKILL');
}

// ---- url -------------------------------------------------------------------------------------------

function attach(): Target {
  const base = process.env.PODCODE_CONTRACT_URL;
  const key = process.env.PODCODE_CONTRACT_KEY;
  if (!base || !key) throw new Error('PODCODE_CONTRACT_TARGET=url needs PODCODE_CONTRACT_URL and PODCODE_CONTRACT_KEY.');
  const home = process.env.PODCODE_CONTRACT_HOME ?? '';
  return {
    kind: 'url', base: base.replace(/\/$/, ''), home, run: '', key,
    ...common('url', null, key, () => base.replace(/\/$/, '')),
    placeholders: () => (home ? [[home, '$DATA']] : []),
    loginCode: async () => { throw new Error('A url target\'s sign-in codes are printed where it was started.'); },
    restart: async () => { throw new Error('A url target cannot be restarted by the harness.'); },
    stop: async () => {},
  };
}

// ---- start -----------------------------------------------------------------------------------------

/** Starts (or, for url, attaches to) the server PODCODE_CONTRACT_TARGET names. */
export async function start(options: StartOptions = {}): Promise<Target> {
  const kind = targetKind();
  // PODCODE_CONTRACT_CORE is checked for every target, so core=rust with another target fails here
  // rather than being silently ignored (ACH-340 review L1).
  coreKind();
  tsServerKind();
  if (kind === 'url') {
    if (options.seed) throw new Error('A url target cannot be seeded by the harness: seed it before it starts.');
    return attach();
  }
  if (kind === 'inproc') return startInproc(options);
  return startChild(kind, options);
}

/** Whether the target in use runs in this process (some checks only make sense against a child). */
export const inProcess = () => targetKind() === 'inproc';

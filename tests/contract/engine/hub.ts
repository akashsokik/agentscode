// The test's side of the stub engines (ACH-259, R0b in docs/rust-migration/PLAN.md).
//
// startEngineHub() opens the control socket that tests/contract/engine/stub.mjs connects to. A server
// under test (TypeScript or Rust, unchanged) finds the stubs first on PATH and spawns them as its
// engines. Each prompt that reaches a stub becomes a StubTurn the test drives:
//
//   const hub = await startEngineHub();
//   // start the server with hub.env and PATH = hub.path()
//   const turn = await hub.nextTurn({ engine: 'agy' });
//   await turn.tool('Read', { file_path: 'store.ts' });   // activity "Reading store.ts"
//   const { allowed } = await turn.ask('Bash', { command: 'rm -rf build' });   // an approval
//   await turn.complete('Done.');
//
// Each command resolves once the stub has written it to the server (and, for ask, once the server
// answered), so a test can await the server's state right after. Tool names are PodCode's (Claude
// Code's): the agy stub maps them to agy's own names, so one test drives either engine.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { EngineInfo, EngineKind } from '../../../shared/types.ts';

/** The folder of stub executables (claude, codex, orcacode, agy) to put first on PATH. */
export const STUB_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin');

/** Each engine's executable name, as server/config.ts's detectEngine looks it up. */
export const STUB_BINARIES: Record<EngineKind, string> = { claude: 'claude', codex: 'codex', orcacode: 'orcacode', antigravity: 'agy' };

/** The version detectEngine reads from the stubs' `--version` (99.0.0-podcode-stub): above every engine's minimum (shared/engines.ts). */
export const STUB_VERSION = '99.0.0';

/** The one model each stub lists. */
export const STUB_MODEL = 'stub-model';

/** A stub engine process, as it announced itself. */
export interface StubProcess {
  engine: string;
  protocol: 'acp' | 'claude-stream-json';
  argv: string[];
  cwd: string;
  pid: number;
  /** Names of its TOKEN, PODCODE and FAKE_ environment variables (never their values). */
  env: string[];
  /** claude: the session it was started for; resumed when the server passed --resume. */
  sessionId?: string;
  resumed?: boolean;
}

/** One stub invocation, from the log: every probe and every engine start. */
export interface StubInvocation {
  engine: string;
  argv: string[];
  cwd: string;
  pid: number;
  env: string[];
}

export interface TurnMatch {
  /** agy, claude, codex or orcacode (the executable's name). */
  engine?: string;
  sessionId?: string;
  /** The agent's comms token (PODCODE_TOKEN in the MCP config the server passed). */
  token?: string;
  /** Matched against the prompt text the engine received. */
  text?: string | RegExp;
  where?: (turn: StubTurn) => boolean;
}

export interface ToolOptions {
  /** The tool's result text; 'ok' by default. */
  output?: string;
  /** false: the call failed. */
  ok?: boolean;
}

export interface ToolResult {
  id: string;
  /** claude: a PreToolUse hook denied it (the server's file and push guards). */
  denied?: boolean;
  reason?: string;
  /** claude: mid-turn mail the server put in the result (PostToolUse additionalContext, ACH-149). */
  mail?: string[];
}

export interface AskResult {
  allowed: boolean;
  /** agy: the option the server chose (allow_once, allow_always, reject_once or cancelled); claude: allow or deny. */
  option: string;
  message?: string;
}

export interface UsageReport {
  /** Context tokens in use now. */
  used?: number;
  /** The model's context window. */
  size?: number;
  /** The turn's token counts, reported with its end. */
  input?: number;
  output?: number;
}

/** How a turn was stopped: see StubTurn.cancelled. */
export type StopKind = 'cancel' | 'interrupt' | 'closed' | 'exited';

interface Connection {
  socket: net.Socket;
  hello: StubProcess | null;
  /** Commands sent to this stub and not yet acked, by command id. */
  acks: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  turns: StubTurn[];
}

/** A prompt that reached a stub engine: the turn the test drives until complete(), fail() or crash(). */
export class StubTurn {
  readonly id: string;
  readonly engine: string;
  readonly sessionId: string;
  /** The session was new (agy session/new; claude with no --resume), so the prompt carries the full instructions. */
  readonly fresh: boolean;
  readonly token: string | null;
  readonly cwd: string;
  /** agy: the session options the server set (mode, model, thought_level); claude: model and permission mode. */
  readonly options: Record<string, string | null>;
  readonly prompt: string;
  readonly images: number;
  readonly process: StubProcess | null;
  /** Mid-turn mail the server delivered into this turn's tool results (claude). */
  readonly mail: string[] = [];
  /**
   * Resolves when the server stops the turn, with how: agy's session/cancel (cancel), claude's
   * interrupt control request (interrupt), the server closing the engine's stdin mid-turn (closed:
   * the TS server's user stop retires a Claude process this way), or the process dying (exited).
   */
  readonly cancelled: Promise<StopKind>;
  ended = false;
  private onCancel!: (how: StopKind) => void;
  private readonly send: (op: string, args: Record<string, unknown>) => Promise<unknown>;

  constructor(fields: { id: string; engine: string; sessionId: string; fresh: boolean; token: string | null; cwd: string; options: Record<string, string | null>; prompt: string; images: number; process: StubProcess | null }, send: (op: string, args: Record<string, unknown>) => Promise<unknown>) {
    this.id = fields.id;
    this.engine = fields.engine;
    this.sessionId = fields.sessionId;
    this.fresh = fields.fresh;
    this.token = fields.token;
    this.cwd = fields.cwd;
    this.options = fields.options;
    this.prompt = fields.prompt;
    this.images = fields.images;
    this.process = fields.process;
    this.send = send;
    this.cancelled = new Promise(resolve => { this.onCancel = resolve; });
  }

  /** @internal The server stopped the turn, or its process went away. */
  markCancelled(how: StopKind): void {
    if (this.ended && how === 'exited') return;
    this.ended = true;
    this.onCancel(how);
  }

  /** Streamed reply text: a transcript entry (agy: chunks of one entry until a tool call). */
  async say(text: string): Promise<void> { await this.send('say', { text }); }

  /** A thought: the agent's activity becomes "Thinking". */
  async think(text?: string): Promise<void> { await this.send('think', text === undefined ? {} : { text }); }

  /** A tool call that runs and finishes, under PodCode's tool names (Read, Write, Edit, Bash, mcp__podcode__*). */
  async tool(name: string, input: Record<string, unknown> = {}, options: ToolOptions = {}): Promise<ToolResult> {
    return await this.send('tool', { name, input, ...options }) as ToolResult;
  }

  /** A tool call that needs the server's approval; resolves with the server's answer (an approval in the app, or a rule). */
  async ask(name: string, input: Record<string, unknown> = {}, options: Pick<ToolOptions, 'output'> = {}): Promise<AskResult> {
    return await this.send('ask', { name, input, ...options }) as AskResult;
  }

  /** Context and token usage, as the engine reports it. */
  async usage(report: UsageReport): Promise<void> { await this.send('usage', { ...report }); }

  /**
   * Ends the turn as done, with an optional last reply. costUsd (claude only, ACH-576): the result's
   * total_cost_usd, what the turn cost; 0 otherwise.
   */
  async complete(reply?: string, options: { stopReason?: string; costUsd?: number } = {}): Promise<void> {
    await this.send('complete', { ...(reply === undefined ? {} : { reply }), ...options });
    this.ended = true;
  }

  /** Ends the turn with an engine error. */
  /** Ends the turn with an engine error; costUsd (claude only, ACH-576) as complete's. */
  async fail(message?: string, options: { costUsd?: number } = {}): Promise<void> {
    await this.send('fail', { ...(message === undefined ? {} : { message }), ...options });
    this.ended = true;
  }

  /** The engine process dies mid-turn. */
  async crash(code = 1): Promise<void> {
    await this.send('crash', { code });
    this.ended = true;
  }
}

export interface EngineHub {
  /** The stub executables' folder. */
  readonly bin: string;
  /** Environment for the server under test (spread it into the child's env, or process.env in-process). */
  readonly env: Record<string, string>;
  /** Every stub engine process that connected, in order. */
  readonly processes: StubProcess[];
  /** Every turn so far, in order, driven or not. */
  readonly turns: StubTurn[];
  /** The next turn matching, oldest first; each turn is handed out once. Rejects after timeoutMs. */
  nextTurn(match?: TurnMatch, timeoutMs?: number): Promise<StubTurn>;
  /** A PATH with the stubs first, then node's folder and the system's, never a real engine's. */
  path(): string;
  /** The engines map for a server built in-process (AgentManager's third argument). */
  engines(): Record<EngineKind, EngineInfo>;
  /** Every stub invocation so far: probes, turns, refusals. */
  invocations(): StubInvocation[];
  /**
   * What the usage readers find (ACH-304): the Keychain items the `security` stand-in answers with,
   * codex app-server's and `agy usage --json`'s answers, and Claude's usage endpoint's. Each given key
   * replaces that one; null removes it (the reader then sees nothing, as with no login).
   */
  usage(fixtures: UsageFixtures): void;
  /**
   * How long an engine's process stays after the server ended it (stdin closed, SIGTERM) before it
   * exits: its close window made long and fixed (ACH-459, ACH-N295). null: the usual 20 ms. Read as
   * each process ends, so it applies to processes already running. Keep it under the 4 s after
   * which TypeScript and engine-host kill an engine.
   */
  linger(engine: 'agy' | 'codex', ms: number | null): void;
  /** The loopback stand-in for Claude's usage endpoint, for the server's PODCODE_CONTRACT_CLAUDE_USAGE_URL. */
  readonly claudeUsageUrl: string;
  /** The requests Claude's usage stand-in got: whether each carried a bearer token (never its value). */
  readonly claudeUsageRequests: { bearer: boolean }[];
  /** Closes the socket; stubs still running exit. */
  close(): Promise<void>;
}

export interface UsageFixtures {
  /** Keychain items by service name ("Claude Code-credentials"); null removes one. */
  keychain?: Record<string, string | null>;
  /** codex app-server: the rateLimits result, or an error message; initError fails initialize; askClock asks the reader for the time first; exitEarly exits. */
  codex?: { result?: unknown; error?: string; initError?: string; askClock?: boolean; exitEarly?: boolean } | null;
  /** `agy usage --json`: what it prints and its exit code. */
  agy?: { stdout?: unknown; stderr?: string; exit?: number } | null;
  /** Claude's usage endpoint: the status and JSON body it answers with (404 while unset). */
  claude?: { status?: number; body?: unknown } | null;
}

export interface EngineHubOptions {
  /** Where the invocation log goes; a fresh folder when not given. The socket always goes in a short /tmp folder. */
  dir?: string;
  /** hold (default): turns wait for the test. auto: each turn ends at once with `reply`. */
  policy?: 'hold' | 'auto';
  reply?: string;
}

/** Where every hub's socket folder is made: short, because a unix socket path is capped near 104 bytes on macOS. */
const SOCKET_PARENT = process.platform === 'win32' ? os.tmpdir() : '/tmp';
const SOCKET_PREFIX = 'pce-';
/** A socket folder younger than this may belong to a hub still starting: never swept. */
const STALE_AFTER_MS = 60_000;
let swept = false;
/** What a hub ever puts in its socket folder: the socket, and its log when it was given no folder. */
const HUB_FILES = new Set(['ctl.sock', 'engine-invocations.jsonl']);

/**
 * Removes socket folders that hubs in processes now gone left behind (one killed before its exit
 * handler ran). Owners are told apart by asking the socket: a live hub accepts, a dead one refuses or
 * has no socket. Folders younger than a minute are left alone (their hub may not listen yet), and so is
 * any folder holding something other than a hub's own files. Runs once per process, in the
 * background. It lists /tmp, never the user's temp folder (ALL-N39).
 */
export async function sweepStaleSockets(parent = SOCKET_PARENT, olderThanMs = STALE_AFTER_MS): Promise<string[]> {
  let names: string[];
  try { names = fs.readdirSync(parent).filter(name => name.startsWith(SOCKET_PREFIX)); } catch { return []; }
  const removed: string[] = [];
  for (const name of names) {
    const dir = path.join(parent, name);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(dir); } catch { continue; }
    if (!stat.isDirectory() || Date.now() - stat.mtimeMs < olderThanMs) continue;
    // Only a hub's own folder: nothing in it but its socket and its log. Anything else is not ours.
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { continue; }
    if (!entries.every(entry => HUB_FILES.has(entry))) continue;
    if (await listening(path.join(dir, 'ctl.sock'))) continue;
    fs.rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}

/** Whether a hub still answers on this socket. */
function listening(socketPath: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.createConnection(socketPath);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

export async function startEngineHub(options: EngineHubOptions = {}): Promise<EngineHub> {
  if (!swept) {
    swept = true;
    void sweepStaleSockets().catch(() => undefined);
  }
  // A folder made here, never a listing of the temp folder (ALL-N39).
  const socketDir = fs.mkdtempSync(path.join(SOCKET_PARENT, SOCKET_PREFIX));
  // A hub nobody closes (a run kept for the whole process) still takes its folder when the process ends.
  const removeOnExit = () => fs.rmSync(socketDir, { recursive: true, force: true });
  process.once('exit', removeOnExit);
  const socketPath = path.join(socketDir, 'ctl.sock');
  const logDir = options.dir ?? socketDir;
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, 'engine-invocations.jsonl');
  const policy = options.policy ?? 'hold';
  const processes: StubProcess[] = [];
  const turns: StubTurn[] = [];
  const unclaimed: StubTurn[] = [];
  const waiters: { match: TurnMatch; resolve: (turn: StubTurn) => void }[] = [];
  const byId = new Map<string, StubTurn>();
  const connections = new Set<Connection>();
  let nextCommand = 0;

  const matches = (turn: StubTurn, match: TurnMatch) =>
    (match.engine === undefined || turn.engine === match.engine)
    && (match.sessionId === undefined || turn.sessionId === match.sessionId)
    && (match.token === undefined || turn.token === match.token)
    && (match.text === undefined || (typeof match.text === 'string' ? turn.prompt.includes(match.text) : match.text.test(turn.prompt)))
    && (match.where === undefined || match.where(turn));

  const offer = (turn: StubTurn) => {
    const index = waiters.findIndex(w => matches(turn, w.match));
    if (index === -1) return void unclaimed.push(turn);
    const [waiter] = waiters.splice(index, 1);
    waiter.resolve(turn);
  };

  const server = net.createServer(socket => {
    const connection: Connection = { socket, hello: null, acks: new Map(), turns: [] };
    const { acks } = connection;
    connections.add(connection);
    const send = (turnId: string) => (op: string, args: Record<string, unknown>) => new Promise<unknown>((resolve, reject) => {
      const id = ++nextCommand;
      acks.set(id, { resolve, reject });
      if (socket.destroyed) {
        acks.delete(id);
        return reject(new Error(`The stub engine for turn ${turnId} has exited.`));
      }
      // A turn the hub already saw end (the server stopped it, or its process went) is told so here,
      // as the stub would say it: its process may be going, and a write to it can fail later with
      // EPIPE, which is not the turn's answer.
      if (connection.turns.some(turn => turn.id === turnId && turn.ended)) {
        acks.delete(id);
        return reject(new Error(`turn ${turnId} has already ended`));
      }
      socket.write(`${JSON.stringify({ t: 'cmd', id, turn: turnId, op, args })}\n`, error => {
        if (!error || !acks.has(id)) return;
        // The stub went away between the check above and the write: it has exited.
        acks.delete(id);
        reject(new Error(`The stub engine for turn ${turnId} has exited.`));
      });
    });
    readline.createInterface({ input: socket }).on('line', line => {
      let message: Record<string, unknown>;
      try { message = JSON.parse(line) as Record<string, unknown>; } catch { return; }
      switch (message.t) {
        case 'hello': {
          const { t: _t, ...hello } = message;
          connection.hello = hello as unknown as StubProcess;
          processes.push(connection.hello);
          return;
        }
        case 'prompt': {
          const turn = new StubTurn({
            id: String(message.turn),
            engine: String(message.engine),
            sessionId: String(message.sessionId),
            fresh: message.fresh === true,
            token: typeof message.token === 'string' ? message.token : null,
            cwd: String(message.cwd),
            options: (message.options ?? {}) as Record<string, string | null>,
            prompt: String(message.text ?? ''),
            images: Number(message.images ?? 0),
            process: connection.hello,
          }, send(String(message.turn)));
          turns.push(turn);
          connection.turns.push(turn);
          byId.set(turn.id, turn);
          if (policy === 'auto') void turn.complete(options.reply ?? 'Done.').catch(() => undefined);
          else offer(turn);
          return;
        }
        case 'cancel':
          byId.get(String(message.turn))?.markCancelled(message.how === 'interrupt' || message.how === 'closed' ? message.how : 'cancel');
          return;
        case 'mail':
          byId.get(String(message.turn))?.mail.push(String(message.text));
          return;
        case 'ack': {
          const waiter = acks.get(Number(message.id));
          acks.delete(Number(message.id));
          if (!waiter) return;
          if (typeof message.error === 'string') waiter.reject(new Error(message.error));
          else waiter.resolve(message.result);
          return;
        }
        default:
          return;
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      connections.delete(connection);
      // A turn whose process went away without ending it was cut (a crash, a kill).
      for (const turn of connection.turns) if (!turn.ended) turn.markCancelled('exited');
      // Commands to this stub, now gone, never get an ack: fail them rather than hang the test.
      for (const [id, waiter] of acks) {
        acks.delete(id);
        waiter.reject(new Error('The stub engine exited before answering.'));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  // A hub nobody closed (a shared run's) never keeps the test process alive; a test waiting on a
  // turn has its own timer.
  server.unref();

  // The usage readers' fixtures (hub.usage) and Claude's usage endpoint stand-in, on loopback (ACH-304).
  const usageDir = path.join(logDir, 'usage');
  fs.mkdirSync(path.join(usageDir, 'keychain'), { recursive: true });
  let claudeAnswer: { status?: number; body?: unknown } | null = null;
  const claudeUsageRequests: { bearer: boolean }[] = [];
  const usageServer = http.createServer((req, res) => {
    claudeUsageRequests.push({ bearer: /^Bearer \S+/.test(req.headers.authorization ?? '') });
    const answer = claudeAnswer;
    res.statusCode = answer ? answer.status ?? 200 : 404;
    res.setHeader('content-type', 'application/json');
    res.end(answer?.body === undefined ? '' : typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve, reject) => {
    usageServer.once('error', reject);
    usageServer.listen(0, '127.0.0.1', () => resolve());
  });
  usageServer.unref();
  const claudeUsageUrl = `http://127.0.0.1:${(usageServer.address() as net.AddressInfo).port}/api/oauth/usage`;
  // A write makes its folder again first (ACH-480): the run's usage folder was once gone when a test
  // set hub.linger under load, and writeFileSync threw ENOENT. The stand-ins' reads already take a
  // missing file as no fixture, so a write is the only step that ever needed the folder.
  const writeFixture = (name: string, value: unknown) => {
    const file = path.join(usageDir, name);
    if (value === null) { fs.rmSync(file, { force: true }); return; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };

  const env = { PODCODE_FAKE_ENGINE: 'stub', PODCODE_FAKE_ENGINE_CTL: socketPath, PODCODE_FAKE_ENGINE_LOG: logPath, PODCODE_FAKE_USAGE_DIR: usageDir };

  return {
    bin: STUB_BIN,
    env,
    processes,
    turns,
    nextTurn(match = {}, timeoutMs = 20_000) {
      const index = unclaimed.findIndex(turn => matches(turn, match));
      if (index !== -1) return Promise.resolve(unclaimed.splice(index, 1)[0]);
      return new Promise<StubTurn>((resolve, reject) => {
        const waiter = { match, resolve: (turn: StubTurn) => { clearTimeout(timer); resolve(turn); } };
        const timer = setTimeout(() => {
          const at = waiters.indexOf(waiter);
          if (at !== -1) waiters.splice(at, 1);
          reject(new Error(`No stub engine turn matching ${JSON.stringify({ ...match, text: match.text?.toString() })} within ${timeoutMs} ms (${turns.length} turns so far).`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    path() {
      return [STUB_BIN, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter);
    },
    engines() {
      const info = (kind: EngineKind): EngineInfo => ({ available: true, path: path.join(STUB_BIN, STUB_BINARIES[kind]), version: STUB_VERSION, ...(kind === 'orcacode' ? { addDir: true } : {}) });
      return { claude: info('claude'), codex: info('codex'), orcacode: info('orcacode'), antigravity: info('antigravity') };
    },
    invocations() {
      let text = '';
      try { text = fs.readFileSync(logPath, 'utf8'); } catch { return []; }
      // A concurrent startup probe may still be appending the last JSONL record.
      // Only the newline commits a record. Keep rejecting malformed complete lines.
      return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line) as StubInvocation);
    },
    usage(fixtures) {
      for (const [service, secret] of Object.entries(fixtures.keychain ?? {})) {
        const file = path.join(usageDir, 'keychain', service);
        if (secret === null) fs.rmSync(file, { force: true });
        else fs.writeFileSync(file, secret);
      }
      if (fixtures.codex !== undefined) writeFixture('codex.json', fixtures.codex);
      if (fixtures.agy !== undefined) writeFixture('agy.json', fixtures.agy);
      if (fixtures.claude !== undefined) claudeAnswer = fixtures.claude;
    },
    linger(engine, ms) {
      let all: Record<string, number> = {};
      try { all = JSON.parse(fs.readFileSync(path.join(usageDir, 'linger.json'), 'utf8')) as Record<string, number>; } catch { /* none yet */ }
      if (ms === null) delete all[engine];
      else all[engine] = ms;
      writeFixture('linger.json', all);
    },
    claudeUsageUrl,
    claudeUsageRequests,
    async close() {
      for (const connection of connections) connection.socket.destroy();
      usageServer.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      process.removeListener('exit', removeOnExit);
      removeOnExit();
    },
  };
}

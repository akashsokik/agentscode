#!/usr/bin/env node
// PodCode's stub engine for contract tests (ACH-259, R0b in docs/rust-migration/PLAN.md).
//
// One script stands in for all four engine CLIs. tests/contract/engine/bin/<name> runs
// `node stub.mjs <name> ...argv`, so with that bin folder first on PATH the server (TypeScript or
// Rust, unchanged) finds and spawns it as the real engine. It never reaches a model, a login or the
// network.
//
// - Start-up probes (Ivy, tests-check.md 6): `--version`, orcacode `--help`, each engine's model
//   listing. Usage reads, dreams and anything unknown end at once (exit 64 or an error result).
// - `agy acp`: ACP, JSON-RPC over stdio, as server/agents/antigravity.ts drives it. With
//   FAKE_AGY_FIXTURE set it replays a recording through tests/fixtures/antigravity/fake-agy.mjs
//   (level 1); otherwise each session/prompt is a turn the test drives (level 2).
// - `claude ... --input-format stream-json`: the Agent SDK's stream-json and control protocol, as
//   server/agents/claude.ts drives it through the SDK: initialize (models, hooks), can_use_tool,
//   hook_callback (PostToolUse carries mid-turn mail, ACH-149), interrupt. One process per session.
// - `orcacode --json --prompt-file <file> ...`: one headless turn per process, as
//   server/agents/orcacode.ts and the engine host drive it (ACH-283): metadata, tool_call and
//   tool_result, approval_request answered on stdin, usage, result and summary; SIGINT ends the turn.
// - `codex exec [resume <thread>] --json ... -`: one JSONL turn per process, as server/agents/codex.ts
//   and the Rust engine host drive it (ACH-281): thread.started, turn.started, items, turn.completed
//   with the thread's running totals. No approvals (codex exec has none); SIGINT ends the turn.
//
// A turn goes to the test's EngineHub (tests/contract/engine/hub.ts) over a unix socket, as JSON
// lines: the stub sends hello, prompt, cancel and closed; the hub sends commands (say, think, tool,
// ask, usage, complete, fail, crash), each answered with an ack once the server has had it.
//
//   PODCODE_FAKE_ENGINE_CTL  the hub's socket; unset, every turn ends at once with a short reply
//   PODCODE_FAKE_ENGINE_LOG  a file: one JSON line per invocation (engine, argv, env names)
//   PODCODE_FAKE_ENGINE_TRACE  a file: every protocol line in (`> `) and out (`< `), for debugging a test
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const [engine = 'unknown', ...argv] = process.argv.slice(2);
const env = process.env;
const here = path.dirname(fileURLToPath(import.meta.url));

// Above every engine's minimum (shared/engines.ts), so the server accepts each stub.
const STUB_VERSION = '99.0.0-podcode-stub';
// Set before the protocol loops start below (a top-level await): shutDown and the hub socket read them.
/** The code this process exits with once its hub socket closes (shutDown sets it). */
let exitCode = 0;
let shuttingDown = false;
/** Longest a stand-in waits for its hub socket to flush before it exits anyway (ACH-315). */
const DRAIN_MS = 1000;
const STUB_MODEL = 'stub-model';
const DREAM_SYSTEM = 'You review coding sessions';

if (env.PODCODE_FAKE_ENGINE_LOG) {
  try {
    fs.appendFileSync(env.PODCODE_FAKE_ENGINE_LOG, `${JSON.stringify({ engine, argv, cwd: process.cwd(), pid: process.pid, env: Object.keys(env).filter(k => /TOKEN|PODCODE|FAKE_/.test(k)).sort() })}\n`);
  } catch { /* a log that cannot be written never fails the engine */ }
}

/** Appends one protocol line to the trace, when asked for. */
function trace(direction, line) {
  if (env.PODCODE_FAKE_ENGINE_TRACE) fs.appendFileSync(env.PODCODE_FAKE_ENGINE_TRACE, `${direction} ${engine}[${process.pid}] ${line}\n`);
}

/** A usage fixture the run's hub wrote (hub.usage), or null when there is none. */
function usageFixture(name) {
  if (!env.PODCODE_FAKE_USAGE_DIR) return null;
  try { return JSON.parse(fs.readFileSync(path.join(env.PODCODE_FAKE_USAGE_DIR, name), 'utf8')); } catch { return null; }
}

/**
 * `codex app-server` as the usage reader talks to it: initialize, then account/rateLimits/read,
 * answered with the fixture's result or error. With askClock, it first asks the reader for the time
 * (currentTime/read) and answers only once that is answered. With exitEarly, it exits before answering.
 */
async function runCodexAppServer(fixture) {
  const write = message => { const line = JSON.stringify(message); trace('<', line); process.stdout.write(`${line}\n`); };
  const answer = id => write(fixture.error ? { id, error: { code: -32000, message: fixture.error } } : { id, result: fixture.result ?? {} });
  let pending = null;
  readline.createInterface({ input: process.stdin }).on('line', line => {
    trace('>', line);
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id === 1 && message.method === 'initialize') {
      if (fixture.exitEarly) process.exit(1);
      return write(fixture.initError ? { id: 1, error: { code: -32000, message: fixture.initError } } : { id: 1, result: {} });
    }
    if (message.id === 2 && message.method === 'account/rateLimits/read') {
      if (!fixture.askClock) return answer(2);
      pending = 2;
      return write({ id: 'clock', method: 'currentTime/read', params: {} });
    }
    if (message.id === 'clock' && pending !== null && message.result) answer(pending);
  });
  process.stdin.on('end', () => process.exit(0));
  await new Promise(() => {});
}

function refuse(why) {
  process.stderr.write(`podcode stub ${engine}: ${why}: ${argv.join(' ')}\n`);
  process.exit(64);
}

const has = flag => argv.includes(flag);
/** A flag's value, as `--flag value` or `--flag=value`. */
function flagValue(flag) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return undefined;
}

// ---- probes ------------------------------------------------------------------------------------

if (has('--version') || argv[0] === 'version') {
  process.stdout.write(`${STUB_VERSION} (${engine})\n`);
  process.exit(0);
}

if (engine === 'orcacode') {
  if (has('--help')) {
    process.stdout.write(['Usage: orcacode [options]', '', 'Options:', '  --json            JSON events on stdout', '  --prompt-file     read the prompt from a file', '  --add-dir <dir>   another folder the agent may use', '  --list-models     list models', '  --list-providers  list providers', ''].join('\n'));
    process.exit(0);
  }
  if (has('--list-providers')) {
    process.stdout.write(`${JSON.stringify({ active: 'stub', providers: [{ label: 'stub', name: 'Stub', configured: true, model: STUB_MODEL }] })}\n`);
    process.exit(0);
  }
  if (has('--list-models')) {
    process.stdout.write(has('--json') ? `${JSON.stringify({ models: [{ id: STUB_MODEL, name: 'Stub model', contextWindow: 200000, efforts: ['low', 'medium', 'high'] }] })}\n` : `${STUB_MODEL}  200k ctx\n`);
    process.exit(0);
  }
  if (!has('--json') || !flagValue('--prompt-file')) refuse('only `orcacode --json --prompt-file` turns are stubbed');
}

if (engine === 'codex') {
  if (argv[0] === 'debug' && argv[1] === 'models') {
    process.stdout.write(`${JSON.stringify({ models: [{ slug: STUB_MODEL, display_name: 'Stub model', description: 'PodCode stub', visibility: 'list', priority: 1, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }] }] })}\n`);
    process.exit(0);
  }
  if (argv[0] === 'app-server') {
    // The usage reader's JSON-RPC session (server/usage.ts fetchCodexUsage), answered from the run's
    // fixture (hub.usage({ codex })); with none, usage reads stay off.
    const fixture = usageFixture('codex.json');
    if (!fixture) refuse('usage reads are off in the stub');
    await runCodexAppServer(fixture);
  } else if (argv[0] !== 'exec' || !has('--json')) refuse('only `codex exec --json` turns are stubbed');
}

if (engine === 'agy') {
  if (argv[0] === 'models') {
    process.stdout.write(`${STUB_MODEL}\tStub model\n`);
    process.exit(0);
  }
  if (argv[0] === 'usage' && has('--json')) {
    // `agy usage --json` (server/usage.ts fetchAntigravityUsage), from the run's fixture (hub.usage({ agy })).
    const fixture = usageFixture('agy.json');
    if (!fixture) refuse('usage reads are off in the stub');
    if (fixture.stdout !== undefined) process.stdout.write(typeof fixture.stdout === 'string' ? fixture.stdout : JSON.stringify(fixture.stdout));
    if (fixture.stderr) process.stderr.write(fixture.stderr);
    process.exit(fixture.exit ?? 0);
  }
  if (argv[0] !== 'acp') refuse('unknown agy command');
  if (env.FAKE_AGY_FIXTURE) {
    // Level 1: replay a recording, exactly as tests/antigravity.test.ts does.
    await import(path.join(here, '..', '..', 'fixtures', 'antigravity', 'fake-agy.mjs'));
  } else {
    await runAcp();
  }
} else if (engine === 'codex') {
  await runCodexExec();
} else if (engine === 'orcacode') {
  await runOrcacode();
} else if (engine === 'claude') {
  if (flagValue('--input-format') !== 'stream-json') refuse('only the Agent SDK stream-json mode is stubbed');
  await runClaude();
} else {
  refuse('unknown engine');
}

// ---- the hub connection --------------------------------------------------------------------------

/**
 * The test's control socket, or null when there is none. Commands arrive per turn; each is acked
 * after the engine side has been written (and, for ask, answered by the server).
 */
async function connectHub(hello) {
  if (!env.PODCODE_FAKE_ENGINE_CTL) return null;
  const socket = net.createConnection(env.PODCODE_FAKE_ENGINE_CTL);
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  const handlers = new Set();
  readline.createInterface({ input: socket }).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    for (const handler of handlers) handler(message);
  });
  // The hub went away (the test ended, or shutDown ended the socket): nothing can drive this engine.
  socket.on('close', () => process.exit(exitCode));
  socket.on('error', () => process.exit(exitCode));
  const send = message => socket.write(`${JSON.stringify(message)}\n`);
  send({ t: 'hello', engine, argv, cwd: process.cwd(), pid: process.pid, env: Object.keys(env).filter(k => /TOKEN|PODCODE|FAKE_/.test(k)).sort(), ...hello });
  // Everything written so far has left this process: the kernel delivers it even after an exit.
  const flushed = done => (socket.writableLength === 0 ? done() : socket.once('drain', done));
  return { send, on: handler => handlers.add(handler), flushed };
}

/**
 * Ends this stand-in once the hub has everything it was sent (ACH-315). The server ends an engine
 * with its turn: it closes stdin and, for agy and codex, sends SIGTERM straight after
 * (antigravity.ts, codex.ts). SIGTERM's default action used to kill the stand-in before an ack or
 * a 'closed' cancel left it, so a test saw "exited before answering" or a stop as 'exited'. Now:
 * - `report` says what ended (open turns closed, a cancel);
 * - an ack still being sent goes first (serveCommands sends it a microtask after its command);
 * - the process exits once its socket has nothing left to write, after the same 20 ms grace as
 *   before (plus hub.linger's for this engine, ACH-459), and within DRAIN_MS (plus it) whatever
 *   the hub does. The socket is never half-closed first: a
 *   hub still sending to a stand-in that had ended its side met EPIPE.
 * Only the first call counts: stdin's end and SIGTERM often both come.
 */
function shutDown(hub, report, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  exitCode = code;
  report();
  const exit = () => process.exit(code);
  // hub.linger (ACH-459): this engine's close window made long, as a real agy's can be.
  const linger = Number(usageFixture('linger.json')?.[engine]) || 0;
  setTimeout(exit, DRAIN_MS + linger);
  setImmediate(() => (hub ? hub.flushed(() => setTimeout(exit, 20 + linger)) : exit()));
}

/**
 * Runs the hub's commands against the open turns. `drivers` maps a turn id to the engine's own
 * encoding of each command. A command for a turn that has ended is refused, so a test sees it.
 */
function serveCommands(hub, drivers) {
  hub.on(async message => {
    if (message.t !== 'cmd') return;
    const driver = drivers.get(message.turn);
    const ack = payload => hub.send({ t: 'ack', id: message.id, ...payload });
    if (!driver || driver.ended) return ack({ error: `turn ${message.turn} has already ended` });
    const op = driver[message.op];
    if (typeof op !== 'function') return ack({ error: `unknown command ${message.op}` });
    try {
      ack({ result: (await op(message.args ?? {})) ?? null });
    } catch (err) {
      ack({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/** stdin closed: every turn still open ends, cut by the server closing the engine. */
function closeTurns(hub, drivers) {
  for (const [turn, driver] of drivers) {
    if (driver.ended) continue;
    driver.ended = true;
    hub?.send({ t: 'cancel', turn, how: 'closed' });
  }
  hub?.send({ t: 'closed' });
}

let turnCount = 0;
const newTurnId = () => `${process.pid}-${++turnCount}`;

// ---- agy: ACP ------------------------------------------------------------------------------------

/** PodCode's (Claude Code's) tool names in agy's own, the inverse of normalizeAntigravityTool. */
function agyTool(name, input = {}) {
  const mcp = name.match(/^mcp__([^_]+)__(.+)$/);
  if (mcp) return { name: `mcp_${mcp[1]}_${mcp[2]}`, input };
  switch (name) {
    case 'Read': return { name: 'read_file', input: { Path: input.file_path ?? '' } };
    case 'Write': return { name: 'write_file', input: { Path: input.file_path ?? '', Content: input.content ?? '' } };
    case 'Edit': return { name: 'edit_file', input: { Path: input.file_path ?? '', Target: input.old_string ?? '', Replacement: input.new_string ?? '' } };
    case 'Bash': return { name: 'run_command', input: { CommandLine: input.command ?? '' } };
    case 'WebSearch': return { name: 'search_web', input: { query: input.query ?? '' } };
    default: return { name, input };
  }
}

const PERMISSION_OPTIONS = [
  { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
  { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow' },
  { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
];

async function runAcp() {
  const write = message => { const line = JSON.stringify(message); trace('<', line); process.stdout.write(`${line}\n`); };
  const session = { id: null, fresh: false, token: null, cwd: process.cwd(), options: {} };
  const drivers = new Map();
  const waiting = new Map();
  let nextRequest = 9000;
  let open = null; // the turn whose session/prompt is unanswered
  const hub = await connectHub({ protocol: 'acp' });
  if (hub) serveCommands(hub, drivers);

  const update = (sessionUpdate, fields) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session.id, update: { sessionUpdate, ...fields } } });
  const tokenOf = params => {
    for (const server of Array.isArray(params.mcpServers) ? params.mcpServers : []) {
      const found = (Array.isArray(server.env) ? server.env : []).find(e => e.name === 'PODCODE_TOKEN');
      if (found) return found.value;
    }
    return null;
  };

  function startTurn(id, params) {
    const turn = newTurnId();
    let toolCount = 0;
    let usage;
    const end = result => {
      driver.ended = true;
      if (open === driver) open = null;
      write({ jsonrpc: '2.0', id, ...result });
    };
    const driver = {
      ended: false,
      cancel: () => {
        if (driver.ended) return;
        // ACH-522: the host may retire the process as soon as it receives the prompt result.
        // Report cancellation to the test hub before that result can make the process disappear.
        hub?.send({ t: 'cancel', turn, how: 'cancel' });
        end({ result: { stopReason: 'cancelled', ...(usage ? { usage } : {}) } });
      },
      say: ({ text }) => { update('agent_message_chunk', { content: { type: 'text', text } }); },
      think: ({ text = 'Thinking it over.' }) => { update('agent_thought_chunk', { content: { type: 'text', text } }); },
      usage: ({ used, size, input, output }) => {
        if (used !== undefined || size !== undefined) update('usage_update', { ...(used !== undefined ? { used } : {}), ...(size !== undefined ? { size } : {}) });
        if (input !== undefined || output !== undefined) usage = { inputTokens: input ?? 0, outputTokens: output ?? 0, totalTokens: (input ?? 0) + (output ?? 0) };
      },
      tool: ({ name, input, output = 'ok', ok = true }) => {
        const call = agyTool(name, input);
        const toolCallId = `call-${turn}-${++toolCount}`;
        update('tool_call', { toolCallId, name: call.name, rawInput: call.input, status: 'in_progress' });
        update('tool_call_update', { toolCallId, status: ok ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: output } }] });
        return { id: toolCallId };
      },
      ask: async ({ name, input, output = 'ok' }) => {
        const call = agyTool(name, input);
        const toolCallId = `call-${turn}-${++toolCount}`;
        update('tool_call', { toolCallId, name: call.name, rawInput: call.input, status: 'pending' });
        const askId = nextRequest++;
        const answered = new Promise(resolve => waiting.set(askId, resolve));
        write({ jsonrpc: '2.0', id: askId, method: 'session/request_permission', params: { sessionId: session.id, toolCall: { toolCallId, name: call.name, rawInput: call.input }, options: PERMISSION_OPTIONS } });
        const answer = await answered;
        const outcome = answer?.outcome ?? {};
        const option = outcome.outcome === 'selected' ? outcome.optionId : 'cancelled';
        const allowed = typeof option === 'string' && option.startsWith('allow');
        if (!driver.ended) update('tool_call_update', { toolCallId, status: allowed ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: allowed ? output : 'Denied.' } }] });
        return { allowed, option };
      },
      complete: ({ reply, stopReason = 'end_turn' }) => {
        if (reply) driver.say({ text: reply });
        end({ result: { stopReason, ...(usage ? { usage } : {}) } });
      },
      fail: ({ message = 'The stub engine failed this turn.', code = -32603 }) => { end({ error: { code, message } }); },
      crash: ({ code = 1 }) => { setImmediate(() => process.exit(code)); },
    };
    drivers.set(turn, driver);
    open = driver;
    const prompt = Array.isArray(params.prompt) ? params.prompt : [];
    const text = prompt.filter(p => p.type === 'text').map(p => p.text).join('\n');
    const images = prompt.filter(p => p.type === 'image').length;
    if (!hub) return driver.complete({ reply: 'Stub reply.' });
    hub.send({ t: 'prompt', turn, engine, sessionId: session.id, fresh: session.fresh, token: session.token, cwd: session.cwd, options: session.options, text, images });
  }

  readline.createInterface({ input: process.stdin }).on('line', line => {
    trace('>', line);
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id !== undefined && !message.method) {
      waiting.get(message.id)?.(message.result);
      waiting.delete(message.id);
      return;
    }
    const { id, method, params = {} } = message;
    if (method === 'session/cancel') return void open?.cancel();
    if (id === undefined) return;
    const answer = result => write({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize': return answer({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
      case 'session/new':
        session.id = `stub-${randomUUID()}`;
        session.fresh = true;
        session.token = tokenOf(params);
        session.cwd = params.cwd ?? session.cwd;
        return answer({ sessionId: session.id });
      case 'session/resume':
      case 'session/load':
        session.id = params.sessionId;
        session.fresh = false;
        session.token = tokenOf(params);
        session.cwd = params.cwd ?? session.cwd;
        return answer({});
      case 'session/set_config_option':
        session.options[params.configId] = params.value;
        return answer({});
      case 'session/prompt': return startTurn(id, params);
      default: return answer({});
    }
  });
  // PodCode ends an agy process with its turn: closing stdin, then a kill. A turn still open is cut.
  const close = () => shutDown(hub, () => closeTurns(hub, drivers));
  process.stdin.on('end', close);
  process.on('SIGTERM', close);
}

// ---- claude: the Agent SDK's stream-json -----------------------------------------------------------

async function runClaude() {
  const write = message => { const line = JSON.stringify(message); trace('<', line); process.stdout.write(`${line}\n`); };
  const sessionId = flagValue('--resume') ?? randomUUID();
  const model = flagValue('--model') ?? STUB_MODEL;
  const mcp = (() => { try { return JSON.parse(flagValue('--mcp-config') ?? '{}'); } catch { return {}; } })();
  const token = Object.values(mcp.mcpServers ?? {}).map(s => s?.env?.PODCODE_TOKEN).find(Boolean) ?? null;
  const drivers = new Map();
  const pending = new Map(); // our control requests to the SDK, by request id
  const queued = []; // user messages sent while a turn runs; the CLI runs them in order
  let hooks = {};
  let dream = false;
  let inited = false;
  let open = null;
  let nextRequest = 0;
  const hub = await connectHub({ protocol: 'claude-stream-json', sessionId, resumed: Boolean(flagValue('--resume')) });
  if (hub) serveCommands(hub, drivers);

  /** A control request to the SDK (can_use_tool, hook_callback), resolved with its answer. */
  const ask = request => new Promise((resolve, reject) => {
    const requestId = `stub-${++nextRequest}`;
    pending.set(requestId, { resolve, reject });
    write({ type: 'control_request', request_id: requestId, request });
  });
  const assistant = content => write({
    type: 'assistant', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
    message: { id: `msg_${randomUUID().slice(0, 8)}`, type: 'message', role: 'assistant', model, content, stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } },
  });
  const toolResult = (toolUseId, output, isError) => write({
    type: 'user', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: output, is_error: isError }] },
  });
  /** The SDK's hooks for an event and tool, as initialize registered them (matcher: a tool regex, or all). */
  const hookIds = (event, toolName) => (hooks[event] ?? []).flatMap(h => (!h.matcher || new RegExp(`^(?:${h.matcher})$`).test(toolName) ? h.hookCallbackIds ?? [] : []));
  async function runHooks(event, toolName, input, toolUseId, extra = {}) {
    const outputs = [];
    for (const callbackId of hookIds(event, toolName)) {
      outputs.push(await ask({ subtype: 'hook_callback', callback_id: callbackId, tool_use_id: toolUseId, input: { hook_event_name: event, session_id: sessionId, cwd: process.cwd(), tool_name: toolName, tool_input: input, tool_use_id: toolUseId, ...extra } }));
    }
    return outputs;
  }

  function startTurn(content) {
    const turn = newTurnId();
    let toolCount = 0;
    let lastText = '';
    let usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    let window;
    const startedAt = Date.now();
    const end = (fields) => {
      driver.ended = true;
      open = null;
      write({
        type: 'result', uuid: randomUUID(), session_id: sessionId, duration_ms: Date.now() - startedAt, duration_api_ms: 0, num_turns: 1,
        total_cost_usd: 0, usage, modelUsage: window ? { [model]: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, contextWindow: window } } : {}, ...fields,
      });
      const next = queued.shift();
      if (next) startTurn(next);
    };
    const driver = {
      ended: false,
      interrupt: () => {
        if (driver.ended) return;
        end({ subtype: 'error_during_execution', is_error: true, errors: [], terminal_reason: 'aborted_streaming' });
        hub?.send({ t: 'cancel', turn, how: 'interrupt' });
      },
      say: ({ text }) => { lastText = text; assistant([{ type: 'text', text }]); },
      think: ({ text = 'Thinking it over.' }) => { assistant([{ type: 'thinking', thinking: text, signature: '' }]); },
      usage: ({ used, size, input, output }) => {
        if (size !== undefined) window = size;
        if (input !== undefined || output !== undefined) usage = { ...usage, input_tokens: input ?? 0, output_tokens: output ?? 0 };
        if (used !== undefined) write({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null, message: { id: `msg_${randomUUID().slice(0, 8)}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: used, output_tokens: 0 } } });
      },
      // A tool call as the CLI makes one: PreToolUse hooks (a deny ends it), the result, then
      // PostToolUse hooks, whose additionalContext is mid-turn mail (claude.ts deliverMidTurnMail).
      tool: async ({ name, input = {}, output = 'ok', ok = true }) => {
        const toolUseId = `toolu_stub_${turn}_${++toolCount}`;
        assistant([{ type: 'tool_use', id: toolUseId, name, input }]);
        for (const out of await runHooks('PreToolUse', name, input, toolUseId)) {
          const decision = out?.hookSpecificOutput;
          if (decision?.permissionDecision === 'deny') {
            const reason = `PreToolUse:${name} hook error: ${decision.permissionDecisionReason ?? 'denied'}`;
            toolResult(toolUseId, reason, true);
            return { id: toolUseId, denied: true, reason, mail: [] };
          }
        }
        const post = await runHooks('PostToolUse', name, input, toolUseId, { tool_response: output });
        const mail = post.map(out => out?.hookSpecificOutput?.additionalContext).filter(Boolean);
        toolResult(toolUseId, mail.length ? `${output}\n\n${mail.join('\n\n')}` : output, !ok);
        for (const text of mail) hub?.send({ t: 'mail', turn, text });
        return { id: toolUseId, denied: false, mail };
      },
      // A tool the server must approve: can_use_tool, then the call's result (or the denial).
      ask: async ({ name, input = {}, output = 'ok' }) => {
        const toolUseId = `toolu_stub_${turn}_${++toolCount}`;
        assistant([{ type: 'tool_use', id: toolUseId, name, input }]);
        const decision = await ask({ subtype: 'can_use_tool', tool_name: name, input, tool_use_id: toolUseId, permission_suggestions: [] });
        const allowed = decision?.behavior === 'allow';
        if (!driver.ended) toolResult(toolUseId, allowed ? output : decision?.message ?? 'Denied.', !allowed);
        return { allowed, option: decision?.behavior ?? 'none', message: decision?.message };
      },
      // costUsd: the turn's cost when the test gives one (ACH-576: the SuperAgent's daily budget).
      complete: ({ reply, costUsd }) => {
        if (reply) driver.say({ text: reply });
        end({ subtype: 'success', is_error: false, result: reply ?? lastText, ...(typeof costUsd === 'number' ? { total_cost_usd: costUsd } : {}) });
      },
      fail: ({ message = 'The stub engine failed this turn.', costUsd }) => { end({ subtype: 'error_during_execution', is_error: true, errors: [message], ...(typeof costUsd === 'number' ? { total_cost_usd: costUsd } : {}) }); },
      crash: ({ code = 1 }) => { setImmediate(() => process.exit(code)); },
    };
    drivers.set(turn, driver);
    open = driver;
    if (!inited) {
      inited = true;
      write({ type: 'system', subtype: 'init', uuid: randomUUID(), session_id: sessionId, cwd: process.cwd(), model, tools: [], mcp_servers: [], permissionMode: flagValue('--permission-mode') ?? 'default', slash_commands: [], apiKeySource: 'none', claude_code_version: STUB_VERSION, output_style: 'default' });
    }
    const text = typeof content === 'string' ? content : (Array.isArray(content) ? content : []).filter(b => b?.type === 'text').map(b => b.text).join('\n');
    const images = Array.isArray(content) ? content.filter(b => b?.type === 'image').length : 0;
    // Dreams (server/dream.ts) never reach a model in tests; with no hub every turn ends at once.
    if (dream) return driver.fail({ message: 'PodCode stub engines do not dream.' });
    if (!hub) return driver.complete({ reply: 'Stub reply.' });
    hub.send({ t: 'prompt', turn, engine, sessionId, fresh: !flagValue('--resume') && turnCount === 1, token, cwd: process.cwd(), options: { model, permissionMode: flagValue('--permission-mode') ?? null }, text, images });
  }

  readline.createInterface({ input: process.stdin }).on('line', line => {
    trace('>', line);
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.type === 'control_response') {
      const response = message.response ?? {};
      const waiter = pending.get(response.request_id);
      pending.delete(response.request_id);
      if (response.subtype === 'error') waiter?.reject(new Error(response.error ?? 'control request failed'));
      else waiter?.resolve(response.response);
      return;
    }
    if (message.type === 'control_request') {
      const request = message.request ?? {};
      const reply = response => write({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
      if (request.subtype === 'initialize') {
        hooks = request.hooks ?? {};
        dream = [request.systemPrompt].flat().some(p => typeof p === 'string' && p.includes(DREAM_SYSTEM)) || (flagValue('--system-prompt') ?? '').includes(DREAM_SYSTEM);
        return reply({
          commands: [], agents: [], output_style: 'default', available_output_styles: ['default'], account: {},
          models: [
            { value: 'default', displayName: 'Default', description: `${STUB_MODEL} · PodCode stub`, resolvedModel: STUB_MODEL },
            { value: STUB_MODEL, displayName: 'Stub model', description: 'PodCode stub', supportedEffortLevels: ['low', 'medium', 'high'] },
          ],
        });
      }
      if (request.subtype === 'interrupt') {
        reply({});
        return void open?.interrupt();
      }
      return reply({});
    }
    if (message.type === 'user') {
      const content = message.message?.content;
      if (open) queued.push(content);
      else startTurn(content);
    }
  });
  // The SDK retires the CLI by closing stdin (claude.ts retire/close; a user's stop does this too,
  // through ScopedRunner): the session's process ends, and a turn still open is cut. A kill drains too.
  const close = () => shutDown(hub, () => closeTurns(hub, drivers));
  process.stdin.on('end', close);
  process.on('SIGTERM', close);
}

// ---- codex: exec --json --------------------------------------------------------------------------

/** A `-c key=value` option's value, for the key given. */
function configValue(key) {
  for (let i = 0; i < argv.length; i++) if (argv[i] === '-c' && argv[i + 1]?.startsWith(`${key}=`)) return argv[i + 1].slice(key.length + 1);
  return undefined;
}

/**
 * Codex's `exec --json`: one process per turn, the prompt on stdin, JSONL events out. A resumed thread
 * (`exec resume <thread> ... -`) continues its running token totals, which codex reports in each
 * turn.completed: they are kept beside the hub's socket, per thread, across processes.
 */
async function runCodexExec() {
  const write = event => { const line = JSON.stringify(event); trace('<', line); process.stdout.write(`${line}\n`); };
  const resumed = argv[1] === 'resume';
  const thread = resumed ? argv[argv.length - 2] : randomUUID();
  const model = flagValue('-m') ?? STUB_MODEL;
  const token = /PODCODE_TOKEN="([^"]+)"/.exec(argv.filter(a => a.startsWith('mcp_servers.')).join(' '))?.[1] ?? null;
  const images = argv.filter(a => a.startsWith('--image=')).length;
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  trace('>', prompt);
  const totalsFile = env.PODCODE_FAKE_ENGINE_CTL ? path.join(path.dirname(env.PODCODE_FAKE_ENGINE_CTL), 'codex-threads.json') : null;
  const allTotals = (() => { try { return JSON.parse(fs.readFileSync(totalsFile, 'utf8')); } catch { return {}; } })();
  const totals = allTotals[thread] ?? { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
  const drivers = new Map();
  const hub = await connectHub({ protocol: 'codex-exec-json', thread, resumed });
  if (hub) serveCommands(hub, drivers);

  // One turn per process (and newTurnId is not initialised yet: this runs inside the top-level await).
  const turn = `${process.pid}-1`;
  let itemCount = 0;
  let spent = { input_tokens: 0, output_tokens: 0 };
  const item = (type, fields, started = true) => {
    const id = `item_${itemCount++}`;
    if (started) write({ type: 'item.started', item: { id, type, ...fields.started } });
    write({ type: 'item.completed', item: { id, type, ...fields.done } });
    return id;
  };
  const end = code => {
    driver.ended = true;
    shutDown(hub, () => hub?.send({ t: 'closed' }), code);
  };
  const driver = {
    ended: false,
    say: ({ text }) => { item('agent_message', { done: { text } }, false); },
    think: ({ text = '**Thinking it over**' }) => { item('reasoning', { done: { text } }, false); },
    // PodCode's tool names, as codex items: Bash is a command, mcp__<server>__<tool> an MCP call, Write and Edit a file change.
    tool: ({ name, input = {}, output = 'ok', ok = true }) => {
      const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
      if (name === 'Bash') {
        const command = String(input.command ?? '');
        return { id: item('command_execution', { started: { command, aggregated_output: '', exit_code: null, status: 'in_progress' }, done: { command, aggregated_output: output, exit_code: ok ? 0 : 1, status: ok ? 'completed' : 'failed' } }) };
      }
      if (mcp) {
        const [, server, tool] = mcp;
        return { id: item('mcp_tool_call', { started: { server, tool, arguments: input, result: null, error: null, status: 'in_progress' }, done: { server, tool, arguments: input, result: ok ? { content: [{ type: 'text', text: output }], structured_content: null } : null, error: ok ? null : { message: output }, status: ok ? 'completed' : 'failed' } }) };
      }
      if (name === 'Write' || name === 'Edit') {
        const changes = [{ path: String(input.file_path ?? input.path ?? ''), kind: name === 'Write' ? 'add' : 'update' }];
        return { id: item('file_change', { started: { changes, status: 'in_progress' }, done: { changes, status: ok ? 'completed' : 'failed' } }) };
      }
      throw new Error(`codex exec has no ${name} tool in the stub: use Bash, Write, Edit or mcp__<server>__<tool>`);
    },
    ask: () => { throw new Error('codex exec has no approvals'); },
    usage: ({ input, output }) => { spent = { input_tokens: input ?? 0, output_tokens: output ?? 0 }; },
    complete: ({ reply }) => {
      if (reply) driver.say({ text: reply });
      const next = { input_tokens: totals.input_tokens + spent.input_tokens, cached_input_tokens: totals.cached_input_tokens, output_tokens: totals.output_tokens + spent.output_tokens };
      if (totalsFile) { allTotals[thread] = next; fs.writeFileSync(totalsFile, JSON.stringify(allTotals)); }
      write({ type: 'turn.completed', usage: { ...next, reasoning_output_tokens: 0 } });
      end(0);
    },
    fail: ({ message = 'The stub engine failed this turn.' }) => { write({ type: 'turn.failed', error: { message } }); end(1); },
    crash: ({ code = 1 }) => { setImmediate(() => process.exit(code)); },
  };
  drivers.set(turn, driver);
  // A stop: SIGINT is an interrupt (codex.ts interrupt, the engine host's); SIGTERM is the server
  // retiring the engine (codex.ts dispose, which a user's stop runs through ScopedRunner). No
  // turn.completed follows either.
  const stopped = how => shutDown(hub, () => { if (!driver.ended) { driver.ended = true; hub?.send({ t: 'cancel', turn, how }); } }, 1);
  process.on('SIGINT', () => stopped('interrupt'));
  process.on('SIGTERM', () => stopped('closed'));
  write({ type: 'thread.started', thread_id: thread });
  write({ type: 'turn.started' });
  if (!hub) return driver.complete({ reply: 'Stub reply.' });
  hub.send({ t: 'prompt', turn, engine, sessionId: thread, fresh: !resumed, token, cwd: process.cwd(), options: { model, sandbox: configValue('sandbox_mode')?.replace(/"/g, '') ?? null }, text: prompt, images });
}

// ---- orcacode: --json --prompt-file --------------------------------------------------------------

/** PodCode's (Claude Code's) tool names in OrcaCode's own, the inverse of orcacode.ts normalizeTool. */
function orcaTool(name, input = {}) {
  switch (name) {
    case 'Bash': return { name: 'shell', input: { command: input.command ?? '' } };
    case 'Read': return { name: 'read_file', input: { path: input.file_path ?? '' } };
    case 'Write': return { name: 'write_file', input: { path: input.file_path ?? '', content: input.content ?? '' } };
    case 'Edit': return { name: 'edit_file', input: { path: input.file_path ?? '', old: input.old_string ?? '', new: input.new_string ?? '' } };
    case 'WebSearch': return { name: 'web_search', input: { query: input.query ?? '' } };
    default: return { name, input };
  }
}

async function runOrcacode() {
  const write = event => { const line = JSON.stringify(event); trace('<', line); process.stdout.write(`${line}\n`); };
  const prompt = fs.readFileSync(flagValue('--prompt-file'), 'utf8');
  trace('>', prompt);
  const mcp = (() => { try { return JSON.parse(fs.readFileSync(flagValue('--mcp-config'), 'utf8')); } catch { return {}; } })();
  const token = Object.values(mcp).map(s => s?.env?.PODCODE_TOKEN).find(Boolean) ?? null;
  const resumed = Boolean(flagValue('--resume'));
  const sessionId = flagValue('--resume') ?? randomUUID();
  const model = flagValue('--model') ?? STUB_MODEL;
  const asks = flagValue('--approvals') === 'stdio';
  const images = argv.filter(a => a === '--image').length;
  const drivers = new Map();
  const hub = await connectHub({ protocol: 'orcacode-json', sessionId, resumed });
  if (hub) serveCommands(hub, drivers);
  // Decisions come back on stdin, one JSON line each, by approval id.
  const waiting = new Map();
  if (asks) {
    readline.createInterface({ input: process.stdin }).on('line', line => {
      trace('>', line);
      let m;
      try { m = JSON.parse(line); } catch { return; }
      if (m.type === 'approval') { waiting.get(m.id)?.(m.decision); waiting.delete(m.id); }
    });
  }
  // One turn per process (newTurnId is not initialised yet: this runs inside the top-level await).
  const turn = `${process.pid}-1`;
  let calls = 0;
  let usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
  const end = (status, code) => {
    driver.ended = true;
    write({ type: 'summary', status, sessionId, usage: { ...usage, cost: 0 } });
    hub?.send({ t: 'closed' });
    setTimeout(() => process.exit(code), 20);
  };
  const call = (name, input) => { const tool = orcaTool(name, input); const id = `call_${++calls}`; write({ type: 'tool_call', tool_call_id: id, tool_name: tool.name, input: tool.input }); return { id, tool }; };
  const driver = {
    ended: false,
    say: ({ text }) => { write({ type: 'assistant', message: text }); },
    think: () => { write({ type: 'reasoning_delta', delta: '...' }); },
    tool: ({ name, input = {}, output = 'ok', ok = true }) => {
      const { id, tool } = call(name, input);
      write({ type: 'tool_result', tool_call_id: id, tool_name: tool.name, output, is_error: !ok });
      return { id };
    },
    // A gated tool: OrcaCode asks over stdin (--approvals stdio), then runs it or reports the denial.
    ask: async ({ name, input = {}, output = 'ok' }) => {
      if (!asks) throw new Error('this orcacode runs without approvals (--auto or --yolo)');
      const { id, tool } = call(name, input);
      const approval = `approval-${calls}`;
      const decision = await new Promise(resolve => { waiting.set(approval, resolve); write({ type: 'approval_request', id: approval, tool_call_id: id, tool_name: tool.name, input: tool.input }); });
      const allowed = decision === 'allow' || decision === 'always';
      if (!driver.ended) write({ type: 'tool_result', tool_call_id: id, tool_name: tool.name, output: allowed ? output : 'Denied by the user.', is_error: !allowed });
      return { allowed, option: decision };
    },
    usage: ({ input, output }) => {
      usage = { ...usage, inputTokens: input ?? 0, outputTokens: output ?? 0 };
      write({ type: 'usage', usage });
    },
    complete: ({ reply }) => {
      if (reply) driver.say({ text: reply });
      write({ type: 'result', message: reply ?? '' });
      end('success', 0);
    },
    fail: ({ message = 'The stub engine failed this turn.' }) => { write({ type: 'error', message }); end('error', 1); },
    crash: ({ code = 1 }) => { setImmediate(() => process.exit(code)); },
  };
  drivers.set(turn, driver);
  // A stop: SIGINT is an interrupt (orcacode.ts interrupt, the engine host's); SIGTERM is the server
  // retiring the engine (dispose). No summary follows either.
  const stopped = how => { if (!driver.ended) { driver.ended = true; hub?.send({ t: 'cancel', turn, how }); } setTimeout(() => process.exit(130), 20); };
  process.on('SIGINT', () => stopped('interrupt'));
  process.on('SIGTERM', () => stopped('closed'));
  write({ type: 'metadata', model, sessionId, resumed });
  if (!hub) return driver.complete({ reply: 'Stub reply.' });
  const mode = has('--yolo') ? 'full' : has('--auto') ? 'edits' : has('--read-only') ? 'readonly' : 'ask';
  hub.send({ t: 'prompt', turn, engine, sessionId, fresh: !resumed, token, cwd: process.cwd(), options: { model, mode }, text: prompt, images });
}

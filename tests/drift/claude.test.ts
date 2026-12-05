// ACH-282: the Claude protocol-drift contract (opt-in; never part of npm test or test:contract).
//
// The Rust engine host speaks the claude CLI's stream-json control protocol, which is the Agent SDK's
// and not a stable API (rust/spikes/engine-cli/FINDINGS.md). This runs ACH-254's scenarios against
// the claude installed here, through the host, so a CLI update that changes the protocol shows up:
//
//   PODCODE_CLAUDE_DRIFT=1 npm run test:drift      locally, with your own login
//   (in CI: the same, after a token login)
//
// Each run is isolated as the spike was: a scratch project with no git, `--setting-sources project`
// (your settings, hooks and plugins stay out), `--strict-mcp-config` with only a stub MCP server,
// `--model haiku` and `--max-budget-usd`. It costs a few cents and edits nothing global.
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HOST = path.join(ROOT, 'rust', 'target', 'release', 'podcode-engines');
const on = process.env.PODCODE_CLAUDE_DRIFT === '1';
const claudeBin = on ? execFileSync('/bin/sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).trim() : '';
const skip = !on ? 'Opt-in: set PODCODE_CLAUDE_DRIFT=1 (it runs the real claude CLI on your login).' : !fs.existsSync(HOST) ? 'The Rust host is not built (npm run build:core).' : false;
// The range the host checks (rust/engine-host/src/claude.rs MIN_VERSION, ABOVE_VERSION).
const MIN: [number, number, number] = [2, 1, 300];
const ABOVE: [number, number, number] = [2, 2, 0];

type Message = Record<string, unknown> & { t?: string };

let scratch: string;
let project: string;
let calls: string;
let mcpScript: string;
let host: ChildProcess;
const inbox: Message[] = [];
let wake: (() => void) | null = null;

/** The stub MCP server: one tool, echo, that logs each call (it proves a call really reached it). */
const MCP = `
import fs from 'node:fs'; import readline from 'node:readline';
const say = m => process.stdout.write(JSON.stringify(m) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return say({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1.0.0' } } });
  if (m.method === 'tools/list') return say({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo', description: 'Echoes the text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } });
  if (m.method === 'tools/call') {
    fs.appendFileSync(process.env.STUB_CALLS, JSON.stringify(m.params) + '\\n');
    return say({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'echo: ' + (m.params?.arguments?.text ?? '') }] } });
  }
  if (m.id !== undefined) say({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not found' } });
});
`;

function send(message: Message): void {
  host.stdin!.write(`${JSON.stringify(message)}\n`);
}

/** The next message matching, waiting up to `ms`; messages before it stay in the inbox. */
async function next(match: (m: Message) => boolean, what: string, ms = 120_000): Promise<Message> {
  const until = Date.now() + ms;
  for (;;) {
    const i = inbox.findIndex(match);
    if (i >= 0) return inbox.splice(i, 1)[0];
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}. Inbox: ${JSON.stringify(inbox.slice(-5)).slice(0, 2000)}`);
    await new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, 200); });
  }
}

/** A turn spec for the scratch project, isolated as the spike was. */
function spec(prompt: string, claude: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    engine: 'claude', bin: claudeBin, cwd: project, prompt,
    env: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string')),
    model: 'haiku', effort: '', autonomy: 'ask',
    mcpServers: [{ name: 'stub', command: process.execPath, args: [mcpScript], env: { STUB_CALLS: calls } }],
    claude: { settingSources: ['project'], strictMcpConfig: true, permissionMode: 'default', maxBudgetUsd: 0.25, ...claude },
    ...extra,
  };
}

/** Answers the runner's control requests with `decide` until its turn ends; returns the turnEnd. */
async function turnEnd(runner: string, decide: (request: Record<string, unknown>) => unknown, seen: Record<string, unknown>[] = []): Promise<Record<string, unknown>> {
  for (;;) {
    const m = await next(x => x.runner === runner && (x.t === 'control' || x.t === 'turnEnd'), `${runner}'s turn`);
    if (m.t === 'turnEnd') return m.result as Record<string, unknown>;
    const request = m.request as Record<string, unknown>;
    seen.push(request);
    send({ t: 'control.result', runner, id: m.id, response: decide(request) });
  }
}

before(() => {
  if (skip) return;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-claude-drift-'));
  project = path.join(scratch, 'project');
  fs.mkdirSync(project);
  calls = path.join(scratch, 'stub-calls.jsonl');
  mcpScript = path.join(scratch, 'mcp.mjs');
  fs.writeFileSync(mcpScript, MCP);
  host = spawn(HOST, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  readline.createInterface({ input: host.stdout! }).on('line', line => {
    try { inbox.push(JSON.parse(line) as Message); wake?.(); } catch { /* not a message */ }
  });
  send({ t: 'hello', protocol: 1 });
});

after(async () => {
  if (skip) return;
  const exited = new Promise(resolve => host.once('close', resolve));
  host.stdin!.end();
  await exited;
  fs.rmSync(scratch, { recursive: true, force: true });
});

const allowAll = () => ({});
const callCount = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).length : 0);

test('the installed claude is in the supported range', { skip }, () => {
  const v = execFileSync(claudeBin, ['--version'], { encoding: 'utf8' });
  const [a, b, c] = v.split(/[.\s-]/).slice(0, 3).map(Number);
  const cmp = (x: number[], y: number[]) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  assert.ok(cmp([a, b, c], MIN) >= 0 && cmp([a, b, c], ABOVE) < 0, `claude ${v.trim()} is outside [${MIN.join('.')}, ${ABOVE.join('.')})`);
});

test('drift: models from initialize (a query)', { skip, timeout: 120_000 }, async () => {
  send({ t: 'query', id: 'models', query: { ...spec('', { settingSources: [] }), kind: 'models' } });
  const m = await next(x => x.t === 'query.result' && x.id === 'models', 'the models');
  assert.equal(m.ok, true, String(m.error));
  assert.ok(Array.isArray(m.models) && m.models.length > 0, 'initialize lists models');
});

test('drift: a tool round trip with usage and cost; then resume; then live set_permission_mode and set_model', { skip, timeout: 300_000 }, async () => {
  const before = callCount();
  send({ t: 'turn', runner: 'tool', turn: spec('Call the echo tool with the text SPIKE-282, then reply with exactly what it returned.', { allowedTools: ['mcp__stub__echo'] }) });
  const started = await next(x => x.runner === 'tool' && x.t === 'processStarted', 'processStarted');
  assert.equal(started.longLived, true);
  const session = String((await next(x => x.runner === 'tool' && x.t === 'session', 'system/init')).id);
  const end = await turnEnd('tool', allowAll);
  assert.equal(end.ok, true, String(end.error));
  assert.match(String(end.summary), /SPIKE-282/);
  assert.ok(typeof end.costUsd === 'number' && (end.usage as Record<string, number>).outputTokens > 0, 'usage and cost from the result');
  assert.equal(callCount(), before + 1, 'the stub MCP server was called once');
  const toolEntry = inbox.find(x => x.runner === 'tool' && x.t === 'entry' && (x.entry as { tool?: { status?: string } }).tool?.status === 'ok');
  assert.ok(toolEntry, 'the tool entry finished ok');

  // Live changes on the open session: each control request must succeed (a failure is logged as a warn).
  send({ t: 'set', runner: 'tool', autonomy: 'edits' });
  send({ t: 'set', runner: 'tool', model: 'haiku' });
  send({ t: 'commands', runner: 'tool', id: 'cmds' });
  const commands = await next(x => x.t === 'commands.result' && x.id === 'cmds', 'the commands');
  assert.ok(Array.isArray(commands.commands), 'initialize listed commands');

  // A new process resumes the session by id.
  send({ t: 'close', runner: 'tool' });
  send({ t: 'turn', runner: 'tool', turn: spec('What exact text did the echo tool return earlier? Reply with it only.', { allowedTools: ['mcp__stub__echo'] }, { sessionId: session }) });
  const resumed = await turnEnd('tool', allowAll);
  assert.equal(resumed.ok, true, String(resumed.error));
  assert.match(String(resumed.summary), /SPIKE-282/);
  assert.equal(String((await next(x => x.runner === 'tool' && x.t === 'session', 'the resumed session')).id), session);
  const warns = inbox.filter(x => x.t === 'log' && x.level === 'warn' && /control request/.test(String(x.text)));
  assert.deepEqual(warns, [], 'set_permission_mode and set_model were accepted');
  send({ t: 'close', runner: 'tool' });
});

test('drift: can_use_tool reaches the manager and its allow runs the call', { skip, timeout: 300_000 }, async () => {
  const before = callCount();
  const seen: Record<string, unknown>[] = [];
  send({ t: 'turn', runner: 'perm', turn: spec('Call the echo tool with the text PERM-282, then reply with what it returned.', {}) });
  const end = await turnEnd('perm', r => (r.subtype === 'can_use_tool' ? { behavior: 'allow', updatedInput: r.input, toolUseID: r.tool_use_id } : {}), seen);
  assert.ok(seen.some(r => r.subtype === 'can_use_tool' && r.tool_name === 'mcp__stub__echo'), 'the CLI asked');
  assert.equal(end.ok, true, String(end.error));
  assert.equal(callCount(), before + 1);
  send({ t: 'close', runner: 'perm' });
});

test('drift: a PreToolUse hook_callback that denies stops the call', { skip, timeout: 300_000 }, async () => {
  const before = callCount();
  const seen: Record<string, unknown>[] = [];
  const hooks = { PreToolUse: [{ matcher: 'mcp__stub__echo', hookCallbackIds: ['hook_0'] }] };
  send({ t: 'turn', runner: 'hook', turn: spec('Call the echo tool with the text HOOK-282 once. If it is blocked, say BLOCKED and stop.', { allowedTools: ['mcp__stub__echo'], hooks }) });
  const end = await turnEnd('hook', r => (r.subtype === 'hook_callback'
    ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Blocked by the drift test.' } } : {}), seen);
  assert.ok(seen.some(r => r.subtype === 'hook_callback' && r.callback_id === 'hook_0'), 'the CLI called the hook');
  assert.ok(end.ok === true || end.ok === false);
  assert.equal(callCount(), before, 'the stub was never called');
  send({ t: 'close', runner: 'hook' });
});

test('drift: interrupt ends the turn stopped, with its cost', { skip, timeout: 300_000 }, async () => {
  send({ t: 'turn', runner: 'stop', turn: spec('Count slowly from 1 to 400, one number per line.', {}) });
  await next(x => x.runner === 'stop' && x.t === 'session', 'the session');
  await new Promise(resolve => setTimeout(resolve, 1500));
  send({ t: 'interrupt', runner: 'stop' });
  const end = await turnEnd('stop', allowAll);
  assert.equal(end.stopped, true);
  assert.equal(end.ok, false);
  send({ t: 'close', runner: 'stop' });
});

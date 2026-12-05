// ACH-282 (R10 part B, docs/rust-migration/runner-protocol.md): Claude driven from the Rust engine host,
// with no Node worker and no Agent SDK in the path. The acceptance: the Claude turn loop of
// tests/contract/stubEngine.test.ts, through ExternalRunner and the Rust host, with the stub claude
// (tests/contract/engine/stub.mjs, its stream-json control protocol). The policy (hooks, approvals,
// mid-turn mail) is answered by the manager over the protocol's `control` messages.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { ClaudeRunner } from '../server/agents/claude.ts';
import { ExternalRunner } from '../server/agents/external.ts';
import { claudeDreamEngine, claudeHostDreamEngine } from '../server/dream.ts';
import { discoverClaudeModels } from '../server/models.ts';
import { AgentManager, createEngineRunner } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import type { Runner, RunnerContext, RunnerHooks, TurnResult } from '../server/agents/runner.ts';
import type { Agent, Approval, Entry, ServerEvent } from '../shared/types.ts';
import { startEngineHub, type EngineHub } from './contract/engine/hub.ts';
import { FakeDreamEngine, tempDir, waitFor } from './helpers.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const HOST = path.join(ROOT, 'rust', 'target', 'release', 'podcode-engines');
const skip = fs.existsSync(HOST) ? false : 'The Rust host is not built (npm run build:core).';

let hub: EngineHub;
let dir: string;
let manager: AgentManager;
const events: ServerEvent[] = [];
const savedEnv = { ...process.env };

before(async () => {
  if (skip) return;
  dir = tempDir('ext-claude');
  hub = await startEngineHub({ dir });
  Object.assign(process.env, hub.env);
  const store = new Store(path.join(dir, '.podcode'));
  store.load();
  manager = new AgentManager(store, { broadcast: event => events.push(event) }, hub.engines(), {
    worktreesRoot: path.join(dir, 'worktrees'),
    dreamEngine: new FakeDreamEngine().engine,
    // Claude through the Rust host; the lead (agy) in-process, as before.
    createRunner: ctx => ctx.agent().engine === 'claude' ? new ExternalRunner(ctx, HOST) : createEngineRunner(ctx),
  });
  manager.init();
});

after(async () => {
  if (skip) return;
  await manager.shutdown();
  await hub.close();
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

const agentOf = (id: string) => manager.snapshot().agents.find(a => a.id === id)!;
const settled = (id: string) => !['working', 'waiting'].includes(agentOf(id).status);
const entries = (id: string): Entry[] => manager.entries(id);
const approvals = (): Approval[] => events.flatMap(e => (e.type === 'approval' ? [e.approval] : []));

test('claude via the Rust host: hooks and mid-turn mail from the project lead reach the running turn', { skip, timeout: 90_000 }, async () => {
  const project = manager.addProject({ name: 'api', path: path.join(dir, 'api'), create: true });
  const lead = await manager.create({ name: 'Lea', engine: 'antigravity', projectIds: [project.id], autonomy: 'full' });
  const bo = await manager.create({ name: 'Bo', engine: 'claude', projectIds: [project.id], autonomy: 'full' });
  manager.setProjectLead(project.id, lead.id, { kind: 'user' });

  await manager.send(bo.id, 'Build the endpoint');
  const turn = await hub.nextTurn({ engine: 'claude' });
  assert.ok(turn.prompt.includes('Build the endpoint'));
  assert.equal(turn.process?.protocol, 'claude-stream-json');
  await waitFor(() => agentOf(bo.id).sessionId === turn.sessionId, 'system/init gave the session id');

  // The manager's PreToolUse guard (soul.md is off limits to edit tools) answers through control/hook_callback.
  const guarded = await turn.tool('Write', { file_path: path.join(agentOf(bo.id).home, 'soul.md'), content: 'x' });
  assert.equal(guarded.denied, true, 'the hook denied the write');
  await waitFor(() => entries(bo.id).find(e => e.kind === 'tool' && e.tool?.name === 'Write' && e.tool.status === 'error'), 'the denied write, as an error');

  // The lead writes while Bo works: the mail is urgent, so it rides in Bo's next tool result (PostToolUse).
  await manager.send(lead.id, 'Check on Bo');
  const leadTurn = await hub.nextTurn({ engine: 'agy', text: 'Check on Bo' });
  await manager.commsCall(leadTurn.token!, 'send_message', { to_agent_id: bo.id, text: 'Use the v2 router, not v1.' });
  await leadTurn.complete('Told Bo.');
  const read = await turn.tool('Read', { file_path: path.join(turn.cwd, 'router.ts') });
  assert.equal(read.denied, false);
  assert.equal(read.mail?.length, 1, 'the mail came in the PostToolUse hook');
  assert.match(read.mail![0], /Use the v2 router, not v1\./);

  await turn.usage({ used: 1200, size: 200_000, input: 30, output: 5 });
  await turn.complete('Endpoint built on the v2 router.');
  await waitFor(() => entries(bo.id).some(e => e.kind === 'agent' && e.text === 'Endpoint built on the v2 router.'), 'the reply');

  // Mail taken during the turn is followed up in a turn of its own (ACH-149 F1), in the same process.
  const followUp = await hub.nextTurn({ engine: 'claude', text: 'reached you mid-turn' });
  assert.equal(followUp.process?.pid, turn.process?.pid, 'one claude process for the session');
  await followUp.complete('Already on v2.');
  await waitFor(() => settled(bo.id), 'the follow-up ended');
  assert.deepEqual(entries(bo.id).find(e => e.kind === 'done')?.meta?.usage, { inputTokens: 30, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, 'the first turn\'s usage, from its result');
  assert.equal(agentOf(bo.id).context?.window, 200_000, 'the window from modelUsage');

});

test('claude via the Rust host: an approval through can_use_tool; a stop retires the process, and the next turn resumes the session', { skip, timeout: 90_000 }, async () => {
  const cy = await manager.create({ name: 'Cyd', engine: 'claude', projectIds: null, autonomy: 'ask' });
  await manager.send(cy.id, 'Clean the build folder');
  const turn = await hub.nextTurn({ engine: 'claude', text: 'Clean the build folder' });

  const asked = turn.ask('Bash', { command: 'rm -rf build' });
  const approval = await waitFor(() => approvals().find(a => a.agentId === cy.id), 'an approval');
  assert.equal(approval.toolName, 'Bash');
  manager.resolveApproval(approval.id, { allow: false, message: 'Not now.' });
  const answer = await asked;
  assert.equal(answer.allowed, false);
  assert.match(answer.message ?? '', /The user denied this: Not now\./);

  // The user's stop goes through ScopedRunner, which retires the Claude process (stdin closed), not an interrupt.
  await manager.stop(cy.id);
  assert.equal(await turn.cancelled, 'closed');
  await waitFor(() => settled(cy.id), 'stopped');

  // A new process resumes the same session.
  await manager.send(cy.id, 'Try again');
  const again = await hub.nextTurn({ engine: 'claude', text: 'Try again' });
  assert.notEqual(again.process?.pid, turn.process?.pid);
  assert.equal(again.process?.resumed, true);
  assert.equal(again.sessionId, turn.sessionId);
  await again.complete('Done.');
  await waitFor(() => settled(cy.id), 'the resumed turn ended');
});

test('claude via the Rust host, the runner alone: live settings, the commands list, and an interrupt the CLI reports', { skip, timeout: 90_000 }, async () => {
  const turnEnds: TurnResult[] = [];
  let ready = 0;
  const hooks: RunnerHooks = {
    session: () => {}, entry: () => {}, activity: () => {}, turnStart: () => {}, processStarted: () => {},
    turnEnd: r => { turnEnds.push(r); }, ready: () => { ready++; }, context: () => {}, closed: () => {},
    approval: async () => ({ allow: true }),
  };
  const agent = { id: 'solo', name: 'Solo', engine: 'claude', autonomy: 'edits', role: 'dev', model: '', effort: '', sessionId: null, worktree: null, home: tempDir('solo-home') } as unknown as Agent;
  const runner = new ExternalRunner({ agent: () => agent, project: null, cwd: tempDir('solo'), binPath: hub.engines().claude.path, hooks, instructions: () => 'INSTRUCTIONS' }, HOST);
  try {
    assert.equal(await runner.commands(), undefined, 'no session yet');
    runner.send('Look around');
    const turn = await hub.nextTurn({ engine: 'claude', text: 'Look around' });
    assert.equal(turn.options?.permissionMode, 'acceptEdits', 'edits: --permission-mode=acceptEdits');
    assert.deepEqual(await runner.commands(), [], 'initialize listed none');
    // Live changes go to the running CLI as control requests; the turn goes on.
    await runner.setModel('stub-model');
    await runner.setAutonomy('ask');
    await runner.setEffort('high');
    await runner.interrupt();
    assert.equal(await turn.cancelled, 'interrupt');
    await waitFor(() => ready === 1, 'ready after the interrupt');
    assert.equal(turnEnds.length, 1);
    assert.equal(turnEnds[0].stopped, true, 'the CLI reported the stopped turn');
  } finally {
    await runner.dispose();
  }
});

// ---- parity: the Agent SDK (ClaudeRunner) and the Rust host, on one recorded Claude session -------

/** A recording claude: notes its argv and every stdin line, answers initialize, and plays one turn. */
function recordingClaude(dir: string): { bin: string; record: string } {
  const record = path.join(dir, 'record.ndjson');
  const script = path.join(dir, 'claude.mjs');
  fs.writeFileSync(script, `
import fs from 'node:fs'; import readline from 'node:readline';
const out = m => process.stdout.write(JSON.stringify(m) + '\\n');
if (process.argv.includes('--version')) { console.log('2.1.321 (Claude Code)'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? null }) + '\\n');
const session = 'sess-parity';
const asst = (uuid, content, usage = { input_tokens: 0, output_tokens: 0 }) => out({ type: 'assistant', uuid, session_id: session, parent_tool_use_id: null, message: { model: 'opus', content, usage } });
readline.createInterface({ input: process.stdin }).on('line', line => {
  fs.appendFileSync(${JSON.stringify(record)}, line + '\\n');
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request.subtype === 'initialize') return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [], models: [] } } });
  if (m.type !== 'user') return;
  out({ type: 'system', subtype: 'init', session_id: session, uuid: 'u0' });
  asst('u1', [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'src/a.ts' } }], { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 3 });
  out({ type: 'user', uuid: 'u2', session_id: session, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'line1\\nline2' }] } });
  asst('u3', [{ type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: 'cd sub && npm test' } }]);
  out({ type: 'user', uuid: 'u4', session_id: session, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'boom', is_error: true }] } });
  out({ type: 'system', subtype: 'compact_boundary', uuid: 'u5', session_id: session });
  asst('u6', [{ type: 'text', text: 'Done.' }]);
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: session, uuid: 'u7', duration_ms: 5, num_turns: 2, total_cost_usd: 0.0123, usage: { input_tokens: 12, output_tokens: 7, cache_read_input_tokens: 90, cache_creation_input_tokens: 4 }, modelUsage: { opus: { inputTokens: 12, contextWindow: 200000 } } });
});
`);
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return { bin, record };
}

test('parity: one recorded Claude session through the Agent SDK and through the Rust host: the same argv, initialize, message and hooks', { skip, timeout: 60_000 }, async () => {
  const dir = tempDir('claude-parity');
  const cwd = tempDir('claude-parity-cwd');
  const { bin, record } = recordingClaude(dir);
  const run = async (make: (ctx: RunnerContext) => Runner) => {
    const calls: unknown[] = [];
    let ready = 0;
    const hooks: RunnerHooks = {
      session: id => calls.push(['session', id]), entry: e => calls.push(['entry', e]), activity: t => calls.push(['activity', t]),
      touched: p => calls.push(['touched', p]), turnStart: () => calls.push(['turnStart']),
      processStarted: (pid, longLived) => calls.push(['processStarted', typeof pid, longLived ?? false]),
      turnEnd: r => calls.push(['turnEnd', r]), ready: () => { ready++; calls.push(['ready']); }, context: r => calls.push(['context', r]),
      approval: async () => ({ allow: true }), closed: e => calls.push(['closed', e ?? null]),
    };
    const agent = { id: 'p1', name: 'Pat', engine: 'claude', autonomy: 'edits', role: 'dev', model: 'opus', effort: 'high', serviceTier: 'fast', sessionId: null, worktree: null, useMcp: false, home: path.join(dir, 'home') } as unknown as Agent;
    const runner = make({ agent: () => agent, project: null, cwd, binPath: bin, hooks, commsToken: 'tok', instructions: () => 'INSTRUCTIONS', preparePrompt: t => `PREPARED ${t}`, directories: () => [path.join(dir, 'extra')] });
    runner.send('Fix the watcher.');
    await waitFor(() => ready === 1, 'the recorded turn to end', 30_000);
    await runner.dispose?.();
    const [head, ...lines] = fs.readFileSync(record, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    const strip = (m: Record<string, unknown>) => { const { request_id: _id, ...rest } = m; return rest; };
    return { calls: JSON.parse(JSON.stringify(calls)), head, stdin: lines.filter(l => l.type !== 'control_response').map(strip) };
  };
  const sdk = await run(ctx => new ClaudeRunner(ctx));
  const rust = await run(ctx => new ExternalRunner(ctx, HOST));
  assert.deepEqual(rust.head, sdk.head, 'the same argv, in the same order, and the SDK entrypoint');
  assert.deepEqual(rust.stdin, sdk.stdin, 'the same initialize (hooks, instructions) and user message');
  // The one difference: the SDK spawns the CLI before turnStart, the host just after it (as for Codex).
  // The tracker roots at the CLI's pid either way, and a CLI just started has nothing under it yet.
  const started = (calls: unknown[]) => calls.filter(c => (c as unknown[])[0] === 'processStarted');
  assert.deepEqual(started(rust.calls), [['processStarted', 'number', true]]);
  assert.deepEqual(started(sdk.calls), [['processStarted', 'number', true]]);
  const rest = (calls: unknown[]) => calls.filter(c => (c as unknown[])[0] !== 'processStarted');
  assert.deepEqual(rest(rust.calls), rest(sdk.calls), 'the same hooks, in the same order, with the same entries, usage and cost');
});

test('model listing through the Rust host: the stub CLI\'s initialize models, as the Agent SDK lists them', { skip, timeout: 60_000 }, async () => {
  const bin = hub.engines().claude.path!;
  const viaHost = await discoverClaudeModels(bin, HOST);
  const viaSdk = await discoverClaudeModels(bin);
  assert.deepEqual(viaHost, viaSdk);
  assert.deepEqual(viaHost.models.map(m => m.value), ['stub-model']);
});

test('dreams through the Rust host: the same CLI arguments, initialize and prompt as the Agent SDK, and the same answer', { skip, timeout: 60_000 }, async () => {
  const dir = tempDir('claude-dream');
  const cwd = tempDir('claude-dream-cwd');
  const { bin, record } = recordingClaude(dir);
  // Dreams refuse to run under npm test (a real model); this CLI is a recording, so let them run here.
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  const agent = { model: 'haiku', engine: 'claude' } as Agent;
  const dream = async (engine: ReturnType<typeof claudeDreamEngine>) => {
    const answer = await engine({ agent, prompt: 'Review this.', cwd, signal: new AbortController().signal } as never);
    const [head, ...lines] = fs.readFileSync(record, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    return { answer, head, stdin: lines.filter(l => l.type !== 'control_response').map(({ request_id: _id, ...rest }) => rest) };
  };
  try {
    const sdk = await dream(claudeDreamEngine(bin));
    const rust = await dream(claudeHostDreamEngine(bin, HOST));
    assert.deepEqual(rust.head, sdk.head, 'the same argv');
    assert.deepEqual(rust.stdin, sdk.stdin, 'the same initialize (the dream system prompt) and prompt');
    assert.deepEqual(rust.answer, sdk.answer);
    assert.deepEqual(rust.answer, { text: 'Done.', tokens: 113, costUsd: 0.0123 });
  } finally {
    if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved;
  }
});

test('side answers through the Rust host: a fork of the running session, guarded to its tools, its answer and usage back', { skip, timeout: 60_000 }, async () => {
  let ready = 0;
  let session = '';
  const hooks: RunnerHooks = {
    session: id => { session = id; agent.sessionId = id; }, entry: () => {}, activity: () => {}, turnStart: () => {}, processStarted: () => {},
    turnEnd: () => {}, ready: () => { ready++; }, context: () => {}, closed: () => {}, approval: async () => ({ allow: true }),
  };
  const agent = { id: 'sider', name: 'Sid', engine: 'claude', autonomy: 'edits', role: 'dev', model: '', effort: '', sessionId: null as string | null, worktree: null, home: tempDir('sid-home') } as unknown as Agent;
  const runner = new ExternalRunner({ agent: () => agent, project: null, cwd: tempDir('sid'), binPath: hub.engines().claude.path, hooks, commsToken: 'main-token', instructions: () => 'INSTRUCTIONS' }, HOST);
  try {
    runner.send('Long job');
    const turn = await hub.nextTurn({ engine: 'claude', text: 'Long job' });
    await waitFor(() => session, 'the session id');
    const side = runner.side('What are you on?', { allowedTools: ['Read', 'mcp__podcode__list_agents'], commsToken: 'side-token' });
    assert.ok(side, 'a side answer can start beside a running turn');
    const fork = await hub.nextTurn({ engine: 'claude', text: 'What are you on?' });
    assert.equal(fork.sessionId, session, 'it resumes the session');
    assert.equal(fork.token, 'side-token', 'with its own comms credential');
    const argv = hub.invocations().filter(i => i.engine === 'claude').at(-1)!.argv;
    assert.ok(argv.includes('--fork-session') && argv.includes('--no-session-persistence'), argv.join(' '));
    assert.ok(argv.includes('--allowedTools=mcp__podcode__list_agents'), 'only its MCP tools are pre-approved');
    // Its guard refuses a tool off the list, and asks nobody.
    const refused = await fork.tool('Bash', { command: 'ls' });
    assert.equal(refused.denied, true);
    await fork.usage({ input: 9, output: 2 });
    await fork.complete('On the long job.');
    const answer = await side!;
    assert.deepEqual(answer, { ok: true, text: 'On the long job.', error: undefined, costUsd: 0, usage: { inputTokens: 9, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } });
    await turn.complete('Done.');
    await waitFor(() => ready === 1, 'ready');
  } finally {
    await runner.dispose();
  }
});

test('nothing but the stubs ran', { skip }, () => {
  for (const engine of new Set(hub.invocations().map(i => i.engine))) assert.ok(['agy', 'claude'].includes(engine), engine);
});

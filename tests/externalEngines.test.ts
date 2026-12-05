// ACH-283 (R10 part C, docs/rust-migration/runner-protocol.md): OrcaCode and Antigravity (agy) driven
// from the Rust engine host. Each recorded session runs through the in-process runner and through
// ExternalRunner and the host; the hooks, what the CLI received, and the decisions must match. The
// recordings are the in-process runners' own: tests/fixtures/antigravity (fake-agy.mjs) and the
// stand-in orcacode of tests/orcacode.test.ts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { AntigravityRunner, type AntigravityTimings } from '../server/agents/antigravity.ts';
import { ExternalRunner } from '../server/agents/external.ts';
import { OrcacodeRunner } from '../server/agents/orcacode.ts';
import type { ApprovalRequest, Runner, RunnerContext, RunnerHooks } from '../server/agents/runner.ts';
import type { Agent, ApprovalDecision } from '../shared/types.ts';
import { AgentManager, createEngineRunner } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import type { ServerEvent } from '../shared/types.ts';
import { startEngineHub, STUB_BIN } from './contract/engine/hub.ts';
import { discoverAntigravityModels, discoverOrcacodeModels } from '../server/models.ts';
import { FakeDreamEngine, tempDir, waitFor } from './helpers.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const HOST = path.join(ROOT, 'rust', 'target', 'release', 'podcode-engines');
const FIXTURES = path.join(ROOT, 'tests', 'fixtures', 'antigravity');
const FAKE_AGY = path.join(FIXTURES, 'fake-agy.mjs');

/** The host's hello: a build older than these adapters skips the tests rather than failing them. */
function hostEngines(): string[] {
  try {
    const out = spawnSync(HOST, [], { input: `${JSON.stringify({ t: 'hello', protocol: 1 })}\n`, encoding: 'utf8', timeout: 10_000 }).stdout;
    return (JSON.parse(out.split('\n')[0]) as { engines?: string[] }).engines ?? [];
  } catch {
    return [];
  }
}
const skip = !fs.existsSync(HOST) ? 'The Rust host is not built (npm run build:core).' : !hostEngines().includes('antigravity') ? 'The Rust host build is older than its OrcaCode and agy adapters (npm run build:core).' : false;

const agentOf = (engine: Agent['engine'], over: Partial<Agent> = {}): Agent => ({
  id: 'a1', name: engine === 'orcacode' ? 'Ada' : 'Gia', engine, projectIds: ['p1'], worktree: null, home: '/tmp/podcode-test/agents/a1', dreaming: true, model: '', effort: '',
  autonomy: 'ask', useMcp: false, role: 'dev', instructions: '', status: 'idle', activity: '',
  currentTask: null, sessionId: null, createdAt: 0, lastActiveAt: 0, turnStartedAt: null, unread: false,
  costUsd: 0, tokens: 0, turns: 0, queued: 0, lastSummary: '', error: null, ...over,
});

type Call = unknown[];

/** Ids carry a random per-turn key (and random suffixes): the same shape is what must match. */
function normalized(calls: Call[], dir: string): unknown {
  return JSON.parse(JSON.stringify(calls)
    .replaceAll(dir, 'DIR')
    .replace(/"id":"[0-9a-f]{8}-[0-9a-f]{8}"/g, '"id":"KEY-RAND"')
    .replace(/"id":"[0-9a-f]{8}-/g, '"id":"KEY-'));
}

/** One runner, its hooks noted, one turn per send; returns what the hooks saw. */
async function run(make: (ctx: RunnerContext) => Runner, agent: Agent, dir: string, binPath: string | null, opts: { approve?: (r: ApprovalRequest) => ApprovalDecision | Promise<ApprovalDecision>; directories?: string[]; texts?: string[] } = {}) {
  const calls: Call[] = [];
  let ready = 0;
  const hooks: RunnerHooks = {
    session: id => { agent.sessionId = id; calls.push(['session', id]); },
    entry: e => calls.push(['entry', e]),
    activity: t => calls.push(['activity', t]),
    touched: p => calls.push(['touched', p]),
    turnStart: () => calls.push(['turnStart']),
    processStarted: (pid, longLived) => calls.push(['processStarted', typeof pid, longLived ?? false]),
    turnEnd: r => calls.push(['turnEnd', r]),
    ready: () => { ready++; calls.push(['ready']); },
    context: r => calls.push(['context', r]),
    approval: async (request, signal) => { calls.push(['approval', request]); return opts.approve ? opts.approve(request) : signal.aborted ? { allow: false } : { allow: true }; },
    closed: e => calls.push(['closed', e ?? null]),
  };
  const runner = make({
    agent: () => agent, project: { id: 'p1', name: 'App', path: dir, createdAt: 0, exists: true, isGit: false },
    cwd: dir, binPath, hooks, commsToken: 'tok-secret-1', instructions: () => 'FULL INSTRUCTIONS', directories: () => opts.directories ?? [],
  });
  const texts = opts.texts ?? ['Do the thing.'];
  for (const [i, text] of texts.entries()) {
    runner.send(text);
    const until = Date.now() + 30_000;
    while (ready < i + 1) {
      if (Date.now() > until) { runner.close(); throw new Error(`no ready after turn ${i + 1}`); }
      await new Promise(r => setTimeout(r, 10));
    }
  }
  await runner.dispose?.();
  return calls;
}

// ---- Antigravity ------------------------------------------------------------------------------------

interface AgyCase { name: string; fixture: string; agent?: Partial<Agent>; env?: Record<string, string>; timings?: AntigravityTimings; approve?: (r: ApprovalRequest) => ApprovalDecision | Promise<ApprovalDecision>; dirs?: boolean; binPath?: null }

const AGY_CASES: AgyCase[] = [
  { name: 'a turn', fixture: 'turn.ndjson' },
  { name: 'a resumed session, a permission, a cancel', fixture: 'resume-permission-cancel.ndjson', agent: { sessionId: '74b6900e-5122-4fa5-91f2-33ad2f142c45' } },
  { name: 'MCP tools', fixture: 'mcp.ndjson' },
  { name: 'permissions, always', fixture: 'synthetic-permissions.ndjson', approve: () => ({ allow: true, always: true }) },
  { name: 'permissions, denied', fixture: 'synthetic-permissions.ndjson', approve: () => ({ allow: false }) },
  { name: 'permissions, read-only', fixture: 'synthetic-permissions.ndjson', agent: { autonomy: 'readonly' }, approve: () => ({ allow: true, always: true }) },
  { name: 'permissions, full', fixture: 'synthetic-permissions.ndjson', agent: { autonomy: 'full' } },
  { name: 'permissions, the SuperAgent', fixture: 'synthetic-permissions.ndjson', agent: { role: 'super', autonomy: 'full' } },
  { name: 'mode, model, effort and folders', fixture: 'turn.ndjson', agent: { autonomy: 'edits', model: 'gemini-4-hydrogen', effort: 'high' }, dirs: true },
  { name: 'an effort agy does not have', fixture: 'turn.ndjson', agent: { effort: 'max' } },
  { name: 'a refused mode', fixture: 'synthetic-mode-refused.ndjson' },
  { name: 'not signed in', fixture: 'synthetic-not-signed-in.ndjson' },
  { name: 'an error', fixture: 'synthetic-error.ndjson' },
  { name: 'a missing session starts over', fixture: 'synthetic-missing-session.ndjson', agent: { sessionId: 'gone-session' } },
  { name: 'a resume that needs sign-in', fixture: 'synthetic-resume-auth.ndjson', agent: { sessionId: 'kept-session' } },
  { name: 'a start that hangs', fixture: 'synthetic-hang-start.ndjson', timings: { startMs: 300 } },
  { name: 'the watchdog', fixture: 'synthetic-hang-prompt.ndjson', timings: { watchdogMs: 300, cancelMs: 2000 } },
  { name: 'the watchdog, then a kill', fixture: 'synthetic-hang-prompt.ndjson', timings: { watchdogMs: 300, cancelMs: 300 }, env: { FAKE_AGY_IGNORE_CANCEL: '1' } },
  { name: 'a blocked tool', fixture: 'synthetic-schedule.ndjson' },
  { name: 'unmapped writes, read-only', fixture: 'synthetic-unmapped-write.ndjson', agent: { autonomy: 'readonly' }, approve: () => ({ allow: true, always: true }) },
  { name: 'unmapped writes, ask', fixture: 'synthetic-unmapped-write.ndjson', approve: () => ({ allow: true, always: true }) },
  { name: 'steady progress keeps the watchdog off', fixture: 'synthetic-steady.ndjson', timings: { watchdogMs: 300 }, env: { FAKE_AGY_STEP_MS: '120' } },
  { name: 'no agy', fixture: 'turn.ndjson', binPath: null },
];

for (const c of AGY_CASES) {
  test(`agy parity: ${c.name}`, { skip, timeout: 60_000 }, async () => {
    const results: { calls: unknown; log: unknown }[] = [];
    for (const external of [false, true]) {
      const dir = tempDir('agy-parity');
      const log = path.join(dir, 'agy.log');
      const extra = tempDir('agy-extra');
      const env = { FAKE_AGY_FIXTURE: path.join(FIXTURES, c.fixture), FAKE_AGY_LOG: log, ...c.env };
      const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
      Object.assign(process.env, env);
      try {
        const calls = await run(ctx => external ? new ExternalRunner(ctx, HOST, { antigravity: c.timings }) : new AntigravityRunner(ctx, c.timings), agentOf('antigravity', c.agent), dir, c.binPath === null ? null : FAKE_AGY,
          { approve: c.approve, directories: c.dirs ? [extra, '/no/such/folder', 'relative'] : [] });
        const logged = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>).filter(m => !m.argv) : [];
        results.push({ calls: normalized(calls, dir), log: JSON.parse(JSON.stringify(logged).replaceAll(dir, 'DIR').replaceAll(extra, 'EXTRA')) });
      } finally {
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      }
    }
    const [ts, rust] = results;
    if (c.binPath !== null) assert.ok((ts.log as unknown[]).length > 0 && (ts.calls as unknown[]).length > 3, 'the recording ran');
    assert.deepEqual(rust.log, ts.log, 'agy received the same requests and answers');
    assert.deepEqual(rust.calls, ts.calls, 'the same hooks, in the same order');
  });
}

// ---- OrcaCode -----------------------------------------------------------------------------------------

function fakeOrcacode(dir: string): string {
  const bin = path.join(dir, 'orca code bin', 'orcacode');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const after = flag => args[args.indexOf(flag) + 1];
const out = ${JSON.stringify(dir)};
const prompt = fs.readFileSync(after('--prompt-file'), 'utf8');
fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify({ args, prompt, mcp: args.includes('--mcp-config') ? fs.readFileSync(after('--mcp-config'), 'utf8') : null }));
const emit = event => process.stdout.write(JSON.stringify(event) + '\\n');
const sessionId = args.includes('--resume') ? after('--resume') : 'sess-1';
emit({ type: 'metadata', model: 'gpt-6-sol', sessionId, resumed: args.includes('--resume') });
emit({ type: 'tool_call', tool_call_id: 'c1', tool_name: 'shell', input: { command: 'npm test' } });
const finish = decision => {
  fs.writeFileSync(path.join(out, 'decision.txt'), decision);
  emit({ type: 'tool_result', tool_call_id: 'c1', tool_name: 'shell', output: 'all passed', is_error: false });
  emit({ type: 'usage', usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheCreateTokens: 0 } });
  emit({ type: 'assistant', message: 'Done.' });
  emit({ type: 'result', message: 'Done.' });
  const status = prompt.includes('MAXSTEPS') ? 'max_steps' : 'success';
  emit({ type: 'summary', status, sessionId, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheCreateTokens: 5, cost: 0.01 } });
  process.exit(status === 'success' ? 0 : 1);
};
if (args.includes('stdio')) {
  emit({ type: 'approval_request', id: 'approval-1', tool_call_id: 'c1', tool_name: 'shell', input: { command: 'npm test' } });
  let buffer = '';
  process.stdin.on('data', chunk => {
    buffer += chunk;
    const line = buffer.split('\\n')[0];
    if (buffer.includes('\\n')) finish(line);
  });
} else finish('none');
`, { mode: 0o755 });
  return bin;
}

interface OrcaCase { name: string; agent?: Partial<Agent>; approve?: (r: ApprovalRequest) => ApprovalDecision; texts?: string[] }

const ORCA_CASES: OrcaCase[] = [
  { name: 'a turn with an approval over stdin, then a resumed one', texts: ['First', 'Second'] },
  { name: 'the SuperAgent is refused unasked', agent: { role: 'super', autonomy: 'readonly' } },
  { name: 'a denial, and a turn out of steps', approve: () => ({ allow: false }), texts: ['Go MAXSTEPS'] },
  { name: 'full: --yolo, stdin closed', agent: { autonomy: 'full' } },
  { name: 'always', approve: () => ({ allow: true, always: true }) },
];

for (const c of ORCA_CASES) {
  test(`orcacode parity: ${c.name}`, { skip, timeout: 60_000 }, async () => {
    const results: { calls: unknown; run: unknown; decision: string }[] = [];
    for (const external of [false, true]) {
      const dir = tempDir('orca-parity');
      const bin = fakeOrcacode(dir);
      const calls = await run(ctx => external ? new ExternalRunner(ctx, HOST) : new OrcacodeRunner(ctx), agentOf('orcacode', c.agent), dir, bin, { approve: c.approve, texts: c.texts });
      const ran = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')) as { args: string[]; prompt: string; mcp: string | null };
      // The private folder is gone with the turn, whichever side made it.
      const prompt = ran.args[ran.args.indexOf('--prompt-file') + 1];
      assert.equal(fs.existsSync(path.dirname(prompt)), false, 'the prompt folder is removed');
      const args = ran.args.map(a => a.startsWith(path.dirname(prompt)) ? a.replace(path.dirname(prompt), 'TMP') : a);
      results.push({ calls: normalized(calls, dir), run: { ...ran, args }, decision: fs.readFileSync(path.join(dir, 'decision.txt'), 'utf8') });
    }
    const [ts, rust] = results;
    assert.deepEqual(rust.run, ts.run, 'the same arguments, prompt and MCP config');
    assert.equal(rust.decision, ts.decision, 'the same answer over stdin');
    assert.deepEqual(rust.calls, ts.calls, 'the same hooks, in the same order');
  });
}

// ---- the turn loops, with the stub engines (tests/contract/engine/stub.mjs) ---------------------------

/** A manager on the stub engines: in-process runners, or ExternalRunner and the host for OrcaCode and agy. */
async function stubManager(external: boolean) {
  const dir = tempDir(external ? 'loop-ext' : 'loop-ts');
  const hub = await startEngineHub({ dir });
  const savedEnv = { ...process.env };
  Object.assign(process.env, hub.env);
  const store = new Store(path.join(dir, '.podcode'));
  store.load();
  const events: ServerEvent[] = [];
  const manager = new AgentManager(store, { broadcast: e => events.push(e) }, hub.engines(), {
    worktreesRoot: path.join(dir, 'worktrees'),
    dreamEngine: new FakeDreamEngine().engine,
    createRunner: ctx => external && ['orcacode', 'antigravity'].includes(ctx.agent().engine) ? new ExternalRunner(ctx, HOST) : createEngineRunner(ctx),
  });
  manager.init();
  const agentOf = (id: string) => manager.snapshot().agents.find(a => a.id === id)!;
  return {
    dir, hub, manager, agentOf,
    settled: (id: string) => !['working', 'waiting'].includes(agentOf(id).status),
    entries: (id: string) => manager.entries(id),
    approvals: () => events.flatMap(e => (e.type === 'approval' ? [e.approval] : [])),
    close: async () => {
      await manager.shutdown();
      await hub.close();
      for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
      Object.assign(process.env, savedEnv);
    },
  };
}

for (const external of [false, true]) {
  const where = external ? 'through the Rust host' : 'in-process';
  test(`turn loop ${where}: the stub orcacode (tools, an approval on stdin, usage, a resumed session, a stop) and the stub agy`, { skip: external ? skip : false, timeout: 120_000 }, async () => {
    const m = await stubManager(external);
    try {
      const project = m.manager.addProject({ name: 'app', path: path.join(m.dir, 'app'), create: true });

      // OrcaCode.
      const orca = await m.manager.create({ name: 'Orla', engine: 'orcacode', projectIds: [project.id], autonomy: 'ask' });
      await m.manager.send(orca.id, 'Fix the flaky test');
      const turn = await m.hub.nextTurn({ engine: 'orcacode' });
      assert.equal(turn.fresh, true);
      assert.ok(turn.prompt.endsWith('Fix the flaky test'), 'the prompt file, after the instructions');
      assert.match(turn.token ?? '', /^[0-9a-f-]{72}$/, 'the comms token came in the --mcp-config file');
      assert.equal(turn.options.mode, 'ask');
      await turn.think();
      await turn.tool('Read', { file_path: path.join(turn.cwd, 'store.ts') }, { output: 'export class Store {}' });
      await waitFor(() => m.entries(orca.id).find(e => e.kind === 'tool' && e.tool?.name === 'Read' && e.tool.status === 'ok'), 'the Read row, finished');
      const asked = turn.ask('Bash', { command: 'rm -rf build' });
      const approval = await waitFor(() => m.approvals().find(a => a.agentId === orca.id), 'an approval');
      assert.equal(approval.toolName, 'Bash');
      m.manager.resolveApproval(approval.id, { allow: true });
      const answer = await asked;
      assert.deepEqual([answer.allowed, answer.option], [true, 'allow']);
      await turn.usage({ input: 30, output: 4 });
      await turn.complete('Fixed.');
      await waitFor(() => m.settled(orca.id), 'the turn ended');
      assert.equal(m.agentOf(orca.id).sessionId, turn.sessionId);
      assert.ok(m.entries(orca.id).some(e => e.kind === 'agent' && e.text === 'Fixed.'));
      assert.deepEqual(m.entries(orca.id).find(e => e.kind === 'done')?.meta?.usage, { inputTokens: 30, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 });
      await m.manager.send(orca.id, 'And the other one');
      const second = await m.hub.nextTurn({ sessionId: turn.sessionId });
      assert.equal(second.fresh, false);
      assert.notEqual(second.process?.pid, turn.process?.pid, 'one orcacode process per turn');
      await waitFor(() => m.agentOf(orca.id).status === 'working', 'working');
      await m.manager.stop(orca.id);
      // SIGTERM: the stub reports 'closed', or under load the hub sees it exit first (as ACH-301 allows).
      const orcaStop = await second.cancelled;
      assert.ok(orcaStop === 'closed' || orcaStop === 'exited', `stopped by ${orcaStop}`);
      await waitFor(() => m.settled(orca.id), 'stopped');

      // Antigravity.
      const gia = await m.manager.create({ name: 'Gia', engine: 'antigravity', projectIds: [project.id], autonomy: 'ask' });
      await m.manager.send(gia.id, 'Check the build');
      const agy = await m.hub.nextTurn({ engine: 'agy' });
      assert.equal(agy.fresh, true);
      assert.equal(agy.options.mode, 'default');
      await agy.tool('Read', { file_path: path.join(agy.cwd, 'build.ts') }, { output: 'ok' });
      const agyAsked = agy.ask('Bash', { command: 'npm run build' });
      const agyApproval = await waitFor(() => m.approvals().find(a => a.agentId === gia.id), 'an approval');
      m.manager.resolveApproval(agyApproval.id, { allow: true });
      assert.equal((await agyAsked).option, 'allow_once');
      await agy.say('Build is green.');
      await agy.complete();
      await waitFor(() => m.settled(gia.id), 'the agy turn ended');
      assert.ok(m.entries(gia.id).some(e => e.kind === 'agent' && e.text === 'Build is green.'));
      await m.manager.send(gia.id, 'Again');
      const agy2 = await m.hub.nextTurn({ sessionId: agy.sessionId });
      assert.equal(agy2.fresh, false);
      await waitFor(() => m.agentOf(gia.id).status === 'working', 'working');
      await m.manager.stop(gia.id);
      // session/cancel, then the process ends: under load the stub may see the close or the exit first.
      const agyStop = await agy2.cancelled;
      assert.ok(agyStop === 'cancel' || agyStop === 'closed' || agyStop === 'exited', `stopped by ${agyStop}`);
      await waitFor(() => m.settled(gia.id), 'stopped');

      for (const engine of new Set(m.hub.invocations().map(i => i.engine))) assert.ok(['agy', 'orcacode'].includes(engine), engine);
    } finally {
      await m.close();
    }
  });
}

test('model listing through the Rust host: the stub orcacode\'s providers and catalog, and the stub agy\'s models, as in-process', { skip, timeout: 60_000 }, async () => {
  const orcacode = path.join(STUB_BIN, 'orcacode');
  const agy = path.join(STUB_BIN, 'agy');
  const viaHost = await discoverOrcacodeModels(orcacode, HOST);
  assert.deepEqual(viaHost, await discoverOrcacodeModels(orcacode));
  assert.ok(viaHost.models.length > 0, 'listed');
  const agyHost = await discoverAntigravityModels(agy, HOST);
  assert.deepEqual(agyHost, await discoverAntigravityModels(agy));
  assert.ok(agyHost.models.length > 0, 'listed');
  // A listing that fails is no models, never an error, through the host as in-process.
  assert.deepEqual(await discoverAntigravityModels('/no/such/agy', HOST), await discoverAntigravityModels('/no/such/agy'));
});

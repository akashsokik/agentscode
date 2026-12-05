import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CodexRunner } from '../server/agents/codex.ts';
import { ExternalRunner, hostBinaryPath, useExternalRunner } from '../server/agents/external.ts';
import type { ApprovalRequest, RunnerContext, RunnerHooks, TurnResult } from '../server/agents/runner.ts';
import type { Agent, ApprovalDecision } from '../shared/types.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { FakeDreamEngine, tempDir, waitFor } from './helpers.ts';
import { startEngineHub } from './contract/engine/hub.ts';

// ACH-281 (R10 part A, docs/rust-migration/runner-protocol.md): a runner whose engine runs in the Rust
// engine host. First against a protocol-level fake host (no Rust needed), then, when it is built, the
// real host against the TypeScript CodexRunner on the same recorded codex stream: the hooks must match.

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

type Call = [string, ...unknown[]];

function context(agent: Partial<Agent>, options: { binPath?: string | null; approve?: (r: ApprovalRequest, s: AbortSignal) => Promise<ApprovalDecision>; cwd?: string } = {}) {
  const calls: Call[] = [];
  const turnEnds: TurnResult[] = [];
  let ready = 0;
  const hooks: RunnerHooks = {
    session: id => calls.push(['session', id]),
    entry: e => calls.push(['entry', e]),
    activity: t => calls.push(['activity', t]),
    touched: p => calls.push(['touched', p]),
    turnStart: task => calls.push(['turnStart', task?.summary ?? null]),
    processStarted: (pid, longLived) => calls.push(['processStarted', typeof pid, longLived ?? false]),
    turnEnd: r => { calls.push(['turnEnd', r]); turnEnds.push(r); },
    ready: () => { ready++; calls.push(['ready']); },
    context: r => calls.push(['context', r]),
    approval: options.approve ?? (async () => ({ allow: true })),
    closed: e => calls.push(['closed', e ?? null]),
  };
  const full = { id: 'a1', name: 'Ada', engine: 'codex', autonomy: 'edits', role: 'dev', model: '', effort: '', sessionId: null, worktree: null, ...agent } as unknown as Agent;
  const ctx: RunnerContext = {
    agent: () => full, project: null, cwd: options.cwd ?? tempDir('ext-cwd'), binPath: options.binPath === undefined ? '/usr/bin/codex' : options.binPath, hooks,
    instructions: () => 'INSTRUCTIONS', preparePrompt: t => `PREPARED ${t}`,
  };
  return { ctx, calls, turnEnds, ready: () => ready, agent: full };
}

/** A protocol-level fake host: a Node script that answers per a scenario, recording what it was sent. */
function fakeHost(scenario: string): { bin: string; received: string } {
  const dir = tempDir('fake-host');
  const received = path.join(dir, 'received.ndjson');
  const script = path.join(dir, 'host.mjs');
  fs.writeFileSync(script, `
import fs from 'node:fs'; import readline from 'node:readline';
const say = m => process.stdout.write(JSON.stringify(m) + '\\n');
const scenario = ${JSON.stringify(scenario)};
readline.createInterface({ input: process.stdin }).on('line', line => {
  fs.appendFileSync(${JSON.stringify(received)}, line + '\\n');
  const m = JSON.parse(line);
  if (m.t === 'hello') return say({ t: 'hello', protocol: 1, engines: ['codex'] });
  if (m.t === 'turn') {
    const r = m.runner;
    if (scenario === 'crash') { say({ t: 'processStarted', runner: r, pid: 1, longLived: false }); process.exit(3); }
    say({ t: 'processStarted', runner: r, pid: 4242, longLived: false });
    say({ t: 'session', runner: r, id: 'thread-1' });
    say({ t: 'activity', runner: r, text: 'Thinking' });
    say({ t: 'entry', runner: r, entry: { id: 'k-1', kind: 'tool', text: '', tool: { name: 'Shell', summary: 'ls', status: 'running' } } });
    say({ t: 'touched', runner: r, paths: ['/x'] });
    if (scenario === 'approval') return say({ t: 'approval.request', runner: r, id: 'ap1', request: { type: 'tool', toolName: 'Bash', title: 'Run ls?', detail: 'ls', description: '', canAlwaysAllow: false } });
    if (scenario === 'cancel') { say({ t: 'approval.request', runner: r, id: 'ap2', request: { type: 'tool', toolName: 'Bash', title: 'Run rm?', detail: 'rm', description: '', canAlwaysAllow: false } }); return say({ t: 'approval.cancel', runner: r, id: 'ap2' }); }
    if (scenario === 'hang') return;
    say({ t: 'entry', runner: r, entry: { id: 'k-2', kind: 'agent', text: 'Done: ' + m.turn.prompt.slice(-12) } });
    return say({ t: 'turnEnd', runner: r, result: { ok: true, summary: 'Done', tokens: 5, usage: { inputTokens: 1, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 } } });
  }
  if (m.t === 'approval.result') { say({ t: 'entry', runner: m.runner, entry: { id: 'k-3', kind: 'system', text: 'decided ' + m.decision.allow } }); return say({ t: 'turnEnd', runner: m.runner, result: { ok: true, summary: 'after approval' } }); }
  if (m.t === 'interrupt') return say({ t: 'turnEnd', runner: m.runner, result: { ok: false, stopped: true, summary: '' } });
});
`);
  const bin = path.join(dir, 'host');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
  return { bin, received };
}

const sent = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown> & { turn?: Record<string, unknown> }) : [];
/** Waits until `until` holds, by the clock: 30 s, room for a loaded suite (ACH-291); throws saying what it waited for. */
const settle = (until: () => boolean, what = 'the runner to settle', ms = 30_000) => waitFor(until, what, ms);

test('the switch: rust.json engines.codex = "rust", a codex agent, and the host binary; otherwise in-process', () => {
  const dir = tempDir('ext-switch');
  assert.equal(useExternalRunner('codex', dir, '/bin/host'), false, 'no rust.json: TypeScript');
  fs.writeFileSync(path.join(dir, 'rust.json'), JSON.stringify({ engines: { codex: 'rust', claude: 'rust', orcacode: 'rust' } }));
  assert.equal(useExternalRunner('codex', dir, '/bin/host'), true);
  assert.equal(useExternalRunner('codex', dir, null), false, 'not built: TypeScript');
  assert.equal(useExternalRunner('claude', dir, '/bin/host'), true, 'Claude too, since ACH-282');
  assert.equal(useExternalRunner('orcacode', dir, '/bin/host'), true, 'OrcaCode too, since ACH-283');
  assert.equal(useExternalRunner('antigravity', dir, '/bin/host'), false, 'agy only when rust.json says so for it');
  assert.equal(hostBinaryPath(tempDir('ext-root')), null);
  assert.match(read('server/manager.ts'), /if \(host && useExternalRunner\(engine, DATA_DIR, host\)\) return new ExternalRunner\(ctx, host\);/);
  assert.match(read('package.json'), /"podcode-engines",\n\s+"podcode-engines\.exe"/, 'shipped beside podcode-core');
});

test('a turn: hello first, the prompt prepared here, the hooks as the host sends them, turnEnd then ready', async () => {
  const host = fakeHost('normal');
  const c = context({ model: 'gpt-6', threadUsage: { thread: 'thread-1', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } } } as Partial<Agent>);
  c.ctx.commsToken = 'tok';
  const runner = new ExternalRunner(c.ctx, host.bin);
  runner.send('Fix it', { summary: 'task one' } as never);
  assert.equal(runner.busy, true);
  await settle(() => c.ready() === 1, 'ready after the turn');
  const messages = sent(host.received);
  assert.equal(messages[0].t, 'hello');
  const turn = messages[1].turn!;
  assert.equal(messages[1].runner, 'a1');
  assert.equal(turn.prompt, 'INSTRUCTIONS\n\n---\n\nPREPARED Fix it', 'a new thread: instructions, then the prepared text');
  assert.equal(turn.bin, '/usr/bin/codex');
  assert.equal(turn.model, 'gpt-6');
  assert.equal((turn.env as Record<string, string>).NO_COLOR, '1');
  assert.deepEqual((turn.mcpServers as { name: string; toolTimeoutSec: number }[]).map(s => [s.name, s.toolTimeoutSec]), [['podcode', 340]]);
  assert.equal((turn.previousThreadUsage as { thread: string }).thread, 'thread-1');
  assert.deepEqual(c.calls.map(call => call[0]), ['turnStart', 'processStarted', 'session', 'activity', 'entry', 'touched', 'entry', 'turnEnd', 'ready']);
  assert.deepEqual(c.turnEnds[0], { ok: true, summary: 'Done', tokens: 5, usage: { inputTokens: 1, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 }, pending: 0 });
  assert.equal(runner.busy, false);
  await runner.dispose();
});

test('sends while a turn runs wait here and go one by one; a resumed thread gets only the comms rules', async () => {
  const host = fakeHost('normal');
  const c = context({ sessionId: 'thread-1' } as Partial<Agent>);
  const runner = new ExternalRunner(c.ctx, host.bin);
  runner.send('one');
  runner.send('two');
  runner.send('three');
  await settle(() => c.ready() === 1, 'ready after the turn');
  assert.deepEqual(c.turnEnds.map(r => r.pending), [2, 1, 0], 'pending counts the queue, as codex.ts does');
  const turns = sent(host.received).filter(m => m.t === 'turn').map(m => m.turn!.prompt);
  assert.deepEqual(turns, ['PREPARED one', 'PREPARED two', 'PREPARED three']);
  assert.equal(sent(host.received).filter(m => m.t === 'hello').length, 1, 'one host for the runner');
  await runner.dispose();
});

test('approvals: the request goes to the manager and its decision back; a cancelled one is never answered', async () => {
  let seen: AbortSignal | null = null;
  const host = fakeHost('approval');
  const c = context({}, { approve: async (request, signal) => { seen = signal; assert.equal(request.title, 'Run ls?'); return { allow: true }; } });
  const runner = new ExternalRunner(c.ctx, host.bin);
  runner.send('go');
  await settle(() => c.ready() === 1, 'ready after the turn');
  const result = sent(host.received).find(m => m.t === 'approval.result')!;
  assert.deepEqual([result.id, (result.decision as ApprovalDecision).allow], ['ap1', true]);
  assert.ok(seen);
  await runner.dispose();
  // Cancelled before the manager answered: its signal aborts and nothing is sent back.
  const host2 = fakeHost('cancel');
  let aborted = false;
  const c2 = context({}, { approve: (_r, signal) => new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve({ allow: false }); })) });
  const runner2 = new ExternalRunner(c2.ctx, host2.bin);
  runner2.send('go');
  await settle(() => aborted, 'the approval signal to abort');
  await new Promise(r => setTimeout(r, 100));
  assert.ok(aborted, 'the approval\'s signal aborted');
  assert.equal(sent(host2.received).filter(m => m.t === 'approval.result').length, 0);
  await runner2.dispose();
});

test('interrupt: the queue is dropped (kept with keepQueue) and the host reports stopped', async () => {
  const host = fakeHost('hang');
  const c = context({});
  const runner = new ExternalRunner(c.ctx, host.bin);
  runner.send('one');
  runner.send('two');
  await settle(() => c.calls.some(call => call[0] === 'touched'), 'the touched hook');
  await runner.interrupt();
  await settle(() => c.ready() === 1, 'ready after the turn');
  assert.deepEqual(c.turnEnds, [{ ok: false, stopped: true, summary: '', pending: 0 }]);
  assert.equal(sent(host.received).filter(m => m.t === 'interrupt').length, 1);
  await runner.dispose();
});

test('a host that dies mid-turn ends the turn with an error; no codex binary ends it without a host', async () => {
  const host = fakeHost('crash');
  const c = context({});
  const runner = new ExternalRunner(c.ctx, host.bin);
  runner.send('go');
  await settle(() => c.ready() === 1, 'ready after the turn');
  assert.equal(c.turnEnds[0].ok, false);
  assert.match(c.turnEnds[0].error ?? '', /Rust engine host stopped \(code 3\)/);
  const none = context({}, { binPath: null });
  const r2 = new ExternalRunner(none.ctx, host.bin);
  r2.send('go');
  assert.match(none.turnEnds[0].error ?? '', /Codex CLI was not found/);
  assert.equal(none.ready(), 1);
});

// ---- the real host, against the TypeScript CodexRunner ----------------------------------------------

const HOST = path.join(ROOT, 'rust', 'target', 'release', 'podcode-engines');
const FAKE = path.join(ROOT, 'rust', 'target', 'release', 'fake-engine');
const built = fs.existsSync(HOST) && fs.existsSync(FAKE);

/** A run's hooks with the random per-turn key taken out of ids, for comparing two runners. */
function normalized(calls: Call[]): unknown[] {
  return calls.map(call => JSON.parse(JSON.stringify(call).replace(/"id":"[0-9a-f]{8}-/g, '"id":"KEY-')));
}

test('parity: one recorded codex turn through CodexRunner and through the Rust host gives the same hooks', { skip: built ? false : 'The Rust host is not built (npm run build:core).', timeout: 30_000 }, async () => {
  const record = path.join(tempDir('parity'), 'record.json');
  process.env.FAKE_ENGINE_SCRIPT = path.join(ROOT, 'tests', 'fixtures', 'engines', 'codex', 'turn.ndjson');
  process.env.FAKE_ENGINE_RECORD = record;
  const cwd = tempDir('parity-cwd');
  try {
    const run = async (make: (ctx: RunnerContext) => { send(t: string): void; dispose?(): Promise<void> }) => {
      const c = context({}, { binPath: FAKE, cwd });
      const runner = make(c.ctx);
      runner.send('Fix the watcher.');
      await settle(() => c.ready() === 1, 'the turn to end', 30_000);
      await runner.dispose?.();
      return { calls: c.calls, args: (JSON.parse(fs.readFileSync(record, 'utf8')) as { args: string[] }).args };
    };
    const ts = await run(ctx => new CodexRunner(ctx));
    const rust = await run(ctx => new ExternalRunner(ctx, HOST));
    assert.deepEqual(normalized(rust.calls), normalized(ts.calls), 'the same hooks, in the same order, with the same entries and usage');
    // The same codex arguments. (With a comms server, the Rust host also sets its approval mode, ACH-254; this run has none.)
    assert.deepEqual(rust.args, ts.args);
  } finally {
    delete process.env.FAKE_ENGINE_SCRIPT;
    delete process.env.FAKE_ENGINE_RECORD;
  }
});

// ---- the acceptance: a manager's Codex turn loop through the Rust host, with the stub codex ----------

test('turn loop: the manager drives the stub codex through ExternalRunner and the Rust host', { skip: fs.existsSync(HOST) ? false : 'The Rust host is not built (npm run build:core).', timeout: 60_000 }, async () => {
  const dir = tempDir('ext-loop');
  const hub = await startEngineHub({ dir });
  const savedEnv = { ...process.env };
  Object.assign(process.env, hub.env);
  const store = new Store(path.join(dir, '.podcode'));
  store.load();
  const manager = new AgentManager(store, { broadcast: () => {} }, hub.engines(), {
    worktreesRoot: path.join(dir, 'worktrees'),
    dreamEngine: new FakeDreamEngine().engine,
    createRunner: ctx => new ExternalRunner(ctx, HOST),
  });
  manager.init();
  const agentOf = (id: string) => manager.snapshot().agents.find(a => a.id === id)!;
  const settled = (id: string) => !['working', 'waiting'].includes(agentOf(id).status);
  try {
    const project = manager.addProject({ name: 'cx', path: path.join(dir, 'cx'), create: true });
    const cx = await manager.create({ name: 'Rusty', engine: 'codex', projectIds: [project.id], autonomy: 'edits' });

    await manager.send(cx.id, 'Run the tests');
    const turn = await hub.nextTurn({ engine: 'codex' });
    assert.equal(turn.process?.protocol, 'codex-exec-json');
    assert.equal(turn.fresh, true);
    assert.ok(turn.prompt.endsWith('Run the tests'), 'the manager prepared the prompt; the host passed it on stdin');
    assert.match(turn.token ?? '', /^[0-9a-f-]{72}$/, 'the comms MCP server reached codex through the turn spec');
    await turn.think('**Planning**');
    await turn.tool('Bash', { command: 'npm test' }, { output: 'ok 3' });
    await turn.tool('Edit', { file_path: 'src/a.ts' });
    await turn.usage({ input: 100, output: 7 });
    await turn.complete('Tests pass.');
    await waitFor(() => settled(cx.id), 'the turn ended');
    assert.equal(agentOf(cx.id).sessionId, turn.sessionId, 'the session hook gave the thread id');
    const entries = () => manager.entries(cx.id);
    const shell = entries().find(e => e.kind === 'tool' && e.tool?.name === 'Shell');
    assert.equal(shell?.tool?.status, 'ok');
    assert.equal(shell?.tool?.output, 'ok 3');
    assert.ok(entries().some(e => e.kind === 'tool' && e.tool?.name === 'Edit' && e.tool.summary === 'src/a.ts'));
    assert.ok(entries().some(e => e.kind === 'agent' && e.text === 'Tests pass.'));
    assert.equal(entries().filter(e => e.kind === 'done').at(-1)?.meta?.tokens, 107);

    // The next turn resumes the thread in a new codex process; its usage is its own, from the totals.
    await manager.send(cx.id, 'Now lint');
    const second = await hub.nextTurn({ sessionId: turn.sessionId });
    assert.equal(second.fresh, false);
    assert.notEqual(second.process?.pid, turn.process?.pid, 'one codex process per turn');
    await second.usage({ input: 40, output: 3 });
    await second.complete('Lint is clean.');
    await waitFor(() => settled(cx.id), 'the second turn ended');
    assert.equal(entries().filter(e => e.kind === 'done').at(-1)?.meta?.tokens, 43, 'the resumed turn counts only its own tokens');

    // A user's stop disposes the runner: the host retires codex with SIGTERM, as codex.ts does.
    await manager.send(cx.id, 'And format');
    const third = await hub.nextTurn({ sessionId: turn.sessionId, text: 'And format' });
    await waitFor(() => agentOf(cx.id).status === 'working', 'working');
    await manager.stop(cx.id);
    assert.equal(await third.cancelled, 'closed', 'codex was retired');
    await waitFor(() => settled(cx.id), 'stopped');
  } finally {
    await manager.shutdown();
    await hub.close();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  }
});

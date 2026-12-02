import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import test, { mock } from 'node:test';
import type { Agent, AgentTask } from '../shared/types.ts';
import { AntigravityRunner } from '../server/agents/antigravity.ts';
import { CLAUDE_STOP_FALLBACK_MS, ClaudeRunner } from '../server/agents/claude.ts';
import { CodexRunner } from '../server/agents/codex.ts';
import { OrcacodeRunner } from '../server/agents/orcacode.ts';
import type { Runner, RunnerContext, RunnerHooks, RunnerInput, TurnResult } from '../server/agents/runner.ts';
import { tempDir } from './helpers.ts';

// ACH-149, Rhea's F4 and L1: a stop from a lead or the SuperAgent ends only the running turn
// (interrupt({ keepQueue: true })); work queued behind it still runs, on every engine. The user's
// Stop (interrupt()) still drops the queue.

const base: Agent = {
  id: 'a1', name: 'Ada', engine: 'claude', projectIds: ['p1'], worktree: null, home: '/tmp/podcode-test/agents/a1', dreaming: true, model: '', effort: '',
  autonomy: 'ask', useMcp: false, role: 'dev', instructions: '', status: 'idle', activity: '',
  currentTask: null, sessionId: null, createdAt: 0, lastActiveAt: 0, turnStartedAt: null, unread: false,
  costUsd: 0, tokens: 0, turns: 0, queued: 0, lastSummary: '', error: null,
};

function context(agent: Agent, extra: Partial<RunnerContext> = {}) {
  const results: TurnResult[] = [];
  let ready = 0;
  const hooks: RunnerHooks = {
    session: () => {}, entry: () => {}, activity: () => {}, turnStart: () => {}, closed: () => {},
    turnEnd: result => { results.push(result); }, ready: () => { ready++; },
    approval: async () => ({ allow: false }),
  };
  const ctx: RunnerContext = { agent: () => agent, project: null, cwd: tempDir('keep-queue'), binPath: '/usr/bin/false', hooks, ...extra };
  return { ctx, results, ready: () => ready };
}

const queued: RunnerInput = { text: 'The user\'s queued follow-up.', task: { summary: 'follow-up', source: 'user' } as AgentTask };
type Internals = { queue: RunnerInput[]; child: unknown; q: unknown; turnActive: boolean; send: Runner['send'] };
/** A child process that has not exited yet, for the engines that stop with a signal. */
const liveChild = () => Object.assign(new EventEmitter(), { kill: () => true, exitCode: null, signalCode: null, stdin: null });

for (const [name, make] of [
  ['Codex', (ctx: RunnerContext) => new CodexRunner(ctx)],
  ['OrcaCode', (ctx: RunnerContext) => new OrcacodeRunner(ctx)],
] as const) {
  test(`${name}: a stop with keepQueue keeps the queued input; the user's Stop drops it`, async () => {
    const { ctx } = context({ ...base });
    const runner = make(ctx) as unknown as Internals & Runner;
    runner.child = liveChild();
    runner.queue = [queued];
    await runner.interrupt({ keepQueue: true });
    assert.deepEqual(runner.queue, [queued]);
    runner.child = liveChild();
    await runner.interrupt();
    assert.deepEqual(runner.queue, []);
  });
}

test('Claude: a stop with keepQueue keeps the queued input; its 8 s fallback reports it pending and runs it (L1)', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { ctx, results } = context({ ...base });
    const runner = new ClaudeRunner(ctx) as unknown as Internals & Runner;
    const sent: string[] = [];
    runner.send = (text: string) => { sent.push(text); };
    runner.q = { interrupt: async () => {} };
    runner.turnActive = true;
    runner.queue = [queued];
    await runner.interrupt({ keepQueue: true });
    assert.deepEqual(runner.queue, [queued]);
    // The CLI never reports the stopped turn: the fallback ends it, with the queued input pending, and runs it.
    mock.timers.tick(CLAUDE_STOP_FALLBACK_MS);
    assert.deepEqual(results, [{ ok: false, stopped: true, summary: '', pending: 1 }]);
    assert.deepEqual(sent, [queued.text]);
    // The user's Stop drops the queue.
    runner.turnActive = true;
    runner.queue = [queued];
    await runner.interrupt();
    assert.deepEqual(runner.queue, []);
  } finally {
    mock.timers.reset();
  }
});

test('Antigravity: a stop with keepQueue ends the hung turn and the queued message runs next in its own process', async () => {
  const fixtures = path.join(import.meta.dirname, 'fixtures', 'antigravity');
  const saved = process.env.FAKE_AGY_FIXTURE;
  process.env.FAKE_AGY_FIXTURE = path.join(fixtures, 'synthetic-hang-prompt.ndjson');
  try {
    const turns: TurnResult[] = [];
    let starts = 0;
    const done = Promise.withResolvers<void>();
    const { ctx } = context({ ...base, engine: 'antigravity' });
    const runner = new AntigravityRunner({
      ...ctx,
      binPath: path.join(fixtures, 'fake-agy.mjs'),
      hooks: { ...ctx.hooks, turnStart: () => { starts++; }, turnEnd: r => { turns.push(r); if (turns.length === 2) done.resolve(); }, entry: () => {} },
    }, { cancelMs: 2000 });
    runner.send('First, which hangs.');
    runner.send('Queued second.');
    // Let the first turn start, then a lead's stop ends only it.
    await new Promise(resolve => setTimeout(resolve, 400));
    await runner.interrupt({ keepQueue: true });
    // The second turn starts in its own process; it hangs too, so the user's Stop ends it.
    const deadline = Date.now() + 10_000;
    while (starts < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(starts, 2, 'the queued message ran');
    await new Promise(resolve => setTimeout(resolve, 400));
    await runner.interrupt();
    await done.promise;
    assert.equal(turns[0].stopped, true);
    assert.equal(turns[0].pending, 1);
  } finally {
    if (saved === undefined) delete process.env.FAKE_AGY_FIXTURE; else process.env.FAKE_AGY_FIXTURE = saved;
  }
});

test('Claude (ACH-162, R2): after the 8 s fallback starts the next turn, the stopped turn\'s late result does not end it', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { ctx, results } = context({ ...base });
    const runner = new ClaudeRunner(ctx) as unknown as Internals & Runner & { turnStartedAt: number; handle(message: unknown): void };
    runner.send = () => { runner.turnActive = true; runner.turnStartedAt = Date.now(); };
    runner.q = { interrupt: async () => {} };
    runner.turnActive = true;
    runner.turnStartedAt = Date.now() - 30_000;
    runner.queue = [queued];
    await runner.interrupt({ keepQueue: true });
    mock.timers.tick(CLAUDE_STOP_FALLBACK_MS);
    assert.equal(results.length, 1, 'the fallback ended the stopped turn');
    assert.equal(runner.turnActive, true, 'and started the queued one');
    // The stopped turn's own result arrives now: its run began 30 s ago, before this turn.
    runner.handle({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [], duration_ms: 30_000, total_cost_usd: 0.05 });
    assert.equal(results.length, 1, 'not taken as the new turn\'s end');
    assert.equal(runner.turnActive, true);
    // The new turn's result ends it.
    runner.handle({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', duration_ms: 50, total_cost_usd: 0.06 });
    assert.equal(results.length, 2);
    assert.equal(results[1].ok, true);
    assert.equal(results[1].summary, 'Done.');
    // With no fallback before it, a long result is the turn's, however long it ran.
    runner.turnActive = true;
    runner.turnStartedAt = Date.now();
    runner.handle({ type: 'result', subtype: 'success', is_error: false, result: 'Long.', duration_ms: 600_000, total_cost_usd: 0.07 });
    assert.equal(results.length, 3);
  } finally {
    mock.timers.reset();
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import type { Agent } from '../shared/types.ts';
import { startRust, type Target } from './contract/target.ts';
import { waitFor } from './helpers.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// An agent's engine process (its provider) and who owns it across a turn, a stop, a new session and
// a removal. R14 (ACH-577): the scope's own rules are Rust unit tests (turns/scoped_tests.rs); what the
// turn loop does around a provider whose teardown fails or is slow is in core/turns_tests.rs
// (provider_teardown_*); these two run a real stand-in CLI behind the native core.

type Turn = Awaited<ReturnType<Target['engines']['nextTurn']>>;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidOf = (turn: Turn) => { assert.ok(turn.process, 'the turn has its engine process'); return turn.process.pid; };
const agentNow = async (t: Target, id: string) => ((await t.api.state()).agents as Agent[]).find(a => a.id === id)!;

async function turn(t: Target, agent: Agent, text: string): Promise<Turn> {
  await t.api.send(agent.id, text);
  return t.engines.nextTurn({ text });
}

test('a healthy provider-closed callback releases the scope so the next turn can start normally', async () => {
  const t = await startRust();
  try {
    const agent: Agent = await t.api.createAgent({ name: 'Natural closure', engine: 'claude', role: 'reviewer', projectId: null });
    const old = await turn(t, agent, 'one');
    await old.complete('Done.');
    await waitFor(async () => (await agentNow(t, agent.id)).status === 'done', 'the first turn to end');
    // The provider closes by itself, between turns.
    process.kill(pidOf(old), 'SIGTERM');
    await waitFor(() => !alive(pidOf(old)), 'the engine process to go');
    await t.idle();
    assert.equal((await agentNow(t, agent.id)).status, 'done', 'a provider that closed between turns is no error');
    const next = await turn(t, agent, 'two');
    assert.notEqual(pidOf(next), pidOf(old), 'the scope was released: a new provider serves the next turn');
    assert.ok(next.prompt.endsWith('two'));
    await next.complete('Done.');
  } finally { await t.stop(); }
});

test('the core retires errors immediately, reuses saved sessions and reclaims successful idle providers', async () => {
  // The idle close (two minutes; core/turns.rs IDLE_PROCESS_MS, asserted there), shortened for the run.
  const t = await startRust({ env: { PODCODE_CONTRACT_IDLE_MS: '25' } });
  try {
    const agent: Agent = await t.api.createAgent({ name: 'Resource probe', engine: 'claude', role: 'reviewer', projectId: null });
    const first = await turn(t, agent, 'one');
    await first.fail('Authentication failed.');
    await waitFor(() => !alive(pidOf(first)), 'the failed process to close');
    await waitFor(async () => (await agentNow(t, agent.id)).status === 'error', 'the failed turn to end');
    assert.equal((await agentNow(t, agent.id)).sessionId, first.sessionId, 'the session is kept');
    const second = await turn(t, agent, 'two');
    assert.notEqual(pidOf(second), pidOf(first), 'the failed process is not kept warm');
    assert.equal(second.sessionId, first.sessionId, 'the saved session is reused');
    await second.complete('Done.');
    await waitFor(() => !alive(pidOf(second)), 'successful idle provider to close');
    const third = await turn(t, agent, 'three');
    assert.notEqual(pidOf(third), pidOf(second));
    await third.complete('Done.');
  } finally { await t.stop(); }
});

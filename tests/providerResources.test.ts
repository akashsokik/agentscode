import assert from 'node:assert/strict';
import test from 'node:test';
import { ScopedRunner } from '../server/agents/scoped.ts';
import type { Agent } from '../shared/types.ts';
import type { RunnerHooks, TurnResult } from '../server/agents/runner.ts';
import { IDLE_PROCESS_MS } from '../server/config.ts';
import { HttpError } from '../server/errors.ts';
import { FakeRunner, harness, settle, waitFor } from './helpers.ts';

function queue() {
  const children: (FakeRunner & { dispose(): Promise<void> })[] = [];
  const results: TurnResult[] = [];
  const cancelled: string[] = [];
  let released = 0;
  let ready = 0;
  const hooks: RunnerHooks = {
    session: () => {}, entry: () => {}, activity: () => {}, turnStart: () => {}, closed: () => {},
    turnEnd: result => results.push(result), ready: () => { ready++; }, approval: async () => ({ allow: false }),
  };
  const runner = new ScopedRunner({
    resolve: () => ({ cwd: '/tmp', context: h => ({ agent: () => ({ id: 'test' }) as Agent, project: null, cwd: '/tmp', binPath: null, hooks: h }) }),
    create: ctx => {
      const child = Object.assign(new FakeRunner(ctx), { dispose: async () => { child.close(); } });
      children.push(child);
      return child;
    },
    hooks, retired: () => { released++; }, cancelled: task => cancelled.push(task?.summary ?? ''),
  });
  return { runner, children, results, cancelled, released: () => released, ready: () => ready };
}

function delayedClose(child: FakeRunner) {
  let finish!: (error?: Error) => void;
  const pending = new Promise<void>((resolve, reject) => { finish = error => error ? reject(error) : resolve(); });
  Object.assign(child, { dispose: async () => { await pending; child.close(); } });
  return finish;
}

const managerState = (manager: unknown) => manager as {
  runners: Map<string, ScopedRunner>;
  runnerFor(agent: Agent): ScopedRunner;
  promptSentBack(issue: unknown, reviewer: string, findings: string): void;
  wakeSuper(prompt: string, line: string): void;
  stopForRedirect(target: Agent, sender: Agent): void;
  switchWaiters: Map<string, (() => void)[]>;
};
const closingConflict = (error: unknown) => error instanceof HttpError && error.status === 409;
const sentBackIssue = (agentId: string) => ({ key: 'RES-1', title: 'Teardown safety', claim: { agentId } });

test('failed provider retires at ready, without cancelling queued work or overlapping the next process', async () => {
  const t = queue();
  t.runner.send('fails');
  const old = t.children[0];
  const finishClose = delayedClose(old);
  t.runner.send('already queued', { source: 'user', summary: 'queued' });
  old.complete(false, 'Provider rejected the request.');
  assert.equal(t.released(), 1, 'credential revoked immediately at teardown');
  t.runner.send('arrives during disposal');
  assert.equal(t.children.length, 1, 'replacement waits for confirmed exit');
  assert.equal(t.runner.busy, true);
  finishClose();
  await settle();
  assert.equal(old.closed, true);
  assert.equal(t.children.length, 2);
  assert.equal(t.children[1].sent[0].text, 'already queued');
  t.children[1].complete();
  assert.equal(t.children[1].sent[1].text, 'arrives during disposal');
  assert.deepEqual(t.cancelled, []);
  await t.runner.dispose();
});

test('idle retirement keeps the queue accepting and waits for disposal before a new turn', async () => {
  const t = queue();
  t.runner.send('work');
  const old = t.children[0];
  old.complete();
  const finishClose = delayedClose(old);
  const retiring = t.runner.retireIfIdle();
  assert.equal(t.runner.accepting, true);
  t.runner.send('new work');
  assert.equal(t.children.length, 1);
  finishClose();
  assert.equal(await retiring, true);
  assert.equal(t.children.length, 2);
  assert.equal(t.children[1].sent[0].text, 'new work');
  assert.equal(await t.runner.retireIfIdle(), false, 'never retire a busy provider');
  await t.runner.dispose();
});

test('stop and shutdown during disposal cannot revive queued work', async () => {
  for (const stop of ['interrupt', 'dispose'] as const) {
    const t = queue();
    t.runner.send('work');
    const old = t.children[0];
    old.complete();
    const finishClose = delayedClose(old);
    const retiring = t.runner.retireIfIdle();
    t.runner.send('queued', { source: 'user', summary: 'queued' });
    const stopped = t.runner[stop]();
    finishClose();
    await Promise.all([retiring, stopped]);
    assert.equal(t.children.length, 1);
    assert.deepEqual(t.cancelled, ['queued']);
    if (stop === 'interrupt') {
      t.runner.send('after stop');
      assert.equal(t.children.length, 2);
    }
    await t.runner.dispose();
  }
});

test('disposal failure fails closed rather than starting a second provider', async () => {
  const t = queue();
  t.runner.send('work');
  t.children[0].complete();
  t.children[0].dispose = async () => { throw new Error('still alive'); };
  await assert.rejects(t.runner.retireIfIdle(), /still alive/);
  assert.equal(t.runner.accepting, false);
  assert.throws(() => t.runner.send('unsafe replacement'), /closed/);
  assert.equal(t.children.length, 1);
  for (let i = 0; i < 2; i++) await assert.rejects(t.runner.dispose(), /still alive/);
});

test('failed interrupt, redirect and dispose retain the rejected gate and cancel work instead of replacing the provider', async () => {
  for (const mode of ['interrupt', 'redirect', 'dispose'] as const) {
    const t = queue();
    t.runner.send('work');
    t.runner.send('queued', { source: 'user', summary: 'queued' });
    const old = t.children[0];
    const finishClose = delayedClose(old);
    const stopping = mode === 'dispose' ? t.runner.dispose() : t.runner.interrupt({ keepQueue: mode === 'redirect' });
    const failed = assert.rejects(stopping, /still alive/);
    if (mode !== 'dispose') t.runner.send('during disposal', { source: 'user', summary: 'during disposal' });
    finishClose(new Error('still alive'));
    await failed;
    assert.equal(t.runner.accepting, false, mode);
    assert.equal(t.runner.busy, true, 'failed disposal remains a gate');
    assert.deepEqual(t.cancelled, mode === 'dispose' ? ['queued'] : ['queued', 'during disposal']);
    assert.equal(t.results.length, 1, 'the running task fails once');
    assert.equal(t.results[0].error, 'still alive');
    assert.throws(() => t.runner.send('unsafe replacement'), /closed/);
    old.ctx.hooks.ready?.();
    for (let i = 0; i < 2; i++) await assert.rejects(t.runner.dispose(), /still alive/);
    assert.equal(old.closed, false, 'no confirmed provider exit');
    assert.equal(t.children.length, 1);
  }
});

test('manager retains failed stop/session teardown ownership, rejects repeated removal and blocks replacement starts', async () => {
  for (const operation of ['stop', 'newSession'] as const) {
    const h = harness();
    h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
    const agent = await h.manager.create({ name: 'Failed teardown', engine: 'claude', role: 'reviewer', projectId: null });
    agent.dreaming = false;
    const m = managerState(h.manager);
    h.manager.send(agent.id, 'work');
    const old = h.runner(agent.id);
    if (operation === 'newSession') old.complete();
    const scope = m.runners.get(agent.id)!;
    const finishClose = delayedClose(old);
    try {
      const failed = assert.rejects(h.manager[operation](agent.id), /still alive/);
      m.promptSentBack(sentBackIssue(agent.id), 'Reviewer', 'Fix the teardown.');
      finishClose(new Error('still alive'));
      await failed;
      await settle();
      assert.equal(scope.accepting, false);
      assert.equal(m.runnerFor(agent), scope, 'runnerFor must not replace a failed scope');
      assert.throws(() => h.manager.send(agent.id, 'unsafe replacement'), closingConflict);
      assert.doesNotThrow(() => m.promptSentBack(sentBackIssue(agent.id), 'Reviewer', 'Try again.'));
      assert.equal(m.switchWaiters.has(agent.id), false, 'no callbacks retained behind a permanently failed gate');
      for (let i = 0; i < 2; i++) await assert.rejects(h.manager.remove(agent.id), /still alive/);
      assert.equal(m.runners.get(agent.id), scope, 'failed removal must not release ownership');
      assert.equal(h.store.agents.has(agent.id), true);
      assert.equal(old.closed, false);
      assert.equal(h.runners.get(agent.id)?.length, 1);
    } finally { await assert.rejects(h.manager.shutdown(), /still alive/); }
  }
});

test('a fire-and-forget redirect catches teardown rejection and fails closed', async t => {
  const h = harness();
  const agent = await h.manager.create({ name: 'Redirect teardown', engine: 'claude', role: 'reviewer', projectId: null });
  agent.dreaming = false;
  const error = new Error('still alive');
  const logged = t.mock.method(console, 'error', () => {});
  h.manager.send(agent.id, 'work');
  const old = h.runner(agent.id);
  Object.assign(old, { dispose: async () => { throw error; } });
  try {
    const m = managerState(h.manager);
    m.stopForRedirect(agent, { ...agent, name: 'Lead' });
    await settle();
    assert.deepEqual(logged.mock.calls.map(call => call.arguments), [['[runner] redirected turn could not stop:', error]]);
    assert.equal(m.runners.get(agent.id)?.accepting, false);
    assert.equal(agent.status, 'error', 'the running task reports failure instead of remaining working');
    assert.throws(() => h.manager.send(agent.id, 'unsafe replacement'), closingConflict);
    assert.equal(h.runners.get(agent.id)?.length, 1);
  } finally { await assert.rejects(h.manager.shutdown(), /still alive/); }
});

test('newSession defers internal prompts until disposal and retains the replacement for shutdown; concurrent removal is refused', async () => {
  const h = harness();
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const agent = await h.manager.create({ name: 'Session teardown', engine: 'claude', role: 'reviewer', projectId: null });
  agent.dreaming = false;
  h.manager.send(agent.id, 'work');
  const old = h.runner(agent.id);
  old.ctx.hooks.session('old-session');
  old.complete();
  const finishClose = delayedClose(old);
  const m = managerState(h.manager);
  const scope = m.runners.get(agent.id)!;
  const resetting = h.manager.newSession(agent.id);
  try {
    m.promptSentBack(sentBackIssue(agent.id), 'Reviewer', 'Fix the teardown.');
    await settle();
    assert.equal(h.runners.get(agent.id)?.length, 1, 'internal starts wait for confirmed exit');
    assert.equal(m.runners.get(agent.id), scope, 'the disposing scope stays owned');
    assert.throws(() => h.manager.send(agent.id, 'racing user task'), closingConflict);
    await assert.rejects(h.manager.remove(agent.id), closingConflict);
    await assert.rejects(h.manager.newSession(agent.id), closingConflict);
    finishClose();
    await resetting;
    await settle();
    const next = h.runner(agent.id);
    assert.notEqual(next, old);
    assert.equal(old.closed, true);
    assert.equal(h.runners.get(agent.id)?.length, 2);
    assert.equal(next.sent.length, 1, 'deferred prompt starts once');
    assert.match(next.sent[0].text, /Reviewer reviewed RES-1/);
    assert.equal(agent.sessionId, null, 'state was reset before the new turn');
    assert.equal(agent.status, 'working', 'newSession did not reset the new turn underneath it');
    assert.equal(m.runners.get(agent.id)?.busy, true, 'replacement is tracked, not orphaned');
  } finally {
    finishClose();
    await resetting;
    await h.manager.shutdown();
  }
  assert.ok(h.runners.get(agent.id)?.every(r => r.closed), 'shutdown closes every provider that started');
});

test('removal forbids internal SuperAgent updates while disposing and cannot leave an orphan provider', async () => {
  const h = harness();
  const agent = await h.manager.createSuper();
  agent.dreaming = false;
  h.manager.send(agent.id, 'work');
  const old = h.runner(agent.id);
  old.complete();
  const finishClose = delayedClose(old);
  const m = managerState(h.manager);
  const scope = m.runners.get(agent.id)!;
  const removing = h.manager.remove(agent.id);
  try {
    m.wakeSuper('Racing internal update.', 'Update during removal');
    await settle();
    assert.equal(h.runners.get(agent.id)?.length, 1, 'no provider starts alongside disposal');
    assert.equal(m.runners.get(agent.id), scope);
    await assert.rejects(h.manager.newSession(agent.id), closingConflict);
    finishClose();
    await removing;
    await settle();
    assert.equal(h.store.agents.has(agent.id), false);
    assert.equal(m.runners.has(agent.id), false);
    assert.equal(h.runners.get(agent.id)?.length, 1, 'nothing starts after removal either');
  } finally {
    finishClose();
    await removing;
    await h.manager.shutdown();
  }
  assert.ok(h.runners.get(agent.id)?.every(r => r.closed));
});

test('a healthy provider-closed callback releases the scope so the next turn can start normally', async () => {
  const h = harness();
  const agent = await h.manager.create({ name: 'Natural closure', engine: 'claude', role: 'reviewer', projectId: null });
  agent.dreaming = false;
  try {
    h.manager.send(agent.id, 'one');
    const old = h.runner(agent.id);
    old.complete();
    old.close();
    old.ctx.hooks.closed();
    assert.equal(managerState(h.manager).runners.has(agent.id), false);
    h.manager.send(agent.id, 'two');
    assert.notEqual(h.runner(agent.id), old);
    assert.equal(h.runner(agent.id).sent[0].text, 'two');
  } finally { await h.manager.shutdown(); }
});

test('manager retires errors immediately, reuses saved sessions and reclaims successful idle providers', async () => {
  assert.equal(IDLE_PROCESS_MS, 120_000, 'two minute warm-process window');
  const h = harness({}, { idleProcessMs: 25 });
  const agent = await h.manager.create({ name: 'Resource probe', engine: 'claude', role: 'reviewer', projectId: null });
  agent.dreaming = false;
  try {
    h.manager.send(agent.id, 'one');
    const first = h.runner(agent.id);
    first.ctx.hooks.session('saved-session');
    first.complete(false, 'Authentication failed.');
    await settle();
    assert.equal(first.closed, true, 'failed process is not kept warm');
    assert.equal(h.store.agents.get(agent.id)?.sessionId, 'saved-session');
    h.manager.send(agent.id, 'two');
    const second = h.runner(agent.id);
    assert.notEqual(second, first);
    second.complete();
    await waitFor(() => second.closed, 'successful idle provider to close');
    h.manager.send(agent.id, 'three');
    assert.notEqual(h.runner(agent.id), second);
  } finally { await h.manager.shutdown(); }
});

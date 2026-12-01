import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type { EngineInfo, ServerEvent } from '../shared/types.ts';
import { createApp } from '../server/app.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import type { SuperWatcher } from '../server/superAgent.ts';
import { OPEN_AUTH } from '../server/userAuth.ts';
import { FakeDreamEngine, FakeRunner, harness, projectDir, settle } from './helpers.ts';

// ACH-119: mail held for the SuperAgent by its own limits (wake-ups off here; quiet hours and the
// budgets hold it the same way) is /api/health's `held`, left out of `queued`. It is stored and
// survives a restart (ACH-103, ACH-106), so scripts/restart-desktop.sh --when-idle need not wait for
// it; on 2026-11-26 one held report kept queued at 1 and the waiter gave up twice. Prompts waiting
// behind a running turn still count in `queued`.

type Health = { ok: boolean; busyAgents: number; askingUser: number; queued: number; held: number; window: boolean };

async function serve(manager: AgentManager) {
  const server = createApp(manager, undefined, undefined, OPEN_AUTH).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    health: async () => await (await fetch(`http://127.0.0.1:${port}/api/health`)).json() as Health,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

/** The team from tests/superIssues.test.ts: a SuperAgent that delegated to Ada in an update turn (work it began on its own). */
async function heldReport() {
  const h = harness();
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const sup = await h.manager.createSuper();
  h.manager.send(sup.id, 'Run the team.');
  await settle();
  const runner = h.runner(sup.id);
  const watcher = (h.manager as unknown as { watcher: SuperWatcher }).watcher;
  runner.complete();
  watcher.note({ agentId: ada.id, key: 'x', text: 'Ada is free' });
  assert.equal(watcher.flush(), true);
  await settle();
  const toAda = await h.manager.commsTool(runner.ctx.commsToken!, 'delegate_task', { to_agent_id: ada.id, kind: 'implementation', task: 'Tidy the docs.', acceptance_criteria: 'Tidy.' }) as { id: string };
  runner.complete();
  await settle();
  // Wake-ups off: Ada's report to the SuperAgent is held, not delivered.
  h.manager.updateSettings({ superWake: false });
  const adaRunner = h.runner(ada.id);
  await h.manager.commsTool(adaRunner.ctx.commsToken!, 'report_result', { message_id: toAda.id, outcome: 'done', summary: 'Tidied.', evidence: 'docs/' });
  adaRunner.complete(true, 'Reported.');
  await settle();
  const report = [...h.store.messages].reverse().find(m => m.toAgentId === sup.id && m.fromAgentId === ada.id && m.report)!;
  assert.equal(report.status, 'queued');
  assert.deepEqual(h.manager.superView().held, { count: 1, reason: 'wake-ups are off' });
  return { ...h, ada, sup, report };
}

test('held mail only: /api/health says held 1 and queued 0, so the restart waiter may go (ACH-119)', async () => {
  const t = await heldReport();
  const app = await serve(t.manager);
  try {
    const h = await app.health();
    assert.equal(h.busyAgents, 0);
    assert.equal(h.held, 1, 'the report held by wake-ups off');
    assert.equal(h.queued, 0, 'nothing a restart would cut');
    assert.deepEqual(t.manager.queueCounts(), { queued: 0, held: 1 });
  } finally {
    await app.close();
  }
});

test('a prompt waiting behind a running turn is still queued, beside the held mail (the waiter waits)', async () => {
  const t = await heldReport();
  const app = await serve(t.manager);
  try {
    t.manager.send(t.ada.id, 'Now the changelog.');
    await settle();
    t.manager.send(t.ada.id, 'And the readme after that.');
    await settle();
    const h = await app.health();
    assert.equal(h.busyAgents, 1, 'Ada is mid-turn');
    assert.equal(h.queued, 1, 'the prompt behind her turn');
    assert.equal(h.held, 1, 'the held report, apart');
  } finally {
    await app.close();
  }
});

test('held mail survives a restart, still held, and is delivered once the limits allow (ACH-103, ACH-106)', async () => {
  const t = await heldReport();
  t.store.flush(); // as a periodic save left it; then PodCode restarts
  const store = new Store(path.join(t.dir, '.podcode'));
  store.load();
  const events: ServerEvent[] = [];
  const runners: FakeRunner[] = [];
  const engine: EngineInfo = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const manager = new AgentManager(store, { broadcast: event => events.push(event) }, { claude: engine, codex: engine, orcacode: engine, antigravity: engine }, {
    createRunner: ctx => { const r = new FakeRunner(ctx); runners.push(r); return r; },
    worktreesRoot: path.join(t.dir, 'worktrees'),
    dreamEngine: new FakeDreamEngine().engine,
  });
  manager.init();
  const kept = store.messages.find(m => m.id === t.report.id);
  assert.equal(kept?.status, 'queued', 'the report is still there, waiting');
  assert.deepEqual(manager.queueCounts(), { queued: 0, held: 1 }, 'and still held, so a second restart need not wait either');
  // Wake-ups on again: an update turn, then the report is delivered to the SuperAgent.
  manager.updateSettings({ superWake: true });
  const watcher = (manager as unknown as { watcher: SuperWatcher }).watcher;
  watcher.note({ agentId: t.ada.id, key: 'y', text: 'Ada is free' });
  assert.equal(watcher.flush(), true);
  await settle();
  const sup = runners.find(r => r.ctx.agent().id === t.sup.id);
  assert.ok(sup, 'the SuperAgent took a turn');
  sup.complete();
  await settle();
  assert.notEqual(store.messages.find(m => m.id === t.report.id)?.status, 'queued', 'the held report went out after the restart');
  assert.match(sup.sent.map(s => s.text).join('\n'), /Tidied\./, 'in a SuperAgent turn');
  assert.deepEqual(manager.queueCounts(), { queued: 0, held: 0 });
});

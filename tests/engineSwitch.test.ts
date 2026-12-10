import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ANTIGRAVITY_NO_SUPER } from '../server/agents/antigravity.ts';
import type { AgentHomes } from '../server/agentHome.ts';
import { HANDOFF_MAX, handoffBody, handoffNote, lastSession } from '../server/engineSwitch.ts';
import { HttpError } from '../server/errors.ts';
import { ORCACODE_NO_ADD_DIR } from '../shared/engines.ts';
import { ALL_ENGINES, type EngineInfo, type EngineKind, type Entry } from '../shared/types.ts';
import { FakeRunner, harness, projectDir, settle } from './helpers.ts';

// ACH-154 slice 1 (ACH-155): switching an existing agent's engine on the server. The agent keeps who it
// is; its next turn is a fresh session on the new engine, opened with a handoff summary of the old one
// built from PodCode's own transcript; the transcript gets one marked system entry. Refused mid-turn.

const status = (error: unknown) => (error instanceof HttpError ? error.status : 0);
// Each engine at its own path, so a runner's binPath shows which engine it was built for.
const PATHS: Record<EngineKind, string> = { claude: '/bin/claude-x', codex: '/bin/codex-x', orcacode: '/bin/orcacode-x', antigravity: '/bin/agy-x' };
const engines = (extra: Partial<Record<EngineKind, Partial<EngineInfo>>> = {}) => Object.fromEntries(ALL_ENGINES.map(e => [e, { available: true, path: PATHS[e], version: '9.9.9', addDir: true, ...extra[e] }])) as Record<EngineKind, EngineInfo>;
const homes = (h: { manager: unknown }) => (h.manager as unknown as { homes: AgentHomes }).homes;

/** An agent on `engine` with one finished turn: a user prompt, a reply, a session id. */
async function withSession(engine: EngineKind = 'claude', extra: Partial<Record<EngineKind, Partial<EngineInfo>>> = {}) {
  const h = harness(engines(extra));
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine, projectId: web.id, model: 'old-model', effort: 'high' });
  h.manager.send(ada.id, 'Fix the login bug in auth.ts.');
  await settle();
  const first = h.runner(ada.id);
  first.ctx.hooks.session('session-on-old-engine');
  first.ctx.hooks.entry({ id: randomUUID(), kind: 'agent', text: 'I traced it to the token refresh and fixed it.' });
  first.complete(true, 'Fixed the login bug.');
  await settle();
  return { ...h, web, ada, first };
}

test('switching back to an engine resets its process-cost baseline', async () => {
  const t = await withSession('claude');
  const cost = (t.manager as unknown as { processCost: Map<string, number> }).processCost;
  cost.set(t.ada.id, 0.42);
  await t.manager.update(t.ada.id, { engine: 'codex' });
  assert.equal(cost.has(t.ada.id), false, 'the old process total is discarded on switch');
  await t.manager.update(t.ada.id, { engine: 'claude' });
  t.manager.send(t.ada.id, 'Continue on Claude.');
  await settle();
  const result = { ok: true, summary: 'Done.', costUsd: 0.50 };
  t.runner(t.ada.id).ctx.hooks.turnEnd(result);
  await settle();
  assert.equal(t.store.agents.get(t.ada.id)!.costUsd, 0.50, 'new process total above the old baseline is counted in full, not as a delta');
});

/**
 * Holds a switch open at its first await (the old runner's setAutonomy) until the test lets it go
 * (ACH-435). The gap is the test's, not a timer's: under a loaded full run an awaited call can outlast
 * any fixed delay, end the switch early, and deliver what the test still expects queued.
 */
function holdSwitch(runner: object): () => void {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  (runner as { setAutonomy: () => Promise<void> }).setAutonomy = () => held;
  return () => release();
}

test('mail queued during an engine switch waits and starts on the new engine', async () => {
  const t = await withSession('claude');
  const bo = await t.manager.create({ name: 'Bo', engine: 'claude', projectId: t.web.id });
  t.manager.send(bo.id, 'Start a turn so Bo can message.');
  await settle();
  const release = holdSwitch(t.first);
  const switchPromise = t.manager.update(t.ada.id, { engine: 'codex', autonomy: 'ask' });
  await assert.rejects(t.manager.update(t.ada.id, { engine: 'claude', autonomy: 'edits' }), e => status(e) === 409 && /already being switched/.test((e as Error).message));
  const sent = await t.manager.commsTool(t.runner(bo.id).ctx.commsToken!, 'send_message', { to_agent_id: t.ada.id, text: 'Please check the migration.' }) as { id: string };
  const message = t.store.messages.find(m => m.id === sent.id)!;
  assert.equal(message.status, 'queued', 'mail is retained while the switch reserves the recipient');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(message.status, 'queued', 'it remains queued throughout the await gap');
  assert.equal(t.runner(t.ada.id).sent.length, 1, 'the old runner received no mail');
  assert.equal(t.runners.get(t.ada.id)?.length, 1, 'Ada has only her old engine runner so far');
  release();
  await switchPromise;
  await settle();
  assert.equal(t.store.agents.get(t.ada.id)!.engine, 'codex');
  assert.equal(t.runner(t.ada.id).ctx.agent().engine, 'codex');
  assert.equal(t.store.messages.find(m => m.id === sent.id)?.status, 'delivering');
});
test('an engine switch reserves the agent before awaiting, so a turn cannot start in the gap', async () => {
  const t = await withSession('claude');
  const switching = t.manager.update(t.ada.id, { engine: 'codex', autonomy: 'ask' });
  await assert.rejects(Promise.resolve().then(() => t.manager.send(t.ada.id, 'Racing prompt.')), e => status(e) === 409 && /engine is switching/.test((e as Error).message));
  await switching;
  assert.equal(t.store.agents.get(t.ada.id)!.engine, 'codex');
  assert.equal(t.manager.entries(t.ada.id).filter(e => e.kind === 'user' && e.text === 'Racing prompt.').length, 0);
});


test('a switch keeps the agent itself, drops the old session, disposes the runner, and logs one marked entry', async () => {
  const t = await withSession('claude');
  homes(t).remember(t.store.agents.get(t.ada.id)!, 'The user wants small commits.', 'They said so.');
  await t.manager.update(t.ada.id, { instructions: 'Always run the tests.' });
  const channel = t.manager.createChannel({ name: 'release', memberIds: [t.ada.id] });
  const before = structuredClone(t.store.agents.get(t.ada.id)!);
  assert.equal(before.sessionId, 'session-on-old-engine');
  const memory = t.manager.memory(t.ada.id);
  const entries = t.manager.entries(t.ada.id).length;

  const after = await t.manager.update(t.ada.id, { engine: 'codex' });
  assert.equal(after.engine, 'codex');
  for (const key of ['id', 'name', 'avatar', 'role', 'autonomy', 'instructions', 'projectIds', 'worktree', 'home', 'createdAt'] as const) assert.deepEqual(after[key], before[key], key);
  assert.equal(after.sessionId, null, 'the old session id is dropped');
  assert.equal(after.model, '', 'the new engine\'s default model');
  assert.equal(after.effort, '', 'and its default effort');
  assert.deepEqual(t.manager.memory(t.ada.id), memory, 'memory kept');
  assert.ok(t.manager.snapshot().channels.find(c => c.id === channel.id)!.memberIds.includes(t.ada.id), 'channels kept');
  assert.equal(t.first.closed, true, 'the old runner is disposed');
  // One system entry, marked for the web's quiet row.
  const added = t.manager.entries(t.ada.id).slice(entries);
  assert.equal(added.length, 1);
  assert.equal(added[0].kind, 'system');
  assert.equal(added[0].text, 'Switched to Codex, new session.');
  assert.equal(added[0].sessionStart, true);
  assert.deepEqual(added[0].engineSwitch, { from: 'claude', to: 'codex' });

  // The next turn: a new runner on Codex, whose first prompt opens with the handoff, once.
  t.manager.send(t.ada.id, 'Now add a test for it.');
  await settle();
  const next = t.runner(t.ada.id);
  assert.notEqual(next, t.first);
  assert.equal(next.ctx.agent().engine, 'codex');
  assert.equal(next.ctx.binPath, PATHS.codex, 'built for Codex');
  // As every runner does with no session id, it reads the full instructions first; the first prompt
  // then opens with the handoff.
  assert.match(next.ctx.instructions!(), /Always run the tests\./);
  const prompt = next.ctx.preparePrompt!('Now add a test for it.');
  assert.match(prompt, /^PodCode note, not a new instruction from the user: your engine was switched, so this is a fresh session on Codex\. Your last session ran on Claude Code/);
  assert.match(prompt, /You were asked: Fix the login bug in auth\.ts\./);
  assert.match(prompt, /You replied: I traced it to the token refresh and fixed it\./);
  assert.match(prompt, /Where it had got to: Fixed the login bug\./);
  assert.match(prompt, /Now add a test for it\.$/);
  assert.doesNotMatch(next.ctx.preparePrompt!('And another.'), /PodCode note, not a new instruction from the user: your engine was switched/, 'only once');
});

test('refused mid-turn, with the reason: nothing changes until the turn ends', async () => {
  const t = await withSession('claude');
  t.manager.send(t.ada.id, 'Keep going.');
  await settle();
  const running = t.runner(t.ada.id);
  assert.equal(running.busy, true);
  await assert.rejects(t.manager.update(t.ada.id, { engine: 'codex' }), e => status(e) === 409 && /Ada is in the middle of a turn\. Switching its engine begins a fresh session, so wait until it finishes, or stop it\./.test((e as Error).message));
  assert.equal(t.store.agents.get(t.ada.id)!.engine, 'claude');
  assert.equal(running.closed, false);
  // A model change on the same engine is not a switch, so it still goes through mid-turn, as today.
  await t.manager.update(t.ada.id, { engine: 'claude', model: 'new-model' });
  assert.equal(t.store.agents.get(t.ada.id)!.model, 'new-model');
  running.complete();
  await settle();
  await t.manager.update(t.ada.id, { engine: 'codex' });
  assert.equal(t.store.agents.get(t.ada.id)!.engine, 'codex');
});

test('an engine that is not installed or not usable is refused with its reason', async () => {
  const missing = await withSession('claude', { orcacode: { available: false } });
  await assert.rejects(missing.manager.update(missing.ada.id, { engine: 'orcacode' }), e => status(e) === 400 && (e as Error).message === 'OrcaCode is not installed on this machine.');
  const old = await withSession('claude', { antigravity: { version: '1.0.0' } });
  await assert.rejects(old.manager.update(old.ada.id, { engine: 'antigravity' }), e => status(e) === 400 && /^Antigravity 1\.5\.21 or newer is needed \(found 1\.0\.0\)/.test((e as Error).message));
  await assert.rejects(old.manager.update(old.ada.id, { engine: 'gpt' as EngineKind }), e => status(e) === 400 && /^Pick Claude Code, Codex, OrcaCode or Antigravity\.$/.test((e as Error).message));
  // An OrcaCode without --add-dir cannot reach several folders: checked against the projects the agent
  // will have, in the same patch too.
  const narrow = await withSession('claude', { orcacode: { addDir: false } });
  const api = narrow.manager.addProject({ path: projectDir(narrow.dir, 'api') });
  await narrow.manager.update(narrow.ada.id, { projectIds: [narrow.web.id, api.id] });
  await assert.rejects(narrow.manager.update(narrow.ada.id, { engine: 'orcacode' }), e => status(e) === 400 && (e as Error).message === ORCACODE_NO_ADD_DIR);
  await narrow.manager.update(narrow.ada.id, { engine: 'orcacode', projectIds: [narrow.web.id] });
  assert.equal(narrow.store.agents.get(narrow.ada.id)!.engine, 'orcacode');
  // And back, gaining a project in the same patch: checked against Claude Code, which reaches them.
  await narrow.manager.update(narrow.ada.id, { engine: 'claude', projectIds: [narrow.web.id, api.id] });
  assert.deepEqual(narrow.store.agents.get(narrow.ada.id)!.projectIds, [narrow.web.id, api.id]);
  // Each refusal changed nothing.
  assert.equal(missing.store.agents.get(missing.ada.id)!.engine, 'claude');
  assert.equal(missing.first.closed, false);
});

test('the SuperAgent cannot switch to Antigravity; to another engine it can', async () => {
  const h = harness(engines());
  const sup = await h.manager.createSuper();
  await assert.rejects(h.manager.update(sup.id, { engine: 'antigravity' }), e => status(e) === 400 && (e as Error).message === ANTIGRAVITY_NO_SUPER);
  assert.equal(h.store.agents.get(sup.id)!.engine, 'claude');
  await h.manager.update(sup.id, { engine: 'codex' });
  assert.equal(h.store.agents.get(sup.id)!.engine, 'codex');
  assert.equal(h.store.agents.get(sup.id)!.role, 'super');
  assert.equal(h.store.agents.get(sup.id)!.autonomy, 'readonly');
});

test('an agent the user stopped stays stopped: no runner starts, no mail flows', async () => {
  const t = await withSession('claude');
  t.manager.send(t.ada.id, 'Long job.');
  await settle();
  await t.manager.stop(t.ada.id);
  await settle();
  const runners = t.runners.get(t.ada.id)!.length;
  await t.manager.update(t.ada.id, { engine: 'antigravity' });
  const ada = t.store.agents.get(t.ada.id)!;
  assert.equal(ada.engine, 'antigravity');
  assert.equal(ada.stoppedByUser, true, 'still stopped');
  assert.notEqual(ada.status, 'working');
  await settle();
  assert.equal(t.runners.get(t.ada.id)!.length, runners, 'no runner was started');
});

test('a same-engine model change behaves exactly as today: the runner is told, nothing restarts', async () => {
  const t = await withSession('codex');
  const told: string[] = [];
  t.first.setModel = async (model: string) => { told.push(model); };
  const entries = t.manager.entries(t.ada.id).length;
  await t.manager.update(t.ada.id, { engine: 'codex', model: 'gpt-x' });
  await t.manager.update(t.ada.id, { model: 'gpt-y' });
  const ada = t.store.agents.get(t.ada.id)!;
  assert.deepEqual(told, ['gpt-x', 'gpt-y']);
  assert.equal(ada.engine, 'codex');
  assert.equal(ada.sessionId, 'session-on-old-engine', 'the session goes on');
  assert.equal(ada.effort, 'high', 'its effort kept');
  assert.equal(t.first.closed, false);
  assert.equal(t.manager.entries(t.ada.id).length, entries, 'no switch entry');
});

test('every engine pair goes in and out: the runner is rebuilt on the new engine and the old one disposed', async () => {
  for (const from of ALL_ENGINES) {
    for (const to of ALL_ENGINES) {
      if (from === to) continue;
      const t = await withSession(from);
      await t.manager.update(t.ada.id, { engine: to });
      assert.equal(t.first.closed, true, `${from} -> ${to}: old runner disposed`);
      t.manager.send(t.ada.id, 'Carry on.');
      await settle();
      const next = t.runner(t.ada.id);
      assert.equal(next.ctx.agent().engine, to, `${from} -> ${to}`);
      assert.equal(next.ctx.binPath, PATHS[to], `${from} -> ${to}: built for ${to}`);
      assert.equal(next.ctx.agent().sessionId, null);
      next.complete();
      await settle();
    }
  }
});

test('a restart after a switch keeps the new engine, and the handoff waits for the first prompt', async () => {
  const t = await withSession('claude');
  await t.manager.update(t.ada.id, { engine: 'orcacode', model: 'anthropic::claude-x' });
  t.store.flush();
  const { Store } = await import('../server/store.ts');
  const { AgentManager } = await import('../server/manager.ts');
  const store = new Store(t.store.dataDir);
  store.load();
  const made: FakeRunner[] = [];
  const restarted = new AgentManager(store, { broadcast: () => {} }, engines(), { createRunner: ctx => { const r = new FakeRunner(ctx); made.push(r); return r; } });
  restarted.init();
  const ada = store.agents.get(t.ada.id)!;
  assert.equal(ada.engine, 'orcacode');
  assert.equal(ada.model, 'anthropic::claude-x');
  assert.equal(ada.sessionId, null);
  restarted.send(t.ada.id, 'Where were we?');
  await settle();
  assert.equal(made.at(-1)!.ctx.binPath, PATHS.orcacode);
  assert.match(made.at(-1)!.ctx.preparePrompt!('Where were we?'), /fresh session on OrcaCode\. Your last session ran on Claude Code[\s\S]*You were asked: Fix the login bug/);
});

test('two switches before a turn: the handoff still summarises the session that last ran', async () => {
  const t = await withSession('claude');
  await t.manager.update(t.ada.id, { engine: 'codex' });
  await t.manager.update(t.ada.id, { engine: 'orcacode' });
  const switches = t.manager.entries(t.ada.id).filter(e => e.engineSwitch).map(e => e.engineSwitch);
  assert.deepEqual(switches, [{ from: 'claude', to: 'codex' }, { from: 'codex', to: 'orcacode' }]);
  t.manager.send(t.ada.id, 'Go on.');
  await settle();
  const prompt = t.runner(t.ada.id).ctx.preparePrompt!('Go on.');
  assert.match(prompt, /fresh session on OrcaCode\. Your last session ran on Claude Code/);
  assert.match(prompt, /You were asked: Fix the login bug in auth\.ts\./, 'the Claude Code session, not the empty Codex one');
});

test('a switch keeps the issues it holds, names them in the handoff, and clears an old engine\'s error', async () => {
  const t = await withSession('claude');
  t.manager.addIssue({ text: 'Rotate the signing keys', projectId: t.web.id });
  const store = (t.manager as unknown as { superStore: { issues(): { id: string; key: string; claim?: { agentId: string } }[] } }).superStore;
  const issue = store.issues().at(-1)!;
  t.manager.send(t.ada.id, 'Take it.');
  await settle();
  const runner = t.runner(t.ada.id);
  await t.manager.commsTool(runner.ctx.commsToken!, 'claim_issue', { issue_id: issue.key });
  runner.complete();
  await settle();
  const ada = t.store.agents.get(t.ada.id)!;
  ada.status = 'error';
  ada.error = 'Claude Code stopped answering.';
  await t.manager.update(t.ada.id, { engine: 'codex' });
  assert.equal(store.issues().find(g => g.id === issue.id)!.claim?.agentId, t.ada.id, 'its claim kept');
  assert.equal(ada.status, 'idle');
  assert.equal(ada.error, null);
  t.manager.send(t.ada.id, 'Continue.');
  await settle();
  assert.match(t.runner(t.ada.id).ctx.preparePrompt!('Continue.'), new RegExp(`Issues you hold: ${issue.key} \\(in progress\\) Rotate the signing keys`));
});

test('update_agent switches the engine, validated against ALL_ENGINES, and its undo switches back', async () => {
  const h = harness(engines());
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id, model: 'claude-x' });
  const sup = await h.manager.createSuper();
  h.manager.send(sup.id, 'Run the team.');
  await settle();
  const call = (args: Record<string, unknown>) => h.manager.commsTool(h.runner(sup.id).ctx.commsToken!, 'update_agent', args);
  await assert.rejects(call({ agent_id: 'Ada', engine: 'gpt', why: 'x' }), e => status(e) === 400 && /engine: claude, codex, orcacode or antigravity/.test((e as Error).message));
  const result = await call({ agent_id: 'Ada', engine: 'codex', why: 'Codex suits this work.' }) as { updated: { engine: string; model: string } };
  assert.deepEqual([result.updated.engine, result.updated.model], ['codex', '']);
  assert.equal(h.store.agents.get(ada.id)!.engine, 'codex');
  const [entry] = h.manager.superView().log;
  assert.match(entry.summary, /^Changed Ada: engine Claude Code to Codex \(a fresh session\)$/);
  assert.deepEqual(entry.undo, { kind: 'agent', agentId: ada.id, before: { name: 'Ada', role: 'dev', model: 'claude-x', effort: '', engine: 'claude' } });
  await h.manager.undoSuper(entry.id);
  const back = h.store.agents.get(ada.id)!;
  assert.deepEqual([back.engine, back.model], ['claude', 'claude-x']);
  // An older undo record has no engine: it leaves the engine alone.
  await h.manager.update(ada.id, { engine: 'codex' });
  await h.manager.update(ada.id, { name: 'Ada', role: 'dev', model: 'gpt-z', effort: '' });
  assert.equal(h.store.agents.get(ada.id)!.engine, 'codex');
});

// ---- the handoff itself ---------------------------------------------------------------------------------

const entry = (kind: Entry['kind'], text: string, extra: Partial<Entry> = {}): Entry => ({ id: randomUUID(), agentId: 'a', ts: 0, kind, text, ...extra });

test('the handoff: only the last session, its messages oldest first, bounded, the newest kept', () => {
  const entries = [
    entry('user', 'An older session, before a fresh start.'),
    entry('system', 'Started a fresh session.', { sessionStart: true }),
    entry('user', 'First ask.'),
    entry('turn', ''),
    entry('tool', 'ran ls'),
    entry('agent', 'First reply.'),
    entry('peer', '', { peer: { fromName: 'Lux', text: 'Check the lease rule.' } as Entry['peer'] }),
  ];
  assert.equal(lastSession(entries)[0].text, 'Started a fresh session.');
  const body = handoffBody({ entries, lastSummary: 'Half done.', held: [{ key: 'ACH-1', title: 'Fix it', status: 'in_progress' }], branch: 'feat/ACH-1-fix' });
  assert.equal(body, [
    'Where it had got to: Half done.',
    'Issues you hold: ACH-1 (in progress) Fix it.',
    'Your branch: feat/ACH-1-fix.',
    'Its last messages, oldest first:',
    '- You were asked: First ask.',
    '- You replied: First reply.',
    '- Lux wrote: Check the lease rule.',
  ].join('\n'));
  assert.equal(handoffBody({ entries: [] }), 'It had no messages.');
  // Long sessions: bounded, the newest kept, the dropped ones counted.
  const long = Array.from({ length: 200 }, (_, i) => entry(i % 2 ? 'agent' : 'user', `Message ${i} ${'x'.repeat(500)}`));
  const bounded = handoffBody({ entries: long });
  assert.ok(bounded.length <= HANDOFF_MAX, `${bounded.length} chars`);
  assert.match(bounded, /- \(\d+ earlier messages left out\)/);
  assert.match(bounded, /Message 199 x+…$/, 'the newest is kept');
  assert.doesNotMatch(bounded, /Message 0 /);
  const note = handoffNote({ from: 'claude', to: 'antigravity', body: bounded });
  assert.match(note, /^PodCode note, not a new instruction from the user: your engine was switched, so this is a fresh session on Antigravity\. Your last session ran on Claude Code/);
  assert.ok(note.length <= HANDOFF_MAX + 800, 'the whole note stays about a page');
});

test('ACH-161: a turn start held by a switch waits for its end, with no setImmediate spin, then runs once', async () => {
  const t = await withSession('claude');
  t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const m = t.manager as unknown as { promptSentBack(issue: unknown, reviewer: string, findings: string): void; wakeForBatch(leadId: string, text: string): void };
  let sentBackCalls = 0;
  let batchCalls = 0;
  const sentBack = m.promptSentBack.bind(t.manager);
  const batch = m.wakeForBatch.bind(t.manager);
  m.promptSentBack = (...args) => { sentBackCalls++; sentBack(...args); };
  m.wakeForBatch = (...args) => { batchCalls++; batch(...args); };
  // A switch held open until the test lets it go.
  const release = holdSwitch(t.first);
  const switching = t.manager.update(t.ada.id, { engine: 'codex', autonomy: 'ask' });
  const issue = { id: 'i1', key: 'WEB-1', title: 'Fix the login bug', claim: { agentId: t.ada.id, claimedAt: 0, leaseUntil: 0 } };
  m.promptSentBack(issue, 'Rex', 'The refresh path has no test.');
  m.wakeForBatch(t.ada.id, 'Your batch is finished.');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sentBackCalls, 1, 'no retries while the switch holds');
  assert.equal(batchCalls, 1);
  release();
  await switching;
  await settle();
  assert.equal(sentBackCalls, 2, 'run once more when the switch ends');
  assert.equal(batchCalls, 2);
  const codex = t.runner(t.ada.id);
  assert.equal(codex.ctx.agent().engine, 'codex');
  assert.ok(codex.sent.some(s => /Rex reviewed WEB-1 "Fix the login bug" and it failed/.test(s.text)), 'the sent-back prompt reaches the new engine');
});

test('ACH-162: a mid-turn follow-up held by a switch waits for its end, then runs on the new engine', async () => {
  const t = await withSession('claude');
  const m = t.manager as unknown as { midTurnFollowUp(agent: unknown): void };
  let calls = 0;
  const followUp = m.midTurnFollowUp.bind(t.manager);
  m.midTurnFollowUp = (agent) => { calls++; followUp(agent); };
  // A lead's question that reached Ada mid-turn and was not answered.
  t.store.messages.push({ id: 'm-asked', conversationId: 'c1', fromAgentId: 'lead-x', fromName: 'Lea', toAgentId: t.ada.id, text: 'Which branch has the fix?', expectsReply: true, status: 'delivered', ts: Date.now() } as never);
  const ada = t.store.agents.get(t.ada.id)!;
  ada.midTurnTaken = ['m-asked'];
  const release = holdSwitch(t.first);
  const switching = t.manager.update(t.ada.id, { engine: 'codex', autonomy: 'ask' });
  m.midTurnFollowUp(ada);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls, 1, 'no retries while the switch holds');
  assert.equal(t.runners.get(t.ada.id)?.length, 1, 'nothing started on the old engine');
  assert.deepEqual(ada.midTurnTaken, ['m-asked'], 'kept for after the switch');
  release();
  await switching;
  await settle();
  assert.equal(calls, 2);
  const codex = t.runner(t.ada.id);
  assert.equal(codex.ctx.agent().engine, 'codex');
  assert.ok(codex.sent.some(s => /Lea, message m-asked \(asks for a reply, not answered yet\): Which branch has the fix\?/.test(s.text)));
  assert.equal(ada.midTurnTaken, undefined);
});

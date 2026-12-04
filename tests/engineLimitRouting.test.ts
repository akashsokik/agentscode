import assert from 'node:assert/strict';
import test from 'node:test';
import { EngineUsageBoard, type UsageSource } from '../server/engineUsage.ts';
import { AgentManager, AT_LIMIT_REREAD_MS, CLAIM_PROMPT_SUMMARY, CLAIM_PROMPTS_PER_TICK, PAIRED_USAGE_FRESH_MS, PAIRED_USAGE_REFRESH_MIN_MS } from '../server/manager.ts';
import { remoteId } from '../shared/machines.ts';
import type { Agent, EngineKind, EngineUsage } from '../shared/types.ts';
import { harness, projectDir, settle, type FakeRunner } from './helpers.ts';

// ACH-204 (part (b) of ACH-202, ACH-D185): PodCode does not offer ready work to an agent whose engine is
// at its usage limit, and tells whoever hands it work. Unknown usage has room.

const H = 3_600_000;
const START = Date.UTC(2026, 11, 4, 10, 0);
const RESET = START + 2 * H;
const FULL: EngineUsage = { windows: [{ usedPercent: 40, minutes: 300, resetsAt: START + H }, { usedPercent: 100, minutes: 10_080, resetsAt: RESET }], updatedAt: START };

const tick = (h: { manager: AgentManager }) => (h.manager as unknown as { promptIdleToClaim(max: number): void }).promptIdleToClaim(CLAIM_PROMPTS_PER_TICK);
const claimPrompts = (runner: FakeRunner) => runner.sent.filter(s => s.task?.summary === CLAIM_PROMPT_SUMMARY);

/** A board over readings the test sets, on a clock it moves; paired machines answer from `paired`. */
function board(clock: () => number) {
  const here: Partial<Record<EngineKind, EngineUsage>> = {};
  const noReader = new Set<EngineKind>();
  /** Local reads, in order; `next` is what the engine says on its next read. */
  const reads: EngineKind[] = [];
  const next: Partial<Record<EngineKind, EngineUsage>> = {};
  const paired: { machines: { id: string; name: string; engines: EngineKind[] }[]; usage: Partial<Record<EngineKind, EngineUsage>>; reads: number; passes: number } = { machines: [], usage: {}, reads: 0, passes: 0 };
  const source: UsageSource = {
    installed: () => ['claude', 'codex', 'orcacode', 'antigravity'],
    hasReader: e => !noReader.has(e),
    read: async e => { reads.push(e); if (next[e]) { here[e] = next[e]; delete next[e]; } return here[e] ?? { windows: [] }; },
    cached: e => here[e],
    paired: () => { paired.passes++; return paired.machines; },
    readPaired: async (_m, e) => { paired.reads++; return paired.usage[e] ?? { windows: [] }; },
  };
  return { board: new EngineUsageBoard(source, clock), here, noReader, paired, reads, next };
}

async function team() {
  let now = START;
  const h = harness({}, { claimClock: () => now });
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const usage = board(() => now);
  h.manager.engineUsage = usage.board;
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const bo = await h.manager.create({ name: 'Bo', engine: 'codex', projectId: web.id });
  const cy = await h.manager.create({ name: 'Cy', engine: 'codex', projectId: web.id });
  // The one who hands out work in these tests: a lead (only leads and the SuperAgent delegate).
  const lee = await h.manager.create({ name: 'Lee', engine: 'codex', projectId: web.id, role: 'lead' });
  const tokens = new Map<string, string>();
  for (const agent of [ada, bo, cy, lee]) {
    h.manager.send(agent.id, 'Hello.');
    await settle();
    tokens.set(agent.id, h.runner(agent.id).ctx.commsToken!);
  }
  const call = (agent: Agent, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens.get(agent.id)!, tool, args) as Promise<Record<string, unknown>>;
  const idle = async (agent: Agent) => { h.runner(agent.id).complete(); await settle(); };
  const add = (text: string) => h.manager.addIssue({ text, projectId: web.id });
  return { ...h, usage, web, ada, bo, cy, lee, call, idle, add, at: (ms: number) => { now = ms; } };
}

test('1: an agent whose engine is at its limit is not prompted to claim; after the reset, the next pass prompts it', async () => {
  const t = await team();
  t.usage.here.claude = FULL;
  t.add('Ready work');
  // Only Ada is idle; her engine (Claude Code) is at its weekly limit.
  await t.idle(t.ada);
  for (let n = 0; n < 3; n++) { tick(t); await settle(); }
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0, 'at its limit: no prompt, on turn end or idle ticks');
  // Before the reset: still none.
  t.at(RESET - 1);
  tick(t);
  await settle();
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0);
  // The weekly window resets: the next pass prompts her, for the same ready work.
  t.at(RESET + 1);
  tick(t);
  await settle();
  const prompts = claimPrompts(t.runner(t.ada.id));
  assert.equal(prompts.length, 1, 'freed by the reset');
  assert.match(prompts[0].text, /you are idle, and [A-Z]+-\d+ "Ready work" is ready for you/);
  t.manager.shutdown();
});

test('1: the work goes to an idle agent whose engine has room', async () => {
  const t = await team();
  t.usage.here.claude = FULL;
  t.usage.here.codex = { windows: [{ usedPercent: 60, minutes: 300, resetsAt: START + H }], updatedAt: START };
  t.add('Ready work');
  await t.idle(t.ada);
  await t.idle(t.bo);
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0);
  assert.equal(claimPrompts(t.runner(t.bo.id)).length, 1, 'Codex has room');
  t.manager.shutdown();
});

test('4: unknown usage has room: no reader, signed out, a read error, nothing read, no board', async () => {
  const cases: [string, (t: Awaited<ReturnType<typeof team>>) => void][] = [
    ['no reader', t => { t.usage.noReader.add('claude'); }],
    ['signed out', t => { t.usage.here.claude = { windows: [], unavailable: true, error: 'Signed out.' }; }],
    ['read error', t => { t.usage.here.claude = { windows: [], error: 'Could not read usage.' }; }],
    ['not read yet', () => {}],
    ['no board', t => { t.manager.engineUsage = null; }],
  ];
  for (const [name, set] of cases) {
    const t = await team();
    set(t);
    t.add('Ready work');
    await t.idle(t.ada);
    assert.equal(claimPrompts(t.runner(t.ada.id)).length, 1, name);
    const sent = await t.call(t.lee, 'delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Do it.', acceptance_criteria: 'Done.' });
    assert.equal(sent.engineNote, undefined, `${name}: no warning`);
    t.manager.shutdown();
  }
});

test('2: delegate_task to an agent at its limit still sends, and the receipt names the engine, the limit, its reset and who has room', async () => {
  const t = await team();
  t.usage.here.claude = FULL;
  const sent = await t.call(t.lee, 'delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Add the export button.', acceptance_criteria: 'It exports.' });
  assert.ok(sent.id, 'sent');
  assert.ok(t.store.messages.some(m => m.id === sent.id && m.toAgentId === t.ada.id && m.delegation), 'the handoff is in Ada\'s mail');
  const note = String(sent.engineNote);
  assert.equal(note.split('\n').length, 1, 'one line');
  assert.match(note, new RegExp(`^Ada's engine, Claude Code, is at its Weekly limit until it resets at ${new Date(RESET).toISOString()}: the work waits until then\\.`));
  assert.match(note, /On an engine with room: (Bo|Cy) \(Codex\), (Bo|Cy) \(Codex\)\.$/, 'teammates with room, never the sender or Ada');
  // With room: no note.
  const back = await t.call(t.lee, 'delegate_task', { to_agent_id: t.cy.id, kind: 'review', task: 'Review it.', acceptance_criteria: 'Reviewed.' });
  assert.equal(back.engineNote, undefined);
  // Everyone at the limit: it says so.
  t.usage.here.codex = FULL;
  const none = await t.call(t.lee, 'delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Another.', acceptance_criteria: 'Done.' });
  assert.match(String(none.engineNote), /No teammate is on an engine with room now\.$/);
  // After the reset: no note.
  t.at(RESET + 1);
  t.usage.here.codex = undefined;
  const later = await t.call(t.lee, 'delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Later.', acceptance_criteria: 'Done.' });
  assert.equal(later.engineNote, undefined, 'reset passed');
  t.manager.shutdown();
});

test('3: take_action that starts work carries the warning; merges, restarts, pushes and the like do not', async () => {
  const t = await team();
  t.usage.here.claude = FULL;
  t.manager.updateSettings({ superAutonomy: 'full' });
  const sup = await t.manager.createSuper();
  t.manager.send(sup.id, 'Run the team.');
  await settle();
  const call = (args: Record<string, unknown>) => t.manager.commsTool(t.runner(sup.id).ctx.commsToken!, 'take_action', args) as Promise<Record<string, unknown>>;
  const costly = await call({ kind: 'costly', summary: 'Start the benchmark', why: 'Asked for.', agent: 'Ada', task: 'Run the benchmark suite.', undo: 'Stop it.' });
  assert.equal(costly.done, 'costly');
  assert.match(String(costly.engineNote), /^Ada's engine, Claude Code, is at its Weekly limit until it resets at /);
  // ACH-215: a restart arms the restart slot, stood in here (no test starts a real worker).
  const slotState = { version: 1 as const, id: '11111111-2222-3333-4444-555555555555', requestedAt: 1, updatedAt: 1, phase: 'queued' as const, built: {}, checks: {}, history: [] };
  t.manager.restartSlotPaths = () => ({ appPath: '/Applications/PodCode.app', runtime: '/usr/bin/true' });
  t.manager.restartSlotStart = () => ({ state: slotState });
  t.manager.restartSlotRead = () => slotState;
  const project = t.manager.snapshot().projects[0].name;
  for (const kind of ['restart', 'push'] as const) {
    const ops = await call({ kind, summary: `${kind} step`, why: 'Merged.', agent: 'Ada', task: `Do the ${kind}.`, undo: 'Reverse it.', ...(kind === 'restart' ? { project } : {}) });
    assert.equal(ops.done, kind);
    assert.equal(ops.engineNote, undefined, kind);
  }
  t.manager.shutdown();
});

test('paired readings: a claim pass reads them once when missing or stale (Rhea\'s N2 on ACH-203), so list_agents shows a paired agent at its limit', async () => {
  const t = await team();
  const studio = 'mach_0000abcd';
  const zed = { ...t.store.agents.get(t.cy.id)!, id: remoteId(studio, 'zed'), name: 'Zed', engine: 'claude' as const, machine: { id: studio, name: 'Studio' } };
  t.manager.pairedMail = { paired: () => ({ agents: [zed], projects: [] }), canMessage: () => true, send: async () => { throw new Error('not here'); }, entries: async () => [] } as never;
  t.usage.paired.machines = [{ id: studio, name: 'Studio', engines: ['claude'] }];
  t.usage.paired.usage.claude = FULL;
  assert.equal(t.usage.board.atLimit('claude', studio), false, 'never read: unknown');
  // One pass, one read, even with several passes in a row.
  tick(t);
  tick(t);
  await settle();
  assert.equal(t.usage.paired.reads, 1);
  assert.equal(t.usage.board.atLimit('claude', studio), true, 'read by the claim pass');
  const listed = await t.call(t.bo, 'list_agents') as unknown as { name: string; usage: unknown }[];
  assert.deepEqual(listed.find(a => a.name === 'Zed')?.usage, { percent: 100, atLimit: true, resetsAt: new Date(RESET).toISOString() });
  // Fresh: not read again.
  t.at(START + PAIRED_USAGE_FRESH_MS - 1);
  tick(t);
  await settle();
  assert.equal(t.usage.paired.reads, 1, 'fresh');
  // Stale: read again on the next pass.
  t.at(START + PAIRED_USAGE_FRESH_MS + 1);
  tick(t);
  await settle();
  assert.equal(t.usage.paired.reads, 2, 'stale');
  // A paired agent whose machine cannot tell its usage stays unknown (room), and is not asked about on
  // every pass: at most once a PAIRED_USAGE_REFRESH_MIN_MS.
  const away = { ...zed, id: remoteId('mach_0000dead', 'una'), name: 'Una', machine: { id: 'mach_0000dead', name: 'Away' } };
  t.manager.pairedMail = { paired: () => ({ agents: [zed, away], projects: [] }), canMessage: () => true, send: async () => { throw new Error('not here'); }, entries: async () => [] } as never;
  const passes = t.usage.paired.passes;
  const at = START + PAIRED_USAGE_FRESH_MS + 2;
  t.at(at);
  tick(t);
  await settle();
  assert.equal(t.usage.paired.passes, passes, 'within a minute of the last read: none');
  t.at(at + PAIRED_USAGE_REFRESH_MIN_MS);
  tick(t);
  await settle();
  t.at(at + PAIRED_USAGE_REFRESH_MIN_MS + 1000);
  tick(t);
  await settle();
  assert.equal(t.usage.paired.passes, passes + 1, 'once a minute, not every pass');
  assert.equal(t.usage.board.atLimit('claude', 'mach_0000dead'), false, 'no reading: room');
  t.manager.shutdown();
});

// ---- ACH-210: Rhea's low notes on ACH-204 ----------------------------------------------------------

test('ACH-210 N3: a full window with no reset time is read again once its reading is 15 minutes old, once per engine; a lifted limit prompts', async () => {
  const t = await team();
  const stuck: EngineUsage = { windows: [{ usedPercent: 100, minutes: 10_080 }], updatedAt: START };
  t.usage.here.claude = stuck;
  t.add('Ready work');
  await t.idle(t.ada);
  tick(t);
  await settle();
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0, 'at its limit');
  assert.deepEqual(t.usage.reads, [], 'a fresh reading is not read again');
  // Old, and still full on the next read: one read for the engine, however many passes and agents.
  const rhea = await t.manager.create({ name: 'Rhea', engine: 'claude', projectId: t.web.id });
  t.manager.send(rhea.id, 'Hello.');
  await settle();
  await t.idle(rhea);
  t.at(START + AT_LIMIT_REREAD_MS + 1);
  tick(t);
  tick(t);
  await settle();
  assert.deepEqual(t.usage.reads, ['claude'], 'once per engine');
  assert.equal(claimPrompts(t.runner(t.ada.id)).length + claimPrompts(t.runner(rhea.id)).length, 0, 'still full');
  // Within AT_LIMIT_REREAD_MS of that ask: not again, even though the reading is old.
  t.at(START + 2 * AT_LIMIT_REREAD_MS);
  tick(t);
  await settle();
  assert.deepEqual(t.usage.reads, ['claude']);
  // Past it: read again, and this time the limit has lifted: a pass follows and prompts.
  t.usage.next.claude = { windows: [{ usedPercent: 20, minutes: 10_080 }], updatedAt: START + 2 * AT_LIMIT_REREAD_MS + 2 };
  t.at(START + 2 * AT_LIMIT_REREAD_MS + 2);
  tick(t);
  await settle();
  await settle();
  assert.deepEqual(t.usage.reads, ['claude', 'claude']);
  assert.equal(claimPrompts(t.runner(t.ada.id)).length + claimPrompts(t.runner(rhea.id)).length, 1, 'freed by the read: one of them is prompted');
  t.manager.shutdown();
});

test('ACH-210 N3: an engine with room, or one with no reader, is never read by the claim pass', async () => {
  const t = await team();
  t.usage.here.claude = { windows: [{ usedPercent: 90, minutes: 10_080 }], updatedAt: START };
  t.usage.noReader.add('codex');
  await t.idle(t.ada);
  await t.idle(t.bo);
  t.at(START + 3 * AT_LIMIT_REREAD_MS);
  tick(t);
  await settle();
  assert.deepEqual(t.usage.reads, []);
  t.manager.shutdown();
});

test('ACH-210 N1: the paired refresh reads only the paired machines, never this machine\'s engines', async () => {
  const t = await team();
  const studio = 'mach_0000abcd';
  const zed = { ...t.store.agents.get(t.cy.id)!, id: remoteId(studio, 'zed'), name: 'Zed', engine: 'claude' as const, machine: { id: studio, name: 'Studio' } };
  t.manager.pairedMail = { paired: () => ({ agents: [zed], projects: [] }), canMessage: () => true, send: async () => { throw new Error('not here'); }, entries: async () => [] } as never;
  t.usage.paired.machines = [{ id: studio, name: 'Studio', engines: ['claude'] }];
  t.usage.paired.usage.claude = FULL;
  tick(t);
  await settle();
  assert.equal(t.usage.paired.reads, 1, 'the paired machine was asked');
  assert.deepEqual(t.usage.reads, [], 'no local reader ran (Antigravity\'s would spawn agy usage)');
  t.manager.shutdown();
});

test('ACH-210 N2: the teammates suggested have the recipient\'s role and share a project with it', async () => {
  const t = await team();
  t.usage.here.claude = FULL;
  const api = t.manager.addProject({ path: projectDir(t.dir, 'api') });
  // Codex, with room, but not fit for Ada's work: a reviewer here, a developer on another project.
  for (const spec of [{ name: 'Rex', role: 'reviewer' as const, projectId: t.web.id }, { name: 'Dan', projectId: api.id }]) {
    const agent = await t.manager.create({ engine: 'codex', ...spec });
    t.manager.send(agent.id, 'Hello.');
    await settle();
  }
  const sent = await t.call(t.lee, 'delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Add the export button.', acceptance_criteria: 'It exports.' });
  const note = String(sent.engineNote);
  assert.match(note, /On an engine with room: (Bo|Cy) \(Codex\), (Bo|Cy) \(Codex\)\.$/, note);
  assert.doesNotMatch(note, /Rex|Dan/);
  // A reviewer at its limit: other reviewers are suggested, not developers.
  const rae = await t.manager.create({ name: 'Rae', engine: 'claude', projectId: t.web.id, role: 'reviewer' });
  t.manager.send(rae.id, 'Hello.');
  await settle();
  const review = await t.call(t.lee, 'delegate_task', { to_agent_id: rae.id, kind: 'review', task: 'Review it.', acceptance_criteria: 'Reviewed.' });
  assert.match(String(review.engineNote), /On an engine with room: Rex \(Codex\)\.$/);
  t.manager.shutdown();
});

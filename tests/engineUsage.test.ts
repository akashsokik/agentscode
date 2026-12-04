import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { EngineKind, EngineUsage } from '../shared/types.ts';
import { EngineUsageBoard, summarize, usageField, type UsageSource } from '../server/engineUsage.ts';
import { UsageTracker } from '../server/usage.ts';
import { remoteId } from '../shared/machines.ts';
import { harness, projectDir, settle } from './helpers.ts';

// ACH-203 (part (a) of ACH-202, ACH-D185): agents see every engine's usage, here and on paired
// machines (engine_usage), and each teammate's engine room in list_agents, from cached reads only.

const NOW = Date.UTC(2026, 11, 4, 10, 0);
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

test('the summary: several windows, the worst percent, at 100%, a passed reset, signed out, a read error, no reader', () => {
  const usage: EngineUsage = { windows: [
    { usedPercent: 40, minutes: 300, resetsAt: NOW + 2 * H },
    { usedPercent: 100, minutes: 10_080, resetsAt: NOW + 50 * H },
    { usedPercent: 70, minutes: 10_080, resetsAt: NOW + 50 * H, model: 'Fable' },
  ], updatedAt: NOW - 60_000 };
  const s = summarize('claude', usage, NOW);
  assert.equal(s.state, 'ok');
  assert.equal(s.machine, null);
  assert.deepEqual(s.windows.map(w => [w.limit, w.usedPercent, w.resetsAt]), [['5-hour limit', 40, iso(NOW + 2 * H)], ['Weekly limit', 100, iso(NOW + 50 * H)], ['Fable weekly limit', 70, iso(NOW + 50 * H)]]);
  assert.equal(s.worstPercent, 100);
  assert.equal(s.atLimit, true);
  assert.equal(s.resetsAt, iso(NOW + 50 * H));
  assert.equal(s.updatedAt, iso(NOW - 60_000));
  // A window whose reset has passed since it was read: not at the limit, and not the worst any more.
  const passed = summarize('codex', { windows: [{ usedPercent: 100, minutes: 300, resetsAt: NOW - 1000 }, { usedPercent: 30, minutes: 10_080, resetsAt: NOW + 9 * H }], updatedAt: NOW - H }, NOW);
  assert.equal(passed.atLimit, false);
  assert.equal(passed.worstPercent, 30);
  assert.equal(passed.windows[0].resetPassed, true);
  // Signed out, a failed read with nothing kept, a failed read that keeps the last windows, no reader, not read yet.
  assert.deepEqual(['state', 'worstPercent', 'atLimit'].map(k => (summarize('claude', { windows: [], unavailable: true, error: 'Signed out.' }, NOW) as never)[k]), ['signed-out', null, false]);
  assert.equal(summarize('codex', { windows: [], error: 'Could not read usage.' }, NOW).state, 'error');
  const stale = summarize('codex', { windows: [{ usedPercent: 55, minutes: 300, resetsAt: NOW + H }], error: 'timed out' }, NOW);
  assert.deepEqual([stale.state, stale.worstPercent, stale.error], ['ok', 55, 'timed out'], 'the last windows stand, with the error');
  assert.deepEqual([summarize('orcacode', undefined, NOW, { hasReader: false }).state, summarize('claude', undefined, NOW).state], ['no-reader', 'unread'], 'never 0%');
  // A full window with no reset time: at the limit, with no date.
  const open = summarize('antigravity', { windows: [{ usedPercent: 100, minutes: 10_080 }] }, NOW);
  assert.deepEqual([open.atLimit, open.resetsAt], [true, null]);
  // list_agents' compact field.
  assert.deepEqual(usageField(s), { percent: 100, atLimit: true, resetsAt: iso(NOW + 50 * H) });
  assert.deepEqual(usageField(summarize('codex', { windows: [{ usedPercent: 12.4, minutes: 300, resetsAt: NOW + H }] }, NOW)), { percent: 12, atLimit: false });
  assert.deepEqual(usageField(summarize('orcacode', undefined, NOW, { hasReader: false })), { state: 'no-reader' });
  assert.deepEqual(usageField(summarize('claude', undefined, NOW)), { state: 'unread' });
});

function source(over: Partial<UsageSource> = {}): UsageSource & { reads: string[] } {
  const reads: string[] = [];
  const here: Partial<Record<EngineKind, EngineUsage>> = {
    claude: { windows: [{ usedPercent: 35, minutes: 300, resetsAt: NOW + H }], updatedAt: NOW },
    antigravity: { windows: [{ usedPercent: 100, minutes: 10_080, resetsAt: NOW + 100 * H }], updatedAt: NOW },
  };
  return {
    reads,
    installed: () => ['claude', 'orcacode', 'antigravity'],
    hasReader: e => e !== 'orcacode',
    read: async e => { reads.push(e); return here[e] ?? { windows: [] }; },
    cached: e => here[e],
    paired: () => [{ id: 'm1', name: 'Studio', engines: ['claude', 'codex'] }, { id: 'm2', name: 'Air', engines: ['claude'] }],
    readPaired: async (machineId, e) => {
      reads.push(`${machineId}:${e}`);
      if (machineId === 'm2') throw Object.assign(new Error('Air cannot be reached.'), { status: 502 });
      if (e === 'codex') throw Object.assign(new Error('No usage reader for codex.'), { status: 404 });
      return { windows: [{ usedPercent: 88, minutes: 10_080, resetsAt: NOW + 20 * H }], updatedAt: NOW };
    },
    ...over,
  };
}

test('engine_usage: every installed engine here, then each paired machine; one that fails to answer says so; engine narrows it', async () => {
  const src = source();
  const board = new EngineUsageBoard(src, () => NOW);
  const all = await board.summaries();
  assert.deepEqual(all.map(s => [s.machine, s.engine, s.state, s.worstPercent, s.atLimit]), [
    [null, 'claude', 'ok', 35, false],
    [null, 'orcacode', 'no-reader', null, false],
    [null, 'antigravity', 'ok', 100, true],
    ['Studio', 'claude', 'ok', 88, false],
    ['Studio', 'codex', 'no-reader', null, false],
    ['Air', 'claude', 'unreachable', null, false],
  ]);
  assert.equal(all.find(s => s.machine === 'Air')!.error, 'Air cannot be reached.');
  assert.deepEqual(src.reads, ['claude', 'antigravity', 'm1:claude', 'm1:codex', 'm2:claude'], 'no read for an engine with no reader');
  const narrowed = await board.summaries('antigravity');
  assert.deepEqual(narrowed.map(s => [s.machine, s.engine, s.atLimit]), [[null, 'antigravity', true]]);
  // atLimit and summaryNow use what was read: the tracker's cache here, a paired machine's last answer.
  assert.equal(board.atLimit('antigravity'), true);
  assert.equal(board.atLimit('claude'), false);
  assert.equal(board.atLimit('claude', 'm1'), false);
  assert.equal(board.summaryNow('claude', 'm1').worstPercent, 88);
  assert.equal(board.summaryNow('claude', 'm9').state, 'unread', 'a machine never read is unknown, not 0%');
  const before = src.reads.length;
  board.atLimit('antigravity');
  board.summaryNow('claude', 'm1');
  assert.equal(src.reads.length, before, 'no reads');
});

test('a tracker read failing outright reads as an error, not as 0%', async () => {
  const board = new EngineUsageBoard(source({ read: async () => { throw new Error('boom'); }, paired: () => [] }), () => NOW);
  const all = await board.summaries('claude');
  assert.deepEqual(all.map(s => [s.state, s.error, s.worstPercent]), [['error', 'boom', null]]);
});

test('UsageTracker.cached never reads: undefined before the first read, then the last reading', async () => {
  let reads = 0;
  const tracker = new UsageTracker(() => ({ claude: { available: true, path: '/x', version: '1' } } as never), {
    claude: async () => { reads++; return [{ usedPercent: 100, minutes: 300, resetsAt: NOW + H }]; },
  });
  assert.equal(tracker.cached('claude'), undefined);
  assert.equal(reads, 0);
  // While the first read is under way there is still nothing to show.
  const first = tracker.usage('claude');
  assert.equal(tracker.cached('claude'), undefined);
  await first;
  assert.equal(reads, 1);
  assert.equal(tracker.cached('claude')!.windows[0].usedPercent, 100);
  tracker.cached('claude');
  assert.equal(reads, 1);
  // A limit a turn ran into counts too (ACH-169), without a read.
  tracker.noteLimit('claude', { usedPercent: 100, minutes: 10_080, resetsAt: NOW + 9 * H });
  assert.equal(tracker.cached('claude')!.windows.length, 2);
  assert.equal(reads, 1);
});

test('through the tools: engine_usage answers, and list_agents shows each teammate\'s engine room from the cache', async () => {
  // Agents on Antigravity and OrcaCode need recent versions to be made.
  const h = harness({ antigravity: { available: true, path: '/usr/bin/false', version: '9.9.9' }, orcacode: { available: true, path: '/usr/bin/false', version: '9.9.9', addDir: true } });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id, role: 'lead' });
  const vic = await h.manager.create({ name: 'Vic', engine: 'antigravity', projectId: web.id });
  const tam = await h.manager.create({ name: 'Tam', engine: 'orcacode', projectId: web.id });
  h.manager.send(ada.id, 'Hello.');
  await settle();
  const token = h.runner(ada.id).ctx.commsToken!;
  const call = (tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(token, tool, args) as Promise<unknown>;
  // Without a board (an older wiring), list_agents is as before and engine_usage says it is unavailable.
  assert.ok(((await call('list_agents')) as Record<string, unknown>[]).every(a => !('usage' in a)));
  await assert.rejects(call('engine_usage'), (e: { status?: number }) => e.status === 503);
  const src = source({ paired: () => [] });
  h.manager.engineUsage = new EngineUsageBoard(src, () => NOW);
  const agents = await call('list_agents') as { name: string; usage: unknown }[];
  assert.deepEqual(Object.fromEntries(agents.map(a => [a.name, a.usage])), {
    Vic: { percent: 100, atLimit: true, resetsAt: iso(NOW + 100 * H) },
    Tam: { state: 'no-reader' },
  });
  assert.deepEqual(src.reads, [], 'list_agents reads nothing');
  const answer = await call('engine_usage', { engine: 'antigravity' }) as { engines: { engine: string; atLimit: boolean }[] };
  assert.deepEqual(answer.engines.map(e => [e.engine, e.atLimit]), [['antigravity', true]]);
  await assert.rejects(call('engine_usage', { engine: 'gpt' }), (e: { status?: number }) => e.status === 400);
  // A paired machine's agent: its usage is that machine's last engine_usage answer, never read for list_agents.
  const studio = 'mach_0000abcd';
  const zed = { ...h.store.agents.get(vic.id)!, id: remoteId(studio, 'zed'), name: 'Zed', engine: 'claude' as const, machine: { id: studio, name: 'Studio' } };
  h.manager.pairedMail = { paired: () => ({ agents: [zed], projects: [] }), canMessage: () => true, send: async () => { throw new Error('not here'); }, entries: async () => [] } as never;
  h.manager.engineUsage = new EngineUsageBoard(source({ paired: () => [{ id: studio, name: 'Studio', engines: ['claude'] }], readPaired: async () => ({ windows: [{ usedPercent: 88, minutes: 10_080, resetsAt: NOW + 20 * H }], updatedAt: NOW }) }), () => NOW);
  const before = await call('list_agents') as { name: string; usage: unknown }[];
  assert.deepEqual(before.find(a => a.name === 'Zed')?.usage, { state: 'unread' }, 'not read yet: unknown, not 0%');
  await call('engine_usage');
  const after = await call('list_agents') as { name: string; usage: unknown }[];
  assert.deepEqual(after.find(a => a.name === 'Zed')?.usage, { percent: 88, atLimit: false });
  h.manager.shutdown();
});

test('the tool is registered for every agent, read-only, and index.ts wires the board from the footer\'s tracker and the paired machines', () => {
  const tools = read('../server/comms/tools.ts');
  assert.match(tools, /export const COMMS_TOOLS: CommsTool\[\] = \[\n  'list_agents', 'engine_usage',/);
  assert.match(tools, /server\.registerTool\('engine_usage', \{[\s\S]*?inputSchema: \{ engine: z\.enum\(ALL_ENGINES as \[EngineKind, \.\.\.EngineKind\[\]\]\)\.optional\(\) \}, annotations: \{ readOnlyHint: true \},/);
  assert.match(tools, /usage: their engine\\'s highest usage-window percent, atLimit and when it resets/);
  const index = read('../server/index.ts');
  assert.match(index, /manager\.engineUsage = new EngineUsageBoard\(\{[\s\S]*?read: engine => usage\.usage\(engine\),\n  cached: engine => usage\.cached\(engine\),\n  paired: \(\) => machines\.usageMachines\(\),\n  readPaired: \(machineId, engine\) => machines\.usage\(machineId, engine\),\n\}\);/);
});

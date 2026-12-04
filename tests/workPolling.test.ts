import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { mock } from 'node:test';
import type { Agent } from '../shared/types.ts';
import type { WorkProject } from '../shared/work.ts';

// ACH-81: Work's data (GET /api/work) is polled only while a Work view or the right panel's Changes tab
// is mounted. The panel itself, mounted on every tab, loads it once for the Changes dot and never polls.

let calls = 0;
const visibilityListeners = new Set<() => void>();
const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(r => setImmediate(r)); };
Object.defineProperty(globalThis, 'document', { configurable: true, value: { visibilityState: 'visible', addEventListener(type: string, fn: () => void) { if (type === 'visibilitychange') visibilityListeners.add(fn); }, removeEventListener(type: string, fn: () => void) { visibilityListeners.delete(fn); } } });
Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {}, removeEventListener() {} } });
Object.defineProperty(globalThis, 'fetch', { configurable: true, writable: true, value: async () => { calls++; return new Response(JSON.stringify({ projects: [], at: 0 }), { status: 200, headers: { 'content-type': 'application/json' } }); } });
mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
// A browser module (it uses document): loaded by a path the server typecheck (no DOM lib) does not follow.
const workData = '../web/work/workData.ts';
const W = await import(workData) as { WORK_POLL_MS: number; loadWorkOnce(): void; watchWork(): () => void };

test('the panel on any other tab: one load for the Changes dot, then no polling at all', async () => {
  W.loadWorkOnce();
  await flush();
  assert.equal(calls, 1);
  mock.timers.tick(W.WORK_POLL_MS * 5);
  await flush();
  W.loadWorkOnce();
  await flush();
  assert.equal(calls, 1, 'no timer, and no second load once data is there');
});

test('the Changes tab or a Work view open: a load now and one every poll period (a minute, ACH-238), and none after it closes', async () => {
  calls = 0;
  const stop = W.watchWork();
  await flush();
  assert.equal(calls, 1);
  mock.timers.tick(W.WORK_POLL_MS);
  await flush();
  assert.equal(calls, 2);
  mock.timers.tick(W.WORK_POLL_MS * 2);
  await flush();
  assert.equal(calls, 3, 'unchanged data backs off to twice the base');
  // Two views at once share one timer.
  const second = W.watchWork();
  await flush();
  assert.equal(calls, 3, 'a second mounted view reuses the poller already in its backoff window');
  mock.timers.tick(W.WORK_POLL_MS);
  await flush();
  assert.equal(calls, 3, 'unchanged data keeps the shared backoff deadline');
  mock.timers.tick(W.WORK_POLL_MS * 3);
  await flush();
  assert.equal(calls, 4, 'one timer is shared by both views');
  second();
  stop();
  mock.timers.tick(W.WORK_POLL_MS * 3);
  await flush();
  assert.equal(calls, 4, 'closed: polling stops');
});

test('work polling pauses while hidden and performs one refresh on return', async () => {
  calls = 0;
  const stop = W.watchWork();
  await flush();
  assert.equal(calls, 1);
  const doc = (globalThis as unknown as { document: unknown }).document as unknown as { visibilityState: string };
  doc.visibilityState = 'hidden';
  for (const fn of visibilityListeners) fn();
  mock.timers.tick(W.WORK_POLL_MS * 10);
  await flush();
  assert.equal(calls, 1, 'hidden window makes no requests');
  doc.visibilityState = 'visible';
  for (const fn of visibilityListeners) fn();
  await flush();
  assert.equal(calls, 2, 'return refreshes immediately once');
  stop();
});

test('the right panel asks for one load only; the Changes tab and Work polls', () => {
  const panel = fs.readFileSync(new URL('../web/right/RightPanel.tsx', import.meta.url), 'utf8');
  const changes = fs.readFileSync(new URL('../web/right/ChangesView.tsx', import.meta.url), 'utf8');
  assert.match(panel, /useChangesAgent\('once'\)/);
  assert.match(changes, /useWorkData\(mode\)/);
  assert.match(changes.slice(changes.indexOf('export function PanelChanges')), /useChangesAgent\(\)/, 'the Changes tab polls (the default)');
});

test('the Changes picker never lists the SuperAgent, on the all-projects path either', async () => {
  const { changesChoices } = await import('../web/right/changesModel.ts');
  const lead = { id: 'lead', name: 'SuperAgent', role: 'super', projectIds: null } as unknown as Agent;
  const fen = { id: 'fen', name: 'Fen', role: 'dev', projectIds: null } as unknown as Agent;
  const work = [{ projectId: 'p1', inProgress: [
    { branch: 'feat/x', folder: '/w/lead', inPlace: false, agentId: 'lead', state: 'working', ahead: 0, behind: 0 },
    { branch: 'feat/y', folder: '/w/fen', inPlace: false, agentId: 'fen', state: 'working', ahead: 0, behind: 0 },
  ] }] as unknown as WorkProject[];
  assert.deepEqual(changesChoices([lead, fen], [{ id: 'p1' }], work).map(c => c.key), ['f:/w/fen']);
});

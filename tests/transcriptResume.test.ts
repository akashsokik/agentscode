import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { MergeRecords, WorkService } from '../server/work.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';
import type { Agent, Entry, Project } from '../shared/types.ts';
import type { WorkProject } from '../shared/work.ts';
import { mergeResumed, reconnectPlan, RESUME_OVERLAP, resumeAnchor, ShownTranscripts } from '../web/transcriptResume.ts';
import { tempDir } from './helpers.ts';

// ACH-238: a reconnecting window resumes the transcripts on screen from an entry it has and forgets
// the rest, instead of reloading every transcript it ever opened; Work builds one at a time.

const entry = (id: string, text = id): Entry => ({ id, agentId: 'a1', kind: 'agent', text, ts: 1 } as Entry);
const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('a reconnect resumes the transcripts on screen and forgets the others; removed agents are left alone', () => {
  const shown = new ShownTranscripts();
  const hidePane = shown.show('a1');
  const hideReply = shown.show('a2');
  shown.show('a2'); // a second view of the same transcript
  hideReply();
  hideReply(); // releasing twice counts once
  const plan = reconnectPlan(['a1', 'a2', 'a3', 'gone'], [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }], id => shown.has(id));
  assert.deepEqual(plan, { resume: ['a1', 'a2'], drop: ['a3'] });
  hidePane();
  assert.equal(shown.has('a1'), false);
  assert.equal(shown.has('a2'), true, 'still in its other view');
});

test('a resume asks from RESUME_OVERLAP entries back and keeps what came before; a gone anchor or a plain list is a full load', () => {
  const have = Array.from({ length: 250 }, (_, i) => entry(`e${i}`));
  const anchor = resumeAnchor(have)!;
  assert.equal(anchor, `e${250 - RESUME_OVERLAP}`);
  assert.equal(resumeAnchor([entry('only')]), 'only');
  assert.equal(resumeAnchor([]), null);
  // The server's answer: the anchor and all after it as they are now (one updated, two new).
  const fresh = [...have.slice(250 - RESUME_OVERLAP).map(e => (e.id === 'e240' ? entry('e240', 'its result') : e)), entry('e250'), entry('e251')];
  const merged = mergeResumed(have, anchor, { entries: fresh, complete: true });
  assert.equal(merged.length, 252);
  assert.deepEqual(merged.slice(0, 150), have.slice(0, 150), 'what came before the anchor stays');
  assert.equal(merged[240].text, 'its result', 'an update made while away arrives');
  assert.deepEqual(merged.slice(-2).map(e => e.id), ['e250', 'e251']);
  // The anchor fell out of the server's window: everything it sent replaces the list.
  assert.deepEqual(mergeResumed(have, anchor, { entries: [entry('x')], complete: false }), [entry('x')]);
  // An older server (or a paired Mac's) ignores ?from and sends the whole list.
  assert.deepEqual(mergeResumed(have, anchor, [entry('y')]), [entry('y')]);
});

test('GET /api/agents/:id/entries?from= sends the anchor and all after it, or everything when the anchor is gone', async () => {
  const dir = tempDir('entries-from');
  const store = new Store(path.join(dir, 'data'));
  store.load();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, new Hub(), { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  store.agents.set('a1', { id: 'a1', name: 'Lux' } as Agent);
  for (let i = 0; i < 30; i++) store.appendEntry(entry(`e${i}`));
  store.appendEntry({ id: 'e5', agentId: 'a1', text: 'updated' } as Entry);
  const key = new UserKey();
  const server = createApp(manager, undefined, undefined, key).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const get = async (q: string) => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/agents/a1/entries${q}`, { headers: { [USER_HEADER]: key.token } })).json();
  try {
    const all = await get('') as Entry[];
    assert.equal(all.length, 30, 'without ?from, the list as before');
    const from = await get('?from=e3') as { entries: Entry[]; complete: boolean };
    assert.equal(from.complete, true);
    assert.deepEqual(from.entries.map(e => e.id), all.slice(3).map(e => e.id));
    assert.equal(from.entries[2].text, 'updated');
    assert.deepEqual(await get('?from=nope'), { entries: all, complete: false });
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.agents.delete('a1');
    await manager.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the window resumes on reconnect and the views that show a transcript say so', () => {
  const store = read('web/store.ts');
  assert.match(store, /const plan = reconnectPlan\(known, event\.data\.agents, id => shown\.has\(id\)\);/);
  assert.match(store, /for \(const id of plan\.resume\) void resumeEntries\(id\);/);
  assert.doesNotMatch(store, /for \(const id of known\) \{\s*if \(event\.data\.agents\.some\(a => a\.id === id\)\) void loadEntries\(id, true\);/, 'no reload of every transcript ever opened');
  assert.match(read('web/panes/AgentPane.tsx'), /const hide = showTranscript\(agentId\);\s*void loadEntries\(agentId\);\s*return hide;/);
  assert.match(read('web/quick/QuickComposer.tsx'), /const hide = showTranscript\(replyId\);\s*void loadEntries\(replyId\);\s*return hide;/);
});

test('Work builds one at a time per project: fresh reads during a build wait for it and share one more', async () => {
  const dir = tempDir('work-single-flight');
  const work = new WorkService(new MergeRecords(path.join(dir, 'work')), { agents: () => [], messages: () => [], agentsDir: path.join(dir, 'agents'), dataDir: dir, knownRef: () => true });
  const project = { id: 'p1', name: 'p', path: dir } as Project;
  let active = 0, most = 0, builds = 0;
  const release: (() => void)[] = [];
  (work as unknown as { build: (p: Project) => Promise<WorkProject> }).build = async () => {
    active++; most = Math.max(most, active); const n = ++builds;
    await new Promise<void>(resolve => release.push(resolve));
    active--;
    return { projectId: 'p1', name: `build ${n}` } as WorkProject;
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  try {
    const first = work.project(project);
    await settle();
    const fresh = [work.project(project, true), work.project(project, true), work.project(project, true)];
    const poll = work.project(project);
    await settle();
    assert.equal(builds, 1, 'no second build while one runs');
    release.shift()!();
    assert.equal((await first).name, 'build 1');
    assert.equal((await poll).name, 'build 1', 'a poll shares the build under way');
    await settle();
    assert.equal(builds, 2, 'one more build for the fresh reads');
    release.shift()!();
    assert.deepEqual((await Promise.all(fresh)).map(v => v.name), ['build 2', 'build 2', 'build 2']);
    assert.equal(most, 1, 'never two at once');
    // Nothing running: a fresh read builds at once.
    const later = work.project(project, true);
    await settle();
    release.shift()!();
    assert.equal((await later).name, 'build 3');
  } finally {
    for (const r of release) r();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the Work view polls at most once a minute (a build is dozens of git calls)', async () => {
  // A browser module: loaded by a path the server typecheck does not follow.
  assert.match(read('web/work/workData.ts'), /export const WORK_POLL_MS = 60_000;/);
});

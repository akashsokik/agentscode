import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Entry } from '../shared/types.ts';
import { mergeResumed, reconnectPlan, RESUME_OVERLAP, resumeAnchor, ShownTranscripts } from '../web/transcriptResume.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-238: a reconnecting window resumes the transcripts on screen from an entry it has and forgets
// the rest, instead of reloading every transcript it ever opened. The single-build
// WorkService scenario runs step for step in work_view_tests.rs (ACH-539).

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
  const target = await startRust();
  try {
    const agent = await target.api.createAgent({ name: 'Lux', engine: 'claude', projectId: null });
    await target.idle();
    const file = path.join(target.home, 'transcripts', `${agent.id}.jsonl`);
    const history = Array.from({ length: 30 }, (_, i) => ({ ...entry(`e${i}`), agentId: agent.id }));
    fs.writeFileSync(file, [...history, { id: 'e5', agentId: agent.id, text: 'updated' }].map(e => JSON.stringify(e) + '\n').join(''));
    const get = async (q: string) => target.api.call('GET', `/api/agents/${agent.id}/entries${q}`);
    const all = await get('') as Entry[];
    assert.equal(all.length, 30, 'without ?from, the list as before');
    const from = await get('?from=e3') as { entries: Entry[]; complete: boolean };
    assert.equal(from.complete, true);
    assert.deepEqual(from.entries.map(e => e.id), all.slice(3).map(e => e.id));
    assert.equal(from.entries[2].text, 'updated');
    assert.deepEqual(await get('?from=nope'), { entries: all, complete: false });
  } finally { await target.stop(); }
});

test('the window resumes on reconnect and the views that show a transcript say so', () => {
  const store = read('web/store.ts');
  assert.match(store, /const plan = reconnectPlan\(known, event\.data\.agents, id => shown\.has\(id\)\);/);
  assert.match(store, /for \(const id of plan\.resume\) void resumeEntries\(id\);/);
  assert.doesNotMatch(store, /for \(const id of known\) \{\s*if \(event\.data\.agents\.some\(a => a\.id === id\)\) void loadEntries\(id, true\);/, 'no reload of every transcript ever opened');
  assert.match(read('web/panes/AgentPane.tsx'), /const hide = showTranscript\(agentId\);\s*void loadEntries\(agentId\);\s*return hide;/);
  assert.match(read('web/quick/QuickComposer.tsx'), /const hide = showTranscript\(replyId\);\s*void loadEntries\(replyId\);\s*return hide;/);
});

test('the Work view polls at most once a minute (a build is dozens of git calls)', async () => {
  // A browser module: loaded by a path the server typecheck does not follow.
  assert.match(read('web/work/workData.ts'), /export const WORK_POLL_MS = 60_000;/);
});

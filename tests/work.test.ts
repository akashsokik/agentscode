import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { mentionsBranch, namesInMergeSubject, parseDecorations, codePointCompare } from '../shared/work.ts';
import { edgePath, layoutGraph } from '../shared/graph.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

// A fresh merge worktree has no built core yet (ACH-518): build it before the first startRust.
before(async () => { await ensureRustTestBinaries(); });

// The Work view's service cases (git reads, merges, cleanup, inspection) run against the Rust core in
// rust/podcode-core/src/core/work_ts_tests.rs (R14 final, ACH-561); tests/fixtures/r14-reference/ach561-ledger.json
// maps every assertion that was here. What stays is shared/ code and the HTTP route, against the Rust core.

test('branch names and merge messages parse safely', () => {
  assert.ok(mentionsBranch('Merge your feat/notes-tab (fefb31f) into main', 'feat/notes-tab'));
  assert.ok(!mentionsBranch('feat/notes-tab-2 is new', 'feat/notes-tab'));
  assert.ok(!mentionsBranch('see x/feat/notes-tab', 'feat/notes-tab'));
  assert.ok(mentionsBranch('branch feat/notes-tab.', 'feat/notes-tab'));
  assert.deepEqual(namesInMergeSubject('Merge fix/notarize-poll-2 (Fen, Ada): submit'), ['Fen', 'Ada']);
  assert.deepEqual(namesInMergeSubject('Merge pull request #86 from x/y'), []);
});

// ---- the graph's lanes (shared/graph.ts) ------------------------------------------------------------

const c = (hash: string, parents: string[], key?: string, mergeKey?: string) => ({ hash, parents, ...(key ? { key } : {}), ...(mergeKey ? { mergeKey } : {}) });

test('lanes: a straight line stays in lane 0, an open branch forks off and joins with a rounded turn', () => {
  // f2 -> f1 -> m2 (main) -> m1
  const layout = layoutGraph([c('f2', ['f1'], 'Fen'), c('f1', ['m2']), c('m2', ['m1'], 'main'), c('m1', [], 'main')]);
  assert.deepEqual(layout.rows.map(r => [r.hash, r.lane, r.key]), [['f2', 0, 'Fen'], ['f1', 0, 'Fen'], ['m2', 0, 'main'], ['m1', 0, 'main']]);
  assert.equal(layout.lanes, 1);
  // A branch tip with main's tip still above it in another lane: main keeps lane 0, the branch gets lane 1.
  const two = layoutGraph([c('m3', ['m2'], 'main'), c('f1', ['m2'], 'Ada'), c('m2', ['m1'], 'main'), c('m1', [], 'main')]);
  assert.deepEqual(two.rows.map(r => r.lane), [0, 1, 0, 0]);
  const join = two.edges.find(e => e.from === 1)!;
  assert.deepEqual([join.fromLane, join.lane, join.to, join.toLane, join.key], [1, 1, 2, 0, 'Ada'], 'Ada\'s line runs in lane 1 and turns into main at m2');
});

test('lanes: a merge sends its other parent to a free lane in the merged branch\'s owner\'s colour', () => {
  // M merges b1 (Fable's) into main; b1 forked from m1.
  const layout = layoutGraph([c('M', ['m1', 'b1'], 'main', 'Fable'), c('b1', ['m1']), c('m1', [], 'main')]);
  assert.deepEqual(layout.rows.map(r => [r.hash, r.lane, r.key]), [['M', 0, 'main'], ['b1', 1, 'Fable'], ['m1', 0, 'main']]);
  const toBranch = layout.edges.find(e => e.from === 0 && e.to === 1)!;
  assert.deepEqual([toBranch.fromLane, toBranch.lane, toBranch.toLane, toBranch.key], [0, 1, 1, 'Fable']);
  const back = layout.edges.find(e => e.from === 1)!;
  assert.deepEqual([back.lane, back.to, back.toLane], [1, 2, 0], 'and joins main again where it forked');
});

test('lanes: with main reserved, main stays in lane 0 and a newer branch tip opens to its right', () => {
  const layout = layoutGraph([c('f2', ['f1'], 'Fen'), c('f1', ['m2']), c('m2', ['m1'], 'main'), c('m1', [], 'main')], { mainKey: 'main' });
  assert.deepEqual(layout.rows.map(r => [r.hash, r.lane]), [['f2', 1], ['f1', 1], ['m2', 0], ['m1', 0]]);
  const join = layout.edges.find(e => e.from === 1)!;
  assert.deepEqual([join.lane, join.toLane, join.key], [1, 0, 'Fen'], 'Fen\'s line turns into main where it forked');
});

test('lanes: a freed lane is reused, so lanes stay few; a line crosses rows in its own lane', () => {
  // Two merges one after another: both branches use lane 1, one after the other.
  const reuse = layoutGraph([
    c('M2', ['M1', 'b2'], 'main', 'Fen'), c('b2', ['M1']),
    c('M1', ['m0', 'b1'], 'main', 'Cy'), c('b1', ['m0']),
    c('m0', [], 'main'),
  ]);
  assert.deepEqual(reuse.rows.map(r => r.lane), [0, 1, 0, 1, 0]);
  assert.equal(reuse.lanes, 2);
  // A branch that forked before a main commit runs past it in lane 1 (as feat/no-shadows past v0.2.4).
  const cross = layoutGraph([c('M', ['r', 'b'], 'main', 'Fen'), c('b', ['p']), c('r', ['p'], 'main'), c('p', [], 'main')]);
  assert.deepEqual(cross.rows.map(r => r.lane), [0, 1, 0, 0]);
  const long = cross.edges.find(e => e.from === 1)!;
  assert.deepEqual([long.lane, long.to, long.toLane], [1, 3, 0], 'down lane 1 past r, then into p');
  // Two branches open at once take lanes 1 and 2, and a parent below the window runs off the bottom.
  const wide = layoutGraph([c('M', ['m', 'x'], 'main', 'Fen'), c('x', ['y']), c('y', ['q'], 'Ada'), c('m', ['q'], 'main')]);
  assert.ok(wide.edges.some(e => e.to === 4), 'q is below the window');
});

test('lane paths are straight with rounded turns', () => {
  const straight = edgePath({ from: 0, fromLane: 0, lane: 0, to: 3, toLane: 0, key: null }, 4, 13, 24, 8);
  assert.equal(straight, 'M8 12V84');
  const merge = edgePath({ from: 0, fromLane: 0, lane: 1, to: 1, toLane: 1, key: null }, 4, 13, 24, 8);
  assert.match(merge, /^M8 12C8 24 21 24 21 36$/);
  const join = edgePath({ from: 1, fromLane: 1, lane: 1, to: 3, toLane: 0, key: null }, 4, 13, 24, 8);
  assert.match(join, /^M21 36V60C21 72 8 72 8 84$/);
  const off = edgePath({ from: 2, fromLane: 1, lane: 1, to: 4, toLane: 1, key: null }, 4, 13, 24, 8);
  assert.equal(off, 'M21 60V98');
});

test('decorations become pills: local, GitHub combined with its local, remote alone, tags; HEAD noted', () => {
  assert.deepEqual(parseDecorations('HEAD -> refs/heads/main, tag: refs/tags/v0.2.6, refs/remotes/origin/main, refs/remotes/origin/HEAD'), {
    head: true, refs: [{ kind: 'local', name: 'main', remote: 'origin/main' }, { kind: 'tag', name: 'v0.2.6' }],
  });
  assert.deepEqual(parseDecorations('refs/remotes/origin/main'), { head: false, refs: [{ kind: 'remote', name: 'origin/main' }] });
  assert.deepEqual(parseDecorations('refs/heads/feat/work-view'), { head: false, refs: [{ kind: 'local', name: 'feat/work-view' }] });
  assert.deepEqual(parseDecorations(''), { head: false, refs: [] });
});

test('the cleanup route refuses a cross-origin write', async () => {
  const t = await startRust();
  try {
    const res = await t.http('POST', '/api/work/cleanup', { projectId: 'x', folders: [], branches: ['main'] }, { Origin: 'https://evil.example' });
    assert.equal(res.status, 403);
    const view = (await t.http('GET', '/api/work')).json as { projects: unknown[] };
    assert.deepEqual(view.projects, []);
  } finally {
    await t.stop();
  }
});

test('codePointCompare orders by code point: case, punctuation and characters past U+FFFF as Rust does', () => {
  const names = ['z', 'feat/a_x', 'é', '￿', '😀', 'feat/B', 'feat/a-x', 'feat/a', 'feat/a'];
  assert.deepEqual([...names].sort(codePointCompare), ['feat/B', 'feat/a', 'feat/a', 'feat/a-x', 'feat/a_x', 'z', 'é', '￿', '😀']);
  assert.equal(codePointCompare('a', 'ab'), -1);
  assert.equal(codePointCompare('ab', 'a'), 1);
  assert.equal(codePointCompare('', ''), 0);
  // Plain sort() compares UTF-16 units: it puts the emoji (D83D DE00) before U+FFFF; Rust does not.
  assert.deepEqual(['￿', '😀'].sort(), ['😀', '￿']);
});

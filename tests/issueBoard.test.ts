import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { SuperIssue } from '../shared/types.ts';
import { boardColumns, boardDrop, boardKeyMove, DEFAULT_DISPLAY, displayFrom, readDisplay, saveDisplay, type IssuesDisplay } from '../web/issues/issuesView.ts';

// ACH-207 (ACH-D186, look ACH-D187): the Issues page's board view. Its columns by status, what a drop
// changes, moving a card from the keyboard, and the List / Board choice that lasts across restarts.

const TODAY = '2026-12-04';
const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

function issue(id: string, over: Partial<SuperIssue> = {}): SuperIssue {
  const n = Number(id.replace(/\D/g, '')) || 1;
  return { id, key: `ACH-${n}`, title: `Issue ${id}`, text: `Issue ${id}`, projectId: null, status: 'todo', priority: 'none', labels: [], relations: [], activity: [], order: n, createdAt: n, updatedAt: n, by: 'user', ...over };
}
const display = (over: Partial<IssuesDisplay> = {}): IssuesDisplay => ({ ...DEFAULT_DISPLAY, layout: 'board', ...over });
const ids = (items: readonly SuperIssue[]) => items.map(g => g.id);

test('the List / Board choice is kept with the Display options and read back after a restart', () => {
  assert.equal(DEFAULT_DISPLAY.layout, 'list', 'the list until the user picks the board');
  assert.equal(displayFrom({ layout: 'board' }).layout, 'board');
  assert.equal(displayFrom({ layout: 'kanban' }).layout, 'list', 'anything unknown is the list');
  assert.equal(displayFrom({ groupBy: 'project' }).layout, 'list', 'options saved before the board have no layout');
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  saveDisplay({ ...DEFAULT_DISPLAY, layout: 'board', orderBy: 'priority' }, storage);
  // A new page (a restart) reads the same store.
  const back = readDisplay(storage);
  assert.equal(back.layout, 'board');
  assert.equal(back.orderBy, 'priority', 'the other options stay as they were');
});

test('the board has a column per status in the backlog order, open ones even when empty, Done and Canceled folded at the end', () => {
  const list = [
    issue('i1', { status: 'in_progress' }), issue('i2', { status: 'needs_you' }), issue('i3', { status: 'backlog' }),
    issue('i4', { status: 'done', doneAt: 5 }), issue('i5', { status: 'in_progress', order: 0 }), issue('i6', { status: 'canceled' }),
  ];
  const columns = boardColumns(list, { filters: {}, display: display() }, TODAY);
  assert.deepEqual(columns.map(c => c.status), ['needs_you', 'in_review', 'in_progress', 'waiting', 'todo', 'backlog', 'done', 'canceled']);
  assert.deepEqual(columns.map(c => c.closed), [false, false, false, false, false, false, true, true]);
  const by = Object.fromEntries(columns.map(c => [c.status, ids(c.items)]));
  assert.deepEqual(by.in_progress, ['i5', 'i1'], 'in the backlog order');
  assert.deepEqual(by.in_review, [], 'an open status shows even when empty');
  assert.deepEqual(by.backlog, ['i3'], 'every status: the list\'s view tabs do not narrow the board');
  assert.deepEqual(by.done, ['i4']);
  // Display: without Done and Canceled, their columns go; the order and sub-issue options apply.
  assert.deepEqual(boardColumns(list, { filters: {}, display: display({ showClosed: false }) }, TODAY).map(c => c.status), ['needs_you', 'in_review', 'in_progress', 'waiting', 'todo', 'backlog']);
  const ranked = [issue('i1', { status: 'todo', priority: 'low' }), issue('i2', { status: 'todo', priority: 'urgent' })];
  assert.deepEqual(ids(boardColumns(ranked, { filters: {}, display: display({ orderBy: 'priority' }) }, TODAY).find(c => c.status === 'todo')!.items), ['i2', 'i1']);
  const family = [issue('i1'), issue('i2', { parentId: 'i1' })];
  assert.deepEqual(ids(boardColumns(family, { filters: {}, display: display({ showSubIssues: false }) }, TODAY).find(c => c.status === 'todo')!.items), ['i1']);
  // Filters apply as in the list.
  const filtered = boardColumns([issue('i1', { priority: 'high' }), issue('i2', { priority: 'low' })], { filters: { priority: ['high'] }, display: display() }, TODAY);
  assert.deepEqual(ids(filtered.find(c => c.status === 'todo')!.items), ['i1']);
});

test('a drop changes the status, and in the backlog order the place: before the card it lands above, or after the last', () => {
  const all = [
    issue('i1', { status: 'in_progress', order: 0 }), issue('i2', { status: 'todo', order: 1 }),
    issue('i3', { status: 'in_progress', order: 2 }), issue('i4', { status: 'todo', order: 3 }),
    issue('i5', { status: 'done', order: 9, doneAt: 1 }),
  ];
  const col = (status: SuperIssue['status']) => all.filter(g => g.status === status).sort((a, b) => a.order - b.order);
  // i4 from Todo into In progress, between i1 and i3: open backlog without i4 is i1, i2, i3; before i3 is place 2.
  assert.deepEqual(boardDrop(all, 'i4', 'in_progress', col('in_progress'), 1, 'manual'), { status: 'in_progress', move: 2 });
  // At the end of In progress: after i3, where i4 already is in the backlog, so the status alone.
  assert.deepEqual(boardDrop(all, 'i4', 'in_progress', col('in_progress'), 2, 'manual'), { status: 'in_progress' });
  // i2 at the end of In progress: after i3; without i2 the backlog is i1, i3, i4, so place 2.
  assert.deepEqual(boardDrop(all, 'i2', 'in_progress', col('in_progress'), 2, 'manual'), { status: 'in_progress', move: 2 });
  // At the top: before i1, place 0.
  assert.deepEqual(boardDrop(all, 'i4', 'in_progress', col('in_progress'), 0, 'manual'), { status: 'in_progress', move: 0 });
  // An empty column: the status alone.
  assert.deepEqual(boardDrop(all, 'i4', 'waiting', [], 0, 'manual'), { status: 'waiting' });
  // Another order than the backlog's: the status alone, the place is the order's.
  assert.deepEqual(boardDrop(all, 'i4', 'in_progress', col('in_progress'), 1, 'priority'), { status: 'in_progress' });
  // Into Done: the status alone (closed issues are out of the open backlog).
  assert.deepEqual(boardDrop(all, 'i2', 'done', col('done'), 0, 'manual'), { status: 'done' });
  // Within its column: the place alone. i3 above i1 in In progress.
  assert.deepEqual(boardDrop(all, 'i3', 'in_progress', col('in_progress'), 0, 'manual'), { move: 0 });
  // Where it already is, or an issue that is gone: nothing.
  assert.equal(boardDrop(all, 'i3', 'in_progress', col('in_progress'), 1, 'manual'), null);
  assert.equal(boardDrop(all, 'gone', 'todo', col('todo'), 0, 'manual'), null);
});

test('from the keyboard, Alt with the arrows moves a card: up and down in its column, left and right to the next column', () => {
  const columns = [
    { status: 'in_progress' as const, items: [issue('i1'), issue('i2')] },
    { status: 'waiting' as const, items: [issue('i3')] },
    { status: 'todo' as const, items: [] },
  ];
  assert.deepEqual(boardKeyMove(columns, 'i2', 'ArrowUp'), { to: 'in_progress', at: 0 });
  assert.equal(boardKeyMove(columns, 'i1', 'ArrowUp'), null, 'already at the top');
  assert.deepEqual(boardKeyMove(columns, 'i1', 'ArrowDown'), { to: 'in_progress', at: 1 });
  assert.equal(boardKeyMove(columns, 'i2', 'ArrowDown'), null, 'already at the bottom');
  assert.deepEqual(boardKeyMove(columns, 'i2', 'ArrowRight'), { to: 'waiting', at: 1 }, 'the same height, or the end');
  assert.deepEqual(boardKeyMove(columns, 'i3', 'ArrowRight'), { to: 'todo', at: 0 }, 'an empty column');
  assert.equal(boardKeyMove(columns, 'i1', 'ArrowLeft'), null, 'no column before the first');
  assert.equal(boardKeyMove(columns, 'gone', 'ArrowLeft'), null);
});

test('the page: the List / Board toggle is the app\'s Segmented in the header, and a drop goes through the status picker\'s update', () => {
  const page = read('web/issues/IssuesPage.tsx');
  assert.match(page, /<Segmented<IssuesLayout> label="Issues view" value=\{display\.layout\} onChange=\{setLayout\} options=\{\[\{ value: 'list', label: 'List' \}, \{ value: 'board', label: 'Board' \}\]\} \/>/);
  assert.match(page, /const setLayout = \(layout: IssuesLayout\) => \{[^}]*setDisplay\(\{ \.\.\.display, layout \}\); \};/, 'kept with the Display options (saveDisplay)');
  assert.match(page, /<IssueBoard columns=\{columns\}/);
  assert.match(page, /<BoardOverview issues=\{issues\}[^\n]*\n\s*<FilterChips/, 'the overview line and the filter chips stay above the columns');
  const board = read('web/issues/IssueBoard.tsx');
  // The status picker's own update (issueParts.tsx StatusPriorityRows): api.updateIssue with the new status.
  assert.match(read('web/issues/issueParts.tsx'), /void attempt\(\(\) => api\.updateIssue\(issue\.id, patch\)\)/);
  assert.match(board, /await attempt\(\(\) => api\.updateIssue\(id, \{ status: patch\.status \}\)\)/);
  assert.match(board, /api\.moveIssue\(id, patch\.move!\)/);
  // Its pieces: the key chip, avatars, the marks and the priority mark; one export, the board.
  assert.match(board, /<IssueKeyChip issueKey=\{issue\.key\} \/>/);
  assert.match(board, /<PriorityMark priority=\{issue\.priority\} \/>/);
  assert.match(board, /data-mark="blocked"/);
  assert.match(board, /data-mark="claim"/);
  assert.deepEqual([...board.matchAll(/^export (?:function|const) (\w+)/gm)].map(m => m[1]), ['IssueBoard']);
  // Taste (user.md): no shadows and no side stripes; contrast from surface shades.
  const code = board.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /\bshadow|\bborder-[lr]-|\bring-\d/);
  assert.match(board, /bg-content\/\[0\.03\]/);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { SuperIssue } from '../shared/types.ts';
import { boardKeyMove } from '../web/issues/issuesView.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-219, Rhea's notes on the ACH-207 board. N2: a column's add button makes the issue in that column's
// status in the one add call, so an issue another hand adds at the same moment is never the one changed.
// N1: Alt with an arrow never moves a card into a folded column, where it would vanish and lose focus.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const issue = (id: string): SuperIssue => ({ id, key: `ACH-${id}`, title: id, text: id, projectId: null, status: 'todo', priority: 'none', labels: [], relations: [], activity: [], order: 0, createdAt: 0, updatedAt: 0, by: 'user' });

test('the user\'s add takes a status: the issue is made in it, Todo without one, and a wrong one is refused', async () => {
  const t = await startRust();
  try {
    const web = await t.api.addProject({ path: t.dir('web') });
    const find = async (text: string): Promise<SuperIssue | undefined> => (await t.api.superView()).issues.find((g: SuperIssue) => g.text === text);
    await t.api.addIssue({ text: 'From the In progress column', projectId: web.id, status: 'in_progress' });
    assert.equal((await find('From the In progress column'))?.status, 'in_progress');
    await t.api.addIssue({ text: 'From the header', projectId: web.id });
    assert.equal((await find('From the header'))?.status, 'todo', 'without a status, Todo as before');
    // An issue another hand adds at the same moment keeps its own status.
    await t.api.addIssue({ text: 'An agent\'s issue', projectId: web.id });
    await t.api.addIssue({ text: 'From the Waiting column', projectId: web.id, status: 'waiting' });
    assert.equal((await find('An agent\'s issue'))?.status, 'todo');
    assert.equal((await find('From the Waiting column'))?.status, 'waiting');
    assert.equal((await t.http('POST', '/api/super/issues', { text: 'Bad', projectId: web.id, status: 'someday' })).status, 400);
    assert.equal(await find('Bad'), undefined);
  } finally { await t.stop(); }
});

test('the board adds in one call with the column\'s status, and changes no other issue afterwards', () => {
  const page = read('web/issues/IssuesPage.tsx');
  assert.match(page, /api\.addIssue\(\{ text, projectId: projectId \|\| null, \.\.\.\(addTo \? \{ status: addTo \} : \{\}\) \}\)/);
  const add = page.slice(page.indexOf('const addIssue = async'), page.indexOf('\n', page.indexOf('const addIssue = async')));
  assert.doesNotMatch(add, /updateIssue/, 'no second call that could pick the wrong issue');
  assert.match(read('web/api.ts'), /addIssue: \(body: \{ text: string; projectId: string \| null; status\?: IssueStatus \}\)/);
});

test('Alt with an arrow skips a folded column; an opened one takes the card', () => {
  const columns = [
    { status: 'backlog' as const, items: [issue('1'), issue('2')] },
    { status: 'done' as const, items: [issue('3')], folded: true },
    { status: 'canceled' as const, items: [], folded: true },
  ];
  assert.equal(boardKeyMove(columns, '2', 'ArrowRight'), null, 'Backlog is the last column that shows its cards');
  assert.deepEqual(boardKeyMove([columns[0], { ...columns[1], folded: false }, columns[2]], '2', 'ArrowRight'), { to: 'done', at: 1 }, 'Done opened');
  // From an opened column, a folded neighbour is skipped too, back to the open one before it.
  const openedDone = [columns[0], { ...columns[1], folded: false }, columns[2]];
  assert.equal(boardKeyMove(openedDone, '3', 'ArrowRight'), null);
  assert.deepEqual(boardKeyMove(openedDone, '3', 'ArrowLeft'), { to: 'backlog', at: 0 });
  // The board passes which closed columns are folded.
  assert.match(read('web/issues/IssueBoard.tsx'), /boardKeyMove\(shown\.map\(c => \(\{ \.\.\.c, folded: c\.closed && !opened\.includes\(c\.status\) \}\)\), card\.id, key\)/);
});

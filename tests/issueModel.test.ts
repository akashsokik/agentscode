import assert from 'node:assert/strict';
import test from 'node:test';
import { issueDescription, issueStatusFrom, issueTitle, legacyIssue, legacyIssueStatus, migrateIssue, reconcileIssues, type LegacyIssue } from '../shared/issues.ts';
import { findIssueKeys, firstIssueKey, issueBranchName, issueKeysIn, nextIssueKey } from '../shared/issueKeys.ts';

// Phase 1 of Linear-style issues (ACH-D41, ACH-D43): the model, keys and the migration of what
// super.json holds today, with nothing lost, and an older build still able to read and change it.

const legacy = (id: string, extra: Partial<LegacyIssue> = {}): LegacyIssue => ({
  id, text: `Issue ${id}. With more detail after the first sentence.`, projectId: 'p-ach', status: 'queued', order: 0, createdAt: 1000, updatedAt: 1000, by: 'super', ...extra,
});

test('issue keys: a project code and a number; decision and note ids are not keys', () => {
  assert.deepEqual(issueKeysIn('feat/ACH-25-linear-style-issues'), ['ACH-25']);
  assert.deepEqual(issueKeysIn('Fixes ACH-25 and OBX-3; see ACH-D41, ALL-N3 and ALL-D9. Again ACH-25.'), ['ACH-25', 'OBX-3']);
  assert.deepEqual(issueKeysIn('ACH-25x, xACH-25, ach-25, A-1, TOOLONG-1, ACH-007'), ['ACH-7']);
  assert.deepEqual(issueKeysIn(''), []);
  assert.equal(issueBranchName('ACH-25', 'Linear-style Issues: proposal and HTML demo!'), 'feat/ACH-25-linear-style-issues-proposal-and-html');
  assert.equal(issueBranchName('ACH-3', '  '), 'feat/ACH-3');
});

test('a key is never reused: past every number given and every key in use', () => {
  let counters: Record<string, number> = {};
  const one = nextIssueKey('ACH', counters); counters = one.counters;
  const two = nextIssueKey('ACH', counters); counters = two.counters;
  assert.deepEqual([one.key, two.key], ['ACH-1', 'ACH-2']);
  assert.equal(nextIssueKey('OBX', counters).key, 'OBX-1', 'each project counts on its own');
  assert.equal(nextIssueKey('ACH', counters, ['ACH-9', 'OBX-40']).key, 'ACH-10');
});

test('statuses: the old names map to the new ones and back; anything else is refused', () => {
  assert.deepEqual(['queued', 'in_progress', 'blocked', 'done'].map(issueStatusFrom), ['todo', 'in_progress', 'needs_you', 'done']);
  assert.deepEqual(['backlog', 'in_review', 'waiting', 'canceled'].map(issueStatusFrom), ['backlog', 'in_review', 'waiting', 'canceled']);
  assert.equal(issueStatusFrom('later'), null);
  assert.equal(issueStatusFrom('toString'), null, 'no prototype keys');
  assert.deepEqual(['needs_you', 'waiting', 'in_review', 'in_progress', 'todo', 'backlog', 'done', 'canceled'].map(s => legacyIssueStatus(s as never)), ['blocked', 'blocked', 'in_progress', 'in_progress', 'queued', 'queued', 'done', 'done']);
});

test('migrating an old record loses nothing: status by its new name, title, text, notes as a comment, agent, links, dates', () => {
  const old = legacy('a1', { status: 'blocked', agentId: 'ada', delegationId: 'm1', notes: 'Waiting for the API key', updatedAt: 2000, by: 'user' });
  const issue = migrateIssue(old, 'ACH-4', 5000);
  assert.equal(issue.key, 'ACH-4');
  assert.equal(issue.status, 'needs_you');
  assert.equal(issue.title, 'Issue a1.');
  assert.equal(issue.text, old.text, 'the whole text is kept as the description');
  assert.deepEqual([issue.priority, issue.labels, issue.relations], ['none', [], []]);
  assert.deepEqual([issue.agentId, issue.delegationId, issue.notes, issue.by, issue.order, issue.createdAt, issue.updatedAt], ['ada', 'm1', 'Waiting for the API key', 'user', 0, 1000, 2000]);
  assert.deepEqual(issue.activity.map(e => [e.kind, e.by.kind, e.text ?? '']), [['created', 'user', ''], ['comment', 'user', 'Waiting for the API key'], ['migrated', 'podcode', 'Status blocked became needs_you; key ACH-4.']]);
  // And back for an older build: the same old record, plus its key (kept so it is never reissued).
  assert.deepEqual(legacyIssue(issue), { ...old, key: 'ACH-4' });
  const done = migrateIssue(legacy('d1', { status: 'done', doneAt: 3000 }), 'ACH-5', 5000);
  assert.deepEqual([done.status, done.doneAt], ['done', 3000]);
  assert.equal(issueTitle('x'.repeat(200)).length, 118, '117 characters and an ellipsis');
  // ACH-351: a cut that would end inside an emoji backs off the whole emoji; no lone surrogate is kept.
  const emoji = issueTitle(`${'x'.repeat(116)}\u{1F600}${'y'.repeat(10)}`);
  assert.equal(emoji, `${'x'.repeat(116)}…`);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji), 'no lone high surrogate');
  assert.equal(issueTitle(`${'x'.repeat(115)}\u{1F600}${'y'.repeat(10)}`), `${'x'.repeat(115)}\u{1F600}…`, 'a whole emoji before the cut stays');
  assert.equal(issueTitle(`${'x'.repeat(110)}      ${'y'.repeat(20)}`), `${'x'.repeat(110)} ${'y'.repeat(6)}…`);
});

test('reconcile after a downgrade: what an older build changed wins, added ones migrate, removed ones stay removed', () => {
  const keyFor = (() => { let n = 10; return () => `ACH-${++n}`; })();
  const current = [migrateIssue(legacy('a'), 'ACH-1', 1), migrateIssue(legacy('b'), 'ACH-2', 1), migrateIssue(legacy('c'), 'ACH-3', 1)];
  current[0] = { ...current[0], status: 'in_review', priority: 'high', updatedAt: 1500 };
  current[1] = { ...current[1], status: 'backlog', updatedAt: 1500 };
  // The older build: a reworded (status still reads the same), b blocked, c removed, d added.
  const old = [
    { ...legacyIssue(current[0]), text: 'A reworded.', updatedAt: 2000 },
    { ...legacyIssue(current[1]), status: 'blocked' as const, updatedAt: 2000 },
    legacy('d', { createdAt: 1800, updatedAt: 1800 }),
  ];
  const result = reconcileIssues(current, old, keyFor, 3000);
  const byId = new Map(result.map(i => [i.id, i]));
  assert.deepEqual([byId.get('a')!.text, byId.get('a')!.title, byId.get('a')!.status, byId.get('a')!.priority, byId.get('a')!.key], ['A reworded.', 'Issue a.', 'in_review', 'high', 'ACH-1'], 'in_review still reads as in_progress, so it stays; new fields and the title are kept');
  assert.equal(byId.get('b')!.status, 'needs_you');
  assert.equal(byId.get('b')!.activity.at(-1)!.text, 'Changed by an older PodCode build.');
  assert.equal(byId.has('c'), false, 'removed by the older build');
  assert.equal(byId.get('d')!.key, 'ACH-11');
  // Unchanged copies change nothing; no old copy at all keeps the current list as it is.
  assert.deepEqual(reconcileIssues(current, current.map(legacyIssue), keyFor, 3000), current);
  assert.deepEqual(reconcileIssues(current, null, keyFor, 3000), current);
  assert.deepEqual(reconcileIssues(null, null, keyFor, 3000), []);
});

test('one key matcher: known codes only when given, the project-code grammar, leading zeros dropped', () => {
  assert.deepEqual(issueKeysIn('UTF-8, ISO-9001, SHA-256 and ACH-9', ['ACH', 'ALL']), ['ACH-9'], 'with codes, only known ones');
  assert.deepEqual(issueKeysIn('UTF-8 and ACH-9'), ['UTF-8', 'ACH-9'], 'without codes, any code (your own text only)');
  assert.deepEqual(issueKeysIn('feat/OBX2-3 and ABCDEF-4', ['OBX2', 'ABCDEF']), ['OBX2-3', 'ABCDEF-4'], 'codes like server/projectRefs.ts allows: [A-Z][A-Z0-9]{1,5}');
  assert.deepEqual(issueKeysIn('2AB-1, ABCDEFG-1'), [], 'a code starts with a letter and is at most 6 long');
  assert.deepEqual(issueKeysIn('ACH-012 and ACH-12, ACH-0, ACH-000'), ['ACH-12'], 'ACH-012 is ACH-12; keys start at 1, so ACH-0 is none');
  assert.deepEqual(findIssueKeys('see ALL-3', ['ACH', 'ALL']), [{ key: 'ALL-3', code: 'ALL', num: 3, index: 4 }]);
  assert.equal(firstIssueKey(['main', 'Title with OSI-2', 'Body with ACH-1'], ['ACH', 'OSI']), 'OSI-2', 'branch, then title, then body');
  assert.equal(firstIssueKey(['feat/ACH-25-x', 'OSI-2'], ['ACH', 'OSI']), 'ACH-25');
  assert.equal(firstIssueKey(['main', '', undefined, null]), null);
  assert.equal(nextIssueKey('OBX2', {}, ['OBX2-7']).key, 'OBX2-8', 'keys in use are read with the same grammar');
});

// ACH-536: on-disk SuperStore cases moved to native r14_e3c/issue_model.rs.
test('a blank shared issue description stays empty', () => {
  assert.equal(issueDescription('  \n  '), '');
});

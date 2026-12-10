#!/usr/bin/env node
// The TypeScript oracle for the Rust merge closes (ACH-386): server/issueLinks.ts's own localMerges and
// githubMerges run on server/superAgent.ts's own SuperStore in a scratch data dir. The issues are seeded
// through the store (added, given branches, closed, canceled and reopened), and those files are the
// start; then each step runs one call, and what it returned (how many issues it closed) and every file
// in the dir after it go to cases.json, for src/core/merge_closes_tests.rs to replay byte for byte.
//
// Both sides are deterministic the same way: randomUUID gives 00000001-0000-4000-8000-000000000001,
// then ...2, and so on; Date.now is the step's `now`.
//
//   node rust/podcode-core/testdata/merge-closes/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/merge-closes/oracle.mjs --check   fails if it is stale (npm test)
import crypto from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';

let counter = 0;
const fakeId = n => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
crypto.randomUUID = () => fakeId(++counter);
module.syncBuiltinESMExports();
let NOW = 0;
Date.now = () => NOW;

const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.join(here, 'cases.json');
const { SuperStore } = await import('../../../../server/superAgent.ts');
const { IssueLinks } = await import('../../../../server/issueLinks.ts');

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const S = 1000;
const projects = [{ id: 'p1', name: 'App', code: 'APP', path: '/x' }, { id: 'p2', name: 'Lib', code: 'LIB', path: '/y' }];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-closes-oracle-'));
// A project's code as the store keys new issues: p1 was OLD for one issue, before it was renamed.
let renamed = null;
const store = new SuperStore(dir, id => (id === 'p1' && renamed) || projects.find(p => p.id === id)?.code || null);
const links = new IssueLinks(store, () => NOW, () => {}, { projects: () => projects, work: {}, mentions: {}, refs: {} });
const files = () => Object.fromEntries(fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
const hex = n => n.toString(16).padStart(40, '0');
const USER = { kind: 'user' };

// ---- the seed ---------------------------------------------------------------------------------------
NOW = T0;
const add = (text, projectId) => store.addIssue({ text, projectId, by: 'user' }, NOW);
const a1 = add('Keyed branch closes it', 'p1');                 // APP-1
const a2 = add('Its own branch closes it', 'p1');               // APP-2
store.updateIssue(a2.id, { branch: 'work-two' }, NOW, USER);
const a3 = add('Already done', 'p1');                          // APP-3
store.updateIssue(a3.id, { status: 'done' }, NOW, USER);
const a4 = add('Canceled', 'p1');                              // APP-4
store.updateIssue(a4.id, { status: 'canceled', activityText: 'not needed' }, NOW, USER);
const a5 = add('Reopened', 'p1');                              // APP-5
NOW = T0 + 10 * S; store.updateIssue(a5.id, { status: 'done' }, NOW, USER);
NOW = T0 + 20 * S + 400; store.updateIssue(a5.id, { status: 'todo' }, NOW, USER);
NOW = T0 + 60 * S;
const a6 = add('Made after the merge', 'p1');                  // APP-6
NOW = T0;
const a7 = add('Reverts never act', 'p1');                      // APP-7
const a8 = add('Odd hashes never act', 'p1');                   // APP-8
const l1 = add('In the other project', 'p2');                   // LIB-1
const g9 = add('A PR branch closes it', 'p1');                  // APP-9
const g10 = add('Fixes in a title', 'p1');                      // APP-10
const g11 = add('Closes in a body', 'p1');                      // APP-11
const g12 = add('Resolved in a body', 'p1');                    // APP-12
const g13 = add('Named before the phrase', 'p1');               // APP-13
const g14 = add('FIXUP is not a phrase', 'p1');                 // APP-14
const g15 = add('A leading zero', 'p1');                        // APP-15
const g16 = add('After a long upper case', 'p2');               // LIB-2
const g17 = add('Several projects', 'p2');                      // LIB-3
const a16 = add('Two records out of order', 'p1');             // APP-16
const g18 = add('A key later than the phrase', 'p1');          // APP-17
const g19 = add('Another project than the PR', 'p2');          // LIB-4
renamed = 'OLD';
const old = add('Keyed before the rename', 'p1');              // OLD-1
renamed = null;
void [a1, a6, a7, a8, l1, g9, g10, g11, g12, g13, g14, g15, g16, g17, a16, g18, g19, old];
const start = files();
const ids = counter;

// ---- the steps --------------------------------------------------------------------------------------
const record = (n, branch, at, subject = `Merge branch '${branch}'`, extra = {}) => ({ hash: hex(n), branch, at, subject, tip: hex(n + 1000), parent: hex(n + 2000), ...extra });
const pr = (n, fields) => ({ repo: 'okik/app', number: n, projects: [{ id: 'p1' }], state: 'merged', branch: `feature-${n}`, title: `PR ${n}`, body: '', mergedAt: '2026-12-02T12:00:00Z', mergeCommit: hex(5000 + n), ...fields });
const steps = [
  { now: T0 + 100 * S, op: 'local', projectId: 'p1', records: [
    record(1, 'feat/APP-1-login', T0 + 30 * S),
    record(2, 'work-two', T0 + 31 * S),
    record(3, 'feat/APP-3-done', T0 + 32 * S),
    record(4, 'feat/APP-4-gone', T0 + 33 * S),
    // The reopen was at T0+20.4 s: a merge in that second never closes, one the next second does.
    record(5, 'feat/APP-5-again', T0 + 20 * S + 900),
    record(6, 'feat/APP-6-later', T0 + 40 * S),
    record(7, 'feat/APP-7-x', T0 + 34 * S, 'Revert "feat/APP-7-x"'),
    record(8, 'feat/APP-7-y', T0 + 35 * S, 'revert: undo it'),
    record(9, 'feat/APP-7-z', T0 + 36 * S, 'Reverted words are fine'),
    record(10, 'feat/APP-8-a', T0 + 37 * S, 'Merge', { hash: 'ABCDEF' + '0'.repeat(34) }),
    record(11, 'feat/APP-8-b', T0 + 38 * S, 'Merge', { hash: 'abc' }),
    record(12, 'feat/LIB-1-other', T0 + 39 * S),
    // Two for one issue, the later first: the earlier one closes it, the later is only logged.
    record(16, 'feat/APP-16-b', T0 + 45 * S),
    record(17, 'feat/APP-16-a', T0 + 44 * S),
    // A code no project has now, from the issue's own key.
    record(18, 'feat/OLD-1-move', T0 + 46 * S),
  ] },
  { now: T0 + 110 * S, op: 'local', projectId: 'p1', records: [record(1, 'feat/APP-1-login', T0 + 30 * S), record(13, 'feat/APP-5-again', T0 + 21 * S)] },
  { now: T0 + 120 * S, op: 'local', projectId: 'p2', records: [record(14, 'feat/LIB-1-other', T0 + 41 * S), record(15, 'feat/APP-1-x', T0 + 42 * S)] },
  { now: T0 + 130 * S, op: 'github', prs: [
    pr(9, { branch: 'feat/app-9-gh' }),
    pr(10, { title: 'Fixes APP-10 for good', mergedAt: '2026-12-02T13:00:00+01:00' }),
    pr(11, { body: 'Some text.\nCloses: APP-11', state: 'MERGED' }),
    pr(12, { body: 'resolved app-12 and RESOLVE APP-12', mergedAt: '2026-12-02' }),
    pr(13, { title: 'APP-13 fixes it' }),
    pr(14, { title: 'FIXUP APP-14' }),
    pr(15, { title: 'fix APP-015' }),
    pr(16, { projects: [{ id: 'p2' }], title: 'Straße fixes LIB-2', body: null }),
    pr(17, { projects: [{ id: 'p1' }, { id: 'p2' }], title: 'closes LIB-3' }),
    pr(18, { title: 'fixes APP-10', mergedAt: 'yesterday' }),
    pr(19, { title: 'fixes APP-10', mergedAt: '' }),
    pr(20, { title: 'fixes APP-10', mergedAt: null }),
    pr(21, { title: 'fixes APP-10', state: 'closed' }),
    pr(22, { title: 'fixes APP-10', mergeCommit: 'not-a-hash' }),
    pr(23, { title: 'Revert "fixes APP-10"' }),
    pr(24, { title: 'fixes the bug in APP-17' }),
    pr(25, { title: 'closes LIB-4' }),
  ] },
  { now: T0 + 140 * S, op: 'github', prs: [pr(10, { title: 'Fixes APP-10 for good', mergedAt: '2026-12-02T13:00:00+01:00' })] },
];
const results = steps.map(step => {
  NOW = step.now;
  const changed = step.op === 'local'
    ? links.localMerges(projects.find(p => p.id === step.projectId), step.records)
    : links.githubMerges(step.prs);
  return { changed, files: files() };
});
fs.rmSync(dir, { recursive: true, force: true });

const cases = { projects, start, ids, steps, results };
const text = `${JSON.stringify(cases, null, 2)}\n`;
const summary = `${steps.length} steps`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(out) || fs.readFileSync(out, 'utf8') !== text) {
    console.error('cases.json is stale: issueLinks.ts closes merges differently now. Run this script without --check, then cargo test -p podcode-core merge_closes.');
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(out, text);
  console.log(`${summary} written to cases.json`);
}

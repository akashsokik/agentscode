import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { IssueLinks, type IssueLinkStore } from '../server/issueLinks.ts';
import type { GitRunner } from '../server/work.ts';
import type { RefCommit, RefMentions } from '../server/refMentions.ts';
import type { Project, SuperIssue } from '../shared/types.ts';

// ACH-404: GET /api/issues/:id/decisions blocked the server's event loop for minutes. indexCommits asked
// keys() for each branch once per issue, and for each commit, and every one of those calls read and
// parsed the issues again. On a home of a real backlog's size the index now reads the issues once and
// answers in well under 100 ms.

const ISSUES = 2000;
const BRANCHES = 150;
const COMMITS = 30;

const hash = (text: string) => createHash('sha1').update(text).digest('hex');

/** The SuperStore's issues as its file gives them: parsed again on every read, and each read counted. A
 * regression that reads them per key fails at once, rather than stalling npm test for minutes (ACH-412). */
function store(): IssueLinkStore & { reads: number } {
  const issues: SuperIssue[] = Array.from({ length: ISSUES }, (_, n) => ({
    id: `i${n + 1}`, key: `ACH-${n + 1}`, title: `Issue ${n + 1}`, text: '', projectId: 'p1', status: 'todo', priority: 'none',
    labels: [], branch: n % 50 === 0 ? `work-${n + 1}` : null, activity: [], createdAt: 1, updatedAt: 1,
  }) as unknown as SuperIssue);
  const file = JSON.stringify(issues);
  const s = {
    reads: 0,
    issues() {
      if (++s.reads > 3) throw new Error(`the issues were read ${s.reads} times for one index`);
      return JSON.parse(file) as SuperIssue[];
    },
    updateIssue() { throw new Error('not here'); },
  };
  return s;
}

/** git for a repository with BRANCHES keyed branches of COMMITS commits each, past main; its answers made up front. */
const heads = [`main\x1f${hash('main')}`];
const logs = new Map<string, string>();
for (let b = 1; b <= BRANCHES; b++) {
  const tip = hash(`tip${b}`);
  heads.push(`feat/ACH-${b * 7}-part\x1f${tip}`);
  logs.set(tip, Array.from({ length: COMMITS }, (_, c) =>
    `${hash(`c${b}-${c}`)}\x1f${1_790_000_000 + c}\x1fAda Lovelace\x1fACH-${b * 7}: step ${c}, per ACH-D${c + 1}\n\nAlso ACH-${b * 7 + 1}.\x1e`).join('\n'));
}
const git: GitRunner = async args => {
  if (args[0] === 'for-each-ref') return { ok: true, out: `${heads.join('\n')}\n` };
  if (args[0] === 'log') return { ok: true, out: logs.get(args[3]) ?? '' };
  return { ok: false, out: '' };
};

/** One index on a fresh IssueLinks (its commit cache empty): how long, how many reads, what it indexed. */
async function index() {
  const s = store();
  const links = new IssueLinks(s);
  let indexed: RefCommit[] = [];
  const mentions = { setCommits: (_project: string, commits: RefCommit[]) => { indexed = commits; } } as unknown as RefMentions;
  const project = { id: 'p1', name: 'App', path: '/nowhere', code: 'ACH' } as Project;
  const started = performance.now();
  await links.indexCommits(project, 'main', [], mentions, git);
  return { ms: performance.now() - started, reads: s.reads, indexed };
}

test('the decisions index reads the issues once and answers under 100 ms on a real backlog\'s size', { timeout: 60_000 }, async () => {
  await index(); // warm: the JIT, not the index, is what a first run measures
  // The fastest of five fresh runs, as decisionIssuesStall does: the suite's other files load the
  // machine, which a median still felt (106 ms once); the old reads took seconds on every run.
  const runs = [];
  for (let i = 0; i < 5; i++) runs.push(await index());
  const ms = Math.min(...runs.map(r => r.ms));
  console.log(`ACH-404 bench: ${ISSUES} issues, ${BRANCHES} branches of ${COMMITS} commits indexed in ${ms.toFixed(1)} ms (fastest of 5)`);
  const { reads, indexed } = runs[0];
  assert.equal(reads, 1, 'the issues are read once for the whole index');
  assert.ok(ms < 100, `indexed in ${ms.toFixed(1)} ms`);
  assert.equal(indexed.length, BRANCHES * COMMITS);
  const first = indexed.find(c => c.hash === hash('c1-0'))!;
  assert.equal(first.branch, 'feat/ACH-7-part');
  assert.deepEqual(first.issueKeys, ['ACH-7', 'ACH-8'], 'the branch\'s key, then the keys in the message');
});

test('a second index reads no commits again, however many keyed branches there are (ACH-412)', { timeout: 60_000 }, async () => {
  // About 325 keyed branches on a real home: the old 128-entry FIFO cache missed on every one, every time.
  const KEYED = 325;
  const tips = new Map(Array.from({ length: KEYED }, (_, b) => [`feat/ACH-${b + 1}-part`, hash(`keyed${b}`)]));
  let logs = 0;
  const git: GitRunner = async args => {
    if (args[0] === 'for-each-ref') return { ok: true, out: [`main\x1f${hash('main')}`, ...[...tips].map(([name, tip]) => `${name}\x1f${tip}`)].join('\n') };
    if (args[0] === 'log') { logs++; return { ok: true, out: `${hash(`c-${args[3]}`)}\x1f1790000000\x1fAda\x1fstep for ${args[3]}\x1e` }; }
    return { ok: false, out: '' };
  };
  const s = store();
  const links = new IssueLinks(s);
  let indexed: RefCommit[] = [];
  const mentions = { setCommits: (_project: string, commits: RefCommit[]) => { indexed = commits; } } as unknown as RefMentions;
  const project = { id: 'p1', name: 'App', path: '/nowhere', code: 'ACH' } as Project;
  const index = () => { s.reads = 0; return links.indexCommits(project, 'main', [], mentions, git); };
  await index();
  assert.equal(logs, KEYED, 'the first index reads each keyed branch once');
  await index();
  assert.equal(logs, KEYED, 'the second reads none again');
  assert.equal(indexed.length, KEYED, 'and still indexes every branch\'s commits');
  // A branch that moves is read again, alone; one that goes leaves the cache with it.
  tips.set('feat/ACH-1-part', hash('moved'));
  tips.delete('feat/ACH-2-part');
  await index();
  assert.equal(logs, KEYED + 1);
  assert.equal(indexed.length, KEYED - 1);
  tips.set('feat/ACH-2-part', hash('keyed1'));
  await index();
  assert.equal(logs, KEYED + 2, 'a range dropped with its branch is read again when the branch comes back');
});

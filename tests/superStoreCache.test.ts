import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { SuperStore } from '../server/superAgent.ts';
import { tempDir } from './helpers.ts';

// ACH-257 (R2): the issue store keeps super.json and issues.json in memory, written through. Every
// operation used to read and parse both files several times (claim_issue: 20 reads).

const user = 'user' as const;

/** Counts reads and writes of super.json and issues.json (writes land on the .tmp file, then a rename). */
function spyFiles() {
  const read = fs.readFileSync;
  const write = fs.writeFileSync;
  const counts = { reads: 0, writes: [] as string[] };
  const ours = (file: unknown) => /(super|issues)\.json(\.tmp)?$/.test(String(file));
  (fs as { readFileSync: unknown }).readFileSync = (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (ours(file)) counts.reads++;
    return (read as (...args: unknown[]) => unknown)(file, ...rest);
  };
  (fs as { writeFileSync: unknown }).writeFileSync = (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (ours(file)) counts.writes.push(path.basename(String(file)));
    return (write as (...args: unknown[]) => unknown)(file, ...rest);
  };
  return { counts, restore: () => { (fs as { readFileSync: unknown }).readFileSync = read; (fs as { writeFileSync: unknown }).writeFileSync = write; } };
}

/** Makes both files look written a while ago, as they are between operations. */
function age(dir: string) {
  const past = new Date(Date.now() - 60_000);
  for (const name of ['super.json', 'issues.json']) fs.utimesSync(path.join(dir, name), past, past);
}

function seeded() {
  const dir = path.join(tempDir('super-cache'), 'data');
  const store = new SuperStore(dir, () => 'ACH');
  for (let i = 0; i < 12; i++) store.addIssue({ text: `Issue ${i}: ${'detail '.repeat(40)}`, projectId: 'p1', by: user });
  store.record({ tool: 'add_issue', summary: 'Added twelve issues.', why: 'Seeding.' });
  age(dir);
  return { dir, store };
}

test('an operation reads the files at most once and writes each once, super.json first', () => {
  const { dir, store } = seeded();
  const spy = spyFiles();
  try {
    const key = store.issues()[0].key;
    store.issues();
    store.issueByRef(key);
    store.view('super');
    assert.equal(spy.counts.reads, 2, 'one read of each file for four lookups');

    spy.counts.reads = 0;
    spy.counts.writes.length = 0;
    const { issue } = store.claimIssue(key, 'ada', { inScope: () => true, nameOf: id => id });
    assert.equal(issue.status, 'in_progress');
    assert.equal(spy.counts.reads, 0, 'no disk read: the store had them');
    assert.deepEqual(spy.counts.writes, ['super.json.tmp', 'issues.json.tmp'], 'one write pair, super.json first');

    spy.counts.writes.length = 0;
    store.submitIssue(key, 'ada', 'On its branch.');
    store.issues();
    store.view('super');
    assert.equal(spy.counts.reads, 0, 'nor after its own write');
    assert.deepEqual(spy.counts.writes, ['super.json.tmp', 'issues.json.tmp']);
  } finally {
    spy.restore();
  }
  // What it holds is what a fresh store reads from the files.
  assert.deepEqual(store.view('super'), new SuperStore(dir, () => 'ACH').view('super'));
});

test('the files are written as before: compact JSON and a newline, with the old-format copies', () => {
  const { dir, store } = seeded();
  store.claimIssue(store.issues()[1].key, 'ada', { inScope: () => true, nameOf: id => id });
  for (const name of ['super.json', 'issues.json']) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.equal(text, `${JSON.stringify(JSON.parse(text))}\n`, `${name}: compact, one newline`);
  }
  const main = JSON.parse(fs.readFileSync(path.join(dir, 'super.json'), 'utf8'));
  assert.equal(main.issues.length, 12);
  assert.deepEqual(main.goals, main.issues, 'the pre-ACH-D38 copy too');
  const issues = JSON.parse(fs.readFileSync(path.join(dir, 'issues.json'), 'utf8'));
  assert.equal(issues.write, main.issuesWrite, 'one save id across both files');
});

test('a change on disk by anyone else is seen at the next read: a hand edit, another process, an older build', () => {
  const { dir, store } = seeded();
  const key = store.issues()[2].key;
  // Another process (a second server, a restore) rewrites issues.json.
  const issuesFile = path.join(dir, 'issues.json');
  const issues = JSON.parse(fs.readFileSync(issuesFile, 'utf8'));
  issues.issues = issues.issues.map((i: { key: string; title: string }) => (i.key === key ? { ...i, title: 'Renamed elsewhere' } : i));
  fs.writeFileSync(`${issuesFile}.tmp`, `${JSON.stringify(issues)}\n`);
  fs.renameSync(`${issuesFile}.tmp`, issuesFile);
  assert.equal(store.issueByRef(key).title, 'Renamed elsewhere');

  // A hand edit in place, the same size.
  const text = fs.readFileSync(issuesFile, 'utf8');
  fs.writeFileSync(issuesFile, text.replace('Renamed elsewhere', 'Renamed ELSEWHERE'));
  assert.equal(store.issueByRef(key).title, 'Renamed ELSEWHERE');

  // An older build edits super.json's old-format copy: reconciled, as before.
  const mainFile = path.join(dir, 'super.json');
  const main = JSON.parse(fs.readFileSync(mainFile, 'utf8'));
  main.issues = [...main.issues, { ...main.issues[0], id: 'older-build-1', key: undefined, text: 'Added by an older build', order: main.issues.length, createdAt: Date.now(), updatedAt: Date.now() }];
  delete main.goals;
  fs.writeFileSync(mainFile, `${JSON.stringify(main)}\n`);
  assert.ok(store.issues().some(i => i.text === 'Added by an older build'), 'the older build\'s issue is kept');
  // And written back once, so the files agree again.
  assert.ok(JSON.parse(fs.readFileSync(issuesFile, 'utf8')).issues.some((i: { text: string }) => i.text === 'Added by an older build'));
});

test('what the store hands out is frozen, so no caller can change what the next one gets', () => {
  const { store } = seeded();
  const [first] = store.issues();
  assert.throws(() => { (first as { title: string }).title = 'changed'; }, TypeError);
  assert.throws(() => { store.issues().push(first); }, TypeError);
  assert.throws(() => { first.activity.push(first.activity[0]); }, TypeError);
  assert.notEqual(store.issues()[0].title, 'changed');
});

test('two claims on one issue: exactly one wins, as before', () => {
  const { store } = seeded();
  const key = store.issues()[3].key;
  const check = { inScope: () => true, nameOf: (id: string) => id };
  store.claimIssue(key, 'ada', check);
  assert.throws(() => store.claimIssue(key, 'bo', check), /claimed by ada/);
  assert.equal(store.issueByRef(key).claim?.agentId, 'ada');
});

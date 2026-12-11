#!/usr/bin/env node
// The TypeScript oracle for the Rust Work writer (ACH-457). server/work.ts's own MergeRecords
// (work/merges.json, issue-links/fast-forwards.json) and server/workOwners.ts's own WorkOwners
// (work/owners.json) run a script of steps in a scratch data dir. After each step, cases.json records:
// - what the step returned (JSON.stringify of it);
// - whether it threw;
// - every file in the dir.
// src/core/work_writer_tests.rs replays the steps and compares all of it byte for byte.
//
// The steps cover TypeScript's quirks as well as the plain paths:
// - a read that adds an empty project entry, written with a later save;
// - a trim that leaves the file unsaved;
// - integer-like keys, which JavaScript orders first;
// - a stable sort by `at` that coerces strings;
// - malformed files that read as {}, or that throw.
//
//   node rust/podcode-core/testdata/work-writer/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/work-writer/oracle.mjs --check   fails if it is stale (npm test)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.join(here, 'cases.json');
const { MergeRecords, taskRefs } = await import('../../../../server/work.ts');
const { WorkOwners } = await import('../../../../server/workOwners.ts');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-writer-oracle-'));
let stores;
const open = () => {
  stores = {
    merges: new MergeRecords(path.join(dir, 'work')),
    forwards: new MergeRecords(path.join(dir, 'issue-links'), 'fast-forwards.json'),
    owners: new WorkOwners(path.join(dir, 'work')),
  };
};
open();

const files = () => {
  const found = {};
  const walk = rel => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const file = path.join(rel, name);
      if (fs.statSync(path.join(dir, file)).isDirectory()) walk(file);
      else found[file] = fs.readFileSync(path.join(dir, file), 'utf8');
    }
  };
  walk('');
  return found;
};

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const ada = { agentId: 'a1', name: 'Ada' };
const bo = { agentId: 'a2', name: 'Bo' };
const hex = n => n.toString(16).padStart(40, '0');
const record = (n, at, extra = {}) => ({ hash: hex(n), tree: hex(n + 100), tip: hex(n + 200), parent: hex(n + 300), branch: `feat/b${n}`, at, subject: `Merge branch 'feat/b${n}'`, names: [`feat/b${n}`], refs: [], ...extra });

const steps = [
  // ---- owners: a read makes an empty entry; the next save writes it ----
  { op: 'branchOwner', projectId: 'p1', branch: 'feat/a' },
  { op: 'save' },
  { op: 'noteBranch', projectId: 'p2', branch: 'feat/b', owner: ada, at: T0 },
  { op: 'save' },
  { op: 'noteBranch', projectId: 'p2', branch: 'feat/b', owner: ada, at: T0 + 5_000 },
  { op: 'snapshot', which: 'owners' },
  { op: 'save' },
  { op: 'noteBranch', projectId: 'p2', branch: 'feat/c', owner: ada, at: T0 + 1_000 },
  { op: 'noteBranch', projectId: 'p2', branch: 'feat/b', owner: bo, at: T0 + 2_000 },
  { op: 'snapshot', which: 'owners' },
  { op: 'save' },
  ...['main', 'master', 'HEAD', 'backup/x', 'abc1234', hex(9), '', null].map(branch => ({ op: 'noteBranch', projectId: 'p2', branch, owner: ada, at: T0 })),
  { op: 'noteBranch', projectId: 'p2', branch: 'abc123', owner: ada, at: T0 + 3_000 },
  { op: 'noteBranch', projectId: 'p2', branch: '123', owner: ada, at: T0 + 3_000 },
  { op: 'noteBranch', projectId: 'p2', branch: '7', owner: bo, at: T0 + 3_000 },
  { op: 'noteBranch', projectId: 'p2', branch: '07', owner: bo, at: T0 + 3_000 },
  { op: 'noteBranch', projectId: '42', branch: 'feat/n', owner: bo, at: T0 + 1.5 },
  { op: 'save' },
  { op: 'branchOwner', projectId: 'p2', branch: 'feat/b', asOf: T0 + 1_999 },
  { op: 'branchOwner', projectId: 'p2', branch: 'feat/b', asOf: T0 + 2_000 },
  { op: 'branchOwner', projectId: 'p2', branch: 'feat/b' },
  { op: 'branchOwner', projectId: 'p2', branch: 'feat/none' },
  // ---- commits, the limit, and a trim that is not saved ----
  { op: 'limit', n: 3 },
  { op: 'noteCommits', projectId: 'p2', hashes: [hex(1), hex(2), '', hex(3), hex(4)], owner: ada },
  { op: 'commitOwner', projectId: 'p2', hash: hex(1) },
  { op: 'commitOwner', projectId: 'p2', hash: hex(4) },
  { op: 'save' },
  { op: 'noteCommits', projectId: 'p2', hashes: [hex(3)], owner: bo },
  { op: 'noteCommits', projectId: 'p2', hashes: [], owner: bo },
  { op: 'save' },
  { op: 'limit', n: 2 },
  { op: 'noteCommits', projectId: 'p2', hashes: [hex(3)], owner: bo },
  { op: 'snapshot', which: 'owners' },
  { op: 'save' },
  { op: 'noteBranch', projectId: 'p3', branch: 'feat/d', owner: bo, at: T0 + 4_000 },
  { op: 'save' },
  // ---- seen ----
  { op: 'markSeen', projectId: 'p2', entries: ['e1', 'e2', 'e1'] },
  { op: 'save' },
  { op: 'markSeen', projectId: 'p2', entries: ['e1'] },
  { op: 'snapshot', which: 'owners' },
  { op: 'markSeen', projectId: 'p2', entries: ['e3', 'e4', 'e5'] },
  { op: 'seenSet', projectId: 'p2' },
  { op: 'seenSet', projectId: 'p4' },
  { op: 'save' },
  // ---- read back from disk ----
  { op: 'reload' },
  { op: 'branchOwner', projectId: 'p2', branch: '7' },
  { op: 'seenSet', projectId: 'p2' },
  { op: 'snapshot', which: 'owners' },
  // ---- odd owners files ----
  { op: 'write', file: 'work/owners.json', text: '[1,2]' },
  { op: 'reload' },
  { op: 'noteBranch', projectId: 'p1', branch: 'feat/a', owner: ada, at: T0 },
  { op: 'save' },
  { op: 'write', file: 'work/owners.json', text: '{"p9": null, "p8": {"branches": null, "x": 1}, "10": {"branches": {}, "commits": {}, "seen": []}}' },
  { op: 'reload' },
  { op: 'noteBranch', projectId: 'p8', branch: 'x', owner: ada, at: T0 },
  { op: 'save' },
  { op: 'write', file: 'work/owners.json', text: '{oops' },
  { op: 'reload' },
  { op: 'markSeen', projectId: 'p1', entries: ['only'] },
  { op: 'save' },
  { op: 'write', file: 'work/owners.json', text: '{"p5": 5}' },
  { op: 'reload' },
  { op: 'noteBranch', projectId: 'p5', branch: 'feat/x', owner: ada, at: T0 },
  { op: 'snapshot', which: 'owners' },
  { op: 'write', file: 'work/owners.json', text: '{"p6": {"branches": {"feat/k": {"agentId": "a1", "name": "Ada", "at": "100"}}, "commits": {}, "seen": []}}' },
  { op: 'reload' },
  { op: 'branchOwner', projectId: 'p6', branch: 'feat/k', asOf: 99 },
  { op: 'branchOwner', projectId: 'p6', branch: 'feat/k', asOf: 100 },
  { op: 'noteBranch', projectId: 'p6', branch: 'feat/k', owner: ada, at: T0 },
  { op: 'save' },
  // ---- merge records ----
  { op: 'list', which: 'merges', repo: '/repo' },
  { op: 'merge', which: 'merges', repo: '/repo', found: [] },
  { op: 'merge', which: 'merges', repo: '/repo', found: [record(2, T0 + 2_000), record(1, T0 + 1_000)] },
  { op: 'list', which: 'merges', repo: '/repo' },
  { op: 'merge', which: 'merges', repo: '/repo', found: [record(2, T0 + 2_000, { refs: ['ACH-1'], reviewer: 'Rhea', conversationId: 'c1' })] },
  { op: 'merge', which: 'merges', repo: '/repo', found: [record(2, T0 + 2_000, { refs: ['ACH-2'], reviewer: 'Other', conversationId: 'c2' })] },
  { op: 'merge', which: 'merges', repo: '/repo', found: [record(1, T0 + 1_000, { reviewer: '', conversationId: 'c3' }), record(3, T0 + 1_500)] },
  { op: 'merge', which: 'merges', repo: '/repo2', found: [] },
  { op: 'merge', which: 'merges', repo: '/repo2', found: [record(4, 1.5, { subject: 'Merge "quoted" \\ back\u0001\u001f   café \u{1F600}\ttab' }), record(5, 1e21), record(6, -0.000001)] },
  { op: 'merge', which: 'forwards', repo: '/repo', found: [{ ...record(7, T0), fastForward: true }] },
  { op: 'list', which: 'forwards', repo: '/repo' },
  { op: 'snapshot', which: 'merges' },
  { op: 'reload' },
  { op: 'list', which: 'merges', repo: '/repo2' },
  // ---- odd merge files ----
  { op: 'write', file: 'work/merges.json', text: '{"/repo": "abé", "10": [], "/z": 5}' },
  { op: 'reload' },
  { op: 'list', which: 'merges', repo: '/repo' },
  { op: 'list', which: 'merges', repo: '/z' },
  { op: 'merge', which: 'merges', repo: '/repo', found: [] },
  { op: 'merge', which: 'merges', repo: '/repo', found: [record(8, 1)] },
  { op: 'merge', which: 'merges', repo: '/new', found: [record(8, 1)] },
  { op: 'write', file: 'work/merges.json', text: `{"/r": [5, {"hash": "${hex(9)}", "at": 1, "refs": []}, null]}` },
  { op: 'reload' },
  { op: 'merge', which: 'merges', repo: '/r', found: [record(9, 1, { refs: ['ACH-9'] })] },
  { op: 'merge', which: 'merges', repo: '/r', found: [record(10, 1)] },
  { op: 'write', file: 'work/merges.json', text: `{"/r": [{"hash": "${hex(1)}", "at": "5", "refs": []}, {"hash": "${hex(2)}", "at": 3, "refs": []}, {"hash": "${hex(3)}", "refs": []}, {"hash": "${hex(4)}", "at": null, "refs": []}]}` },
  { op: 'reload' },
  { op: 'merge', which: 'merges', repo: '/r', found: [record(5, 4)] },
  { op: 'write', file: 'work/merges.json', text: `{"/r": [{"hash": "${hex(1)}", "at": 1}]}` },
  { op: 'reload' },
  { op: 'merge', which: 'merges', repo: '/r', found: [record(1, 1)] },
  { op: 'write', file: 'work/merges.json', text: `{"/r": [{"hash": "${hex(1)}", "at": 1, "refs": "", "reviewer": 0}]}` },
  { op: 'reload' },
  { op: 'merge', which: 'merges', repo: '/r', found: [record(1, 1, { refs: ['ACH-3'], reviewer: 'Kai' })] },
  // ---- taskRefs: a task's own ids, not the decisions a lead appends ----
  ...[
    'Fix ACH-D7 and ACH-N9',
    'Do ACH-D1\n\nDecisions in force that may apply: ACH-D2',
    'Do ACH-D1\nDecisions in force: ACH-D2',
    'a ACH-D1 ACH-D2 ACH-D1 ACH-D3 ACH-D4',
    '  decisions IN FORCE ACH-D5\n \t\n Body ACH-D6',
    'x\n \u2003\n\n  \nACH-D7\u2028\n y ALL-N3',
    'Decisions in force ACH-D8',
    'ACH-D9\r\n\r\nDecisions in force ACH-D10',
    'see ACH-D7.md, path/ACH-D8 and `ACH-D9` then ACH-D11.',
    'Decisions in forceACH-D12\n\nDECISIONS IN FORCE ACH-D13\n\ndecisions ın force ACH-D14',
  ].map(text => ({ op: 'taskRefs', text })),
];

const run = step => {
  const { owners } = stores;
  switch (step.op) {
    case 'branchOwner': return owners.branchOwner(step.projectId, step.branch, step.asOf);
    case 'noteBranch': return owners.noteBranch(step.projectId, step.branch, step.owner, step.at);
    case 'noteCommits': return owners.noteCommits(step.projectId, step.hashes, step.owner);
    case 'commitOwner': return owners.commitOwner(step.projectId, step.hash);
    case 'markSeen': return owners.markSeen(step.projectId, step.entries);
    case 'seenSet': return [...owners.seenSet(step.projectId)].sort();
    case 'save': return owners.save();
    case 'taskRefs': return taskRefs(step.text);
    case 'limit': owners.limit = step.n; return undefined;
    case 'snapshot': return stores[step.which].coreSnapshot();
    case 'list': return stores[step.which].list(step.repo);
    case 'merge': return stores[step.which].merge(step.repo, structuredClone(step.found));
    case 'reload': { const limit = owners.limit; open(); stores.owners.limit = limit; return undefined; }
    case 'write':
      fs.mkdirSync(path.dirname(path.join(dir, step.file)), { recursive: true });
      fs.writeFileSync(path.join(dir, step.file), step.text);
      return undefined;
    default: throw new Error(`unknown step ${step.op}`);
  }
};

const recorded = steps.map(step => {
  let result;
  let threw = false;
  try { result = run(step); } catch { threw = true; }
  const text = result === undefined ? null : JSON.stringify(result);
  return { step, result: text, threw, files: files() };
});
fs.rmSync(dir, { recursive: true, force: true });

const text = `${JSON.stringify({ about: 'ACH-457: written by oracle.mjs beside it; work_writer_tests.rs replays it', steps: recorded }, null, 1)}\n`;
if (process.argv.includes('--check')) {
  const held = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
  if (held !== text) { console.error('cases.json is stale: run node rust/podcode-core/testdata/work-writer/oracle.mjs'); process.exit(1); }
  console.log(`${recorded.length} steps match cases.json`);
} else {
  fs.writeFileSync(out, text);
  console.log(`wrote ${recorded.length} steps to cases.json (${recorded.filter(s => s.threw).length} threw)`);
}

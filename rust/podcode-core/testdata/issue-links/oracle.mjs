#!/usr/bin/env node
// The TypeScript oracle for the Rust issue links (ACH-377): server/issueLinks.ts and
// server/refMentions.ts themselves run over one fixture, and what they answer goes to cases.json for
// src/core/issue_links_tests.rs to replay byte for byte.
//
// The fixture: a home (agents, projects, messages, channel posts, transcripts, issues and which ids
// are decisions) and a git repository, kept as a bundle so its hashes never change. Both sides restore
// the repository from the bundle the same way, then ask the same questions.
//
//   node rust/podcode-core/testdata/issue-links/oracle.mjs           rewrites cases.json (and the bundle)
//   node rust/podcode-core/testdata/issue-links/oracle.mjs --check   fails if it is stale (npm test)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IssueLinks } from '../../../../server/issueLinks.ts';
import { RefMentions } from '../../../../server/refMentions.ts';

const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.join(here, 'cases.json');
const check = process.argv.includes('--check');
const git = (args, cwd, env = {}) => execFileSync('git', args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });

// ---- the home ---------------------------------------------------------------------------------------

const T = 1_796_000_000_000;
const agents = [{ id: 'a1', name: 'Ada' }, { id: 'a2', name: 'Bo' }];
const projects = [{ id: 'p1', name: 'App', code: 'ACH', repo: true }, { id: 'p2', name: 'Plain', code: 'PLN', repo: false }];
const issues = [
  { id: 'i5', key: 'ACH-5', title: 'Fix the login', projectId: 'p1', status: 'todo', branch: null, activity: [], createdAt: T },
  { id: 'i6', key: 'ACH-6', title: 'Write the docs', projectId: 'p1', status: 'in_progress', branch: 'fix-it', delegationId: 'm-del', activity: [], createdAt: T },
  { id: 'i7', key: 'ALL-7', title: 'No project', projectId: null, status: 'todo', activity: [], createdAt: T },
  { id: 'i8', key: 'PLN-8', title: 'Plain folder', projectId: 'p2', status: 'todo', activity: [], createdAt: T },
  // A key whose code no project has now (the project was renamed): its branch is still found by it (ACH-377).
  { id: 'i9', key: 'OLD-9', title: 'From before the rename', projectId: 'p1', status: 'todo', branch: null, activity: [], createdAt: T },
];
const messages = [
  { id: 'm1', conversationId: 'c1', fromAgentId: 'a1', fromName: 'Ada', toAgentId: 'a2', toName: 'Bo', text: 'For ACH-5 we keep ACH-D1 in mind.', ts: T + 10 },
  { id: 'm-del', conversationId: 'c2', fromAgentId: 'a1', fromName: 'Ada', toAgentId: 'a2', toName: 'Bo', text: 'Please take this.', ts: T + 20, delegation: { task: 'Write the docs, per ACH-D2', acceptanceCriteria: 'Cover every route.', context: null } },
  { id: 'm-rep', conversationId: 'c2', replyTo: 'm-del', fromAgentId: 'a2', fromName: 'Bo', toAgentId: 'a1', toName: 'Ada', text: 'Done.', ts: T + 30, report: { summary: 'Docs written, following ACH-D3.', evidence: 'docs/routes.md' } },
  { id: 'm-ch', conversationId: 'c3', channelId: 'ch1', fromAgentId: 'a1', fromName: 'Ada', toAgentId: 'a2', toName: 'Bo', text: 'In a channel: ACH-D1 for ACH-5.', ts: T + 40 },
  { id: 'm-dup', conversationId: 'c1', fromAgentId: 'a1', fromName: 'Ada', toAgentId: 'a2', toName: 'Bo', text: 'For  ACH-5 we keep ACH-D1 in mind. ', ts: T + 50 },
];
const channels = [{ id: 'ch1', name: 'release' }];
const posts = {
  ch1: [
    { id: 'po1', channelId: 'ch1', from: 'user', fromName: 'You', kind: 'post', text: 'ACH-D1 holds for ACH-5, and ACH-N1 too.', ts: T + 60 },
    { id: 'po2', channelId: 'ch1', from: 'system', fromName: 'PodCode', kind: 'post', text: 'ACH-D1 for ACH-5', ts: T + 61 },
    { id: 'po3', channelId: 'ch1', from: 'agent', agentId: 'a2', fromName: 'Bo', kind: 'reply', text: 'ACH-6 follows ACH-D3, not `ACH-D5` or https://x.example/ACH-D6.', ts: T + 62 },
    { id: 'po4', channelId: 'ch1', from: 'agent', agentId: 'a2', fromName: 'Bo', kind: 'join', text: 'ACH-D1 ACH-5', ts: T + 63 },
  ],
  gone: [{ id: 'po5', channelId: 'gone', from: 'agent', agentId: 'a1', fromName: 'Ada', kind: 'post', text: 'Old channel: ACH-D4 for ACH-5.', ts: T + 64 }],
};
const line = entry => `${JSON.stringify(entry)}\n`;
const transcripts = {
  a1: [
    line({ id: 'e1', agentId: 'a1', ts: T + 100, kind: 'user', text: 'Ada, ACH-6 needs ACH-D2 and ACH-D9.' }),
    line({ id: 'e2', agentId: 'a1', ts: T + 101, kind: 'user', text: 'From a channel: ACH-D1 ACH-5', channel: { id: 'ch1', postId: 'po1' } }),
    line({ id: 'e3', agentId: 'a1', ts: T + 102, kind: 'agent', text: 'Working on ACH-5 under ACH-D1.' }),
    line({ id: 'e4', agentId: 'a1', ts: T + 103, kind: 'tool', text: 'ref_get ACH-D1 for ACH-5' }),
    line({ id: 'e5', agentId: 'a1', ts: T + 104, kind: 'peer', text: '', peer: messages[0] }),
    line({ id: 'e6', agentId: 'a1', ts: T + 105, kind: 'peer', text: '', peer: { id: 'm-old', conversationId: 'c9', fromAgentId: 'a2', fromName: 'Bo', toAgentId: 'a1', toName: 'Ada', text: 'Back then: ACH-D4 decided ACH-5.', ts: T + 5 } }),
    line({ id: 'e7', agentId: 'a1', ts: T + 106, kind: 'agent', text: 'First ACH-D2 for ACH-5.' }),
    line({ id: 'e7', text: 'Rewritten: nothing cited now.' }),
    line({ id: 'e3', meta: { tokens: 5 } }),
    line({ id: 'e8', agentId: 'a1', ts: T + 107, kind: 'agent', text: 'Working on ACH-5 under ACH-D1.' }),
    line({ id: 'e10', agentId: 'a1', ts: T + 108, kind: 'agent', text: 'ACH-5: ACH-D3, and again ACH-D3.' }),
    // A half-written last line waits for the rest.
    '{"id":"e9","agentId":"a1","ts":1,"kind":"agent","text":"ACH-D1 ACH-5',
  ].join(''),
  gone: line({ id: 'g1', agentId: 'gone', ts: T + 200, kind: 'agent', text: 'Long ago, ACH-5 under ACH-D3 and ACH-D10.' }),
};
const kinds = { 'ACH-D1': 'D', 'ACH-D2': 'D', 'ACH-D3': 'D', 'ACH-D4': 'D', 'ACH-D7': 'D', 'ACH-D10': 'D', 'ACH-D11': 'D', 'ACH-D12': 'D', 'ACH-N1': 'N' };
const calls = [
  ['decisions', 'i5'], ['decisions', 'ACH-6'], ['decisions', 'ALL-7'], ['decisions', 'PLN-8'], ['decisions', 'nope'],
  ['issuesFor', 'ACH-D1'], ['issuesFor', 'ach-d3'], ['issuesFor', ' ACH-D7 '], ['issuesFor', 'ACH-D9'], ['issuesFor', 'ACH-N1'], ['issuesFor', 'x'],
  ['decisions', 'i9'], ['issuesFor', 'ACH-D11'], ['issuesFor', 'ACH-D12'],
];

// ---- the repository ---------------------------------------------------------------------------------

/** Builds the repository the bundle holds: main, a keyed branch and an issue's own branch. */
function buildRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  let clock = 1_790_000_000;
  const commit = (message, file, text) => {
    fs.writeFileSync(path.join(dir, file), text);
    git(['add', file], dir);
    const date = `${clock++} +0000`;
    git(['-c', 'user.name=Ada Lovelace', '-c', 'user.email=ada@example.invalid', 'commit', '-q', '-m', message], dir, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  };
  git(['init', '-q', '-b', 'main'], dir);
  commit('Start', 'readme.md', 'hello\n');
  git(['checkout', '-q', '-b', 'feat/ACH-5-login'], dir);
  commit('ACH-5: apply ACH-D1\n\nPer ACH-D2 and ACH-D7, not ACH-N1.', 'login.ts', 'a\n');
  commit('Tidy, per ACH-D2', 'login.ts', 'b\n');
  git(['checkout', '-q', 'main'], dir);
  git(['checkout', '-q', '-b', 'fix-it'], dir);
  commit('Docs for ACH-6 under ACH-D3\n\nAlso ACH-5 under ACH-D4.', 'docs.md', 'c\n');
  git(['checkout', '-q', 'main'], dir);
  // Keyed by a code only an issue's key has now.
  git(['checkout', '-q', '-b', 'OLD-9-move'], dir);
  commit('Move the store, per ACH-D12', 'store.ts', 'd\n');
  git(['checkout', '-q', 'main'], dir);
  // No key in its name and no issue's own: its commits are not read, whatever they say.
  git(['checkout', '-q', '-b', 'spike'], dir);
  commit('Spike for ACH-5 under ACH-D11', 'spike.ts', 'e\n');
  git(['checkout', '-q', 'main'], dir);
  commit('Mainline, ACH-D1 is old news', 'readme.md', 'hello again\n');
}

/** Restores the bundle as both sides do: an unborn current branch, every branch fetched as it was. */
function restore(bundle, dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'unborn-scratch'], dir);
  git(['fetch', '-q', bundle, 'refs/heads/*:refs/heads/*'], dir);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-links-oracle-'));
try {
  let bundleB64;
  if (check) {
    bundleB64 = JSON.parse(fs.readFileSync(out, 'utf8')).bundle;
  } else {
    const built = path.join(tmp, 'built');
    buildRepo(built);
    git(['bundle', 'create', '-q', path.join(tmp, 'repo.bundle'), '--branches'], built);
    bundleB64 = fs.readFileSync(path.join(tmp, 'repo.bundle')).toString('base64');
  }
  const bundle = path.join(tmp, 'restore.bundle');
  fs.writeFileSync(bundle, Buffer.from(bundleB64, 'base64'));
  const repo = path.join(tmp, 'repo');
  restore(bundle, repo);
  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain);
  const pathOf = p => (p.repo ? repo : plain);

  const tdir = path.join(tmp, 'transcripts');
  fs.mkdirSync(tdir);
  for (const [agent, text] of Object.entries(transcripts)) fs.writeFileSync(path.join(tdir, `${agent}.jsonl`), text);

  const store = {
    dataDir: tmp,
    projects: new Map(projects.map(p => [p.id, { id: p.id, name: p.name, code: p.code, path: pathOf(p) }])),
    agents: new Map(agents.map(a => [a.id, a])),
    messages,
    channels: new Map(channels.map(c => [c.id, c])),
    posts: new Map(Object.entries(posts)),
  };
  const mentions = new RefMentions(store, tdir);
  const links = new IssueLinks(
    { issues: () => issues, updateIssue: () => { throw new Error('read only'); } },
    () => T,
    () => {},
    {
      projects: () => [...store.projects.values()],
      // Work's view as the Rust side reads it: the default branch of each git project; no in-progress list.
      work: { view: async ps => ({ projects: ps.map(p => ({ projectId: p.id, defaultBranch: p.path === repo ? 'main' : null, inProgress: [] })) }), refreshMerges: async () => {} },
      mentions,
      refs: { get: id => (kinds[id] ? { id, kind: kinds[id] } : undefined) },
    },
  );
  const results = [];
  for (const [op, id] of calls) {
    try {
      const body = op === 'decisions' ? await links.decisions(id) : await links.issuesForDecision(id);
      results.push({ op, id, status: 200, body: JSON.stringify(body) });
    } catch (err) {
      results.push({ op, id, status: err.status ?? 500, body: JSON.stringify({ error: err.message }) });
    }
  }
  const cases = { bundle: bundleB64, home: { agents, projects, issues, messages, channels, posts, transcripts, kinds }, results };
  const text = `${JSON.stringify(cases, null, 1)}\n`;
  if (check) {
    if (fs.readFileSync(out, 'utf8') !== text) {
      console.error('issue-links cases.json is stale: issueLinks.ts or refMentions.ts answers differently. Run this script without --check, then cargo test -p podcode-core issue_links.');
      process.exit(1);
    }
    console.log(`${results.length} calls match cases.json`);
  } else {
    fs.writeFileSync(out, text);
    console.log(`${results.length} calls -> cases.json`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

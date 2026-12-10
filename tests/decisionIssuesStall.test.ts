import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RefMentions, type RefCommit } from '../server/refMentions.ts';
import { Store } from '../server/store.ts';
import type { ChannelPost, PeerMessage, SuperIssue } from '../shared/types.ts';
import { tempDir } from './helpers.ts';

// ACH-412: the Notes tab's reverse lookup (GET /api/refs/:id/issues, /api/notes/:id/issues) asked
// issueDecisions for every issue, and each of those gathered all the evidence again: every message
// parsed and hashed, every transcript looked at. At 400 issues on a real home that blocked the server's
// event loop for 36 s. The evidence is now gathered once per lookup and bound to each issue in turn,
// with the same answers (ACH-377's oracle, and the per-issue answers below).

const T = 1_796_000_000_000;

/** The store's messages, counting each full scan: past `limit` a scan throws, so a regression that
 * gathers the evidence per issue fails at once instead of stalling npm test. */
class Scanned<T> extends Array<T> {
  static get [Symbol.species]() { return Array; }
  scans = 0;
  limit = Infinity;
  [Symbol.iterator]() {
    if (++this.scans > this.limit) throw new Error(`the messages were scanned ${this.scans} times`);
    return super[Symbol.iterator]();
  }
}
const hash = (text: string) => createHash('sha1').update(text).digest('hex');

/** A home of a real backlog's shape: 2,000 messages, channel posts, 18 transcripts and a branch scan. */
function home(size: { issues: number; messages: number; posts: number; entries: number; commits: number }) {
  const dir = tempDir('decision-issues');
  const store = new Store(path.join(dir, 'state'));
  store.projects.set('p1', { id: 'p1', name: 'App', path: '/nowhere', code: 'ACH' } as never);
  const agents = Array.from({ length: 18 }, (_, n) => ({ id: `a${n}`, name: `Agent ${n}` }));
  for (const a of agents) store.agents.set(a.id, a as never);
  const key = (n: number) => `ACH-${(n % size.issues) + 1}`;
  const issues: SuperIssue[] = Array.from({ length: size.issues }, (_, n) => ({
    id: `i${n + 1}`, key: `ACH-${n + 1}`, title: `Issue ${n + 1}`, text: '', projectId: 'p1', status: 'todo', priority: 'none', labels: [],
    branch: null, activity: [], createdAt: T, updatedAt: T, ...(n % 10 === 0 ? { delegationId: `m${n * 3}` } : {}),
  }) as unknown as SuperIssue);
  for (let n = 0; n < size.messages; n++) {
    const [from, to] = [agents[n % 18], agents[(n + 1) % 18]];
    const message: PeerMessage = {
      id: `m${n}`, conversationId: `c${n % 366}`, fromAgentId: from.id, fromName: from.name, toAgentId: to.id, toName: to.name, ts: T + n,
      text: n % 7 === 0 ? `Plain words ${n}.` : `For ${key(n)} we follow ACH-D${(n % 40) + 1} and ALL-D${(n % 9) + 1}; see ACH-N${n % 30 + 1}.`,
      status: 'delivered',
      ...(n % 25 === 0 ? { delegation: { task: `Take ${key(n + 1)}, per ACH-D${(n % 40) + 2}`, acceptanceCriteria: 'Tests pass.', context: null } } : {}),
      ...(n % 25 === 1 ? { replyTo: `m${n - 1}`, report: { summary: `Done, following ACH-D${(n % 40) + 3}.`, evidence: 'npm test' } } : {}),
      ...(n % 50 === 2 ? { channelId: 'ch0' } : {}),
    } as PeerMessage;
    store.messages.push(message);
  }
  for (let c = 0; c < 3; c++) {
    store.channels.set(`ch${c}`, { id: `ch${c}`, name: `team-${c}` } as never);
    store.posts.set(`ch${c}`, Array.from({ length: size.posts }, (_, n): ChannelPost => ({
      id: `p${c}-${n}`, channelId: `ch${c}`, ts: T + 10_000 + n, from: n % 5 === 0 ? 'user' : 'agent', agentId: agents[n % 18].id, fromName: agents[n % 18].name,
      kind: n % 3 === 0 ? 'reply' : 'post', text: `${key(n * 7)} lands under ACH-D${(n % 40) + 1}.`, to: [],
    })));
  }
  const transcripts = path.join(dir, 'transcripts');
  fs.mkdirSync(transcripts);
  for (const a of agents) {
    const lines: string[] = [];
    for (let n = 0; n < size.entries; n++) {
      const ts = T + 20_000 + n;
      if (n % 3 === 0) lines.push(JSON.stringify({ id: `${a.id}-u${n}`, agentId: a.id, ts, kind: 'user', text: `Do ${key(n * 3)} as ACH-D${(n % 40) + 1} says.` }));
      else if (n % 3 === 1) lines.push(JSON.stringify({ id: `${a.id}-a${n}`, agentId: a.id, ts, kind: 'agent', text: `Working on ${key(n * 5)}, per ACH-D${(n % 40) + 4}.` }));
      // A transcript's copy of a message, some still in the store and some gone from it.
      else lines.push(JSON.stringify({ id: `${a.id}-p${n}`, agentId: a.id, ts, kind: 'peer', text: '', peer: store.messages[(n * 13) % size.messages] ?? { id: `gone-${a.id}-${n}`, conversationId: 'c', fromAgentId: a.id, fromName: a.name, toAgentId: 'a0', toName: 'Agent 0', ts, text: `Old: ${key(n)} per ACH-D${(n % 40) + 1}.` } }));
    }
    fs.writeFileSync(path.join(transcripts, `${a.id}.jsonl`), `${lines.join('\n')}\n`);
  }
  const scanned = new Scanned<PeerMessage>();
  for (const message of store.messages) scanned.push(message);
  store.messages = scanned;
  const mentions = new RefMentions(store, transcripts);
  const commits: RefCommit[] = Array.from({ length: size.commits }, (_, n) => ({
    projectId: 'p1', hash: hash(`c${n}`), branch: `feat/${key(n)}-part`, author: 'Ada', at: T + n,
    text: `${key(n)}: step ${n}, per ACH-D${(n % 40) + 1}\n\nAlso ${key(n + 1)}.`, issueKeys: [key(n), key(n + 1)],
  }));
  mentions.setCommits('p1', commits);
  return { mentions, issues, scanned, store };
}

test('the reverse lookup gives each issue exactly what its own issue view shows', { timeout: 60_000 }, () => {
  const { mentions, issues, store } = home({ issues: 40, messages: 300, posts: 40, entries: 30, commits: 200 });
  // A report on ACH-1's handoff (m0) and a message naming ACH-1, at the same moment: the citations keep
  // the order the evidence meets them in, the report first, as issueDecisions does.
  store.messages.push(
    { id: 'tie-report', conversationId: 'c-tie', replyTo: 'm0', fromAgentId: 'a2', fromName: 'Agent 2', toAgentId: 'a0', toName: 'Agent 0', ts: T + 5000, text: 'Done.', status: 'delivered', report: { summary: 'Done, per ACH-D1.', evidence: 'npm test' } } as PeerMessage,
    { id: 'tie-key', conversationId: 'c-tie', fromAgentId: 'a3', fromName: 'Agent 3', toAgentId: 'a0', toName: 'Agent 0', ts: T + 5000, text: 'ACH-1 follows ACH-D1.', status: 'delivered' } as PeerMessage,
  );
  const tie = mentions.decisionIssues('ACH-D1', issues).find(i => i.key === 'ACH-1')!.citations.filter(c => c.ts === T + 5000).map(c => c.key);
  assert.deepEqual(tie, ['message:tie-report', 'message:tie-key']);
  for (const id of ['ACH-D1', 'ACH-D2', 'ACH-D7', 'ACH-D40', 'ALL-D3', 'ACH-D99']) {
    const each = issues.flatMap(issue => {
      const link = mentions.issueDecisions(issue).find(link => link.id === id);
      return link ? [{ issueId: issue.id, key: issue.key, title: issue.title, citations: link.citations }] : [];
    });
    assert.deepEqual(mentions.decisionIssues(id, issues), each, id);
    if (id !== 'ACH-D99') assert.ok(each.length > 0, `${id} is cited for some issue`);
  }
});

test('the reverse lookup over 400 issues blocks the event loop well under 200 ms on a real home\'s size', { timeout: 120_000 }, () => {
  const { mentions, issues, scanned } = home({ issues: 400, messages: 2000, posts: 300, entries: 150, commits: 4500 });
  scanned.limit = 8;
  mentions.decisionIssues('ACH-D1', issues); // warm: the transcripts' first read and the JIT
  const runs = [1, 2, 3, 4, 5].map(() => {
    const started = performance.now();
    // The lookup is synchronous: its whole run is one block of the event loop.
    const found = mentions.decisionIssues('ACH-D1', issues);
    return { ms: performance.now() - started, found };
  });
  // The fastest of five: other heavy jobs on the machine slow some runs, never the lookup's own work.
  const ms = Math.min(...runs.map(r => r.ms));
  console.log(`ACH-412 bench: the reverse lookup over ${issues.length} issues took ${ms.toFixed(1)} ms (fastest of 5; all ${runs.map(r => r.ms.toFixed(0)).join(', ')})`);
  assert.ok(runs[0].found.length >= 10, `found ${runs[0].found.length} issues`);
  assert.equal(scanned.scans, 6, 'the evidence is gathered once per lookup');
  assert.ok(ms < 200, `the lookup blocked the event loop for ${ms.toFixed(1)} ms`);
});

test('a message gone from the store counts once, by its first transcript copy, even when the copies differ', () => {
  const dir = tempDir('decision-copies');
  const store = new Store(path.join(dir, 'state'));
  store.projects.set('p1', { id: 'p1', name: 'App', path: '/nowhere', code: 'ACH' } as never);
  const transcripts = path.join(dir, 'transcripts');
  fs.mkdirSync(transcripts);
  const copy = (agentId: string, text: string) => JSON.stringify({ id: `${agentId}-p1`, agentId, ts: T, kind: 'peer', text: '', peer: { id: 'gone', conversationId: 'c', fromAgentId: 'a1', fromName: 'Ada', toAgentId: 'a2', toName: 'Bo', ts: T, text } });
  // The receiver's copy was rewritten later (a redaction, a streamed edit): a different text, the same message.
  fs.writeFileSync(path.join(transcripts, 'a1.jsonl'), `${copy('a1', 'ACH-1 follows ACH-D1.')}\n`);
  fs.writeFileSync(path.join(transcripts, 'a2.jsonl'), `${copy('a2', 'ACH-1 follows ACH-D1, as agreed.')}\n`);
  const mentions = new RefMentions(store, transcripts);
  const issue = { id: 'i1', key: 'ACH-1', title: 'One', projectId: 'p1' } as SuperIssue;
  const keys = (citations: { key: string }[]) => citations.map(c => c.key);
  assert.deepEqual(keys(mentions.issueDecisions(issue)[0].citations), ['message:gone']);
  assert.deepEqual(keys(mentions.decisionIssues('ACH-D1', [issue])[0].citations), ['message:gone']);
  assert.equal(mentions.counts().get('ACH-D1'), 1);
});

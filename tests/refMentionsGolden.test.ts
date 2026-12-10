import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RefMentions } from '../server/refMentions.ts';
import type { Store } from '../server/store.ts';

// ACH-364: where each note and decision id is cited, from server/refMentions.ts, for the Rust port
// (podcode_core::ref_mentions, replayed in rust/podcode-core/src/ref_mentions_tests.rs). The inputs
// are what the Store holds (messages, each channel's posts and name, agent names) and the transcripts
// on disk; the outputs are counts() and citations(id). Regenerate with PODCODE_WRITE_GOLDEN=1.

const GOLDEN = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'ref-mentions', 'oracle.json');

const agents = [{ id: 'a1', name: 'Ada' }, { id: 'a2', name: 'Bo' }, { id: 'a3', name: 'Cy' }];
const message = (id: string, ts: number, text: string, extra: Record<string, unknown> = {}) => ({ id, ts, text, fromAgentId: 'a1', fromName: 'Ada', toAgentId: 'a2', toName: 'Bo', conversationId: `c-${id}`, status: 'delivered', ...extra });
const messages = [
  message('m1', 100, 'See ACH-D1 and ACH-D2, and ACH-D1 again.'),
  message('m2', 200, 'Handoff', { delegation: { task: 'Follow ALL-D3', acceptanceCriteria: 'ACH-N4 holds', context: 'x' } }),
  message('m3', 300, 'Done', { report: { summary: 'Per ACH-D2', evidence: 'commit abc' } }),
  message('m4', 400, 'In a channel ACH-D9', { channelId: 'ch1' }),
  message('m5', 150, 'Nothing cited'),
  message('m6', 100, 'Same ts as m1, cites ACH-D1'),
];
const post = (id: string, ts: number, text: string, extra: Record<string, unknown> = {}) => ({ id, ts, text, channelId: 'ch1', from: 'agent', agentId: 'a2', fromName: 'Bo', kind: 'post', ...extra });
const posts: [string, unknown[]][] = [
  ['ch1', [post('p1', 250, 'Post on ACH-D1'), post('p2', 260, 'User reply ACH-D2', { from: 'user', agentId: undefined, fromName: 'You', kind: 'reply' }), post('p3', 270, 'System ACH-D1', { from: 'system' }), post('p4', 280, 'Joined ACH-D1', { kind: 'join' })]],
  ['gone', [post('p5', 290, 'Old channel ACH-D2', { channelId: 'gone' })]],
];
const channels = new Map([['ch1', { id: 'ch1', name: 'release' }]]);

const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const transcripts: Record<string, string> = {
  'a1.jsonl': [
    line({ id: 'e1', kind: 'user', text: 'Please read ACH-D1', ts: 500 }),
    line({ id: 'e2', kind: 'agent', text: 'Working on ACH-D2', ts: 510 }),
    line({ id: 'e2', text: 'Working on ACH-D2 and ACH-N4', ts: 511 }),
    line({ id: 'e3', kind: 'user', text: 'From a channel ACH-D1', channel: { id: 'ch1', postId: 'p9' }, ts: 520 }),
    line({ id: 'e4', kind: 'agent', text: 'Cites ACH-D7', ts: 530 }),
    line({ id: 'e4', text: 'No longer cites anything', ts: 531 }),
    line({ id: 'e5', kind: 'agent', text: 'First nothing', ts: 540 }),
    line({ id: 'e5', text: 'Now ACH-D7', ts: 541 }),
    line({ id: 'e4', text: 'Cites ACH-D7 again', ts: 532 }),
    line({ id: 'e6', kind: 'tool', text: 'ACH-D1 from a tool', ts: 550 }),
    line({ id: 'e7', kind: 'agent', text: 'Code `ACH-D1` and https://x/ACH-D2 and path/ACH-D3 and ACH-D1.md and ACH-D10x end ACH-D1.', ts: 560 }),
    line({ id: 'e8', kind: 'agent', status: 'done', ts: 570 }),
    line({ id: 'e9', kind: 'peer', peer: message('old1', 580, 'Older message ACH-D5'), ts: 580 }),
    line({ id: 'e10', kind: 'peer', peer: message('m1', 100, 'See ACH-D1 and ACH-D2, and ACH-D1 again.'), ts: 100 }),
    line({ id: 'e11', kind: 'agent', text: 'See   ACH-D1 and ACH-D2,\nand ACH-D1 again.', ts: 590 }),
    'not json ACH-D1\n',
    '{"id":"e12","kind":"agent","text":"unfinished ACH-D1"',
  ].join(''),
  'a2.jsonl': [
    line({ id: 'f1', kind: 'agent', text: 'Same text: ACH-D1', ts: 600 }),
    line({ id: 'f2', kind: 'agent', text: 'Same text: ACH-D1', ts: 610 }),
    line({ id: 'f3', kind: 'peer', peer: message('old1', 580, 'Older message ACH-D5'), ts: 580 }),
    line({ id: 'f4', kind: 'peer', peer: message('ch', 620, 'Channel peer ACH-D1', { channelId: 'ch1' }), ts: 620 }),
  ].join(''),
  'gone-agent.jsonl': line({ id: 'g1', kind: 'agent', text: 'From a removed agent ACH-D2', ts: 630 }),
  'notes.txt': 'ACH-D1 not a transcript\n',
};
const ids = ['ACH-D1', 'ACH-D2', 'ALL-D3', 'ACH-N4', 'ACH-D5', 'ACH-D7', 'ACH-D9', 'ACH-D99'];

test('the ref-mentions golden matches what server/refMentions.ts counts and cites', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ref-mentions-'));
  try {
    for (const [name, body] of Object.entries(transcripts)) fs.writeFileSync(path.join(dir, name), body);
    const store = { messages, posts: new Map(posts), channels, agents: new Map(agents.map(a => [a.id, a])), projects: new Map([['p', { id: 'p', code: 'ACH' }]]) } as unknown as Store;
    const mentions = new RefMentions(store, dir);
    const out = {
      inputs: { agents, messages, posts: posts.map(([id, list]) => ({ id, name: channels.get(id)?.name ?? null, posts: list })), transcripts },
      counts: Object.fromEntries(mentions.counts()),
      citations: Object.fromEntries(ids.map(id => [id, mentions.citations(id)])),
      limited: mentions.citations('ACH-D1', 2),
    };
    const now = `${JSON.stringify(out, null, 2)}\n`;
    if (process.env.PODCODE_WRITE_GOLDEN === '1') {
      fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
      fs.writeFileSync(GOLDEN, now);
    }
    assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'refMentions.ts changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

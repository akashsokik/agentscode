import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { findRefIds, isCommit, queryWords, refCode, refKind, sourceLine, splitLinks } from '../shared/refs.ts';
import type { ChannelPost, Entry, PeerMessage } from '../shared/types.ts';
import type { Element, Root } from 'hast';
import { rehypeRefChips } from '../web/ui/rehypeRefChips.ts';
import { rehypeWordFade } from '../web/ui/rehypeWordFade.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

const KNOWN = new Set(['ACH-D7', 'ACH-D12', 'ACH-N1', 'XYZ-D2']);
const known = (id: string) => KNOWN.has(id);
const ids = (text: string) => findRefIds(text, known).map(m => m.id);

// ---- chip parsing -------------------------------------------------------------

test('findRefIds finds known ids in prose, with their positions', () => {
  const text = 'That goes against ACH-D7, which you decided; see ACH-N1.';
  const found = findRefIds(text, known);
  assert.deepEqual(found.map(m => m.id), ['ACH-D7', 'ACH-N1']);
  for (const m of found) assert.equal(text.slice(m.start, m.end), m.id);
  assert.deepEqual(ids('(ACH-D12) and **XYZ-D2**: done'), ['ACH-D12', 'XYZ-D2']);
  assert.deepEqual(ids('ACH-D7'), ['ACH-D7']);
  assert.deepEqual(ids('Recorded ACH-D12 replacing ACH-D7.\nNext line ACH-N1'), ['ACH-D12', 'ACH-D7', 'ACH-N1']);
});

test('findRefIds ignores unknown ids and longer ids that start like a known one', () => {
  assert.deepEqual(ids('ACH-D70 and ACH-D8 and ACH-D7x and ACH-D7-b and ACH-D7_b'), []);
  assert.deepEqual(ids('XACH-D7 and 2ACH-D7'), []);
  assert.deepEqual(ids('ACH-D07 is not ACH-D7'), ['ACH-D7']);
});

test('findRefIds does not match lower case, code, URLs, paths or anchors', () => {
  assert.deepEqual(ids('ach-d7 and Ach-D7'), []);
  assert.deepEqual(ids('run `grep ACH-D7 notes.md` first'), []);
  assert.deepEqual(ids('```\nACH-D7 in a fence\n```\nbut ACH-N1 after it'), ['ACH-N1']);
  assert.deepEqual(ids('see https://github.com/x/y/issues/ACH-D7 and http://h/ACH-N1?q=1'), []);
  assert.deepEqual(ids('www.example.com/ACH-D7'), []);
  assert.deepEqual(ids('[the decision](https://example.com#ACH-D7)'), []);
  assert.deepEqual(ids('on branch feat/ACH-D7 and docs/ACH-N1.md and #ACH-D7 and @ACH-D7'), []);
  assert.deepEqual(ids('the file ACH-D7.md'), []);
  assert.deepEqual(ids('ends with ACH-D7.'), ['ACH-D7']);
});

test('ids, links and source lines', () => {
  assert.equal(refKind('ACH-D7'), 'D');
  assert.equal(refKind('ACH-N1'), 'N');
  assert.equal(refCode('XYZ-D2'), 'XYZ');
  assert.ok(isCommit('b94cdda'));
  assert.ok(!isCommit('deadbeef'.replace(/\d/g, '')), 'all letters is a word, not a hash');
  assert.ok(!isCommit('1234567'), 'all digits is a number, not a hash');
  assert.deepEqual(splitLinks(['b94cdda', 'ach-n1', 'https://x.dev/a', ' ']), { commits: ['b94cdda'], related: ['ACH-N1'], other: ['https://x.dev/a'] });
  assert.deepEqual(queryWords('  Notariz   HANG '), ['notariz', 'hang']);
  assert.equal(sourceLine('first line\nMac builds stalled in notarization for 3 hours', ['notariz']), 'Mac builds stalled in notarization for 3 hours');
  const long = `${'word '.repeat(40)}notarization ${'more '.repeat(40)}`;
  const line = sourceLine(long, ['notariz'], 60)!;
  assert.match(line, /^\.\.\..*notarization.*\.\.\.$/);
  assert.ok(line.length <= 70);
  assert.equal(sourceLine('nothing here', ['notariz']), null);
});

// ---- fixtures --------------------------------------------------------------------

const DECISIONS = `# Decisions (ACH)

## ACH-D11  Every merge to main ships a release
- decided by: SuperAgent
- date: 2026-11-09
- why: Fast feedback.
- status: replaced by ACH-D12
- links:

Every merge to main ships.

## ACH-D12  Release from a tag; publish only with a separate yes
- decided by: You
- date: 2026-11-10
- why: Mac builds stalled in notarization for 3 hours.
- status: active
- links: b94cdda, ACH-N1, https://example.com/release

Tag first, publish with a separate yes.

## ACH-D7  No shadows anywhere
- decided by: You
- date: 2026-11-09
- why: The composer's soft shadow.
- status: active
- links:

Surfaces stay flat.
`;

const NOTES = `# Notes (ACH)

## ACH-N1  Mac notarization can hang past 3 hours
- author: Ada
- date: 2026-11-10
- added by: Ada
- links:

notarytool submit --wait has no timeout.
Poll with info instead.
`;

function writeRefs(root: string): void {
  fs.mkdirSync(path.join(root, 'ACH'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ACH', 'decisions.md'), DECISIONS);
  fs.writeFileSync(path.join(root, 'ACH', 'notes.md'), NOTES);
  fs.mkdirSync(path.join(root, 'XYZ'), { recursive: true });
  fs.writeFileSync(path.join(root, 'XYZ', 'decisions.md'), '# Decisions (XYZ)\n\n## XYZ-D2  Use the notarize script too\n- decided by: Fen\n- date: 2026-11-08\n- why:\n- status: active\n- links:\n\nSame as ACH.\n');
}

// R14-E4 (ACH-531): the mention index and the read API are the native core's, asked over HTTP
// (GET /api/refs, /api/refs/:id, /api/refs/search) on a home holding the same notes, chats, messages
// and channel posts the tests gave Store, RefMentions and NotesApi. e4-ledger.json maps each.

interface Seed { entries?: Entry[]; messages?: PeerMessage[]; channels?: { id: string; name: string }[]; posts?: Record<string, ChannelPost[]> }
type IndexEntry = { id: string; code: string; state: string; mentions: number; gist?: string; replacedBy?: string; replaces?: string; title: string };
type Citation = { who: string; where: string; open: unknown };

async function notesHome(seed: Seed = {}) {
  const t = await startRust({ seed: home => {
    writeRefs(path.join(home, 'projects'));
    const base = { engine: 'claude', worktree: null, model: '', effort: '', autonomy: 'edits', useMcp: false, status: 'idle', createdAt: 1, turns: 0, costUsd: 0, projectIds: ['p1'] };
    const agents = [['a-super', 'SuperAgent'], ['a-fen', 'Fen'], ['a-rhea', 'Rhea']].map(([id, name]) => ({ ...base, id, name, home: path.join(home, 'agents', id) }));
    fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({
      version: 1, projects: [{ id: 'p1', name: 'agent-comms-harness', path: '/x/agent-comms-harness', code: 'ACH' }], settings: { superPaused: true },
      messages: seed.messages ?? [], conversations: [], channels: seed.channels ?? [], agents,
    }));
    fs.mkdirSync(path.join(home, 'transcripts'), { recursive: true });
    for (const e of seed.entries ?? []) fs.appendFileSync(path.join(home, 'transcripts', `${e.agentId}.jsonl`), `${JSON.stringify(e)}\n`);
    fs.mkdirSync(path.join(home, 'channels'), { recursive: true });
    for (const [id, posts] of Object.entries(seed.posts ?? {})) fs.writeFileSync(path.join(home, 'channels', `${id}.jsonl`), posts.map(post => `${JSON.stringify(post)}\n`).join(''));
  } });
  const transcript = (agentId: string) => path.join(t.home, 'transcripts', `${agentId}.jsonl`);
  /** Store.appendEntry: one more line in the agent's transcript; a line with an id already there rewrites that entry. */
  const append = (e: Entry) => fs.appendFileSync(transcript(e.agentId), `${JSON.stringify(e)}\n`);
  const index = async () => (await t.http('GET', '/api/refs')).json as { projects: Record<string, unknown>[]; entries: IndexEntry[] };
  /** RefMentions.counts(): the cited ids and in how many places each. */
  const counts = async () => new Map((await index()).entries.filter(e => e.mentions > 0).map(e => [e.id, e.mentions]));
  const get = (id: string) => t.http('GET', `/api/refs/${id}`);
  const citations = async (id: string) => { const detail = (await get(id)).json as { citations: Citation[]; mentions: number }; return { citations: detail.citations, count: detail.mentions }; };
  const search = (q: string, code?: string) => t.http('GET', `/api/refs/search?q=${encodeURIComponent(q)}${code === undefined ? '' : `&code=${encodeURIComponent(code)}`}`);
  return { t, transcript, append, index, counts, get, citations, search };
}

function entry(agentId: string, id: string, kind: Entry['kind'], text: string, extra: Partial<Entry> = {}): Entry {
  return { id, agentId, ts: 1000, kind, text, ...extra };
}

function message(id: string, from: string, fromName: string, to: string, toName: string, text: string, extra: Partial<PeerMessage> = {}): PeerMessage {
  return { id, conversationId: `c-${id}`, fromAgentId: from, fromName, toAgentId: to, toName, text, expectsReply: true, ts: 2000, status: 'delivered', ...extra };
}

// ---- mention indexing ---------------------------------------------------------

test('mentions count chats, messages, handoffs and channel posts, and not tool output', async () => {
  const h = await notesHome({
    entries: [
      entry('a-super', 'e1', 'agent', 'That would go against ACH-D7.'),
      entry('a-super', 'e2', 'user', 'Can we bring back ACH-D7 shadows?'),
      entry('a-super', 'e3', 'tool', 'ref_get ACH-D7 ACH-D12', { tool: { name: 'ref_get' } as Entry['tool'] }),
    ],
    messages: [
      message('m1', 'a-fen', 'Fen', 'a-rhea', 'Rhea', 'The border is a stroke now, per ACH-D7.'),
      message('m2', 'a-super', 'SuperAgent', 'a-fen', 'Fen', 'Handing off', {
        delegation: { kind: 'implementation', task: 'Re-run the Mac build, see ACH-N1', acceptanceCriteria: 'Green', context: '' } as PeerMessage['delegation'],
      }),
    ],
    channels: [{ id: 'ch1', name: 'release' }],
    posts: { ch1: [
      { id: 'p1', channelId: 'ch1', ts: 3000, from: 'agent', agentId: 'a-fen', fromName: 'Fen', kind: 'post', text: 'Recorded ACH-D12 replacing ACH-D11.', to: [] } as ChannelPost,
      { id: 'p2', channelId: 'ch1', ts: 3001, from: 'system', fromName: 'PodCode', kind: 'event', text: 'ACH-D7 event', to: [] } as ChannelPost,
    ] },
  });
  try {
    const counts = await h.counts();
    assert.equal(counts.get('ACH-D7'), 3, 'two chat entries and one message; the tool call does not count');
    assert.equal(counts.get('ACH-N1'), 1, 'the handoff task counts');
    assert.equal(counts.get('ACH-D12'), 1);
    assert.equal(counts.get('ACH-D11'), 1);
    const { citations, count } = await h.citations('ACH-D7');
    assert.equal(count, 3);
    assert.deepEqual(citations.map(c => `${c.who} ${c.where}`).sort(), ['Fen to Rhea', 'SuperAgent in your chat', 'You to SuperAgent']);
    const handoff = (await h.citations('ACH-N1')).citations[0];
    assert.equal(handoff.where, 'to Fen, handoff');
    assert.deepEqual(handoff.open, { kind: 'comms', conversationId: 'c-m2' });
    assert.deepEqual((await h.citations('ACH-D12')).citations[0].open, { kind: 'channel', channelId: 'ch1' });
  } finally { await h.t.stop(); }
});

test('a rewritten entry replaces what it cited, and new lines are read incrementally', async () => {
  const h = await notesHome({ entries: [entry('a-fen', 'e1', 'agent', 'Working on ACH-D7')] });
  try {
    assert.equal((await h.counts()).get('ACH-D7'), 1);
    // Streaming rewrites the same entry: the id it cited is gone, another one is there.
    h.append(entry('a-fen', 'e1', 'agent', 'Actually this is ACH-N1'));
    let counts = await h.counts();
    assert.equal(counts.get('ACH-D7'), undefined);
    assert.equal(counts.get('ACH-N1'), 1);
    // A line that only updates meta keeps what the entry cites.
    fs.appendFileSync(h.transcript('a-fen'), `${JSON.stringify({ id: 'e1', agentId: 'a-fen', meta: { durationMs: 5 } })}\n`);
    assert.equal((await h.counts()).get('ACH-N1'), 1);
    h.append(entry('a-fen', 'e2', 'agent', 'And ACH-D7 again'));
    counts = await h.counts();
    assert.equal(counts.get('ACH-D7'), 1);
    assert.equal(counts.get('ACH-N1'), 1);
    // Rewritten to cite nothing at all: it no longer counts.
    h.append(entry('a-fen', 'e1', 'agent', 'Never mind'));
    assert.equal((await h.counts()).get('ACH-N1'), undefined);
  } finally { await h.t.stop(); }
});

test('a citation is counted once: channel prompts, peer copies and channel replies', async () => {
  // A message both parties' chats copy, and one older than state.json keeps.
  const live = message('m1', 'a-fen', 'Fen', 'a-rhea', 'Rhea', 'Review per ACH-N1');
  const old = message('m0', 'a-rhea', 'Rhea', 'a-fen', 'Fen', 'Old note on ACH-N1');
  const h = await notesHome({
    // The user posts in a channel; the agent's chat gets the same prompt marked with the channel.
    channels: [{ id: 'ch1', name: 'test' }],
    posts: { ch1: [
      { id: 'p1', channelId: 'ch1', ts: 1, from: 'user', fromName: 'You', kind: 'post', text: 'Is ACH-D7 still right?', to: [] } as ChannelPost,
      { id: 'p2', channelId: 'ch1', ts: 2, from: 'agent', agentId: 'a-fen', fromName: 'Fen', kind: 'reply', inReplyTo: 'p1', threadId: 'p1', text: 'Yes, ACH-D7 holds.', to: [] } as ChannelPost,
    ] },
    entries: [
      entry('a-fen', 'u1', 'user', 'Is ACH-D7 still right?', { channel: { id: 'ch1', postId: 'p1' } }),
      // Its reply is in its chat and posted to the thread.
      entry('a-fen', 'r1', 'agent', 'Yes, ACH-D7 holds.'),
      ...['a-fen', 'a-rhea'].flatMap(who => [entry(who, `peer:${live.id}`, 'peer', live.text, { peer: live }), entry(who, `peer:${old.id}`, 'peer', old.text, { peer: old })]),
    ],
    messages: [live],
  });
  try {
    const counts = await h.counts();
    assert.equal(counts.get('ACH-D7'), 2, 'the user post and the reply, once each');
    assert.equal(counts.get('ACH-N1'), 2, 'the live message and the old one, once each');
  } finally { await h.t.stop(); }
});

test('a transcript that was rewritten smaller is read again from the start', async () => {
  const h = await notesHome({ entries: [entry('a-fen', 'e1', 'agent', 'ACH-D7 and a lot more text to make the file longer than the next one')] });
  try {
    assert.equal((await h.counts()).get('ACH-D7'), 1);
    fs.writeFileSync(h.transcript('a-fen'), `${JSON.stringify(entry('a-fen', 'e9', 'agent', 'ACH-N1'))}\n`);
    const counts = await h.counts();
    assert.equal(counts.get('ACH-D7'), undefined);
    assert.equal(counts.get('ACH-N1'), 1);
    fs.rmSync(h.transcript('a-fen'));
    assert.equal((await h.counts()).size, 0);
  } finally { await h.t.stop(); }
});

// ---- read API ----------------------------------------------------------------------

test('the index lists projects and entries with state, replaces and mention counts', async () => {
  const h = await notesHome({ entries: [entry('a-super', 'e1', 'agent', 'Per ACH-D7 and ACH-D7 again')] });
  try {
    const index = await h.index();
    const ach = index.projects.find(p => p.code === 'ACH')!;
    assert.deepEqual(ach, { code: 'ACH', name: 'agent-comms-harness', projectId: 'p1', decisions: 2, notes: 1, replaced: 1 });
    assert.equal(index.projects.find(p => p.code === 'XYZ')?.name, 'XYZ', 'a folder with no project reads by its code');
    assert.ok(index.projects.some(p => p.code === 'ALL' && p.name === 'All projects'));
    const byId = new Map(index.entries.map(e => [e.id, e]));
    assert.equal(byId.get('ACH-D11')?.state, 'replaced');
    assert.equal(byId.get('ACH-D11')?.replacedBy, 'ACH-D12');
    assert.equal(byId.get('ACH-D12')?.replaces, 'ACH-D11');
    assert.equal(byId.get('ACH-D12')?.state, 'active');
    assert.equal(byId.get('ACH-N1')?.state, 'note');
    assert.equal(byId.get('ACH-D7')?.mentions, 1, 'one entry citing it twice is one place');
    assert.equal(byId.get('ACH-D7')?.gist, 'Surfaces stay flat.');
    // Within a project: decisions newest first, then notes.
    assert.deepEqual(index.entries.filter(e => e.code === 'ACH').map(e => e.id), ['ACH-D12', 'ACH-D11', 'ACH-D7', 'ACH-N1']);
  } finally { await h.t.stop(); }
});

test('get returns the whole entry with its links split and its citations', async () => {
  const h = await notesHome({ messages: [message('m1', 'a-fen', 'Fen', 'a-rhea', 'Rhea', 'Done per ACH-D12.')] });
  try {
    const detail = (await h.get('ach-d12')).json;
    assert.equal(detail.id, 'ACH-D12');
    assert.equal(detail.body, 'Tag first, publish with a separate yes.');
    assert.equal(detail.why, 'Mac builds stalled in notarization for 3 hours.');
    assert.deepEqual(detail.commits, ['b94cdda']);
    assert.deepEqual(detail.related, ['ACH-N1']);
    assert.deepEqual(detail.otherLinks, ['https://example.com/release']);
    assert.equal(detail.replaces, 'ACH-D11');
    assert.equal(detail.mentions, 1);
    assert.equal(detail.citations[0].who, 'Fen');
    assert.equal(detail.addedBy, undefined, 'a hand-written entry has no added-by');
    assert.equal((await h.get('ACH-N1')).json.addedBy, 'Ada', 'added-by, recorded by PodCode, comes through');
    const missing = await h.get('ACH-D99');
    assert.equal(missing.status, 404);
    assert.match(missing.json.error, /no note or decision ACH-D99/);
    const nonsense = await h.get('nonsense');
    assert.equal(nonsense.status, 400);
    assert.match(nonsense.json.error, /Give an id/);
  } finally { await h.t.stop(); }
});

test('search matches titles and text, gives the source line, and searches every project', async () => {
  const h = await notesHome();
  try {
    type Hit = { entry: { id: string }; field: string; line: string };
    const hits = async (q: string, code?: string) => (await h.search(q, code)).json.hits as Hit[];
    const inAch = await hits('notariz', 'ACH');
    assert.deepEqual(inAch.map(hit => [hit.entry.id, hit.field]), [['ACH-N1', 'title'], ['ACH-D12', 'why']]);
    assert.equal(inAch[1].line, 'Mac builds stalled in notarization for 3 hours.');
    const body = await hits('poll info', 'ACH');
    assert.deepEqual(body.map(hit => [hit.entry.id, hit.field, hit.line]), [['ACH-N1', 'body', 'Poll with info instead.']]);
    assert.deepEqual(await hits('gradient', 'ACH'), []);
    assert.deepEqual(await hits('notarize script', 'ACH'), [], 'XYZ is another project');
    assert.deepEqual((await hits('notarize script')).map(hit => hit.entry.id), ['XYZ-D2']);
    assert.deepEqual(await hits('   '), []);
    const refused = await h.search('x', 'not a code');
    assert.equal(refused.status, 400);
    assert.match(refused.json.error, /Not a project code/);
  } finally { await h.t.stop(); }
});

test('the HTTP routes read the notes and never change them', async () => {
  const h = await notesHome();
  try {
    const file = path.join(h.t.home, 'projects', 'ACH', 'decisions.md');
    const before = fs.readFileSync(file, 'utf8');
    const index = (await h.t.http('GET', '/api/refs')).json as { entries: { id: string }[] };
    assert.ok(index.entries.some(e => e.id === 'ACH-D7'));
    assert.equal((await h.get('ACH-N1')).json.title, 'Mac notarization can hang past 3 hours');
    assert.equal((await h.get('ACH-N9')).status, 404);
    const search = (await h.search('shadows', 'ACH')).json as { hits: { entry: { id: string } }[] };
    assert.deepEqual(search.hits.map(hit => hit.entry.id), ['ACH-D7']);
    for (const method of ['POST', 'PATCH', 'DELETE', 'PUT']) {
      const res = await h.t.http(method, '/api/refs/ACH-D7', method === 'DELETE' ? undefined : {});
      assert.equal(res.status, 404, `${method} has no route`);
    }
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  } finally { await h.t.stop(); }
});

// ---- chips in rendered Markdown ------------------------------------------------------

const el = (tagName: string, children: Element['children'], properties: Element['properties'] = {}): Element => ({ type: 'element', tagName, properties, children });
const txt = (value: string) => ({ type: 'text' as const, value });

test('rehypeRefChips turns known ids in prose into chips, never in code or links', () => {
  const p = el('p', [txt('Per ACH-D7 and ACH-D70, see '), el('code', [txt('ACH-D7')]), txt(' or '), el('a', [txt('ACH-N1')], { href: 'https://x/ACH-N1' }), el('strong', [txt('ACH-N1')])]);
  const pre = el('pre', [el('code', [txt('ACH-D7')])]);
  const tree: Root = { type: 'root', children: [p, pre] };
  rehypeRefChips({ known })(tree);
  const chips: string[] = [];
  const walk = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== 'element') continue;
      if (typeof child.properties.dataRef === 'string') chips.push(child.properties.dataRef);
      walk(child);
    }
  };
  walk(tree);
  assert.deepEqual(chips, ['ACH-D7', 'ACH-N1'], 'the one in prose and the one in bold; not in code, a link or a fence');
  assert.deepEqual(p.children.slice(0, 3).map(c => (c.type === 'text' ? c.value : (c as Element).properties.dataRef)), ['Per ', 'ACH-D7', ' and ACH-D70, see ']);
  assert.deepEqual((pre.children[0] as Element).children, [txt('ACH-D7')]);
});

test('word fading keeps a chip whole, as one word', () => {
  const tree: Root = { type: 'root', children: [el('p', [txt('See ACH-D7 now')])] };
  rehypeRefChips({ known })(tree);
  rehypeWordFade()(tree);
  const p = tree.children[0] as Element;
  const chip = p.children.find((c): c is Element => c.type === 'element' && c.properties.dataRef === 'ACH-D7')!;
  assert.ok('dataWordFade' in chip.properties, 'the chip fades in as one unit');
  assert.deepEqual(chip.children, [txt('ACH-D7')], 'its text is not split into word spans');
});

test('every way a note is added tells the app to read the notes again: note_add, decision_add and a lesson', async () => {
  const t = await startRust();
  try {
    await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
    const web = await t.api.addProject({ path: t.dir('acme-core-web') });
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'antigravity', projectId: web.id, worktree: false });
    const sup = await t.api.createSuper();
    const events = await t.ws();
    const refsEvents = () => events.messages.filter(e => e?.type === 'refs').length;
    await t.api.send(sup.id, 'Run the team.');
    const lead = await t.engines.nextTurn({ text: 'Run the team.' });
    const request = (await t.api.comms(lead.token!, 'delegate_task', { to_agent_id: ada.id, kind: 'implementation', task: 'Do it.', acceptance_criteria: 'Done.' })).json as PeerMessage;
    const worker = await t.engines.nextTurn({ engine: 'agy' });
    const as = async (tool: string, args: Record<string, unknown>) => {
      const answer = await t.api.comms(worker.token!, tool, args);
      assert.equal(answer.status, 200, `${tool}: ${answer.text}`);
      await new Promise(resolve => setTimeout(resolve, 200));
    };
    const start = refsEvents();
    await as('note_add', { project: 'ALL', title: 'A note', body: 'Text.' });
    assert.equal(refsEvents(), start + 1);
    await as('decision_add', { project: 'ALL', title: 'A decision', decision: 'Do it.', why: 'Because.', decided_by: 'You' });
    assert.equal(refsEvents(), start + 2);
    await as('report_result', { message_id: request.id, outcome: 'done', summary: 'Built it.', evidence: 'ok', lesson: 'Lessons refresh the Notes tab too.' });
    assert.equal(refsEvents(), start + 3, 'a lesson saved with a report');
    const index = (await t.http('GET', '/api/refs')).json as { entries: { title: string }[] };
    assert.ok(index.entries.some(e => e.title.startsWith('Lesson: Lessons refresh')));
    events.socket.close();
  } finally { await t.stop(); }
});

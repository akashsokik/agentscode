import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelPost } from '../shared/types.ts';
import { answeringInThread } from '../server/comms/threads.ts';
import { harness, projectDir, settle } from './helpers.ts';

// ACH-191: several members answer one thread in parallel. Each reply attaches to the post that started
// its turn (thread id and replyTo kept), whatever order they finish in; a member who starts while others
// are answering is told who, in one line; and a turn sees the thread as it is when it starts, replies
// that landed in parallel included.

async function team() {
  const h = harness();
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id, role: 'lead' });
  const bo = await h.manager.create({ name: 'Bo', engine: 'claude', projectId: web.id });
  const cy = await h.manager.create({ name: 'Cy', engine: 'claude', projectId: web.id });
  const channel = h.manager.createChannel({ name: 'plan', memberIds: [ada.id, bo.id, cy.id] });
  const posts = () => h.manager.channelPosts(channel.id);
  const post = (id: string) => posts().find(p => p.id === id)!;
  const replyTo = (id: string, name: string) => posts().find(p => p.inReplyTo === id && p.fromName === name && p.kind === 'reply');
  const tool = (agentId: string, name: string, args: Record<string, unknown>) => h.manager.commsTool(h.runner(agentId).ctx.commsToken!, name, args) as Promise<Record<string, unknown>>;
  return { ...h, ada, bo, cy, channel, posts, post, replyTo, tool };
}

test('members mentioned together answer in parallel, each told who else is answering, and each reply lands on its own post', async t => {
  const h = await team();
  t.after(() => h.manager.shutdown());
  const kickoff = h.manager.postToChannel(h.channel.id, '@Ada plan the release with Bo and Cy', [h.ada.id]);
  const ask = await h.tool(h.ada.id, 'post_to_channel', { channel: h.channel.id, text: 'Bo, Cy: which parts do you take?', mention_agent_ids: [h.bo.id, h.cy.id] }) as { post_id: string };
  await settle();
  const bo = h.runner(h.bo.id);
  const cy = h.runner(h.cy.id);
  // Neither waits for the other.
  assert.equal(bo.sent.length, 1);
  assert.equal(cy.sent.length, 1);
  assert.deepEqual(h.post(ask.post_id).to.map(d => [d.name, d.status]), [['Bo', 'working'], ['Cy', 'working']]);
  // Bo started first, with Cy still queued; Cy started with Bo already working.
  assert.match(bo.sent[0].text, /\nAlso answering in this thread right now: Cy \(queued, on the same post\)\. Each reply is posted here as it finishes; do your own part without waiting for theirs or repeating it\.\n/);
  assert.match(cy.sent[0].text, /\nAlso answering in this thread right now: Bo \(working, on the same post\)\./);
  assert.doesNotMatch(cy.sent[0].text, /Ada \((working|queued)/, 'the asker, mid-turn on the kickoff, is not listed: she asked'); 

  // Cy finishes first; Bo after. Each reply goes to the post that started its turn, in the kickoff's thread.
  cy.complete(true, 'Cy: I take the API.');
  await settle();
  bo.complete(true, 'Bo: I take the UI.');
  await settle();
  for (const name of ['Cy', 'Bo']) {
    const reply = h.replyTo(ask.post_id, name)!;
    assert.ok(reply, `${name} replied`);
    assert.equal(reply.threadId, kickoff.id);
    assert.deepEqual(reply.to.map(d => d.name), ['Ada'], `${name}'s answer goes back to the asker`);
  }
  assert.deepEqual(h.post(ask.post_id).to.map(d => d.status), ['replied', 'replied']);

  // Ada hears Cy first, in a turn that started on Cy's reply: she is told Bo is still answering her post.
  const ada = h.runner(h.ada.id);
  ada.complete(true, 'Asked them both.');
  await settle();
  const cyReply = h.replyTo(ask.post_id, 'Cy')!;
  assert.equal(ada.sent[1].task?.channelPostId, cyReply.id);
  assert.match(ada.sent[1].text, /Cy answered your earlier mention/);
  // Bo's reply landed before Ada's turn started, so she sees it, marked, and nobody is left answering.
  assert.match(ada.sent[1].text, /Bo \(reply\): Bo: I take the UI\. \(post id [^)]+\) \[posted after the message you are answering\]/);
  assert.doesNotMatch(ada.sent[1].text, /Also answering in this thread/);
  // In her turn on Cy's reply, a new ask to Bo goes under her own ask, not under Cy's reply (the crossing
  // the planning thread showed); one to Cy, or a note naming nobody, stays on Cy's reply.
  const toBo = await h.tool(h.ada.id, 'post_to_channel', { channel: h.channel.id, text: 'Bo, the docs too?', mention_agent_ids: [h.bo.id] }) as { post_id: string };
  assert.equal(h.post(toBo.post_id).inReplyTo, ask.post_id);
  assert.equal(h.post(toBo.post_id).threadId, kickoff.id);
  const toCy = await h.tool(h.ada.id, 'post_to_channel', { channel: h.channel.id, text: 'Cy, which endpoints first?', mention_agent_ids: [h.cy.id] }) as { post_id: string };
  assert.equal(h.post(toCy.post_id).inReplyTo, cyReply.id);
  const note = await h.tool(h.ada.id, 'post_to_channel', { channel: h.channel.id, text: 'Noting the split.' }) as { post_id: string };
  assert.equal(h.post(note.post_id).inReplyTo, cyReply.id);
  const pinned = await h.tool(h.ada.id, 'post_to_channel', { channel: h.channel.id, text: 'Bo, on Cy\'s point:', mention_agent_ids: [h.bo.id], thread_id: cyReply.id }) as { post_id: string };
  assert.equal(h.post(pinned.post_id).inReplyTo, cyReply.id, 'a thread_id given is kept');
  ada.complete(true, 'Cy has the API.');
  await settle();
  assert.equal(h.replyTo(cyReply.id, 'Ada')?.threadId, kickoff.id, 'Ada\'s answer to Cy attaches to Cy\'s reply');
});

test('a follow-up to a busy member is answered on the follow-up, and its turn sees what landed meanwhile', async t => {
  const h = await team();
  t.after(() => h.manager.shutdown());
  const kickoff = h.manager.postToChannel(h.channel.id, '@Ada plan the release', [h.ada.id]);
  const ask = await h.tool(h.ada.id, 'post_to_channel', { channel: h.channel.id, text: 'Bo, your part?', mention_agent_ids: [h.bo.id] }) as { post_id: string };
  await settle();
  // While Bo is still on the first ask, Ada follows up in the same thread.
  const follow = await h.tool(h.ada.id, 'post_to_channel', { channel: h.channel.id, text: 'Bo, the docs too?', mention_agent_ids: [h.bo.id] }) as { post_id: string };
  await settle();
  const bo = h.runner(h.bo.id);
  assert.equal(bo.sent.length, 1, 'one turn at a time for Bo');
  assert.deepEqual(h.post(follow.post_id).to.map(d => d.status), ['queued']);
  bo.complete(true, 'Bo: the UI.');
  await settle();
  assert.equal(h.replyTo(ask.post_id, 'Bo')?.text, 'Bo: the UI.', 'the first answer is on the first ask');
  assert.equal(bo.sent.length, 2);
  assert.equal(bo.sent[1].task?.channelPostId, follow.post_id);
  // Its own earlier answer, posted after the follow-up was written, is in the thread it sees.
  assert.match(bo.sent[1].text, /Bo \(reply\): Bo: the UI\. .*\[posted after the message you are answering\]/);
  assert.doesNotMatch(bo.sent[1].text, /Ada: Bo, your part\?.*\[posted after/, 'what came before is not marked');
  bo.complete(true, 'Bo: docs too.');
  await settle();
  const second = h.replyTo(follow.post_id, 'Bo')!;
  assert.equal(second.text, 'Bo: docs too.');
  assert.equal(second.threadId, kickoff.id);
  assert.equal(h.posts().filter(p => p.fromName === 'Bo' && p.kind === 'reply').length, 2, 'one reply per post, none crossed');
});

test('user posts: a follow-up while one member is busy and another still answers; out-of-order finishes stay on their posts', async t => {
  const h = await team();
  t.after(() => h.manager.shutdown());
  const first = h.manager.postToChannel(h.channel.id, '@Bo @Cy split the release notes', [h.bo.id, h.cy.id]);
  const bo = h.runner(h.bo.id);
  const cy = h.runner(h.cy.id);
  // The post already names the others, so no extra line for them.
  assert.match(bo.sent[0].text, /to you and Cy/);
  assert.doesNotMatch(bo.sent[0].text, /Also answering/);
  const follow = h.manager.postToChannel(h.channel.id, '@Bo and add the migration note', [h.bo.id], first.id);
  assert.equal(follow.threadId, first.id);
  // Bo's turns run in order; the follow-up's prompt was built as it was posted, with Cy still answering the first post.
  bo.complete(true, 'Bo: half of the notes.');
  await settle();
  assert.equal(bo.sent[1].task?.channelPostId, follow.id);
  assert.match(bo.sent[1].text, new RegExp(`Also answering in this thread right now: Cy \\(working, on the user's post ${first.id}\\)\\.`));
  // Cy finishes last.
  bo.complete(true, 'Bo: migration note added.');
  cy.complete(true, 'Cy: the other half.');
  await settle();
  assert.equal(h.replyTo(first.id, 'Bo')?.text, 'Bo: half of the notes.');
  assert.equal(h.replyTo(follow.id, 'Bo')?.text, 'Bo: migration note added.');
  assert.equal(h.replyTo(first.id, 'Cy')?.text, 'Cy: the other half.');
  for (const reply of h.posts().filter(p => p.kind === 'reply')) assert.equal(reply.threadId, first.id);
  assert.deepEqual(h.post(first.id).to.map(d => d.status), ['replied', 'replied']);
  assert.deepEqual(h.post(follow.id).to.map(d => d.status), ['replied']);
});

const post = (over: Partial<ChannelPost>): ChannelPost => ({ id: 'p', channelId: 'c', ts: 1, from: 'agent', fromName: 'X', kind: 'post', text: '', to: [], ...over } as ChannelPost);

test('answeringInThread: queued or working deliveries in the thread, once each, working first, never yourself', () => {
  const list = [
    post({ id: 'root', to: [{ agentId: 'a', name: 'Ada', status: 'replied' }, { agentId: 'b', name: 'Bo', status: 'queued' }] }),
    post({ id: 'r1', threadId: 'root', to: [{ agentId: 'b', name: 'Bo', status: 'working' }, { agentId: 's', name: 'Me', status: 'working' }] }),
    post({ id: 'r2', threadId: 'root', to: [{ agentId: 'c', name: 'Cy', status: 'queued' }, { agentId: 'd', name: 'Dee', status: 'failed' }] }),
    post({ id: 'other', to: [{ agentId: 'e', name: 'Eli', status: 'working' }] }),
    post({ id: 'o1', threadId: 'other', to: [{ agentId: 'f', name: 'Fay', status: 'working' }] }),
  ];
  const me = new Set(['s']);
  assert.deepEqual(answeringInThread(list, 'root', me).map(a => [a.name, a.status, a.post.id]), [['Bo', 'working', 'r1'], ['Cy', 'queued', 'r2']]);
  assert.deepEqual(answeringInThread(list, 'root', me, new Set(['r2'])).map(a => a.name), ['Bo']);
  assert.deepEqual(answeringInThread(list, 'root', new Set(['s', 'b'])).map(a => a.name), ['Cy'], 'the asker is left out');
  assert.deepEqual(answeringInThread(list, 'other', me).map(a => a.name), ['Eli', 'Fay']);
  assert.deepEqual(answeringInThread(list, 'missing', me), []);
});

/** The prompt's thread section: the lines from "Thread <root>, root and replies" up to the next blank or non-post line. */
function threadSection(prompt: string): string[] {
  const lines = prompt.split('\n');
  const start = lines.findIndex(l => /^Thread \S+, root and replies/.test(l));
  if (start === -1) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) { if (!/^(\[|\()/.test(l)) break; out.push(l); }
  return out;
}

test('ACH-196: a turn on a reply does not list that reply again in its thread section; its siblings are there', async t => {
  const h = await team();
  t.after(() => h.manager.shutdown());
  const root = h.manager.postToChannel(h.channel.id, 'Release plan', []);
  const earlier = h.manager.postToChannel(h.channel.id, 'Earlier note in the thread', [], root.id);
  // The user asks Bo in the thread: Bo's turn starts on this post.
  const ask = h.manager.postToChannel(h.channel.id, '@Bo which part do you take?', [h.bo.id], root.id);
  await settle();
  const prompt = h.runner(h.bo.id).sent.at(-1)!.text;
  const section = threadSection(prompt);
  assert.ok(section.some(l => l.includes(`(post id ${root.id})`)), 'the root');
  assert.ok(section.some(l => l.includes(`(post id ${earlier.id})`)), 'an earlier reply');
  assert.ok(!section.some(l => l.includes(`(post id ${ask.id})`)), 'not the post being answered: the prompt shows it as the message');
  assert.match(prompt, /which part do you take\?/, 'which is still in the prompt, once, as the message');
});

test('ACH-196: a long thread keeps its root and newest replies, and says how many earlier ones are not shown', async t => {
  const h = await team();
  t.after(() => h.manager.shutdown());
  const root = h.manager.postToChannel(h.channel.id, 'Long thread', []);
  for (let n = 1; n <= 25; n++) h.manager.postToChannel(h.channel.id, `Note ${n}`, [], root.id);
  h.manager.postToChannel(h.channel.id, '@Bo sum it up', [h.bo.id], root.id);
  await settle();
  const section = threadSection(h.runner(h.bo.id).sent.at(-1)!.text);
  assert.ok(section[0].includes(`(post id ${root.id})`), 'the root first');
  assert.equal(section[1], `(6 earlier replies not shown; read_channel with thread ${root.id} reads them.)`);
  assert.equal(section.length, 2 + 19, 'root, the note line, the newest 19 replies');
  assert.match(section.at(-1)!, /Note 25/);
  assert.doesNotMatch(section.join('\n'), /Note 6 /);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelPost } from '../shared/types.ts';
import { startRust, type Target } from './contract/target.ts';
import type { StubTurn } from './contract/engine/hub.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-191: several members answer one thread in parallel. Each reply attaches to the post that started
// its turn (thread id and replyTo kept), whatever order they finish in; a member who starts while others
// are answering is told who, in one line; and a turn sees the thread as it is when it starts, replies
// that landed in parallel included.
// ACH-556 (R14 final): the same assertions against the Rust core alone. Posts go over HTTP, the agents'
// tools over POST /api/comms with their own tokens, and each agent's turns are the stub engine's.
// answeringInThread's own vectors run in podcode-core (state::channels tests).

type Agent = { id: string; name: string };

/** What the old harness's fake runner gave for one agent: the prompts it was sent, in order, and ending its turn. */
class Runner {
  private readonly target: Target;
  private readonly agent: Agent;
  private readonly rig: Rig;
  constructor(target: Target, agent: Agent, rig: Rig) { this.target = target; this.agent = agent; this.rig = rig; }
  private turns(): StubTurn[] { return this.rig.turnsOf(this.agent); }
  /** The prompts so far, once the agent has at least `count` turns. */
  async sent(count = 0): Promise<{ text: string }[]> {
    await until(async () => { await this.rig.learn(); return this.turns().length >= count; }, `${this.agent.name}'s turn ${count}`);
    return this.turns().map(turn => ({ text: turn.prompt }));
  }
  /** The task of the turn running now (manager's runner.sent[i].task), read from the state. */
  async task(): Promise<{ channelPostId?: string } | null> {
    const state = await this.target.api.state();
    return state.agents.find((a: Agent) => a.id === this.agent.id).currentTask ?? null;
  }
  get token(): string {
    const token = this.turns()[0]?.token;
    assert.ok(token, `${this.agent.name} has a turn with its comms token`);
    return token;
  }
  /** Ends the running turn with `reply`, then waits for the server to settle. */
  async complete(reply: string): Promise<void> {
    const turn = this.turns().find(t => !t.ended);
    assert.ok(turn, `${this.agent.name} has a turn running`);
    await turn.complete(reply);
    await this.target.idle();
  }
}

async function until(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await done()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out waiting for ${what}.`);
}

class Rig {
  private readonly target: Target;
  private readonly names: string[];
  private readonly tokens = new Map<string, string>();
  constructor(target: Target, names: string[]) { this.target = target; this.names = names; }
  /** Whose each new comms token is: list_agents names every teammate but the caller. */
  async learn(): Promise<void> {
    const known = new Set(this.tokens.values());
    for (const turn of this.target.engines.turns) {
      if (!turn.token || known.has(turn.token)) continue;
      known.add(turn.token);
      const answer = await this.target.api.comms(turn.token, 'list_agents', {});
      assert.equal(answer.status, 200, answer.text);
      const listed = ((answer.json?.podcodeMidTurnMail ? answer.json.result : answer.json) as { name: string }[]).map(a => a.name);
      const self = this.names.filter(name => !listed.includes(name));
      assert.equal(self.length, 1, `one member is the caller: ${listed}`);
      this.tokens.set(self[0], turn.token);
    }
  }
  /** An agent's turns, in order (its token is its own for the whole run). */
  turnsOf(agent: Agent): StubTurn[] {
    const token = this.tokens.get(agent.name);
    return token ? this.target.engines.turns.filter(turn => turn.token === token) : [];
  }
}

async function team() {
  const target = await startRust();
  await target.api.settings({ superPaused: true });
  const web = await target.api.addProject({ path: target.dir('web') });
  const create = (name: string, role?: string) => target.api.createAgent({ name, engine: 'claude', projectId: web.id, worktree: false, ...(role ? { role } : {}) }) as Promise<Agent>;
  const ada = await create('Ada', 'lead');
  const bo = await create('Bo');
  const cy = await create('Cy');
  const channel = await target.api.createChannel({ name: 'plan', memberIds: [ada.id, bo.id, cy.id] });
  const rig = new Rig(target, ['Ada', 'Bo', 'Cy']);
  const posts = () => target.api.channelPosts(channel.id) as Promise<ChannelPost[]>;
  const post = async (id: string) => (await posts()).find(p => p.id === id)!;
  const replyTo = async (id: string, name: string) => (await posts()).find(p => p.inReplyTo === id && p.fromName === name && p.kind === 'reply');
  const runner = (agent: Agent) => new Runner(target, agent, rig);
  const tool = async (agent: Agent, name: string, args: Record<string, unknown>) => {
    const answer = await target.api.comms(runner(agent).token, name, args);
    assert.equal(answer.status, 200, `${name}: ${answer.text}`);
    const result = answer.json?.podcodeMidTurnMail ? answer.json.result : answer.json;
    await target.idle();
    return result as Record<string, unknown>;
  };
  /** manager.postToChannel: the user's post, then the server settled. */
  const say = async (text: string, mentions: string[], threadId?: string) => {
    const made = await target.api.post(channel.id, { text, mentions, ...(threadId ? { threadId } : {}) }) as ChannelPost;
    await target.idle();
    return made;
  };
  return { target, ada, bo, cy, channel, posts, post, replyTo, tool, say, runner };
}

test('members mentioned together answer in parallel, each told who else is answering, and each reply lands on its own post', async () => {
  const h = await team();
  try {
  const kickoff = await h.say('@Ada plan the release with Bo and Cy', [h.ada.id]);
  const ada = h.runner(h.ada);
  await ada.sent(1);
  const ask = await h.tool(h.ada, 'post_to_channel', { channel: h.channel.id, text: 'Bo, Cy: which parts do you take?', mention_agent_ids: [h.bo.id, h.cy.id] }) as { post_id: string };
  const bo = h.runner(h.bo);
  const cy = h.runner(h.cy);
  const boSent = await bo.sent(1);
  const cySent = await cy.sent(1);
  // Neither waits for the other.
  assert.equal(boSent.length, 1);
  assert.equal(cySent.length, 1);
  assert.deepEqual((await h.post(ask.post_id)).to.map(d => [d.name, d.status]), [['Bo', 'working'], ['Cy', 'working']]);
  // Bo started first, with Cy still queued; Cy started with Bo already working.
  assert.match(boSent[0].text, /\nAlso answering in this thread right now: Cy \(queued, on the same post\)\. Each reply is posted here as it finishes; do your own part without waiting for theirs or repeating it\.\n/);
  // Bo's turn started with its mention, so Cy reads it as working (ACH-557).
  assert.match(cySent[0].text, /\nAlso answering in this thread right now: Bo \(working, on the same post\)\./);
  assert.doesNotMatch(cySent[0].text, /Ada \((working|queued)/, 'the asker, mid-turn on the kickoff, is not listed: she asked'); 

  // Cy finishes first; Bo after. Each reply goes to the post that started its turn, in the kickoff's thread.
  await cy.complete('Cy: I take the API.');
  await bo.complete('Bo: I take the UI.');
  for (const name of ['Cy', 'Bo']) {
    // idle() can return before the host's turn end reaches the core under load (ACH-N399, ACH-597).
    await until(async () => Boolean(await h.replyTo(ask.post_id, name)), `${name}'s reply on the ask`);
    const reply = (await h.replyTo(ask.post_id, name))!;
    assert.ok(reply, `${name} replied`);
    assert.equal(reply.threadId, kickoff.id);
    assert.deepEqual(reply.to.map(d => d.name), ['Ada'], `${name}'s answer goes back to the asker`);
  }
  assert.deepEqual((await h.post(ask.post_id)).to.map(d => d.status), ['replied', 'replied']);

  // Ada hears Cy first, in a turn that started on Cy's reply: she is told Bo is still answering her post.
  await ada.complete('Asked them both.');
  const adaSent = await ada.sent(2);
  const cyReply = (await h.replyTo(ask.post_id, 'Cy'))!;
  assert.equal((await ada.task())?.channelPostId, cyReply.id);
  assert.match(adaSent[1].text, /Cy answered your earlier mention/);
  // Bo's reply landed before Ada's turn started, so she sees it, marked, and nobody is left answering.
  assert.match(adaSent[1].text, /Bo \(reply\): Bo: I take the UI\. \(post id [^)]+\) \[posted after the message you are answering\]/);
  assert.doesNotMatch(adaSent[1].text, /Also answering in this thread/);
  // In her turn on Cy's reply, a new ask to Bo goes under her own ask, not under Cy's reply (the crossing
  // the planning thread showed); one to Cy, or a note naming nobody, stays on Cy's reply.
  const toBo = await h.tool(h.ada, 'post_to_channel', { channel: h.channel.id, text: 'Bo, the docs too?', mention_agent_ids: [h.bo.id] }) as { post_id: string };
  assert.equal((await h.post(toBo.post_id)).inReplyTo, ask.post_id);
  assert.equal((await h.post(toBo.post_id)).threadId, kickoff.id);
  const toCy = await h.tool(h.ada, 'post_to_channel', { channel: h.channel.id, text: 'Cy, which endpoints first?', mention_agent_ids: [h.cy.id] }) as { post_id: string };
  assert.equal((await h.post(toCy.post_id)).inReplyTo, cyReply.id);
  const note = await h.tool(h.ada, 'post_to_channel', { channel: h.channel.id, text: 'Noting the split.' }) as { post_id: string };
  assert.equal((await h.post(note.post_id)).inReplyTo, cyReply.id);
  const pinned = await h.tool(h.ada, 'post_to_channel', { channel: h.channel.id, text: 'Bo, on Cy\'s point:', mention_agent_ids: [h.bo.id], thread_id: cyReply.id }) as { post_id: string };
  assert.equal((await h.post(pinned.post_id)).inReplyTo, cyReply.id, 'a thread_id given is kept');
  await ada.complete('Cy has the API.');
  // The same race as above: wait for the reply itself, then check where it attached (ACH-597).
  await until(async () => Boolean(await h.replyTo(cyReply.id, 'Ada')), "Ada's reply on Cy's");
  assert.equal((await h.replyTo(cyReply.id, 'Ada'))?.threadId, kickoff.id, 'Ada\'s answer to Cy attaches to Cy\'s reply');
  } finally { await h.target.stop(); }
});

test('members mentioned together: the second to start is told the first is already working', async () => {
  const h = await team();
  try {
  await h.say('@Ada plan the release with Bo and Cy', [h.ada.id]);
  await h.runner(h.ada).sent(1);
  await h.tool(h.ada, 'post_to_channel', { channel: h.channel.id, text: 'Bo, Cy: which parts do you take?', mention_agent_ids: [h.bo.id, h.cy.id] });
  await h.runner(h.bo).sent(1);
  const cySent = await h.runner(h.cy).sent(1);
  assert.match(cySent[0].text, /\nAlso answering in this thread right now: Bo \(working, on the same post\)\./);
  } finally { await h.target.stop(); }
});

test('a follow-up to a busy member is answered on the follow-up, and its turn sees what landed meanwhile', async () => {
  const h = await team();
  try {
  const kickoff = await h.say('@Ada plan the release', [h.ada.id]);
  await h.runner(h.ada).sent(1);
  const ask = await h.tool(h.ada, 'post_to_channel', { channel: h.channel.id, text: 'Bo, your part?', mention_agent_ids: [h.bo.id] }) as { post_id: string };
  const bo = h.runner(h.bo);
  await bo.sent(1);
  // While Bo is still on the first ask, Ada follows up in the same thread.
  const follow = await h.tool(h.ada, 'post_to_channel', { channel: h.channel.id, text: 'Bo, the docs too?', mention_agent_ids: [h.bo.id] }) as { post_id: string };
  assert.equal((await bo.sent()).length, 1, 'one turn at a time for Bo');
  assert.deepEqual((await h.post(follow.post_id)).to.map(d => d.status), ['queued']);
  await bo.complete('Bo: the UI.');
  const boSent = await bo.sent(2);
  assert.equal((await h.replyTo(ask.post_id, 'Bo'))?.text, 'Bo: the UI.', 'the first answer is on the first ask');
  assert.equal(boSent.length, 2);
  assert.equal((await bo.task())?.channelPostId, follow.post_id);
  // Its own earlier answer, posted after the follow-up was written, is in the thread it sees.
  assert.match(boSent[1].text, /Bo \(reply\): Bo: the UI\. .*\[posted after the message you are answering\]/);
  assert.doesNotMatch(boSent[1].text, /Ada: Bo, your part\?.*\[posted after/, 'what came before is not marked');
  await bo.complete('Bo: docs too.');
  // idle() can return before the host's turn end reaches the core under load: wait for the reply itself.
  await until(async () => Boolean(await h.replyTo(follow.post_id, 'Bo')), "Bo's reply on the follow-up");
  const second = (await h.replyTo(follow.post_id, 'Bo'))!;
  assert.equal(second.text, 'Bo: docs too.');
  assert.equal(second.threadId, kickoff.id);
  assert.equal((await h.posts()).filter(p => p.fromName === 'Bo' && p.kind === 'reply').length, 2, 'one reply per post, none crossed');
  } finally { await h.target.stop(); }
});

test('user posts: a follow-up while one member is busy and another still answers; out-of-order finishes stay on their posts', async () => {
  const h = await team();
  try {
  const first = await h.say('@Bo @Cy split the release notes', [h.bo.id, h.cy.id]);
  const bo = h.runner(h.bo);
  const cy = h.runner(h.cy);
  const boFirst = await bo.sent(1);
  await cy.sent(1);
  // The post already names the others, so no extra line for them.
  assert.match(boFirst[0].text, /to you and Cy/);
  assert.doesNotMatch(boFirst[0].text, /Also answering/);
  const follow = await h.say('@Bo and add the migration note', [h.bo.id], first.id);
  assert.equal(follow.threadId, first.id);
  // Bo's turns run in order; the follow-up's prompt was built as it was posted, with Cy still answering the first post.
  await bo.complete('Bo: half of the notes.');
  const boSent = await bo.sent(2);
  assert.equal((await bo.task())?.channelPostId, follow.id);
  assert.match(boSent[1].text, new RegExp(`Also answering in this thread right now: Cy \\(working, on the user's post ${first.id}\\)\\.`));
  // Cy finishes last.
  await bo.complete('Bo: migration note added.');
  await cy.complete('Cy: the other half.');
  // idle() can return before the host's turn end reaches the core under load (ACH-N399, ACH-601).
  await until(async () => Boolean(await h.replyTo(follow.id, 'Bo')) && Boolean(await h.replyTo(first.id, 'Cy')), 'the last two replies');
  assert.equal((await h.replyTo(first.id, 'Bo'))?.text, 'Bo: half of the notes.');
  assert.equal((await h.replyTo(follow.id, 'Bo'))?.text, 'Bo: migration note added.');
  assert.equal((await h.replyTo(first.id, 'Cy'))?.text, 'Cy: the other half.');
  for (const reply of (await h.posts()).filter(p => p.kind === 'reply')) assert.equal(reply.threadId, first.id);
  assert.deepEqual((await h.post(first.id)).to.map(d => d.status), ['replied', 'replied']);
  assert.deepEqual((await h.post(follow.id)).to.map(d => d.status), ['replied']);
  } finally { await h.target.stop(); }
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

test('ACH-196: a turn on a reply does not list that reply again in its thread section; its siblings are there', async () => {
  const h = await team();
  try {
  const root = await h.say('Release plan', []);
  const earlier = await h.say('Earlier note in the thread', [], root.id);
  // The user asks Bo in the thread: Bo's turn starts on this post.
  const ask = await h.say('@Bo which part do you take?', [h.bo.id], root.id);
  const prompt = (await h.runner(h.bo).sent(1)).at(-1)!.text;
  const section = threadSection(prompt);
  assert.ok(section.some(l => l.includes(`(post id ${root.id})`)), 'the root');
  assert.ok(section.some(l => l.includes(`(post id ${earlier.id})`)), 'an earlier reply');
  assert.ok(!section.some(l => l.includes(`(post id ${ask.id})`)), 'not the post being answered: the prompt shows it as the message');
  assert.match(prompt, /which part do you take\?/, 'which is still in the prompt, once, as the message');
  } finally { await h.target.stop(); }
});

test('ACH-196: a long thread keeps its root and newest replies, and says how many earlier ones are not shown', async () => {
  const h = await team();
  try {
  const root = await h.say('Long thread', []);
  for (let n = 1; n <= 25; n++) await h.say(`Note ${n}`, [], root.id);
  await h.say('@Bo sum it up', [h.bo.id], root.id);
  const section = threadSection((await h.runner(h.bo).sent(1)).at(-1)!.text);
  assert.ok(section[0].includes(`(post id ${root.id})`), 'the root first');
  assert.equal(section[1], `(6 earlier replies not shown; read_channel with thread ${root.id} reads them.)`);
  assert.equal(section.length, 2 + 19, 'root, the note line, the newest 19 replies');
  assert.match(section.at(-1)!, /Note 25/);
  assert.doesNotMatch(section.join('\n'), /Note 6 /);
  } finally { await h.target.stop(); }
});

// The agent turn loop over the wire (ACH-285, area 1 of R0d; docs/rust-migration/inputs/tests.md (d) 1),
// against any PODCODE_CONTRACT_TARGET. A test sends over HTTP, watches the app's socket, and drives the
// engine's side of each turn through the stub engines (t.engines, tests/contract/engine/, ACH-259).
//
// Events are matched per entity (tests.md c.4): an agent's `agent` events in order among themselves, an
// entry's `entry` upserts in order among themselves, never one global order. A server may interleave
// unrelated entities differently and still be right. The agents here run on agy (ACP), the stub's
// general engine; nothing below depends on which engine it is.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { start, type EventStream, type Target } from './target.ts';

type Agent = { id: string; status: string; activity: string; queued: number; sessionId: string | null; currentTask: { summary?: string } | null };
type Entry = { id: string; agentId: string; kind: string; text: string; tool?: { name: string; status: string; output?: string } };

/** The `agent` events for one agent, in the order they came. */
const agentEvents = (s: EventStream, id: string): Agent[] => s.messages.filter(m => m?.type === 'agent' && m.agent.id === id).map(m => m.agent);
/** The `entry` upserts for one entry, in the order they came. */
const entryEvents = (s: EventStream, id: string): Entry[] => s.messages.filter(m => m?.type === 'entry' && m.entry.id === id).map(m => m.entry);
/** Where the stream is now: a wait given this mark counts only what comes after it. */
const mark = (s: EventStream) => new Set(s.messages);
/** The next `agent` event for this agent that matches (after `since`, when given). */
const agentWhen = (s: EventStream, id: string, match: (a: Agent) => boolean, what: string, since?: Set<unknown>): Promise<Agent> =>
  s.next(m => !since?.has(m) && m?.type === 'agent' && m.agent.id === id && match(m.agent), what).then(m => m.agent);
/** The next `entry` event for this agent that matches. */
const entryWhen = (s: EventStream, agentId: string, match: (e: Entry) => boolean, what: string): Promise<Entry> =>
  s.next(m => m?.type === 'entry' && m.entry.agentId === agentId && match(m.entry), what).then(m => m.entry);
/** A turn that ended leaves the agent done, idle or in error: never working or waiting. */
const settled = (a: Agent) => a.status !== 'working' && a.status !== 'waiting';

async function agentOn(t: Target, name: string): Promise<Agent> {
  return t.api.createAgent({ name, engine: 'antigravity', projectId: null, autonomy: 'full' });
}

async function stateOf(t: Target, id: string): Promise<Agent> {
  return (await t.api.state()).agents.find((a: Agent) => a.id === id);
}

test('a turn: the user entry, the engine turn with activity, entry and agent upserts, then done', async () => {
  const t = await start();
  const s = await t.ws();
  try {
    await s.next(m => m?.type === 'snapshot', 'the snapshot first');
    const ada = await agentOn(t, 'Ada');
    // The composer's own id for the send (ACH-228: a UUID, or the server picks one).
    const sendId = randomUUID();
    await t.api.send(ada.id, 'Fix the flaky test', { sendId });

    // The user's entry, under the id the window gave it (ACH-228), and the agent at work.
    const user = await entryWhen(s, ada.id, e => e.kind === 'user', 'the user entry');
    assert.equal(user.id, sendId);
    assert.equal(user.text, 'Fix the flaky test');
    await agentWhen(s, ada.id, a => a.status === 'working', 'Ada working');

    const turn = await t.engines.nextTurn({ engine: 'agy', text: 'Fix the flaky test' });
    assert.ok(turn.prompt.endsWith('Fix the flaky test'), 'the prompt reached the engine');
    assert.equal(turn.fresh, true);

    await turn.think();
    await agentWhen(s, ada.id, a => a.activity === 'Thinking', 'Thinking');
    const file = path.join(turn.cwd, 'store.ts');
    await turn.tool('Read', { file_path: file }, { output: 'export class Store {}' });
    const tool = await entryWhen(s, ada.id, e => e.kind === 'tool' && e.tool?.status === 'ok', 'the Read call, finished');
    assert.equal(tool.tool?.name, 'Read');
    assert.equal(tool.tool?.output, 'export class Store {}');
    // The tool's own upserts as milestones (tests.md c.4): it ends ok, and never goes back to running
    // once ok. A server may merge the running upsert into the finished one.
    const toolStatuses = entryEvents(s, tool.id).map(e => e.tool?.status);
    assert.equal(toolStatuses.at(-1), 'ok', toolStatuses.join(' '));
    assert.ok(toolStatuses.every((status, i) => status === 'ok' || !toolStatuses.slice(0, i).includes('ok')), toolStatuses.join(' '));
    assert.ok(agentEvents(s, ada.id).some(a => a.activity === 'Reading store.ts'), 'its activity named the file');

    await turn.say('The test now waits for the write.');
    const ending = mark(s);
    await turn.complete();
    const done = await agentWhen(s, ada.id, settled, 'the turn ended', ending);
    assert.equal(done.status, 'done');
    assert.equal(done.currentTask, null);
    const reply = await entryWhen(s, ada.id, e => e.kind === 'agent', 'the reply');
    assert.equal(reply.text, 'The test now waits for the write.');

    // Ada's own events, in her order: working, then done; the turn's prompt is now hers in the state.
    const statuses = agentEvents(s, ada.id).map(a => a.status);
    assert.ok(statuses.indexOf('working') < statuses.lastIndexOf('done'), statuses.join(' '));
    assert.equal((await stateOf(t, ada.id)).sessionId, turn.sessionId);

    // What a reconnecting window loads: the same entries, merged.
    const entries = (await t.api.entries(ada.id)) as Entry[];
    const byId = new Map(entries.map(e => [e.id, e]));
    assert.equal(byId.get(sendId)?.kind, 'user');
    assert.equal(byId.get(tool.id)?.tool?.status, 'ok');
    assert.equal(byId.get(reply.id)?.text, 'The test now waits for the write.');
    assert.ok(entries.findIndex(e => e.id === sendId) < entries.findIndex(e => e.id === reply.id));
  } finally {
    await s.close();
    await t.stop();
  }
});

test('a send while a turn runs shows at once and queues; a retried send id is one entry and one turn', async () => {
  const t = await start();
  const s = await t.ws();
  try {
    const ada = await agentOn(t, 'Ada');
    const [sendA, sendB] = [randomUUID(), randomUUID()];
    await t.api.send(ada.id, 'First task', { sendId: sendA });
    const first = await t.engines.nextTurn({ text: 'First task' });

    // Mid-turn: the entry shows at once (ACH-D190), the turn waits behind the running one.
    await t.api.send(ada.id, 'Second task', { sendId: sendB });
    const queuedEntry = await entryWhen(s, ada.id, e => e.id === sendB, 'the queued prompt\'s entry');
    assert.equal(queuedEntry.kind, 'user');
    await agentWhen(s, ada.id, a => a.queued === 1, 'one prompt queued');

    // The window retries the same send (a timeout, a reconnect): nothing new (ACH-228).
    await t.api.send(ada.id, 'Second task', { sendId: sendB });
    await t.idle();
    assert.equal(entryEvents(s, sendB).length, 1, 'one entry for the send id');
    assert.equal(t.engines.turns.length, 1, 'no turn for the retry while the first runs');

    await first.complete('First done.');
    const second = await t.engines.nextTurn({ text: 'Second task' });
    assert.ok(second.prompt.endsWith('Second task'));
    assert.equal(second.sessionId, first.sessionId, 'the same session goes on');
    const ending = mark(s);
    await second.complete('Second done.');
    await agentWhen(s, ada.id, a => settled(a) && a.queued === 0, 'both turns done', ending);
    await t.idle();
    assert.equal(t.engines.turns.filter(turn => turn.prompt.endsWith('Second task')).length, 1, 'one turn for the retried send');
    const entries = (await t.api.entries(ada.id)) as Entry[];
    assert.equal(entries.filter(e => e.id === sendB).length, 1);
  } finally {
    await s.close();
    await t.stop();
  }
});

test('stop ends the running turn; a new session starts the next turn fresh', async () => {
  const t = await start();
  const s = await t.ws();
  try {
    const ada = await agentOn(t, 'Ada');
    await t.api.send(ada.id, 'Long job');
    const turn = await t.engines.nextTurn({ text: 'Long job' });
    await agentWhen(s, ada.id, a => a.status === 'working', 'working');

    const stopping = mark(s);
    await t.api.stop(ada.id);
    // The server stopped the engine's turn. How (agy's session/cancel, closing its stdin, ending the
    // process) is the runner's own; a Rust runner may do it differently, so any of them passes.
    const how = await turn.cancelled;
    assert.ok(['cancel', 'closed', 'exited'].includes(how), `stopped by ${how}`);
    await agentWhen(s, ada.id, settled, 'stopped', stopping);
    await assert.rejects(turn.say('too late'), /already ended|exited/);

    await t.api.newSession(ada.id);
    await agentWhen(s, ada.id, a => a.sessionId === null, 'the session cleared');
    await t.api.send(ada.id, 'Start over');
    const next = await t.engines.nextTurn({ text: 'Start over' });
    assert.equal(next.fresh, true, 'a new session');
    assert.notEqual(next.sessionId, turn.sessionId);
    const ending = mark(s);
    await next.complete('Fresh start.');
    await agentWhen(s, ada.id, a => settled(a) && a.sessionId === next.sessionId, 'done on the new session', ending);
  } finally {
    await s.close();
    await t.stop();
  }
});

test('an engine switch ends the session; the next turn starts fresh on the new engine with the handoff', async () => {
  const t = await start();
  const s = await t.ws();
  try {
    const ada = await agentOn(t, 'Ada');
    await t.api.send(ada.id, 'Work on agy');
    const first = await t.engines.nextTurn({ engine: 'agy', text: 'Work on agy' });
    const ending = mark(s);
    await first.complete('Done on agy.');
    await agentWhen(s, ada.id, settled, 'the agy turn ended', ending);

    // manager.ts switchEngine (ACH-154): the runner goes, the session is dropped, the line is written.
    const switching = mark(s);
    // The runner frees itself just after the turn's last event, so a switch at once may still find
    // it in the turn (409): try again for a moment.
    let patched = await t.http('PATCH', `/api/agents/${ada.id}`, { engine: 'codex' });
    for (let i = 0; i < 40 && patched.status === 409 && /middle of a turn/.test(patched.text); i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      patched = await t.http('PATCH', `/api/agents/${ada.id}`, { engine: 'codex' });
    }
    assert.equal(patched.status, 200, patched.text);
    assert.equal(patched.json.engine, 'codex');
    assert.equal(patched.json.sessionId, null);
    await agentWhen(s, ada.id, a => (a as Agent & { engine?: string }).engine === 'codex', 'Ada on codex', switching);
    const line = await entryWhen(s, ada.id, e => e.kind === 'system' && e.text === 'Switched to Codex, new session.', 'the switch line');
    assert.ok(line);

    await t.api.send(ada.id, 'Work on codex');
    const next = await t.engines.nextTurn({ engine: 'codex', text: 'Work on codex' });
    assert.equal(next.fresh, true, 'a new session on the new engine');
    assert.match(next.prompt, /your engine was switched/, 'the first turn opens with the handoff');
    const done = mark(s);
    await next.complete('Done on codex.');
    await agentWhen(s, ada.id, settled, 'the codex turn ended', done);

    // The handoff is given once: the turn after it has none.
    await t.api.send(ada.id, 'Again on codex');
    const again = await t.engines.nextTurn({ engine: 'codex', text: 'Again on codex' });
    assert.doesNotMatch(again.prompt, /your engine was switched/);
    await again.complete('Again.');
  } finally {
    await s.close();
    await t.stop();
  }
});

test('a turn on a project sets where the agent works: the project, its folder and its branch', async () => {
  const t = await start();
  const s = await t.ws();
  try {
    const folder = t.dir('site');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/.test(key)));
    Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
    const init = spawnSync('git', ['init', '-q', '-b', 'trunk'], { cwd: folder, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(init.status, 0, init.stderr);
    const project = await t.api.addProject({ path: folder, name: 'site' });
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'antigravity', projectId: project.id, autonomy: 'full' });
    await t.api.send(ada.id, 'Work on the site');
    const turn = await t.engines.nextTurn({ engine: 'agy', text: 'Work on the site' });
    // seedWhereabouts at the turn's start, then the branch once git answers (manager.ts moveTo).
    type Where = { projectId: string; root: string; branch: string | null };
    const placed = await s.next(m => m?.type === 'agent' && m.agent.id === ada.id && (m.agent.workingIn as Where | undefined)?.branch === 'trunk', 'workingIn with its branch');
    const where = placed.agent.workingIn as Where;
    assert.equal(where.projectId, project.id);
    assert.equal(where.root, fs.realpathSync(folder));
    await turn.complete('Done.');
  } finally {
    await s.close();
    await t.stop();
  }
});

test('a channel post that names an agent starts its turn, and the reply goes into the post\'s thread', async () => {
  const t = await start();
  try {
    const ada = await agentOn(t, 'Ada');
    const channel = await t.api.createChannel({ name: 'build', memberIds: [ada.id] });
    const root = await t.api.post(channel.id, { text: 'Ada, is the build green?', mentions: [ada.id] });
    const turn = await t.engines.nextTurn({ engine: 'agy', text: 'Ada, is the build green?' });
    await turn.complete('The build is green.');
    // channels.turnEnded: the reply is the agent's post in the thread it was asked in.
    type Post = { id: string; text: string; threadId?: string | null };
    let reply: Post | undefined;
    for (let i = 0; i < 100 && !reply; i++) {
      const posts = (await t.api.channelPosts(channel.id)) as Post[];
      reply = posts.find(p => p.text === 'The build is green.');
      if (!reply) await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(reply, 'the reply was posted');
    assert.equal(reply.threadId, root.id, 'in the post\'s thread');
  } finally {
    await t.stop();
  }
});

test('an idle Claude process is retired; the next turn resumes the same session in a new one', async () => {
  // The idle close (manager.ts idleProcessMs), shortened for the run.
  const t = await start({ env: { PODCODE_CONTRACT_IDLE_MS: '300' } });
  try {
    const cy = await t.api.createAgent({ name: 'Cy', engine: 'claude', projectId: null, autonomy: 'full' });
    await t.api.send(cy.id, 'First');
    const first = await t.engines.nextTurn({ engine: 'claude', text: 'First' });
    await first.complete('One.');
    // Idle a while: the CLI that served the turn is retired.
    await new Promise(resolve => setTimeout(resolve, 2_500));
    await t.api.send(cy.id, 'Second');
    const second = await t.engines.nextTurn({ engine: 'claude', text: 'Second' });
    assert.notEqual(second.process?.pid, first.process?.pid, 'a new CLI process');
    assert.equal(second.sessionId, first.sessionId, 'the same session, resumed');
    await second.complete('Two.');
  } finally {
    await t.stop();
  }
});

test('a prompt queued behind a turn survives a restart; the cut turn is not run again', async () => {
  const t = await start();
  try {
    const ada = await agentOn(t, 'Ada');
    const [sendRun, sendWait] = [randomUUID(), randomUUID()];
    await t.api.send(ada.id, 'Running when the server stops', { sendId: sendRun });
    const cut = await t.engines.nextTurn({ text: 'Running when the server stops' });
    await t.api.send(ada.id, 'Waiting behind it', { sendId: sendWait });
    await t.idle();
    const before = new Set(((await t.api.entries(ada.id)) as Entry[]).map(e => e.id));

    await t.restart();
    assert.ok(cut.ended, 'the running turn ended with the server');

    // After the restart: the queued prompt runs, once; the cut one is marked, not run again.
    const s = await t.ws();
    try {
      const resumed = await t.engines.nextTurn({ text: 'Waiting behind it' });
      assert.ok(resumed.prompt.endsWith('Waiting behind it'));
      const ending = mark(s);
      await resumed.complete('Picked up.');
      await agentWhen(s, ada.id, settled, 'the replayed turn ended', ending);
      await t.idle();
      assert.equal(t.engines.turns.filter(turn => turn.prompt.endsWith('Running when the server stops')).length, 1, 'the cut turn ran once');
      assert.equal(t.engines.turns.filter(turn => turn.prompt.endsWith('Waiting behind it')).length, 1, 'the queued prompt ran once');
      const entries = (await t.api.entries(ada.id)) as Entry[];
      // The cut turn is marked with a note of the server's own; its wording is not part of the contract.
      assert.ok(entries.some(e => e.kind === 'system' && !before.has(e.id)), 'the cut turn is marked');
      assert.equal(entries.filter(e => e.id === sendWait).length, 1, 'its entry, once');
      assert.equal(entries.filter(e => e.id === sendRun).length, 1);
    } finally {
      await s.close();
    }
  } finally {
    await t.stop();
  }
});

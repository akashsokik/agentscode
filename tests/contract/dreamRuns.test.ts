// ACH-361: dream runs, the scheduled dream, and the memory and walkthrough tools, against any
// PODCODE_CONTRACT_TARGET and core. TypeScript's answers and files, recorded on 2026-12-10, are the
// contract; under core=rust, podcode-core must give the same. A dream here has nothing to learn from
// (no session yet), so it is recorded as "nothing" without calling a model, as TypeScript does. The
// stub engines would end a Claude dream at once with an error anyway (engine/README.md).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { start, type Target } from './target.ts';

const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
const home = (t: Target, id: string, name: string) => read(path.join(t.home, 'agents', id, name));
const DIARY = 'Nothing in this session to learn from.';
const METRICS = { digestItems: 0, corrections: 0, repeatCorrections: 0, failedTurns: 0, turns: 0, memoryChars: 0 };

/** A dream record without its id, time and duration, which differ run to run. */
function shape(record: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, at: _at, ...rest } = record;
  const metrics = { ...(rest.metrics as Record<string, unknown>) };
  delete metrics.durationMs;
  return { ...rest, metrics };
}

/** An answer with its ids, times and home folder named, so two runs compare. */
function normal(value: unknown, homeDir: string, agents: string[]): unknown {
  let text = JSON.stringify(value).split(homeDir).join('<home>');
  agents.forEach((id, n) => { text = text.split(id).join(`<agent${n + 1}>`); });
  text = text.replace(/"createdAt":\d+/g, '"createdAt":"<ms>"').replace(/\b\d{8}-[0-9a-f]{8}\b/g, '<walkthrough>').replace(/"id":"[0-9a-f]{8}"/g, '"id":"<id>"');
  return JSON.parse(text);
}

/** .dream.json after a dream: when it dreamed, the turns counted afresh, the last entry it read. */
function dreamState(t: Target, id: string, at: number): void {
  const state = JSON.parse(home(t, id, '.dream.json')!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(state), ['lastDreamAt', 'turnsSince', 'lastEntryId']);
  assert.deepEqual([state.lastDreamAt, state.turnsSince, typeof state.lastEntryId], [at, 0, 'string']);
}

test('dream now: 202 at once, the dream reported as an event and kept; 409 when dreaming is off, 404 for no agent', async () => {
  const t = await start({});
  try {
    const agent = await t.api.createAgent({ name: 'Dee', engine: 'claude', projectId: null, autonomy: 'full' });
    const socket = await t.ws();
    const heard = socket.next(m => m.type === 'dream' && m.agentId === agent.id, 'the dream event', 30_000);
    const now = await t.http('POST', `/api/agents/${agent.id}/dream`);
    assert.deepEqual([now.status, now.json], [202, { ok: true }]);
    const dream = (await heard).dream as Record<string, unknown>;
    const expected = { agentId: agent.id, reason: 'manual', status: 'nothing', ops: [], diary: DIARY, metrics: METRICS };
    assert.deepEqual(shape(dream), expected);
    const list = await t.http('GET', `/api/agents/${agent.id}/dreams`);
    assert.deepEqual(list.json.dreams.map(shape), [expected]);
    assert.equal(list.json.stats.dreams, 1);
    dreamState(t, agent.id, dream.at as number);
    const md = home(t, agent.id, 'dreams.md')!;
    assert.match(md, /^## \d{4}-\d\d-\d\d \d\d:\d\d UTC \(manual\): nothing\n\nNothing in this session to learn from\.\n\n0 turns, 0 failed, 0 corrections \(0 repeated\), 0 digest items\.\n\n$/);
    assert.equal(home(t, agent.id, '.dream.lock'), null, 'the lock is gone once it is done');
    await t.api.updateAgent(agent.id, { dreaming: false });
    const off = await t.http('POST', `/api/agents/${agent.id}/dream`);
    assert.deepEqual([off.status, off.json], [409, { error: 'Dreaming is off for Dee.' }]);
    const none = await t.http('POST', '/api/agents/no-such-agent/dream');
    assert.deepEqual([none.status, none.json], [404, { error: 'No agent with that id.' }]);
  } finally {
    await t.stop();
  }
});

test('the scheduled dream: a new session after three turns dreams, reason session-end', async () => {
  const t = await start({});
  try {
    const agent = await t.api.createAgent({ name: 'Dee', engine: 'claude', projectId: null, autonomy: 'full' });
    fs.mkdirSync(path.join(t.home, 'agents', agent.id), { recursive: true });
    fs.writeFileSync(path.join(t.home, 'agents', agent.id, '.dream.json'), '{"turnsSince":3}\n');
    const socket = await t.ws();
    const heard = socket.next(m => m.type === 'dream' && m.agentId === agent.id, 'the scheduled dream', 30_000);
    await t.api.newSession(agent.id);
    const dream = (await heard).dream as Record<string, unknown>;
    assert.deepEqual(shape(dream), { agentId: agent.id, reason: 'session-end', status: 'nothing', ops: [], diary: DIARY, metrics: METRICS });
    dreamState(t, agent.id, dream.at as number);
  } finally {
    await t.stop();
  }
});

const TOOL_STEPS = [
  ['remember', 200, { remembered: { id: '<id>', text: 'The build is npm run build.', why: 'From the README.', createdAt: '<ms>' } }],
  ['remember again', 200, { remembered: { id: '<id>', text: 'The build is npm run build.', why: 'From the README.', createdAt: '<ms>' }, duplicate: 'Already in memory; nothing was added.' }],
  ['remember empty', 400, { error: 'Say what to remember in 1 to 1000 characters, with an optional why of up to 500, and scope "agent" or "user".' }],
  ['remember bad scope', 400, { error: 'Say what to remember in 1 to 1000 characters, with an optional why of up to 500, and scope "agent" or "user".' }],
  ['learn', 200, { remembered: { id: '<id>', text: 'The user likes short replies.', createdAt: '<ms>', agentId: '<agent1>', from: 'Vic' }, scope: 'user', note: 'Saved to user.md; every agent gets it on its next turn, and the user can edit or delete it in PodCode.' }],
  ['learn again', 200, { remembered: { id: '<id>', text: 'The user likes short replies.', createdAt: '<ms>', agentId: '<agent1>', from: 'Vic' }, scope: 'user', duplicate: 'The user profile already says that; nothing was added.' }],
  ['forget', 200, { forgot: { id: '<id>', text: 'The build is npm run build.', why: 'From the README.', createdAt: '<ms>' } }],
  ['forget missing', 404, { error: 'No memory entry with that id.' }],
  ['forget bad', 400, { error: 'Give the id of the entry to forget, and scope "agent" or "user".' }],
  ['unlearn', 200, { forgot: { id: '<id>', text: 'The user likes short replies.', createdAt: '<ms>', agentId: '<agent1>', from: 'Vic' }, scope: 'user' }],
  ['walkthrough', 200, { created: { id: '<walkthrough>', agentId: '<agent1>', agentName: 'Vic', title: 'Tour', summary: 'What changed.', stepCount: 1, createdAt: '<ms>', projectId: null, branch: null, commit: null }, folder: '<home>/agents/<agent1>/walkthroughs/<walkthrough>', note: 'The user can open it from your transcript in PodCode.' }],
  ['walkthrough bad', 400, { error: 'Give a title, a summary and 1 to 30 steps, each with a kind and a title. title: Too small: expected string to have >=1 characters; steps.0.kind: Invalid option: expected one of "note"|"code"|"diff"|"command"|"image"|"diagram"' }],
  ['walkthrough no steps', 400, { error: 'Give a title, a summary and 1 to 30 steps, each with a kind and a title. steps: Too small: expected array to have >=1 items' }],
];

test('remember, forget and create_walkthrough through /api/comms: answers, memory.md, user.md and the seen keys', async () => {
  const t = await start({});
  try {
    const agent = await t.api.createAgent({ name: 'Vic', engine: 'antigravity', projectId: null, autonomy: 'full' });
    await t.api.send(agent.id, 'Remember things');
    const turn = await t.engines.nextTurn({ engine: 'agy', text: 'Remember things' });
    const call = async (tool: string, args: unknown) => {
      const res = await fetch(t.base + '/api/comms', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.token}` }, body: JSON.stringify({ tool, args }) });
      return { status: res.status, json: await res.json() as any };
    };
    const seenBefore = JSON.parse(home(t, agent.id, '.prompt.json')!) as Record<string, string>;
    const steps: unknown[] = [];
    const step = async (label: string, tool: string, args: unknown) => { const r = await call(tool, args); steps.push([label, r.status, normal(r.json, t.home, [agent.id])]); return r; };
    const first = await step('remember', 'remember', { text: '  The build is npm run build.  ', why: 'From the README.' });
    const afterRemember = JSON.parse(home(t, agent.id, '.prompt.json')!) as Record<string, string>;
    assert.notEqual(afterRemember.memory, seenBefore.memory, 'its own entry: the memory key moved on, so its next turn does not tell it');
    await step('remember again', 'remember', { text: 'The build is npm run build.' });
    await step('remember empty', 'remember', { text: '   ' });
    await step('remember bad scope', 'remember', { text: 'x', scope: 'team' });
    const user = await step('learn', 'remember', { text: 'The user likes short replies.', scope: 'user' });
    assert.notEqual((JSON.parse(home(t, agent.id, '.prompt.json')!) as Record<string, string>).user, seenBefore.user, 'and the profile key');
    await step('learn again', 'remember', { text: 'The user likes short replies.', scope: 'user' });
    await step('forget', 'forget', { id: first.json.remembered.id });
    await step('forget missing', 'forget', { id: 'deadbeef' });
    await step('forget bad', 'forget', { id: '' });
    await step('unlearn', 'forget', { id: user.json.remembered.id, scope: 'user' });
    await step('walkthrough', 'create_walkthrough', { title: ' Tour ', summary: 'What changed.', steps: [{ kind: 'note', title: 'Start', body: 'Here.' }] });
    await step('walkthrough bad', 'create_walkthrough', { title: '', summary: 'x', steps: [{ kind: 'video', title: 'A' }] });
    await step('walkthrough no steps', 'create_walkthrough', { title: 'T', summary: 'S', steps: [] });
    assert.deepEqual(steps, TOOL_STEPS);
    assert.equal(home(t, agent.id, 'memory.md'), '# What Vic remembers\n\nPodCode keeps this file. Vic adds entries with the remember tool and removes them with forget; you can edit or delete them in the app.\n');
    assert.match(read(path.join(t.home, 'user.md'))!, /^# About the user\n\nPodCode keeps this file and gives it to every agent\./);
    // Its own changes do not come back to it as news: the session had seen both sections, so their keys move on.
    const seen = JSON.parse(home(t, agent.id, '.prompt.json')!) as Record<string, string>;
    assert.deepEqual(Object.keys(seen), Object.keys(seenBefore));
    assert.deepEqual([seen.memory, seen.user], [seenBefore.memory, seenBefore.user], 'back where they were: the memory and the profile are as they started');
    const walkthroughs = fs.readdirSync(path.join(t.home, 'agents', agent.id, 'walkthroughs'));
    assert.equal(walkthroughs.length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(t.home, 'agents', agent.id, 'walkthroughs', walkthroughs[0], 'walkthrough.json'), 'utf8'));
    assert.deepEqual(saved.steps, [{ kind: 'note', title: 'Start', body: 'Here.' }]);
  } finally {
    await t.stop();
  }
});

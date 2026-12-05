/**
 * Writes the recorded homes (ACH-260, Rust migration R0c; tests.md c.2): one data folder per schema
 * era, so the contract tests can boot each and pin how a server reads a user's existing ~/.podcode.
 *
 *   node tests/contract/homes/generate.ts
 *
 * Everything in them is synthetic: made-up projects, agents, posts and issues, written by the TS
 * server itself. Run it again only when a new era is added; the homes are fixtures, and their
 * goldens (golden/homes/) are recorded from them with `npm run contract:record`.
 *
 * The newest era is recorded: a `node server/index.ts` child (target.ts, stand-in engines) is
 * scripted through its routes, then what has no route (transcript history, peer mail, a turn that
 * was running) is written with the server's own Store. Each older era is that home as the build of
 * its day wrote it, by a transform that follows that build's writer (git show <commit>:<file>):
 *
 * | Era        | Last build of it     | What its writer did differently                                       |
 * |------------|----------------------|-----------------------------------------------------------------------|
 * | 2026-12-01 | 2e6b851^ (ACH-153)   | settings without wakeCapZeroIsUnlimited, where an hourly cap of 0 meant no wake-ups; no midTurn fields |
 * | 2026-11-12 | c62e80c (ACH-D38)    | the backlog in super.json as "issues", the old record with no keys, and no issues.json; agents and projects without the fields added since (machine, leadId, claims and watches) |
 * | 2026-11-09 | e6ca59c^ (avatars v2)| agents with one projectId, looks under the first shape names, the backlog as "goals" (before ACH-D38), legacy reply chains |
 *
 * Paths in the files are written as $DATA (the data folder) and $FILES (the run's test files); the
 * seed (homes.ts) puts the run's own back.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { legacyIssue } from '../../../shared/issues.ts';
import type { Agent, Channel, ChannelPost, Conversation, Entry, PeerMessage, Project, Settings, SuperIssue } from '../../../shared/types.ts';

process.env.PODCODE_CONTRACT_TARGET = 'ts';
// The run folder is copied after the server stops, then removed here.
process.env.PODCODE_CONTRACT_KEEP = '1';
const { start } = await import('../target.ts');

const HOMES = import.meta.dirname;
const NEWEST = '2026-12-05';
/** A fixed morning for the history written by hand, so every era's files read the same. */
const T0 = Date.parse('2026-12-04T09:00:00Z');
/**
 * Never part of a home: files that hold secrets or say where this machine is (logs, tokens, remote
 * access, paired machines), the push guard each start writes again (git-hooks/), and an agent's own
 * caches (.dream.json, .prompt.json), which no compared route reads.
 */
const LEFT_OUT = /^(logs?|tmp|.*\.log|.*\.tmp.*|.*token.*|remote-access.*|machines.*|bridge.*|.*\.lock|stall.*|archive|git-hooks|\.dream\.json|\.prompt\.json)$/i;

type Json = Record<string, unknown>;

async function recordNewest(): Promise<{ data: string; files: string; root: string }> {
  const t = await start();
  const call = async (method: string, route: string, body?: unknown): Promise<any> => {
    const response = await t.http(method, route, body);
    if (response.status >= 300) throw new Error(`${method} ${route}: ${response.status} ${response.text}`);
    return response.json;
  };
  try {
    // Paused while it is scripted: PodCode would otherwise offer each new issue to an idle agent (ACH-131) and start its turn.
    await call('PATCH', '/api/settings', { superPaused: true });
    const web: Project = await call('POST', '/api/projects', { path: t.dir('web') });
    const api: Project = await call('POST', '/api/projects', { path: t.dir('api') });
    // Looks the first avatar set had too (shared/avatar.ts LEGACY_SHAPES), so the oldest era can hold them under their old names.
    const ada: Agent = await call('POST', '/api/agents', { name: 'Ada', engine: 'claude', projectId: web.id, avatar: { shape: 'disc', color: 'teal', eyes: 'round' } });
    const bo: Agent = await call('POST', '/api/agents', { name: 'Bo', engine: 'codex', projectId: null, role: 'reviewer', avatar: { shape: 'tile', color: 'orange', eyes: 'tall' } });
    // Cy and Dee are put on orcacode and antigravity in the file (writeHistory): the stand-ins say
    // 0.0.0, below the versions the route asks of those engines, and a home holds any engine as saved.
    const cy: Agent = await call('POST', '/api/agents', { name: 'Cy', engine: 'claude', projectIds: [web.id], avatar: { shape: 'dome', color: 'rose', eyes: 'wide' } });
    const dee: Agent = await call('POST', '/api/agents', { name: 'Dee', engine: 'codex', projectIds: [api.id], avatar: { shape: 'bean', color: 'green', eyes: 'round' } });
    await call('PATCH', `/api/agents/${ada.id}`, { instructions: 'You build the web app. Keep each change small and say what you checked.' });
    const channel: Channel = await call('POST', '/api/channels', { name: 'release', topic: 'Ship v2 on Friday', memberIds: [ada.id, bo.id] });
    // Notes only: a post that mentions a member would start its turn.
    const root: ChannelPost = await call('POST', `/api/channels/${channel.id}/posts`, { text: 'Release v2 is on Friday. Fixes go in by Thursday noon.', mentions: [] });
    await call('POST', `/api/channels/${channel.id}/posts`, { text: 'Noted. The login fix is the last one.', mentions: [], threadId: root.id });
    await call('POST', `/api/channels/${channel.id}/posts`, { text: 'Docs for the new routes are ready for review.', mentions: [] });
    await call('POST', '/api/super/issues', { text: 'Fix the flaky login test\n\nIt fails about one run in ten on a slow machine.', projectId: web.id });
    await call('POST', '/api/super/issues', { text: 'Write the API docs\n\nCover every route the app calls.', projectId: api.id });
    const tidy = await call('POST', '/api/super/issues', { text: 'Tidy the README', projectId: null });
    const issues = tidy.issues as { id: string; title: string }[];
    const flaky = issues.find(i => i.title === 'Fix the flaky login test')!;
    // Every open issue has its agent, so none is ready (superAgent.ts readyIssues) and no era's start offers one.
    await call('PATCH', `/api/super/issues/${flaky.id}`, { priority: 'high', labels: ['tests'], assignee: ada.id });
    await call('PATCH', `/api/super/issues/${issues.find(i => i.title === 'Write the API docs')!.id}`, { assignee: dee.id });
    await call('PATCH', `/api/super/issues/${issues.find(i => i.title === 'Tidy the README')!.id}`, { status: 'done' });
    await call('POST', '/api/profile', { text: 'Keep replies short and concrete.', why: 'Reads them on a phone between meetings.' });
    await call('POST', '/api/profile', { text: 'Ask before pushing to a shared branch.' });
    // Off, so a home never wakes the SuperAgent when it boots.
    const morning = await call('POST', '/api/super/routines', { name: 'Morning brief', instruction: 'Say what changed overnight.', projectId: null, schedule: { kind: 'daily', at: '08:30' } });
    await call('PATCH', `/api/super/routines/${morning.routines[0].id}`, { enabled: false });
    await call('PATCH', '/api/settings', { superQuietFrom: '22:00', superQuietTo: '07:00', superMaxWakesPerHour: 4, messageLimit: 30, superPaused: false });
    await t.idle();
    const ids = { ada: ada.id, bo: bo.id, cy: cy.id, dee: dee.id };
    await t.stop();
    await writeHistory(t.home, ids);
    return { data: t.home, files: path.join(t.run, 'files'), root: t.run };
  } catch (err) {
    await t.stop();
    throw err;
  }
}

/** What has no route: each agent's history, a peer exchange, and a turn that was running when the server stopped. */
async function writeHistory(data: string, ids: { ada: string; bo: string; cy: string; dee: string }): Promise<void> {
  const { Store } = await import('../../../server/store.ts');
  const store = new Store(data);
  store.load();
  let minute = 0;
  const at = () => T0 + (minute++) * 60_000;
  const add = (agentId: string, kind: Entry['kind'], text: string, extra: Partial<Entry> = {}): Entry => {
    const entry: Entry = { id: randomUUID(), agentId, ts: at(), kind, text, ...extra };
    store.appendEntry(entry);
    return entry;
  };
  const turn = (agentId: string, prompt: string, reply: string, tool?: Entry['tool']) => {
    const user = add(agentId, 'user', prompt);
    add(agentId, 'turn', '', { turn: { source: 'user', entryId: user.id } });
    if (tool) add(agentId, 'tool', '', { tool });
    add(agentId, 'agent', reply);
    add(agentId, 'done', '', { meta: { costUsd: 0.0123, durationMs: 4200, tokens: 1800 } });
  };
  turn(ids.ada, 'Fix the flaky login test in web.', 'The test waited on a fixed timer. It now waits for the page to say it is ready; ten runs passed.', { name: 'Bash', summary: 'npm test -- login', output: '10 passed', status: 'ok' });
  turn(ids.bo, 'Review the login fix.', 'No findings. The wait has a ceiling, so a broken page still fails the test.');
  turn(ids.dee, 'List the routes the app calls.', 'Twelve routes; the list is in docs/routes.md.', { name: 'Read', summary: 'server/routes.ts', status: 'ok' });
  add(ids.dee, 'system', 'Session started fresh.', { sessionStart: true });
  // Cy was mid-turn when the server stopped: the next start cuts it (manager.ts init) and says so.
  const asked = add(ids.cy, 'user', 'Split the settings page into tabs.');
  add(ids.cy, 'turn', '', { turn: { source: 'user', entryId: asked.id } });
  const cy = store.agents.get(ids.cy)!;
  store.agents.get(ids.dee)!.engine = 'antigravity';
  Object.assign(cy, { engine: 'orcacode', status: 'working', activity: 'Editing the settings page', turnStartedAt: at() });

  // Ada asks Bo for a review over peer mail; Bo answers. Both delivered, so nothing is left to send.
  const conversation: Conversation = { id: randomUUID(), startedBy: ids.ada, messageLimit: 30, stopped: false, createdAt: at() };
  const ask: PeerMessage = { id: randomUUID(), conversationId: conversation.id, fromAgentId: ids.ada, fromName: 'Ada', toAgentId: ids.bo, toName: 'Bo', text: 'Could you review the login fix on feat/login-wait?', expectsReply: true, ts: at(), status: 'delivered' };
  const answer: PeerMessage = { id: randomUUID(), conversationId: conversation.id, replyTo: ask.id, fromAgentId: ids.bo, fromName: 'Bo', toAgentId: ids.ada, toName: 'Ada', text: 'Reviewed: no findings.', expectsReply: false, ts: at(), status: 'delivered' };
  store.conversations.push(conversation);
  store.messages.push(ask, answer);
  for (const message of [ask, answer]) {
    const entry: Entry = { id: `peer:${message.id}`, agentId: message.toAgentId, ts: message.ts, kind: 'peer', text: message.text, peer: message };
    store.appendEntry(entry);
  }
  store.flush();
}

/** Copies a data folder into a home: secrets and logs left out, this run's paths as $DATA and $FILES. */
function copyHome(from: string, to: string, run: { data: string; files: string; root: string }): void {
  const swaps: [string, string][] = [];
  for (const [text, token] of [[run.files, '$FILES'], [run.data, '$DATA'], [path.join(run.root, 'home'), '$HOME']] as [string, string][]) {
    swaps.push([text, token]);
    const real = fs.realpathSync(text);
    if (real !== text) swaps.push([real, token]);
    if (text.startsWith('/var/')) swaps.push([`/private${text}`, token]);
  }
  swaps.sort((a, b) => b[0].length - a[0].length);
  const walk = (src: string, dst: string) => {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (LEFT_OUT.test(name)) continue;
      const s = path.join(src, name);
      const d = path.join(dst, name);
      if (fs.statSync(s).isDirectory()) { walk(s, d); continue; }
      let text = fs.readFileSync(s, 'utf8');
      for (const [literal, token] of swaps) text = text.split(literal).join(token);
      fs.writeFileSync(d, text);
    }
  };
  walk(from, to);
}

// ---- older eras, each by its build's writer --------------------------------------------------------

const readJson = (file: string): Json => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file: string, value: unknown) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const omit = (value: Json, keys: string[]) => Object.fromEntries(Object.entries(value).filter(([k]) => !keys.includes(k)));

/** Fields each era's types did not have yet (shared/types.ts at its last build), dropped from what it saved. */
const NEWER_FIELDS = {
  '2026-12-01': { agent: ['heldNotes', 'midTurnTaken', 'midTurnDeferred'], settings: ['wakeCapZeroIsUnlimited'], message: ['midTurn', 'stop'], project: [] as string[], conversation: [] as string[] },
  '2026-11-12': {
    agent: ['machine', 'createdBy', 'roleSetBy', 'stoppedByUser', 'issueUpdates', 'ledUpdates', 'heldNotes', 'midTurnTaken', 'midTurnDeferred', 'checkbacks', 'watches'],
    settings: ['wakeCapZeroIsUnlimited', 'superAutonomy', 'superAskFirst', 'superPaused'],
    message: ['side', 'remote', 'midTurn', 'stop'], project: ['machine', 'leadId'], conversation: [] as string[],
  },
  '2026-11-09': {
    agent: ['machine', 'createdBy', 'roleSetBy', 'stoppedByUser', 'issueUpdates', 'ledUpdates', 'heldNotes', 'midTurnTaken', 'midTurnDeferred', 'checkbacks', 'watches', 'projectIds'],
    settings: ['wakeCapZeroIsUnlimited', 'superAutonomy', 'superAskFirst', 'superPaused'],
    message: ['side', 'remote', 'midTurn', 'stop'], project: ['machine', 'leadId', 'code'], conversation: ['stoppedBy'],
  },
} as const;

/** state.json as an older build saved it. */
function olderState(home: string, era: keyof typeof NEWER_FIELDS, change: (state: Json) => void = () => {}): void {
  const file = path.join(home, 'state.json');
  const state = readJson(file);
  const fields = NEWER_FIELDS[era];
  state.agents = (state.agents as Json[]).map(a => omit(a, [...fields.agent]));
  state.projects = (state.projects as Json[]).map(p => omit(p, [...fields.project]));
  state.settings = omit(state.settings as Json, [...fields.settings]);
  state.messages = (state.messages as Json[]).map(m => omit(m, [...fields.message]));
  state.conversations = (state.conversations as Json[]).map(c => omit(c, [...fields.conversation]));
  change(state);
  writeJson(file, state);
}

/** 2026-12-01 (2e6b851^): an hourly cap of 0 meant no wake-ups at all; the next build keeps that meaning once (store.ts load). */
function era20261201(home: string): void {
  olderState(home, '2026-12-01', state => { (state.settings as Settings).superMaxWakesPerHour = 0; });
}

/**
 * super.json's backlog as builds before ACH-D41 kept it: the old record (shared/issues.ts
 * legacyIssue, the very writer today's build uses for a downgrade copy) without the key those builds
 * never had, and no issues.json.
 */
function legacyBacklog(home: string): Json[] {
  const { issues } = readJson(path.join(home, 'issues.json')) as unknown as { issues: SuperIssue[] };
  fs.rmSync(path.join(home, 'issues.json'));
  return issues.map(issue => omit(legacyIssue(issue) as unknown as Json, ['key']));
}

/** super.json with only the fields the builds of 2026-11 wrote (server/superAgent.ts Stored at c62e80c). */
function olderSuper(home: string, backlogKey: 'issues' | 'goals', log: Json[]): void {
  const file = path.join(home, 'super.json');
  const stored = readJson(file);
  const backlog = legacyBacklog(home);
  writeJson(file, { asks: stored.asks ?? [], log, wakes: [], [backlogKey]: backlog, routines: stored.routines ?? [] });
}

/** 2026-11-12 (after c62e80c, ACH-D38; before 07a4633): issues under "issues" in super.json, the old record. */
function era20261112(home: string): void {
  olderState(home, '2026-11-12');
  olderSuper(home, 'issues', []);
}

/**
 * 2026-11-09 (e6ca59c^): one projectId per agent (null for every project), looks under the first
 * set's shape names, the backlog as "goals" with a "goal" undo in the log, and a channel reply that
 * names its parent (inReplyTo) without a threadId, which store.ts readPosts resolves.
 */
function era20261109(home: string): void {
  const FIRST_NAMES: Record<string, string> = { disc: 'circle', tile: 'squircle', dome: 'triangle', bean: 'pebble', arch: 'capsule', pentagon: 'pentagon', cloud: 'blob', almond: 'diamond' };
  const before = readJson(path.join(home, 'state.json'));
  olderState(home, '2026-11-09', state => {
    state.agents = (state.agents as Json[]).map((agent, i) => {
      const original = (before.agents as Json[])[i];
      const ids = original.projectIds as string[] | null;
      const look = agent.avatar as { shape: string } | undefined;
      return {
        ...agent,
        projectId: ids === null ? null : ids[0] ?? null,
        ...(look ? { avatar: { ...look, shape: FIRST_NAMES[look.shape] ?? look.shape } } : {}),
      };
    });
  });
  const goal = (readJson(path.join(home, 'issues.json')) as { issues: Json[] }).issues.find(i => i.title === 'Write the API docs');
  olderSuper(home, 'goals', goal ? [{
    id: randomUUID(), at: T0 - 3_600_000, tool: 'add_goal', summary: 'Added the goal "Write the API docs"', why: 'The user asked for docs before the release.',
    undo: { kind: 'goal', goalId: goal.id, before: null },
  }] : []);
  // The thread reply as builds before threadId on every reply wrote it: its parent only.
  const channels = path.join(home, 'channels');
  for (const name of fs.readdirSync(channels)) {
    const file = path.join(channels, name);
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Json);
    const out = lines.map(post => (post.threadId && post.threadId !== post.id ? { ...omit(post, ['threadId']), inReplyTo: post.threadId } : post));
    fs.writeFileSync(file, out.map(post => `${JSON.stringify(post)}\n`).join(''));
  }
}

// ---- main ----------------------------------------------------------------------------------------

const run = await recordNewest();
try {
  const newest = path.join(HOMES, NEWEST);
  fs.rmSync(newest, { recursive: true, force: true });
  copyHome(run.data, newest, run);
  for (const [era, transform] of [['2026-12-01', era20261201], ['2026-11-12', era20261112], ['2026-11-09', era20261109]] as const) {
    const home = path.join(HOMES, era);
    fs.rmSync(home, { recursive: true, force: true });
    fs.cpSync(newest, home, { recursive: true });
    transform(home);
  }
  console.log(`Wrote ${NEWEST}, 2026-12-01, 2026-11-12 and 2026-11-09 in ${path.relative(process.cwd(), HOMES)}.`);
} finally {
  fs.rmSync(run.root, { recursive: true, force: true });
}

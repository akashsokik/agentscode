// ACH-388: the claim upkeep over HTTP, against any PODCODE_CONTRACT_TARGET and core: an idle agent is
// asked once to claim ready work (manager.ts promptToClaim), not while paused, stopped or busy; a
// claim about to lapse is warned of once per lease (warnLapsing). The TypeScript core's answers are
// the oracle: the same steps, the same turns.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { atLocalNoon } from './clock.ts';
import { coreKind, rustBinary, start as startAnyTime, targetKind, type StartOptions, type Target } from './target.ts';

// The default quiet hours (22:00 to 08:00) hold every prompt these cases wait for: each server starts at
// local noon (ACH-441), so they pass at any hour.
const AT_NOON = atLocalNoon();
const start = (options: StartOptions = {}) => startAnyTime({ ...options, env: { ...AT_NOON, ...options.env } });

const MINUTE = 60_000;
type Turn = Awaited<ReturnType<Target['engines']['nextTurn']>>;

async function project(t: Target, name: string) {
  return t.api.addProject({ path: t.dir(name), name });
}

async function developer(t: Target, projectId: string, name = 'Dev') {
  return t.api.createAgent({ name, engine: 'antigravity', role: 'dev', projectId, autonomy: 'full' });
}

async function addIssue(t: Target, projectId: string, title: string) {
  const view = await t.api.addIssue({ projectId, text: title });
  const issue = view.issues.find((i: { text: string }) => i.text === title);
  assert.ok(issue, `${title} was added`);
  return issue as { id: string; key: string };
}

/** The claim prompt for an issue, if the engine got one by now. */
const claimPrompts = (t: Target, key: string) => t.engines.turns.filter(turn => turn.prompt.includes(`PodCode (ACH-131): you are idle, and ${key}`));

/**
 * The server with quiet hours off (shared/superAgent.ts QUIET_HOURS_OFF): a fresh home has them on
 * from 22:00, and these cases move the clock 26 minutes, so run in the evening they held the
 * warnings (ACH-434).
 */
async function startAwake(): Promise<Target> {
  const t = await start();
  await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  return t;
}

async function settle(t: Target) {
  await t.idle();
  await new Promise(resolve => setTimeout(resolve, 300));
  await t.idle();
}

test('an idle developer is asked once to claim the ready issue in its project', async () => {
  const t = await startAwake();
  try {
    const p = await project(t, 'web');
    await developer(t, p.id);
    const issue = await addIssue(t, p.id, 'Fix the flaky fixture');
    const turn = await t.engines.nextTurn({ engine: 'agy', text: `you are idle, and ${issue.key}` });
    assert.match(turn.prompt, /is ready for you\. claim_issue/);
    await turn.complete('Not now.');
    await settle(t);
    // The same ready issues again: no second prompt, so a prompt it let pass starts no loop.
    await t.api.addIssue({ projectId: null, text: 'Elsewhere, not in its project' });
    await settle(t);
    assert.equal(claimPrompts(t, issue.key).length, 1, 'asked once');
  } finally { await t.stop(); }
});

test('a full engine leaves ready work for another developer, and gets prompts again when usage drops', {
  skip: ['inproc', 'url'].includes(targetKind()) ? 'needs the usage stand-in' : false,
}, async () => {
  const t = await startAwake();
  try {
    const p = await project(t, 'routing');
    await developer(t, p.id, 'Limited');
    const usage = async (remaining: number) => {
      const reset = new Date(Date.now() + 86_400_000).toISOString();
      t.engines.usage({ agy: { stdout: { status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini models',
        buckets: [{ window: 'weekly', remaining_fraction: remaining, reset_time: reset }] }] } } } } });
      const reading = await t.http('POST', '/api/usage/antigravity/refresh');
      assert.equal(reading.status, 200, reading.text);
      assert.equal(reading.json.windows[0].usedPercent, 100 * (1 - remaining));
    };
    await usage(0);
    const first = await addIssue(t, p.id, 'Route to an engine with room');
    await settle(t);
    assert.equal(claimPrompts(t, first.key).length, 0);
    await t.api.createAgent({ name: 'Available', engine: 'claude', role: 'dev', projectId: p.id, autonomy: 'full' });
    await t.http('POST', '/__contract/tick');
    const other = await t.engines.nextTurn({ engine: 'claude', text: 'you are idle, and ' + first.key });
    assert.equal(claimPrompts(t, first.key).length, 1);
    await usage(0.75);
    const next = await addIssue(t, p.id, 'Room again');
    const turn = await t.engines.nextTurn({ engine: 'agy', text: 'you are idle, and ' + next.key });
    await turn.complete('Ready.');
    await other.complete('Ready.');
  } finally { await t.stop(); }
});

test('no claim prompt while PodCode is paused or the agent was stopped; a busy agent is asked after its turn', async () => {
  const t = await startAwake();
  try {
    const p = await project(t, 'api');
    await t.api.settings({ superPaused: true });
    await developer(t, p.id, 'Paused');
    const held = await addIssue(t, p.id, 'Held while paused');
    await settle(t);
    assert.equal(claimPrompts(t, held.key).length, 0, 'nothing while paused');
    await t.api.settings({ superPaused: false });

    const stopped = await developer(t, p.id, 'Stopped');
    await t.api.stop(stopped.id);
    const second = await addIssue(t, p.id, 'Held for a stopped agent');
    // The paused developer is asked now (it may claim); the stopped one never is.
    const asked = await t.engines.nextTurn({ engine: 'agy', text: 'you are idle, and' });
    await asked.complete('Later.');
    await settle(t);
    // Both cores write the system line "<key> is ready; PodCode asked <name> to take it." with a prompt.
    const lines = (await t.api.entries(stopped.id)).map((e: { text?: string }) => e.text ?? '').join('\n');
    assert.doesNotMatch(lines, /PodCode asked Stopped/, 'never the stopped agent');
    assert.ok(second.key);

    // A busy agent: its own turn runs; the prompt waits for it to end.
    const busy = await t.api.createAgent({ name: 'Busy', engine: 'antigravity', role: 'dev', projectId: (await project(t, 'busy')).id, autonomy: 'full' });
    await t.api.send(busy.id, 'Long work');
    const work = await t.engines.nextTurn({ engine: 'agy', text: 'Long work' });
    const busyProject = (await t.api.state()).agents.find((a: { id: string }) => a.id === busy.id).projectIds[0];
    const queued = await addIssue(t, busyProject, 'Waits for the busy one');
    await settle(t);
    assert.equal(claimPrompts(t, queued.key).length, 0, 'not mid-turn');
    await work.complete('Done.');
    await settle(t);
    // Asked at the turn end (manager.ts's own pass, which the Rust core makes) or at the latest on the
    // minute tick (ACH-344): on the TS core the turn end's pass still finds its runner busy.
    await t.http('POST', '/__contract/tick');
    const after = await t.engines.nextTurn({ engine: 'agy', text: `you are idle, and ${queued.key}` });
    await after.complete('Ok.');
  } finally { await t.stop(); }
});

test('a claim about to lapse is warned of once per lease, as a turn', async () => {
  const t = await startAwake();
  try {
    const p = await project(t, 'lapse');
    const dev = await developer(t, p.id, 'Holder');
    const issue = await addIssue(t, p.id, 'Hold this one');
    const prompted: Turn = await t.engines.nextTurn({ engine: 'agy', text: `you are idle, and ${issue.key}` });
    assert.ok(prompted.token);
    const claimed = await t.http('POST', '/api/comms', { tool: 'claim_issue', args: { issue_id: issue.key } }, { 'x-podcode-user': '', Authorization: `Bearer ${prompted.token}` });
    assert.equal(claimed.status, 200, claimed.text);
    await prompted.complete('Claimed.');
    await settle(t);
    // 26 minutes on, the 30-minute lease ends within the warning's 5: the holder is told, once.
    await t.advanceClock(26 * MINUTE);
    await t.http('POST', '/__contract/tick');
    const warned = await t.engines.nextTurn({ engine: 'agy', text: `your claim on ${issue.key}` });
    assert.match(warned.prompt, /lapses in about \d+ minutes?: none of your recent turns worked on it/);
    await warned.complete('Still on it.');
    await settle(t);
    await t.advanceClock(MINUTE);
    await t.http('POST', '/__contract/tick');
    await settle(t);
    const warnings = t.engines.turns.filter(turn => turn.prompt.includes(`PodCode (ACH-150): your claim on ${issue.key}`));
    assert.equal(warnings.length, 1, 'once per lease');
    assert.ok((await t.api.state()).agents.some((a: { id: string }) => a.id === dev.id));
  } finally { await t.stop(); }
});

// ACH-434 (Ivy's L2 on ACH-388): lapse warnings go out CLAIM_PROMPTS_IN_FLIGHT (2) at a time on the
// minute tick. An Antigravity agent's own turn ending just before must not take a slot ahead of them:
// on the TS core its runner is still closing agy at the turn end's prompt, so that prompt waits.
test('lapse warnings go out two at a time; an agent whose turn just ended takes no slot ahead of them', async () => {
  const t = await startAwake();
  try {
    const p = await project(t, 'lapses');
    for (const name of ['H1', 'H2', 'H3', 'H4']) await developer(t, p.id, name);
    for (let n = 1; n <= 4; n++) await addIssue(t, p.id, `Lapse ${n}`);
    // Each holder claims the issue its prompt names.
    for (let claimed = 0; claimed < 4; claimed++) {
      const turn: Turn = await t.engines.nextTurn({ engine: 'agy', text: 'you are idle, and' });
      const key = /you are idle, and (\S+)/.exec(turn.prompt)![1];
      const res = await t.http('POST', '/api/comms', { tool: 'claim_issue', args: { issue_id: key } }, { 'x-podcode-user': '', Authorization: `Bearer ${turn.token}` });
      assert.equal(res.status, 200, res.text);
      await turn.complete('Claimed.');
      await settle(t);
    }
    // Another agent is busy with its own work while ready work waits for it.
    const elsewhere = await project(t, 'elsewhere');
    const idle = await developer(t, elsewhere.id, 'Idle');
    await t.api.send(idle.id, 'Long work');
    const work = await t.engines.nextTurn({ engine: 'agy', text: 'Long work' });
    await addIssue(t, elsewhere.id, 'Ready for the idle one');
    await settle(t);
    // 26 minutes on, all four leases end within the warning's 5; the busy agent's turn ends first.
    await t.advanceClock(26 * MINUTE);
    await work.complete('Done.');
    await settle(t);
    await t.http('POST', '/__contract/tick');
    await settle(t);
    const warned = () => t.engines.turns.filter(turn => turn.prompt.includes('PodCode (ACH-150): your claim on'));
    // A warning is a turn the engine has to start, which takes as long as the machine lets it: wait for
    // the turns themselves, not for a length of time (ACH-585). Then settle, so a third would show.
    const reached = async (count: number) => {
      for (const deadline = Date.now() + 30_000; warned().length < count && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 25));
      await settle(t);
    };
    await reached(2);
    assert.equal(warned().length, 2, `the first batch is two warnings: ${warned().map(turn => /your claim on (\S+)/.exec(turn.prompt)?.[1])}`);
    // Later rounds tell the rest: every turn that is open ends, then the next minute's tick.
    const drain = async () => {
      for (;;) {
        const open = t.engines.turns.filter(turn => !turn.ended);
        if (!open.length) return;
        for (const turn of open) await turn.complete('Noted.');
        await settle(t);
      }
    };
    for (let round = 0; round < 4 && warned().length < 4; round++) {
      const before = warned().length;
      await drain();
      await t.http('POST', '/__contract/tick');
      await reached(Math.min(4, before + 2));
    }
    assert.equal(warned().length, 4, 'every holder is told once');
  } finally { await t.stop(); }
});

// ACH-469 (Ivy's L1 and L2 on ACH-465): claimWorking says a holder mid-turn works on only while its
// turn showed a sign of life within the quiet limit (15 minutes) by the claim clock, and manager.ts
// stamps turnActivityAt from claimClock() too. The holder is mid-turn when the claim clock moves past
// its 30-minute lease. A turn that then shows life keeps the claim; a stamp from the wall clock would
// look 31 minutes old and let it lapse mid-work. A turn quiet all along lets it lapse; the issue
// tools' claimWorking not asking the turn loop (TurnHost::turn_alive) would keep it.
async function midTurnLease(alive: boolean) {
  const t = await startAwake();
  try {
    const p = await project(t, 'alive');
    const dev = await developer(t, p.id, 'Holder');
    const issue = await addIssue(t, p.id, 'Long running work');
    const prompted: Turn = await t.engines.nextTurn({ engine: 'agy', text: `you are idle, and ${issue.key}` });
    const claimed = await t.http('POST', '/api/comms', { tool: 'claim_issue', args: { issue_id: issue.key } }, { 'x-podcode-user': '', Authorization: `Bearer ${prompted.token}` });
    assert.equal(claimed.status, 200, claimed.text);
    await prompted.complete('Claimed.');
    await settle(t);
    await t.api.send(dev.id, 'Keep going on it');
    const work = await t.engines.nextTurn({ engine: 'agy', text: 'Keep going on it' });
    await settle(t);
    await t.advanceClock(31 * MINUTE);
    if (alive) await work.think('Still working');
    await settle(t);
    await t.http('POST', '/__contract/tick');
    await settle(t);
    const res = await t.http('GET', '/api/super');
    const found = (res.json.issues as { id: string; claim?: { agentId: string } | null }[]).find(i => i.id === issue.id);
    if (alive) assert.equal(found?.claim?.agentId, dev.id, 'a turn alive by the claim clock keeps its claim');
    else assert.equal(found?.claim ?? null, null, 'a turn quiet past the limit lets its claim lapse');
    await work.complete('Done.');
    await settle(t);
  } finally { await t.stop(); }
}

test('a holder whose turn shows life after the claim clock moved keeps its claim (ACH-469)', () => midTurnLease(true));
test('a holder whose turn stayed quiet past the limit loses its claim at the lease end (ACH-469)', () => midTurnLease(false));

/**
 * ACH-459 (ACH-434, ACH-N295): antigravity.ts ends agy's turn, then its runner stays busy until agy's
 * process closed, so a claim pass inside that close window (the minute tick's, an issue change's)
 * prompts nobody; the agent is asked once it is ready. The stub agy lingers 1.5 s after the server
 * ends it, so the window is long and fixed; the tick or the issue comes 150 ms after the agent shows
 * no longer working. Counted as the core's "<key> is ready; PodCode asked D1" lines: a prompt sent in
 * the window would only start its turn after the old process exits.
 */
async function closeWindow(kind: 'tick' | 'issue') {
  const t = await startAwake();
  try {
    t.engines.linger('agy', 1500);
    const p = await project(t, 'window');
    const d = await developer(t, p.id, 'D1');
    await t.api.send(d.id, 'User work');
    const work = await t.engines.nextTurn({ engine: 'agy', text: 'User work' });
    // The tick's case: the issue is ready while D1 is busy, so only a pass can ask.
    if (kind === 'tick') await addIssue(t, p.id, 'Ready in the window');
    await new Promise(resolve => setTimeout(resolve, 300));
    const asked = async () => (await t.api.entries(d.id)).filter((e: { text?: string }) => / is ready; PodCode asked D1 to take it\./.test(e.text ?? '')).length;
    assert.equal(await asked(), 0, 'not while its turn runs');
    const ended = work.complete('Done.');
    for (let n = 0; n < 2000; n++) {
      const state = await t.api.state();
      if (state.agents.find((a: { id: string; status: string }) => a.id === d.id)?.status !== 'working') break;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    await new Promise(resolve => setTimeout(resolve, 150));
    if (kind === 'tick') await t.http('POST', '/__contract/tick');
    else await addIssue(t, p.id, 'Ready in the window');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(await asked(), 0, `a ${kind} inside agy's close window prompts nobody`);
    await ended;
    // Past the window: D1 is ready, and asked once (by its own ready's pass or the next tick).
    await new Promise(resolve => setTimeout(resolve, 2500));
    await t.http('POST', '/__contract/tick');
    const prompt = await t.engines.nextTurn({ engine: 'agy', text: 'you are idle, and' });
    await prompt.complete('Later.');
    await settle(t);
    assert.equal(await asked(), 1, 'asked once, after the window');
  } finally { await t.stop(); }
}

test("a minute tick inside agy's close window prompts nobody (ACH-459)", () => closeWindow('tick'));
test("an issue change inside agy's close window prompts nobody (ACH-459)", () => closeWindow('issue'));

/**
 * ACH-473 (Ivy's ACH-459 L1): an engine host older than ACH-434 never says `ready` after agy's process
 * closed. The core is ready anyway READY_FALLBACK (5 s) after the turn's end, and a claim pass then
 * asks the agent; before that it is busy, so a tick asks nobody. The stand-in host is the real
 * podcode-engines with its `ready` lines dropped (engine/old-host.mjs). The core=rust host only.
 */
const rustHost = coreKind() === 'rust' && process.platform !== 'win32' ? false : 'core=rust only: the Rust engine host and its ready fallback (a POSIX launcher)';
test('an agy turn on a host that never says ready is ready 5 s on, and the claim prompt follows (ACH-473)', { skip: rustHost }, async () => {
  const launchers = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-old-host-'));
  const launcher = path.join(launchers, 'podcode-engines');
  fs.writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${path.join(import.meta.dirname, 'engine', 'old-host.mjs')}" "$@"\n`, { mode: 0o755 });
  const real = path.join(path.dirname(rustBinary()), 'podcode-engines');
  const t = await start({ env: { PODCODE_CONTRACT_ENGINES: launcher, PODCODE_CONTRACT_REAL_ENGINES: real } });
  try {
    await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
    const p = await project(t, 'old-host');
    const d = await developer(t, p.id, 'D1');
    await t.api.send(d.id, 'User work');
    const work = await t.engines.nextTurn({ engine: 'agy', text: 'User work' });
    await addIssue(t, p.id, 'Ready behind an old host');
    const asked = async () => (await t.api.entries(d.id)).filter((e: { text?: string }) => / is ready; PodCode asked D1 to take it\./.test(e.text ?? '')).length;
    await work.complete('Done.');
    const ended = Date.now();
    for (let n = 0; n < 2000; n++) {
      const state = await t.api.state();
      if (state.agents.find((a: { id: string; status: string }) => a.id === d.id)?.status !== 'working') break;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    // Well past agy's own close, which this host never reports: still busy, so the tick asks nobody.
    await new Promise(resolve => setTimeout(resolve, 1500));
    await t.http('POST', '/__contract/tick');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(await asked(), 0, 'no ready from the host, and the fallback not yet');
    // Past the fallback: ready, and asked once (by its ready's pass or this tick).
    await new Promise(resolve => setTimeout(resolve, Math.max(0, ended + 5500 - Date.now())));
    await t.http('POST', '/__contract/tick');
    const prompt = await t.engines.nextTurn({ engine: 'agy', text: 'you are idle, and' });
    await prompt.complete('Later.');
    await settle(t);
    assert.equal(await asked(), 1, 'asked once, after the fallback');
  } finally {
    await t.stop();
    fs.rmSync(launchers, { recursive: true, force: true });
  }
});

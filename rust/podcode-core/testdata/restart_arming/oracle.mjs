#!/usr/bin/env node
// The TypeScript oracle for take_action restart under core=rust (ACH-430): manager.ts armRestart (its
// project, the app-only switch, the Node outside the app, an open entry followed before a new run, the
// start, the Decisions entry, the ask it uses) and syncRestart (the entry's line and checks from the
// slot's state file, final once verified or failed, the SuperAgent's report through the watcher), with
// restartLine, restartLink and restartReport through them.
//
// A seeded home with fixed ids, a fixed clock and fixed UUIDs. The slot itself is a stand-in: its start
// answers (or throws) as each step says, and its state file reads as the step sets it. Each step is a
// SuperAgent take_action restart, a sync (the poll timer's pass), or a setting; recorded after it: the
// answer, the starts asked for, the restart entries of the Decisions log, the updates waiting for the
// SuperAgent and the asks used.
//
//   node rust/podcode-core/testdata/restart_arming/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/restart_arming/oracle.mjs --check   fails if it is stale (npm test)
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
const { Hub } = await import(`${root}/server/hub.ts`);
const { AgentManager } = await import(`${root}/server/manager.ts`);
const { Store } = await import(`${root}/server/store.ts`);
const { FakeDreamEngine, FakeRunner, tempDir } = await import(`${root}/tests/helpers.ts`);

const NOW = 1_800_000_000_000;
const ENGINE = { available: true, path: '/usr/bin/false', version: '0.0.0' };
const agent = (id, name, role, projectIds, extra = {}) => ({ id, name, role, engine: 'claude', projectIds, status: 'idle', autonomy: 'full', instructions: '', avatar: { shape: 'dome', color: 'rose', eyes: 'tall' }, ...extra });

const realUUID = crypto.randomUUID;
const realNow = Date.now;
let n = 0;
crypto.randomUUID = () => `u${++n}`;
syncBuiltinESMExports();
Date.now = () => NOW;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

const base = tempDir('restart-arming');
const rootDir = fs.realpathSync(base);
const data = path.join(rootDir, '.podcode');
const own = path.join(rootDir, 'podcode');
const other = path.join(rootDir, 'other');
for (const dir of [data, own, other]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({
  agents: [agent('b2', 'Bo', 'dev', ['p1']), agent('s9', 'SuperAgent', 'super', null)],
  projects: [{ id: 'p1', name: 'PodCode', path: own, code: 'ACH' }, { id: 'p2', name: 'Other', path: other, code: 'OTH' }],
  messages: [], conversations: [],
}));
const mask = value => JSON.parse(JSON.stringify(value).split(rootDir).join('$ROOT').split(base).join('$ROOT'));

/** The slot's checks, as restartSlot.ts names them. */
const CHECKS = ['target', 'build', 'bundle', 'idle', 'window_before', 'unlocked', 'backup', 'mail_before', 'restart', 'mail_after', 'served_commit', 'window_after', 'signature', 'render', 'grants'];
const T1 = '1'.repeat(40), T2 = '2'.repeat(40);
const at = NOW - 60_000;
/** A state file: its phase and target, each check named passed unless the step says otherwise. */
const slot = (id, phase, { target, passed = 0, checks = {}, error } = {}) => ({
  id, phase, requestedAt: at, updatedAt: NOW, ...(target ? { target } : {}),
  checks: { ...Object.fromEntries(CHECKS.slice(0, passed).map(name => [name, { status: 'passed', detail: `${name} ok`, at }])), ...checks },
  ...(error ? { error } : {}),
});

const out = { now: NOW, steps: [] };
try {
  const store = new Store(data);
  store.load();
  const manager = new AgentManager(store, new Hub(), { claude: ENGINE, codex: ENGINE, orcacode: ENGINE, antigravity: ENGINE }, {
    createRunner: ctx => new FakeRunner(ctx), worktreesRoot: path.join(rootDir, 'worktrees'), dreamEngine: new FakeDreamEngine().engine, claimClock: () => NOW,
  });
  // The slot's stand-ins: the switch (none until a step sets it), the paths, the start and the state file.
  let startAnswer = null;
  let state = null;
  let readError = null;
  let paths = { appPath: path.join(rootDir, 'Applications', 'PodCode.app'), runtime: path.join(rootDir, 'node', 'bin', 'node') };
  const starts = [];
  const start = options => {
    starts.push(mask(options));
    if (startAnswer?.throw) throw new Error(startAnswer.throw);
    state = startAnswer.state;
    return { state };
  };
  manager.restartSlotStart = null;
  manager.restartSlotPaths = () => paths;
  manager.restartSlotRead = () => {
    if (readError) throw new Error(readError);
    return state;
  };
  manager.init();
  manager.updateSettings({ superPaused: true, superAutonomy: 'full', superQuietFrom: '00:00', superQuietTo: '00:00' });
  for (const who of ['b2', 's9']) await manager.send(who, `Task for ${who}`);
  await settle();
  const tokens = Object.fromEntries(manager.tokens);
  const call = (tool, args) => manager.commsCall(tokens.s9, tool, args);
  // The poll timer is the test's: each sync is a step of its own.
  const stopTimer = () => { if (manager.restartTimer) clearInterval(manager.restartTimer); manager.restartTimer = null; };
  const restart = (extra = {}) => ({ kind: 'restart', summary: 'Restart PodCode onto the newest main', why: 'Pick up the merged fixes.', agent: 'Bo', task: 'Restart PodCode onto the newest local main.', undo: 'Restart again onto the previous build.', project: 'PodCode', ...extra });

  /** One step: `act` is a take_action restart's input, 'sync' (the timer's pass), or a function (a setting). */
  const step = async (name, act, set = {}) => {
    if ('start' in set) startAnswer = set.start;
    if ('state' in set) state = set.state;
    if ('readError' in set) readError = set.readError;
    if ('paths' in set) paths = set.paths;
    if ('switchOn' in set) manager.restartSlotStart = set.switchOn ? start : null;
    if ('files' in set) for (const [file, text] of Object.entries(set.files)) { fs.mkdirSync(path.dirname(path.join(own, file)), { recursive: true }); fs.writeFileSync(path.join(own, file), text); }
    if ('autonomy' in set) manager.updateSettings({ superAutonomy: set.autonomy });
    const before = starts.length;
    let result = null;
    let input = null;
    if (act === 'sync') {
      manager.syncRestart();
    } else if (act && act.ask) {
      // ask_user for this restart, and the user's Yes: take_action then gives its id.
      const { asked } = await call('ask_user', { question: 'Restart PodCode now?', options: ['Yes', 'No'], for_action: { kind: 'restart', target: 'Bo', task: restart().task } });
      const id = asked.id;
      manager.answerSuper(id, { answer: asked.options[0] });
      input = restart({ ...act.input, approved_ask_id: id });
    } else if (act) {
      input = act;
    }
    if (input) {
      try { result = { ok: await call('take_action', input) }; } catch (e) { result = { status: e.status ?? 500, error: e.message }; }
    }
    await settle();
    stopTimer();
    store.flush();
    const read = file => fs.existsSync(path.join(data, file)) ? JSON.parse(fs.readFileSync(path.join(data, file), 'utf8')) : {};
    const sup = read('super.json');
    const st = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8'));
    const entries = (sup.log ?? []).filter(a => a.restartSlot);
    const asks = (sup.asks ?? []).filter(a => a.forAction?.kind === 'restart');
    const record = {
      name, act: act === 'sync' ? 'sync' : act ? 'take_action' : 'set', input: mask(input),
      set: mask(set),
      result: mask(result), starts: starts.slice(before),
      entries: mask(entries),
      pending: mask(st.superPending ?? []),
      asks: mask(asks.map(a => ({ id: a.id, answer: a.answer ?? null, consumedAt: a.consumedAt ?? null, consumedBy: a.consumedBy ?? null }))),
    };
    // Ids are random on either side: an entry as its slot run's (entry:s1), an ask by its place (ask:1).
    let text = JSON.stringify(record);
    for (const e of entries) text = text.split(JSON.stringify(e.id)).join(JSON.stringify(`entry:${e.restartSlot.id}`));
    asks.forEach((a, i) => { text = text.split(JSON.stringify(a.id)).join(JSON.stringify(`ask:${i + 1}`)); });
    out.steps.push(JSON.parse(text));
  };

  const waiting = { checks: { window_before: { status: 'waiting', detail: 'Current window not signed in.', at } } };
  await step('the restart slot runs only in the app', restart());
  await step('no project named, and none holds the restart scripts', restart({ project: undefined }), { switchOn: true });
  await step('no Node outside the app', restart(), { paths: { appPath: '/Applications/PodCode.app', runtime: null } });
  await step('the slot does not start', restart(), { paths: { appPath: path.join(rootDir, 'Applications', 'PodCode.app'), runtime: path.join(rootDir, 'node', 'bin', 'node') }, start: { throw: 'The restart slot already has a worker.' } });
  // At Full, how to undo it is asked before the slot is touched (the slot would refuse this one too).
  await step('Full with neither undo nor no_undo: refused before the slot', restart({ undo: undefined }));
  await step('armed: queued', restart(), { start: { state: slot('s1', 'queued') } });
  await step('asked again while armed: no second run', restart());
  await step('the slot builds its target', 'sync', { state: slot('s1', 'building', { target: T1, passed: 1 }) });
  await step('built, waiting for a signed-in window', 'sync', { state: slot('s1', 'waiting', { target: T1, passed: 5, ...waiting }) });
  await step('a pass with nothing new changes nothing', 'sync');
  await step('restarting; asked again: too late for a newer main', restart(), { state: slot('s1', 'restarting', { target: T1, passed: 8 }) });
  await step('restarted, checking it', 'sync', { state: slot('s1', 'verifying', { target: T1, passed: 11 }) });
  await step('verified: final, and the SuperAgent hears it', 'sync', { state: slot('s1', 'complete', { target: T1, passed: 15 }) });
  await step('a pass after the end follows nothing', 'sync');
  await step('a new restart after a verified one', restart(), { start: { state: slot('s2', 'queued') } });
  await step('the build failed: nothing replaced', 'sync', { state: slot('s2', 'needs_attention', { target: T2, passed: 1, checks: { build: { status: 'failed', detail: 'npm run dist:mac exited 1:\n  error   TS2322 in\tserver/app.ts', at } }, error: 'npm run dist:mac exited 1' }) });
  await step('a restart that failed after the swap, backed up', restart(), { start: { state: slot('s3', 'queued') } });
  await step('the served commit failed after the swap', 'sync', { state: slot('s3', 'needs_attention', { target: T2, passed: 10, checks: { backup: { status: 'passed', detail: '/Users/x/PodCode Backups/PodCode-0.4.3.app', at }, served_commit: { status: 'failed', detail: `The window serves ${T1.slice(0, 7)}, not ${T2.slice(0, 7)}.`, at } } }) });
  await step('a restart that failed after the swap, no backup', restart(), { start: { state: slot('s4', 'queued') } });
  await step('it stopped after the swap with only an error', 'sync', { state: slot('s4', 'needs_attention', { target: T2, passed: 6, checks: { backup: { status: 'skipped', detail: '', at }, mail_before: { status: 'passed', detail: 'ok', at }, restart: { status: 'passed', detail: 'restarted', at } }, error: 'PodCode did not come back within 2 minutes.' }) });
  await step('a restart backed up but never swapped', restart(), { start: { state: slot('s5', 'queued') } });
  await step('it stopped with no reason before the swap', 'sync', { state: slot('s5', 'needs_attention', { passed: 0, checks: { backup: { status: 'passed', detail: '/tmp/b.app', at } } }) });
  await step('a restart whose record is replaced', restart(), { start: { state: slot('s6', 'queued') } });
  await step('another run replaced its record', 'sync', { state: slot('other', 'building', { target: T1 }) });
  await step('a restart whose record cannot be read', restart(), { start: { state: slot('s7', 'queued') } });
  await step('its record is unreadable', 'sync', { readError: `Unexpected token } in JSON at position 12 ${'x'.repeat(200)}` });
  await step('a restart whose record is gone', restart(), { readError: null, start: { state: slot('s8', 'queued') } });
  await step('its record is gone', 'sync', { state: null });
  await step('asked first: no approval given', restart(), { autonomy: 'ask', start: { state: slot('s9', 'queued') } });
  await step('asked first: the user\'s yes arms it and is used', { ask: true, input: {} });
  await step('asked first: a yes while it is armed is used on that entry', { ask: true, input: {} });
  await step('the asked restart is verified', 'sync', { autonomy: 'full', state: slot('s9', 'complete', { target: T1, passed: 15 }) });
  await step('PodCode\'s own source, found by its restart scripts', restart({ project: undefined }), { files: { 'scripts/restart-desktop.sh': '#!/bin/sh\n', 'server/restartSlot.ts': '// slot\n' }, start: { state: slot('s10', 'queued') } });
  await manager.shutdown();
} finally {
  crypto.randomUUID = realUUID;
  syncBuiltinESMExports();
  Date.now = realNow;
  fs.rmSync(base, { recursive: true, force: true });
}

const file = path.join(here, 'cases.json');
const text = `${JSON.stringify(out, null, 2)}\n`;
const summary = `${out.steps.length} steps, ${out.steps.filter(s => s.starts.length).length} starts`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error(`restart_arming/cases.json is stale: ${summary} differ (node ${path.relative(root, path.join(here, 'oracle.mjs'))})`);
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`wrote ${summary} to cases.json`);
}
process.exit(0);

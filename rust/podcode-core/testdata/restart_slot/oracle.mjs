#!/usr/bin/env node
// The TypeScript oracle for the restart slot in Rust (ACH-408): server/restartSlot.ts itself, run over
// (a) its pure functions and (b) RestartSlot.run, request and beforeRestartQuit with scripted
// dependencies and a fake clock. src/restart_slot/tests.rs replays every case and must give the same
// answers, the same dependency calls in the same order, and the same state.json at each of them.
//
// The fake clock ticks once on every now() and moves on by `ms` on every pause(ms), so the calls to
// now() must match too, not only their results. Each dependency answers from its own scripted queue;
// its last answer repeats. Every call records its arguments and a digest of state.json as it stands.
// Paths are relative to the scenario's scratch root ($BASE); UUIDs are named in order of appearance.
//
//   node rust/podcode-core/testdata/restart_slot/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/restart_slot/oracle.mjs --check   fails if it is stale (npm test)
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// The grants check stamps its `log show` window in local time: the same zone on both sides.
process.env.TZ = 'UTC';
const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
const slot = await import(`${root}/server/restartSlot.ts`);
const { screenUnlocked, readinessProblem, snapshotRestartMail, compareRestartMail, tccFailures, grantsVerdict, restartSlotLeftovers, RestartSlot, beforeRestartQuit, nativeRestartDependencies } = slot;

const T0 = 1_796_000_000_000;
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(39) + 'd';
const SIG = { authority: 'PodCode Dev', requirement: 'designated => identifier "com.agentscode.app" and anchor apple generic' };
const OTHER_SIG = { authority: 'Someone Else', requirement: SIG.requirement };
const HEALTHY = { ok: true, busyAgents: 0, queued: 0, window: true, askingUser: 0, held: 0 };
const READY = { health: HEALTHY, unlocked: true, building: false };
const MAIL = { at: 5, open: ['c1'], live: { m1: { status: 'queued', contentHash: 'f'.repeat(64) } } };

// ---- (a) the pure functions --------------------------------------------------------------------------

const ioreg = (pairs) => `<?xml version="1.0"?><plist><dict>${pairs.map(([k, v]) => `<key>${k}</key>\n\t<${v}/>`).join('')}</dict></plist>`;
const pure = {
  screenUnlocked: [
    [ioreg([['IOConsoleLocked', 'true']]), true], [ioreg([['CGSSessionScreenIsLocked', 'true']]), true],
    [ioreg([['CGSSessionScreenIsLocked', 'false']]), true], [ioreg([['kCGSSessionOnConsoleKey', 'true']]), true],
    [ioreg([['kCGSSessionOnConsoleKey', 'false']]), true], [ioreg([]), true], [ioreg([['IOConsoleLocked', 'true']]), false],
    [ioreg([['IOConsoleLocked', 'false'], ['kCGSSessionOnConsoleKey', 'true'], ['CGSSessionScreenIsLocked', 'false']]), true],
    ['<key>CGSSessionScreenIsLocked</key>   <true />', true], ['<key>CGSSessionScreenIsLocked</key><yes/>', true],
  ].map(([text, ok]) => ({ text, ok, answer: screenUnlocked(text, ok) })),
  readinessProblem: [
    READY, { ...READY, health: null }, { ...READY, health: { ...HEALTHY, ok: false } }, { ...READY, health: { ...HEALTHY, busyAgents: 1.5 } },
    { ...READY, health: { ...HEALTHY, queued: -1 } }, { ...READY, health: { ...HEALTHY, busyAgents: 2, queued: 3 } },
    { ...READY, health: { ...HEALTHY, window: false } }, { ...READY, unlocked: null }, { ...READY, unlocked: false }, { ...READY, building: true },
    { ...READY, health: { ...HEALTHY, busyAgents: '0' } },
  ].map(ready => ({ ready, answer: readinessProblem(ready) })),
  mail: (() => {
    const state = (messages, conversations) => ({ messages, conversations, other: 1 });
    const m = (id, status, extra = {}) => ({ id, status, from: 'a1', text: `Hello ${id}   café \u{1F600}`, ts: 1.5, ...extra });
    const before = state([m('m1', 'queued'), m('m2', 'delivering', { error: 'x' }), m('m3', 'delivered'), m('m4', 'failed')], [{ id: 'c2', stopped: false }, { id: 'c1', stopped: false }, { id: 'c3', stopped: true }]);
    const out = { snapshots: [], compares: [] };
    const snap = raw => { try { return { snapshot: snapshotRestartMail(raw, 7) }; } catch (e) { return { error: e.message }; } };
    for (const raw of [before, null, { messages: [] }, state([{ id: 1, status: 'queued' }], []), state([], [{ id: 'c', stopped: 'no' }]), state([m('n1', 'queued', { nested: { b: 1, a: [2, { d: 1, c: 0.1 }] } })], [])]) {
      out.snapshots.push({ raw, ...snap(raw) });
    }
    const saved = snapshotRestartMail(before, 7);
    for (const after of [
      before,
      state([m('m1', 'delivered', { redelivered: true }), m('m2', 'failed')], [{ id: 'c1', stopped: false }, { id: 'c2', stopped: false }]),
      state([m('m1', 'delivered', { text: 'changed' }), m('m2', 'cancelled')], [{ id: 'c1', stopped: true }]),
      state([m('m1', 'queued')], [{ id: 'c1', stopped: false }, { id: 'c2', stopped: false }]),
      null, { messages: [{ id: 'x' }], conversations: [] },
    ]) out.compares.push({ after, answer: compareRestartMail(saved, after) });
    return out;
  })(),
  grants: (() => {
    const line = (subject, service) => `2026-12-01 10:00:00.0 Df tccd[1]: Failed to match existing code requirement for subject ${subject} and service ${service}`;
    const logs = [
      ['', ''],
      ['', line('com.agentscode.app', 'kTCCServiceScreenCapture')],
      [line('com.agentscode.app', 'kTCCServiceScreenCapture'), line('com.agentscode.app', 'kTCCServiceScreenCapture')],
      [line('com.agentscode.app', 'kTCCServiceAccessibility'), [line('com.agentscode.app', 'kTCCServiceAccessibility'), line('com.agentscode.app', 'kTCCServiceAppleEvents'), line('com.agentscode.app', 'kTCCServiceOther')].join('\n')],
      [[line('a', 'kTCCServiceCamera'), line('b', 'kTCCServiceMicrophone')].join('\n'), [line('a', 'kTCCServiceCamera'), line('b', 'kTCCServiceMicrophone')].join('\n')],
    ];
    return logs.map(([before, after]) => ({ before, after, failures: [...tccFailures(after)], answer: grantsVerdict(before, after) }));
  })(),
};

// ---- the scratch tree, the masks ---------------------------------------------------------------------

function scratch() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-restart-slot-')));
}
/** Paths as $BASE/..., UUIDs as <uuid1>, <uuid2>, ... in the order they first appear in this scenario. */
function masker(base) {
  const names = new Map();
  return text => text.split(base).join('$BASE').replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/g, id => {
    if (!names.has(id)) names.set(id, `<uuid${names.size + 1}>`);
    return names.get(id);
  });
}
const sha = text => createHash('sha256').update(text).digest('hex').slice(0, 16);
/** Every file and folder under `dir`, relative, sorted by code unit; links shown with their target. */
function tree(dir, base = dir) {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    const rel = path.relative(base, file);
    if (stat.isSymbolicLink()) out.push(`${rel} -> ${fs.readlinkSync(file)}`);
    else if (stat.isDirectory()) { out.push(`${rel}/`); out.push(...tree(file, base)); }
    else out.push(rel);
  }
  return out;
}
/** Build the scenario's fixture: folders, files, links, and fixed times, in order. */
function build(base, steps) {
  for (const step of steps) {
    const at = p => path.join(base, p);
    if (step.mkdir) fs.mkdirSync(at(step.mkdir), { recursive: true });
    if (step.write !== undefined) { fs.mkdirSync(path.dirname(at(step.write)), { recursive: true }); fs.writeFileSync(at(step.write), step.text ?? ''); }
    if (step.link) { fs.mkdirSync(path.dirname(at(step.link)), { recursive: true }); fs.symlinkSync(step.to, at(step.link)); }
    if (step.time) fs.utimesSync(at(step.time), step.at / 1000, step.at / 1000);
  }
}
const options = (base, extra = {}) => ({
  repo: path.join(base, 'repo'), dataDir: path.join(base, 'data'), appPath: path.join(base, 'Applications', 'PodCode.app'), runtime: path.join(base, 'node', 'bin', 'node'),
  pollMs: 1000, stableMs: 2000, waitMs: 60_000, grantsWaitMs: 5000, ...extra,
});
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n'); };

/**
 * Dependencies answering from scripted queues (the last answer repeats), on a fake clock. An answer is
 * { value } or { throw: message }; backup makes its target folder, removeWorktree removes its folder,
 * and restart writes the receipts it is given to the plan's before and after paths first.
 */
function scripted(base, script, record) {
  const queues = structuredClone(script);
  let t = T0;
  const take = name => {
    const queue = queues[name];
    if (!queue?.length) throw new Error(`unscripted ${name}`);
    return queue.length > 1 ? queue.shift() : queue[0];
  };
  const answer = (name, args) => {
    record(name, args);
    const a = take(name);
    if (a.throw !== undefined) throw new Error(a.throw);
    return a;
  };
  return {
    clock: () => t,
    deps: {
      now: () => ++t,
      pause: async ms => { record('pause', [ms]); t += ms; },
      latestMain: async () => answer('latestMain', []).value,
      build: async (target, jobDir) => answer('build', [target, jobDir]).value,
      bundle: async artifact => answer('bundle', [artifact]).value,
      ready: async () => answer('ready', []).value,
      signature: async appPath => answer('signature', [appPath]).value,
      backup: async (from, to) => { answer('backup', [from, to]); fs.mkdirSync(to, { recursive: true }); },
      restart: async (plan, _options, jobDir) => {
        const a = answer('restart', [plan, jobDir]);
        if (a.before) write(plan.beforePath, a.before);
        if (a.after) write(plan.afterPath, a.after);
        return a.value;
      },
      served: async () => answer('served', []).value,
      mail: async () => answer('mail', []).value,
      render: async () => answer('render', []).value,
      grants: async since => answer('grants', [since]).value,
      removeWorktree: async dir => { answer('removeWorktree', [dir]); fs.rmSync(dir, { recursive: true, force: true }); },
    },
  };
}

// ---- (b) the slot ------------------------------------------------------------------------------------

const ok = value => ({ value });
const artifact = (commit, base) => ({ commit, appPath: `${base}/data/restart-slot/RUN/build-${commit}/release/mac-arm64/PodCode.app`, sourcePath: `${base}/data/restart-slot/RUN/build-${commit}`, signature: SIG });
const receipt = (target, extra = {}) => ({ ok: true, at: T0 + 500, target, mail: MAIL, detail: 'Idle, signed-in, unlocked; mail captured immediately before quit.', ...extra });
const evidence = (target, extra = {}) => ({ ok: true, detail: '1 open conversations / 1 live messages checked; 0 missing/stopped conversations, 0 missing/cancelled/changed messages.', at: T0 + 600, target, ...extra });
const served = commit => ({ commit, health: HEALTHY });
/** The deps of a run that goes all the way, for `target`. */
const happy = (base, target) => ({
  latestMain: [ok(target)], build: [ok(artifact(target, base))], bundle: [ok({ ok: true, detail: 'ACH-200 bundle guard passed.' })],
  ready: [ok(READY)], signature: [ok(SIG)], backup: [ok()], restart: [{ value: { code: 0, detail: 'Restarted.' }, before: receipt(target), after: evidence(target) }],
  served: [ok(served(target))], render: [ok({ ok: true, detail: 'Headless #root renders: PodCode' })], grants: [ok({ ok: true, detail: 'tccd requirement-match failures new since restart: 0. Absence of failures is not a grant inventory.' })],
  removeWorktree: [ok()],
});
const queued = (id = '11111111-2222-4333-8444-555555555555', extra = {}) => ({ version: 1, id, requestedAt: T0, updatedAt: T0, phase: 'queued', built: {}, checks: {}, history: [], ...extra });

const scenarios = [
  { name: 'a run that goes all the way', deps: base => happy(base, A) },
  { name: 'main moves while the build runs: the slot retargets', deps: base => ({ ...happy(base, B), latestMain: [ok(A), ok(A), ok(B), ok(B)], build: [ok(artifact(A, base)), ok(artifact(B, base))] }) },
  { name: 'a build that fails, main unmoved', deps: base => ({ ...happy(base, A), build: [{ throw: 'npm run dist:mac failed (1): out of disk' }] }) },
  { name: 'a build that fails while main moved: the next main is built', deps: base => ({ ...happy(base, B), latestMain: [ok(A), ok(B)], build: [{ throw: 'boom' }, ok(artifact(B, base))] }) },
  { name: 'a build for another commit', deps: base => ({ ...happy(base, A), build: [ok(artifact(B, base))] }) },
  { name: 'the bundle guard fails', deps: base => ({ ...happy(base, A), bundle: [ok({ ok: false, detail: 'Candidate build stamp changed after preparation.' })] }) },
  { name: 'busy, then idle: the slot waits and the idle must hold', deps: base => ({ ...happy(base, A), ready: [ok({ ...READY, health: { ...HEALTHY, busyAgents: 2 } }), ok({ ...READY, unlocked: null }), ok(READY)] }) },
  { name: 'never idle: the bounded wait runs out', options: { waitMs: 9000 }, deps: base => ({ ...happy(base, A), ready: [ok({ ...READY, building: true })] }) },
  { name: 'the outgoing app is signed by someone else', deps: base => ({ ...happy(base, A), signature: [ok(OTHER_SIG)] }) },
  { name: 'the authority is not the pinned one', options: { authority: 'PodCode Release' }, deps: base => happy(base, A) },
  { name: 'the final barrier defers (busy), then passes', deps: base => ({ ...happy(base, A), restart: [{ value: { code: 1, detail: 'deferred' }, before: receipt(A, { ok: false, detail: '1 agent(s) mid-turn, 0 queued message(s).', mail: undefined }) }, { value: { code: 0, detail: 'Restarted.' }, before: receipt(A), after: evidence(A) }] }) },
  { name: 'the final barrier sees main move', deps: base => ({ ...happy(base, B), latestMain: [ok(A), ok(A), ok(A), ok(B)], build: [ok(artifact(A, base)), ok(artifact(B, base))], restart: [{ value: { code: 1, detail: 'moved' }, before: { ok: false, at: T0 + 400, target: A, latest: B, detail: 'Local main advanced; retarget before quitting.' } }, { value: { code: 0, detail: 'Restarted.' }, before: receipt(B), after: evidence(B) }] }) },
  { name: 'no final barrier receipt', deps: base => ({ ...happy(base, A), restart: [{ value: { code: 2, detail: 'sh: no such file' } }] }) },
  { name: 'the barrier passed but the restart command failed', deps: base => ({ ...happy(base, A), restart: [{ value: { code: 3, detail: 'copy failed' }, before: receipt(A), after: evidence(A) }] }) },
  { name: 'the mail check after the start failed', deps: base => ({ ...happy(base, A), restart: [{ value: { code: 0, detail: 'Restarted.' }, before: receipt(A), after: evidence(A, { ok: false, detail: '1 missing' }) }] }) },
  { name: 'the window signs in late', deps: base => ({ ...happy(base, A), served: [ok({ commit: A, health: { ...HEALTHY, window: false } }), ok({ commit: A.slice(0, 7), health: HEALTHY })] }) },
  { name: 'another commit is served', deps: base => ({ ...happy(base, A), served: [ok(served(B))] }) },
  { name: 'served without askingUser', deps: base => ({ ...happy(base, A), served: [ok({ commit: A, health: { ok: true, busyAgents: 0, queued: 0, window: true, held: 0 } })] }) },
  { name: 'the render is blank', deps: base => ({ ...happy(base, A), render: [ok({ ok: false, detail: 'Headless #root is blank.' })] }) },
  { name: 'a grant is refused after the restart', deps: base => ({ ...happy(base, A), grants: [ok({ ok: false, detail: 'tccd requirement-match failures new since restart: 1: Screen Recording.' })] }) },
  {
    name: 'older runs are cleaned once this one is done; links, the installed app and an active run are not',
    fixture: [
      { write: 'data/restart-slot/00000000-0000-4000-8000-000000000001/build-' + C + '/x' }, { time: 'data/restart-slot/00000000-0000-4000-8000-000000000001/build-' + C, at: T0 - 9000 },
      { write: 'data/restart-slot/00000000-0000-4000-8000-000000000001/previous.app/x' }, { time: 'data/restart-slot/00000000-0000-4000-8000-000000000001/previous.app', at: T0 - 9000 },
      { write: 'data/restart-slot/00000000-0000-4000-8000-000000000002/script-previous.app/x' }, { time: 'data/restart-slot/00000000-0000-4000-8000-000000000002/script-previous.app', at: T0 - 8000 },
      { write: 'data/restart-slot/00000000-0000-4000-8000-000000000003/previous.app/x' }, { time: 'data/restart-slot/00000000-0000-4000-8000-000000000003/previous.app', at: T0 - 7000 },
      { write: 'data/restart-slot/00000000-0000-4000-8000-000000000004/previous.app/x' }, { time: 'data/restart-slot/00000000-0000-4000-8000-000000000004/previous.app', at: T0 - 6000 },
      { write: 'elsewhere/kept.app/x' }, { link: 'data/restart-slot/00000000-0000-4000-8000-000000000005/previous.app', to: '../../../elsewhere/kept.app' },
      { write: 'data/restart-slot/00000000-0000-4000-8000-000000000006/notes.txt' }, { write: 'data/restart-slot/not-a-run/previous.app/x' },
      { write: 'data/restart-slot/00000000-0000-4000-8000-000000000007/build-' + 'e'.repeat(40) }, { time: 'data/restart-slot/00000000-0000-4000-8000-000000000007/build-' + 'e'.repeat(40), at: T0 - 5000 },
    ],
    deps: base => happy(base, A),
  },
  { name: 'a run already complete is left as it is', state: queued(undefined, { phase: 'complete' }), deps: base => happy(base, A) },
  { name: 'an interrupted restart without receipts is never repeated', state: queued(undefined, { phase: 'restarting', target: A, plan: { target: A, artifact: { commit: A, appPath: '/x', sourcePath: '/y', signature: SIG }, previous: SIG, backupPath: '/b', beforePath: '/nowhere/before.json', afterPath: '/nowhere/after.json', startedAt: T0 } }), deps: base => happy(base, A) },
  {
    name: 'an interrupted restart with both receipts is verified, not repeated',
    fixture: [{ write: 'data/before.json', text: JSON.stringify(receipt(A)) }, { write: 'data/after.json', text: JSON.stringify(evidence(A)) }],
    state: base => queued(undefined, { phase: 'verifying', target: A, plan: { target: A, artifact: { commit: A, appPath: '/x', sourcePath: '/y', signature: SIG }, previous: SIG, backupPath: '/b', beforePath: `${base}/data/before.json`, afterPath: `${base}/data/after.json`, startedAt: T0 } }),
    deps: base => happy(base, A),
  },
  {
    name: 'an interrupted restart whose quit receipt failed',
    fixture: [{ write: 'data/before.json', text: JSON.stringify(receipt(A, { ok: false })) }, { write: 'data/after.json', text: JSON.stringify(evidence(A)) }],
    state: base => queued(undefined, { phase: 'restarting', target: A, plan: { target: A, artifact: { commit: A, appPath: '/x', sourcePath: '/y', signature: SIG }, previous: SIG, backupPath: '/b', beforePath: `${base}/data/before.json`, afterPath: `${base}/data/after.json`, startedAt: T0 } }),
    deps: base => happy(base, A),
  },
  { name: 'a target that already failed its build is not built again', state: queued(undefined, { target: A, built: { [A]: { error: 'Build started but has not completed. An interrupted build is not retried implicitly.' } } }), deps: base => happy(base, A) },
  { name: 'main that is not a full commit', deps: base => ({ ...happy(base, A), latestMain: [ok('HEAD')] }) },
  { name: 'no restart requested', state: null, deps: base => happy(base, A) },
];

async function runScenario(scenario) {
  const base = scratch();
  const mask = masker(base);
  const opts = options(base, scenario.options);
  build(base, scenario.fixture ?? []);
  const stateFile = path.join(opts.dataDir, 'restart-slot', 'state.json');
  const calls = [];
  const read = () => (fs.existsSync(stateFile) ? mask(fs.readFileSync(stateFile, 'utf8')) : null);
  const record = (name, args) => {
    const state = read();
    calls.push({ call: name, args: JSON.parse(mask(JSON.stringify(args))), phase: state && JSON.parse(state).phase, state: state && sha(state) });
  };
  // Artifacts name the run folder RUN until the run has an id.
  const deps = scenario.deps(base);
  const out = { name: scenario.name, options: JSON.parse(mask(JSON.stringify(opts))), fixture: scenario.fixture ?? [] };
  try {
    const initial = typeof scenario.state === 'function' ? scenario.state(base) : scenario.state;
    // A state given, none at all, or (by default) one requested at T0.
    if (initial) write(stateFile, initial);
    else if (initial === undefined) new RestartSlot(opts, { now: () => T0 }).request();
    out.initial = initial === undefined ? 'requested' : initial === null ? null : JSON.parse(mask(JSON.stringify(initial)));
    // The scripted artifacts name the run folder once it is known.
    const id = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')).id : null;
    if (id) for (const queue of Object.values(deps)) for (const a of queue) if (a.value?.appPath) { a.value.appPath = a.value.appPath.replace('/RUN/', `/${id}/`); a.value.sourcePath = a.value.sourcePath.replace('/RUN/', `/${id}/`); }
    out.deps = JSON.parse(mask(JSON.stringify(deps)));
    const fresh = scripted(base, deps, record);
    const runner = new RestartSlot(opts, fresh.deps);
    try {
      const final = await runner.run();
      out.result = { phase: final.phase };
    } catch (error) {
      out.result = { thrown: error.message };
    }
    out.calls = calls;
    out.final = read();
    out.clock = fresh.clock() - T0;
    // Sorted once masked: the receipts' names are random.
    out.tree = tree(base).map(mask).sort();
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
  return out;
}

/** request(): a new state, the same one while it is under way, a new one once it is done. */
async function requests() {
  const base = scratch();
  const mask = masker(base);
  const opts = options(base);
  let t = T0;
  const slotOf = () => new RestartSlot(opts, { now: () => ++t });
  const stateFile = path.join(opts.dataDir, 'restart-slot', 'state.json');
  const steps = [];
  try {
    const first = slotOf().request();
    steps.push(mask(JSON.stringify(first)));
    const again = slotOf().request();
    steps.push(again.id === first.id ? 'same' : 'new');
    write(stateFile, { ...first, phase: 'needs_attention' });
    const next = slotOf().request();
    steps.push(mask(JSON.stringify(next)));
    fs.writeFileSync(stateFile, '{"version":2}');
    try { slotOf().request(); steps.push('no error'); } catch (e) { steps.push(e.message); }
    // A request lock someone else holds (a live owner: this process).
    fs.rmSync(stateFile);
    fs.mkdirSync(path.join(opts.dataDir, 'restart-slot', 'request.lock'), { recursive: true });
    write(path.join(opts.dataDir, 'restart-slot', 'request.lock', 'owner.json'), { pid: process.pid, start: null, nonce: 'held' });
    try { slotOf().request(); steps.push('no error'); } catch (e) { steps.push(e.message); }
    steps.push(tree(base).map(mask));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
  return steps;
}

/** beforeRestartQuit: each of its refusals, in its order, and the receipt that lets the quit go. */
async function barriers() {
  const base = scratch();
  const mask = masker(base);
  const opts = options(base);
  const plan = { target: A, artifact: { commit: A, appPath: '/cand.app', sourcePath: '/src', signature: SIG }, previous: SIG, backupPath: '/b', beforePath: '/before', afterPath: '/after', startedAt: T0 };
  const cases = [
    { name: 'main moved', deps: { latestMain: [ok(B)] } },
    { name: 'the guard fails', deps: { latestMain: [ok(A)], bundle: [ok({ ok: false, detail: 'stamp' })] } },
    { name: 'the candidate was re-signed', deps: { latestMain: [ok(A)], bundle: [ok({ ok: true, detail: 'ok' })], signature: [ok(OTHER_SIG)] } },
    { name: 'the installed app was re-signed', deps: { latestMain: [ok(A)], bundle: [ok({ ok: true, detail: 'ok' })], signature: [ok(SIG), ok({ authority: SIG.authority, requirement: '' })] } },
    { name: 'busy', deps: { latestMain: [ok(A)], bundle: [ok({ ok: true, detail: 'ok' })], signature: [ok(SIG)], ready: [ok({ ...READY, health: { ...HEALTHY, queued: 1 } })] } },
    { name: 'main moved at the last moment', deps: { latestMain: [ok(A), ok(C)], bundle: [ok({ ok: true, detail: 'ok' })], signature: [ok(SIG)], ready: [ok(READY)] } },
    { name: 'the quit may go', deps: { latestMain: [ok(A)], bundle: [ok({ ok: true, detail: 'ok' })], signature: [ok(SIG)], ready: [ok(READY)], mail: [ok(MAIL)] } },
  ];
  const out = [];
  try {
    for (const c of cases) {
      const calls = [];
      const fake = scripted(base, c.deps, (name, args) => calls.push({ call: name, args: JSON.parse(mask(JSON.stringify(args))) }));
      let answer;
      try { answer = await beforeRestartQuit(opts, plan, fake.deps); } catch (e) { answer = { thrown: e.message }; }
      out.push({ name: c.name, deps: c.deps, calls, answer });
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
  return { plan, cases: out };
}

/** restartSlotLeftovers on its own: what it would remove, with an active run kept. */
function leftovers() {
  const base = scratch();
  const mask = masker(base);
  const opts = options(base);
  const fixture = [
    { write: 'Applications/PodCode.app/x' },
    { write: 'data/restart-slot/00000000-0000-4000-8000-00000000000a/build-' + A + '/x' }, { time: 'data/restart-slot/00000000-0000-4000-8000-00000000000a/build-' + A, at: T0 - 3000 },
    { write: 'data/restart-slot/00000000-0000-4000-8000-00000000000b/build-' + B + '/x' }, { time: 'data/restart-slot/00000000-0000-4000-8000-00000000000b/build-' + B, at: T0 - 2000 },
    { write: 'data/restart-slot/00000000-0000-4000-8000-00000000000b/build-short/x' },
    { write: 'data/restart-slot/00000000-0000-4000-8000-00000000000c/build-' + C }, { time: 'data/restart-slot/00000000-0000-4000-8000-00000000000c/build-' + C, at: T0 - 1000 },
    ...[1, 2, 3, 4, 5].map(n => [{ write: `data/restart-slot/00000000-0000-4000-8000-00000000001${n}/previous.app/x` }, { time: `data/restart-slot/00000000-0000-4000-8000-00000000001${n}/previous.app`, at: T0 - 10_000 + n * 1000 }]).flat(),
    { write: 'data/restart-slot/00000000-0000-4000-8000-000000000015/script-previous.app/x' }, { time: 'data/restart-slot/00000000-0000-4000-8000-000000000015/script-previous.app', at: T0 - 10_000 },
    { link: 'data/restart-slot/00000000-0000-4000-8000-000000000016/previous.app', to: '../../../Applications/PodCode.app' },
    { link: 'data/restart-slot/00000000-0000-4000-8000-000000000017', to: '00000000-0000-4000-8000-000000000011' },
  ];
  try {
    build(base, fixture);
    const answers = [undefined, '00000000-0000-4000-8000-000000000015'].map(active => {
      const found = restartSlotLeftovers(opts, active);
      return { active: active ?? null, builds: found.builds.map(mask), backups: found.backups.map(mask) };
    });
    // The installed app inside the slot folder itself: never a leftover.
    const inside = { ...opts, appPath: path.join(opts.dataDir, 'restart-slot', '00000000-0000-4000-8000-000000000011', 'previous.app') };
    const found = restartSlotLeftovers(inside);
    answers.push({ active: 'installed inside', builds: found.builds.map(mask), backups: found.backups.map(mask) });
    return { fixture, answers };
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

// ---- (c) the native dependencies, with a recording executor and a stand-in app ---------------------------
//
// nativeRestartDependencies(options, execute): each method is called with the executor answering from a
// script (per program, the last answer repeating) and the app's origin a stand-in server. Recorded: the
// answer or the refusal, every command (program, arguments, folder, timeout, extra environment, output
// cap), every request to the origin, and the files left in the scratch root.

const ok0 = (stdout = '', stderr = '') => ({ code: 0, stdout, stderr });
const DETAIL = 'Executable=/x\nIdentifier=com.agentscode.app\nAuthority=PodCode Dev\nAuthority=Apple Root CA\n';
const REQ = 'Executable=/x\ndesignated => identifier "com.agentscode.app" and certificate leaf = H"abc"\n';
const STAMP = (commit) => JSON.stringify({ commit, version: '0.4.3' });
const app = 'Applications/PodCode.app';
const dist = (appPath) => `${appPath}/Contents/Resources/app/out/dist`;
const candidate = `data/restart-slot/run/build-${A}`;
const HOOKS = '#!/bin/sh\nslot_hook --before-quit\nslot_hook --after-start\n';
const IOREG = ioreg([['IOConsoleLocked', 'false'], ['kCGSSessionOnConsoleKey', 'true']]);
const HTML = (root) => `<html><head><style>x{}</style></head><body><div id="root">${root}</div><script>var a=1</script></body></html>`;
const nativeCases = [
  { name: 'latest main', call: ['latestMain'], exec: { git: [ok0(`${A}\n`)] } },
  { name: 'latest main, git failing', call: ['latestMain'], exec: { git: [{ code: 128, stdout: '', stderr: 'fatal: not a git repository' }] } },
  { name: 'a signature', call: ['signature', `$BASE/${app}`], exec: { codesign: [ok0(), ok0('', DETAIL), ok0(REQ)] } },
  { name: 'a signature that does not verify', call: ['signature', `$BASE/${app}`], exec: { codesign: [{ code: 1, stdout: '', stderr: 'a sealed resource is missing or invalid' }] } },
  { name: 'a signature with no authority', call: ['signature', `$BASE/${app}`], exec: { codesign: [ok0(), ok0('', 'Executable=/x\n'), ok0(REQ)] } },
  { name: 'a build', call: ['build', A, '$BASE/data/restart-slot/run'], fixture: [{ write: `${dist(`${candidate}/release/mac-arm64/PodCode.app`)}/build.json`, text: STAMP(A.slice(0, 9)) }], exec: { git: [ok0()], node: [ok0('guard ok')], npm: [ok0('built')], codesign: [ok0(), ok0('', DETAIL), ok0(REQ)] } },
  { name: 'a build whose stamp is another commit', call: ['build', A, '$BASE/data/restart-slot/run'], fixture: [{ write: `${dist(`${candidate}/release/mac-arm64/PodCode.app`)}/build.json`, text: STAMP(B) }], exec: { git: [ok0()], node: [ok0()], npm: [ok0()] } },
  { name: 'a build that npm fails', call: ['build', A, '$BASE/data/restart-slot/run'], fixture: [{ mkdir: `${candidate}/node_modules` }], exec: { git: [ok0()], node: [ok0()], npm: [{ code: 1, stdout: 'out', stderr: '' }] } },
  { name: 'the bundle guard', call: ['bundle', { commit: A, appPath: `$BASE/${candidate}/release/mac-arm64/PodCode.app`, sourcePath: `$BASE/${candidate}`, signature: SIG }], fixture: [{ write: `${dist(`${candidate}/release/mac-arm64/PodCode.app`)}/build.json`, text: STAMP(A) }], exec: { node: [ok0('ok')] } },
  { name: 'the bundle guard, stamp changed', call: ['bundle', { commit: A, appPath: `$BASE/${candidate}/release/mac-arm64/PodCode.app`, sourcePath: `$BASE/${candidate}`, signature: SIG }], fixture: [{ write: `${dist(`${candidate}/release/mac-arm64/PodCode.app`)}/build.json`, text: STAMP(C) }], exec: {} },
  { name: 'ready: idle, unlocked, no build', call: ['ready'], origin: { '/api/health': [{ status: 200, body: JSON.stringify(HEALTHY) }] }, exec: { ioreg: [ok0(IOREG)], ps: [ok0('/usr/bin/login\nnode server/restartSlot.ts electron-builder\n/bin/zsh\n')] } },
  { name: 'ready: a build running, health refused', call: ['ready'], origin: { '/api/health': [{ status: 200, body: JSON.stringify({ ok: false }) }] }, exec: { ioreg: [{ code: 1, stdout: '', stderr: '' }], ps: [ok0('node scripts/dist-mac.mjs\n')] } },
  { name: 'ready: the server down', call: ['ready'], origin: { '/api/health': ['down'] }, exec: { ioreg: [ok0(IOREG)], ps: [ok0('vite build --outDir out/dist\n')] } },
  { name: 'ready: no process list', call: ['ready'], origin: { '/api/health': [{ status: 200, body: JSON.stringify(HEALTHY) }] }, exec: { ioreg: [ok0(IOREG)], ps: [{ code: 1, stdout: '', stderr: 'ps: not permitted' }] } },
  { name: 'a backup', call: ['backup', `$BASE/${app}`, '$BASE/data/restart-slot/run/previous.app'], exec: { ditto: [ok0()] } },
  { name: 'a backup that fails', call: ['backup', `$BASE/${app}`, '$BASE/data/restart-slot/run/previous.app'], exec: { ditto: [{ code: 1, stdout: '', stderr: 'ditto: No space left on device' }] } },
  { name: 'a build worktree removed by git', call: ['removeWorktree', `$BASE/${candidate}`], fixture: [{ write: `${candidate}/x` }], exec: { git: [ok0()] } },
  { name: 'a build worktree git cannot remove: deleted, then pruned', call: ['removeWorktree', `$BASE/${candidate}`], fixture: [{ write: `${candidate}/x` }], exec: { git: [{ code: 128, stdout: '', stderr: 'fatal: not a working tree' }, ok0()] } },
  { name: 'a restart with the managed hooks', call: ['restart', { target: A, artifact: { commit: A, appPath: `$BASE/${candidate}/release/mac-arm64/PodCode.app`, sourcePath: `$BASE/${candidate}`, signature: SIG }, previous: SIG, backupPath: '$BASE/data/restart-slot/run/previous.app', beforePath: '$BASE/data/restart-slot/run/before.json', afterPath: '$BASE/data/restart-slot/run/after.json', startedAt: T0 }, '$BASE/data/restart-slot/run'], fixture: [{ write: `${candidate}/scripts/restart-desktop.sh`, text: HOOKS }], exec: { sh: [{ code: 0, stdout: 'Restarted PodCode.\n', stderr: 'x'.repeat(4100) }] } },
  { name: 'a restart without the hooks is refused', call: ['restart', { target: A, artifact: { commit: A, appPath: '/x', sourcePath: `$BASE/${candidate}`, signature: SIG }, previous: SIG, backupPath: '/b', beforePath: '/b1', afterPath: '/a1', startedAt: T0 }, '$BASE/data/restart-slot/run'], fixture: [{ write: `${candidate}/scripts/restart-desktop.sh`, text: '#!/bin/sh\nslot_hook --before-quit\n' }], exec: {} },
  { name: 'served', call: ['served'], origin: { '/build.json': [{ status: 200, body: JSON.stringify({ commit: A, built: 'x' }) }], '/api/health': [{ status: 200, body: JSON.stringify(HEALTHY) }] }, exec: {} },
  { name: 'served, no commit', call: ['served'], origin: { '/build.json': [{ status: 200, body: JSON.stringify({ commit: 7 }) }], '/api/health': ['down'] }, exec: {} },
  { name: 'served, the server down', call: ['served'], origin: { '/build.json': ['down'] }, exec: {} },
  { name: 'the mail', call: ['mail'], fixture: [{ write: 'data/state.json', text: JSON.stringify({ messages: [{ id: 'm1', status: 'queued', text: 'hi' }, { id: 'm2', status: 'delivered' }], conversations: [{ id: 'c1', stopped: false }] }) }], exec: {} },
  { name: 'a render', call: ['render'], exec: { 'Google Chrome': [ok0(HTML('<main><h1>PodCode</h1>  <p>Agents</p></main>'))] } },
  { name: 'a blank render', call: ['render'], exec: { 'Google Chrome': [ok0(HTML('   '))] } },
  { name: 'a render that shows an error', call: ['render'], exec: { 'Google Chrome': [ok0(HTML('<p>An Application Error occurred</p>'))] } },
  { name: 'a render that exits', call: ['render'], exec: { 'Google Chrome': [{ code: 1, stdout: HTML('<p>PodCode</p>'), stderr: '' }] } },
  { name: 'grants: none refused', call: ['grants', T0], exec: { log: [ok0(''), ok0('')] } },
  { name: 'grants: refused after, and before', call: ['grants', T0], exec: { log: [ok0('Failed to match existing code requirement for subject com.agentscode.app and service kTCCServiceScreenCapture\n'), ok0('Failed to match existing code requirement for subject com.agentscode.app and service kTCCServiceScreenCapture\n')] } },
  { name: 'grants: no baseline', call: ['grants', T0], exec: { log: [ok0('Failed to match existing code requirement for subject com.agentscode.app and service kTCCServiceCamera\n'), { code: 1, stdout: '', stderr: 'log: must be root' }] } },
  { name: 'grants: unreadable', call: ['grants', T0], exec: { log: [{ code: 0, stdout: '', stderr: 'log: Operation not permitted' }] } },
];

/** A stand-in for the app's origin: each path answers from its queue (the last repeating); 'down' drops it. */
async function origin(script) {
  const queues = structuredClone(script ?? {});
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    const queue = queues[req.url] ?? [{ status: 404, body: '{}' }];
    const a = queue.length > 1 ? queue.shift() : queue[0];
    if (a === 'down') { res.socket.destroy(); return; }
    res.writeHead(a.status, { 'content-type': 'application/json' }).end(a.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}

async function nativeCase(c) {
  const base = scratch();
  const mask = text => masker(base)(text).replaceAll(os.tmpdir(), '$TMP').replace(/podcode-restart-render-[A-Za-z0-9]{6}/g, 'podcode-restart-render-<random>');
  build(base, c.fixture ?? []);
  const site = await origin(c.origin);
  const opts = options(base, { origin: `${site.url}/` .slice(0, -1) });
  const commands = [];
  const queues = structuredClone(c.exec);
  const execute = async (bin, args, cwd, timeout, extraEnv = {}, outputCap = 16000) => {
    const name = path.basename(bin);
    commands.push({ bin, args, cwd, timeout, extraEnv, outputCap });
    const queue = queues[name];
    if (!queue?.length) throw new Error(`unscripted ${name}`);
    return queue.length > 1 ? queue.shift() : queue[0];
  };
  const deps = nativeRestartDependencies(opts, execute);
  const [method, ...raw] = c.call;
  const args = JSON.parse(JSON.stringify(raw).replaceAll('$BASE', base));
  let answer;
  // restart(plan, options, jobDir): the options are the run's own.
  const given = method === 'restart' ? [args[0], opts, args[1]] : args;
  try { answer = { value: await deps[method](...given) ?? null }; } catch (e) { answer = { thrown: e.message }; }
  if (method === 'mail' && answer.value) answer.value.at = '<now>';
  const port = new URL(site.url).port;
  const portMask = text => text.replaceAll(site.url, '$ORIGIN').replaceAll(opts.runtime, '$RUNTIME').replaceAll(process.argv[1], '$ENTRY').replaceAll(`"PODCODE_PORT":"${port}"`, '"PODCODE_PORT":"$PORT"');
  const out = {
    name: c.name, call: c.call, fixture: c.fixture ?? [], exec: c.exec, origin: c.origin ?? {},
    answer: JSON.parse(mask(portMask(JSON.stringify(answer)))),
    commands: JSON.parse(mask(portMask(JSON.stringify(commands)))),
    requests: site.seen,
    tree: tree(base).map(mask).sort(),
    attempts: fs.existsSync(path.join(base, 'data/restart-slot/run')) ? fs.readdirSync(path.join(base, 'data/restart-slot/run')).filter(f => f.startsWith('attempt-')).map(f => JSON.parse(mask(portMask(fs.readFileSync(path.join(base, 'data/restart-slot/run', f), 'utf8'))))) : [],
  };
  await site.close();
  fs.rmSync(base, { recursive: true, force: true });
  return out;
}

const native = [];
for (const c of nativeCases) native.push(await nativeCase(c));

const cases = { T0, pure, requests: await requests(), barriers: await barriers(), leftovers: leftovers(), native, scenarios: [] };
for (const scenario of scenarios) cases.scenarios.push(await runScenario(scenario));

const file = path.join(here, 'cases.json');
const text = `${JSON.stringify(cases, null, 2)}\n`;
const calls = cases.scenarios.reduce((n, s) => n + s.calls.length, 0);
const summary = `${cases.scenarios.length} scenarios (${calls} calls), ${cases.barriers.cases.length} barriers, ${cases.native.length} native calls`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error(`restart_slot/cases.json is stale: ${summary} differ (node ${path.relative(root, path.join(here, 'oracle.mjs'))})`);
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`wrote ${summary} to cases.json`);
}

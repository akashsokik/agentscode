#!/usr/bin/env node
// The TypeScript oracle for the Rust turn-loop glue (ACH-357): server/manager.ts's own runner hooks
// (hooksFor), onTurnEnd, afterApproval, the approval list, stop, newSession, mid-turn mail and its
// follow-up, and the idle close, on a bare AgentManager. Everything the glue calls outside itself is a
// recording fake: the store, the hub, the mailbox, channels, claims, whereabouts, the runner, the
// dreamer. src/turns/glue_tests.rs replays each step: the calls in order, what the step answered, the
// agent after it, and the glue's own state.
//
// The clock moves 1000 ms a step, randomUUID gives u1, u2, ..., setTimeout is a fake the `advance`
// step fires, and what the glue defers with setImmediate waits for a `tick` step.
//
//   node rust/podcode-core/testdata/turns/glue_oracle.mjs           rewrites glue_cases.json
//   node rust/podcode-core/testdata/turns/glue_oracle.mjs --check   fails if it is stale (npm test)
import crypto from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';

let uuids = 0;
crypto.randomUUID = () => `u${++uuids}`;
module.syncBuiltinESMExports();
let NOW = 1_796_600_000_000;
Date.now = () => NOW;

const here = path.dirname(new URL(import.meta.url).pathname);
const { AgentManager } = await import('../../../../server/manager.ts');
const { ProcessTracker } = await import('../../../../server/processTracker.ts');
const { HttpError } = await import('../../../../server/errors.ts');

// ---- the world the glue calls -------------------------------------------------------------------

let calls = [];
const note = (name, ...args) => calls.push([name, ...structuredClone(args)]);
for (const name of ['processStarted', 'beginTurn', 'endTurn']) {
  ProcessTracker.prototype[name] = function (...args) { note(`tracker.${name}`, ...args); return Promise.resolve(); };
}

/** The glue's setImmediate calls, run on a `tick` step. */
const deferred = [];
const realImmediate = globalThis.setImmediate;
/** The glue's timers, fired by an `advance` step. */
let timers = [];

function deferredPromise() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const A = 'a1';
function agentFixture(extra = {}) {
  return {
    id: A, name: 'Ada', engine: 'claude', avatar: { shape: 'disc', color: 'teal', eyes: 'round' }, projectIds: ['p1'], worktree: null,
    home: '/data/agents/a1', dreaming: true, model: '', effort: '', autonomy: 'edits', useMcp: false, role: 'dev',
    instructions: 'You build the web app.', status: 'idle', activity: '', currentTask: null, sessionId: null,
    createdAt: NOW - 60_000, lastActiveAt: NOW - 60_000, turnStartedAt: null, unread: false, costUsd: 0, tokens: 0, turns: 0,
    queued: 0, lastSummary: '', error: null, projectId: 'p1', ...extra,
  };
}

/** A bare AgentManager: the glue's own methods from the prototype, the rest recorded fakes. */
function manager(world) {
  const m = Object.create(AgentManager.prototype);
  const runner = world.runner;
  Object.assign(m, {
    shuttingDown: false, idleProcessMs: 300_000, engineLimitNoted: null,
    approvals: new Map(), idleTimers: new Map(), podcodeTurns: new Map(), claimTurns: new Map(), claimSuggested: new Map(),
    claimTouches: new Map(), lapseWarnTurns: new Map(), claimPromptedFor: new Map(), userWakesSent: new Set(), toolsInFlight: new Map(),
    turnActivityAt: new Map(), processCost: new Map(), midTurnHints: new Map(), pairedTurn: new Set(), tokens: new Map(), sideTokens: new Map(),
    engineSwitching: new Set(), switchWaiters: new Map(), runners: new Map(),
    store: {
      dataDir: '/data', agents: new Map([[A, world.agent]]), messages: world.messages, conversations: world.conversations,
      save: () => note('store.save'),
      appendEntry: entry => note('store.appendEntry', entry),
    },
    hub: { broadcast: event => note('hub.broadcast', event) },
    channels: {
      turnStarted: (id, task) => note('channels.turnStarted', id, task ?? null),
      turnEnded: (id, task, result, meta) => note('channels.turnEnded', id, task ?? null, result, meta),
      needsUser: (id, title) => note('channels.needsUser', id, title),
      sessionClosed: (id, error) => note('channels.sessionClosed', id, error ?? null),
    },
    mailbox: {
      pending: id => { note('mailbox.pending', id); return world.mailPending; },
      drain: id => note('mailbox.drain', id),
      finish: (id, ok, error) => note('mailbox.finish', id, ok, error ?? null),
      stop: id => note('mailbox.stop', id),
      stopped: id => { note('mailbox.stopped', id); return world.mailStopped; },
      userTask: id => note('mailbox.userTask', id),
      takeUrgent: id => { note('mailbox.takeUrgent', id); const out = world.urgent; world.urgent = []; return out; },
      newsFor: message => { note('mailbox.newsFor', message.id); return null; },
    },
    queues: { started: (id, entry) => note('queues.started', id, entry), ended: id => note('queues.ended', id) },
    producedCache: { invalidate: id => note('produced.invalidate', id) },
    dreamer: { turnEnded: agent => note('dreamer.turnEnded', agent.id), maybe: (id, reason) => { note('dreamer.maybe', id, reason); return Promise.resolve(null); } },
    superStore: { addAutonomousCost: usd => note('superStore.addAutonomousCost', usd) },
  });
  // The manager's collaborators reached through its own methods.
  m.claimClock = () => NOW;
  m.touchClaimsIn = (id, text, progress) => note('claims.touchIn', id, text, progress ?? null);
  m.touchClaimsByBranch = (id, paths) => note('claims.touchByBranch', id, paths);
  m.renewClaims = (id, force) => note('claims.renew', id, force ?? null);
  m.freeClaimsOf = (id, why) => note('claims.free', id, why);
  m.noteLeadStopped = agent => note('leads.stopped', agent.id);
  m.handOverUpdates = agent => note('leads.handOver', agent.id);
  m.promptToClaim = id => note('claims.promptToClaim', id);
  m.noteWhereabouts = (id, paths) => note('whereabouts.note', id, paths);
  m.seedWhereabouts = agent => note('whereabouts.seed', agent.id);
  m.cwdOf = agent => { note('whereabouts.cwdOf', agent.id); if (world.cwdFails) throw new Error('no folder'); return '/work/a1'; };
  m.moveTo = (agent, place, refresh) => note('whereabouts.moveTo', agent.id, place, refresh ?? null);
  m.noteForSuper = (agent, task, result) => note('super.note', agent.id, task ?? null, result);
  m.superId = () => world.superId;
  m.userWork = messageId => { note('userWork', messageId ?? null); return world.userWork; };
  m.runnerFor = () => { note('runnerFor'); return runner; };
  if (world.hasRunner) m.runners.set(A, runner);
  return m;
}

function fakeRunner(world) {
  const runner = {
    get busy() { return world.busy; },
    get accepting() { return world.accepting; },
    get queuedUserTasks() { return world.queuedUserTasks; },
    send: (text, task) => note('runner.send', text, task ?? null),
    interrupt: () => { note('runner.interrupt'); world.waits.interrupt = deferredPromise(); return world.waits.interrupt.promise; },
    dispose: () => { note('runner.dispose'); world.waits.dispose = deferredPromise(); return world.waits.dispose.promise; },
    retireIfIdle: () => { note('runner.retireIfIdle'); world.waits.retireIfIdle = deferredPromise(); return world.waits.retireIfIdle.promise; },
  };
  return runner;
}

/** The glue's own state, as the replay compares it. */
function glueState(m) {
  return {
    approvals: [...m.approvals.values()].map(p => p.approval.id),
    idle: m.idleTimers.has(A) ? timers.find(t => t === m.idleTimers.get(A))?.at ?? null : null,
    podcode: m.podcodeTurns.get(A) ?? null,
    processCost: m.processCost.get(A) ?? null,
    midTurnHints: m.midTurnHints.has(A) ? [...m.midTurnHints.get(A)] : null,
    toolsInFlight: m.toolsInFlight.has(A) ? [...m.toolsInFlight.get(A)] : null,
    switching: m.engineSwitching.has(A),
  };
}

async function settle() { for (let i = 0; i < 10; i++) await new Promise(resolve => realImmediate(resolve)); }

async function run(c) {
  uuids = 0;
  NOW = 1_796_600_000_000;
  calls = [];
  deferred.length = 0;
  timers = [];
  let handles = 0;
  globalThis.setImmediate = fn => { deferred.push(fn); return { ref() {}, unref() {} }; };
  globalThis.setTimeout = (fn, ms) => { const t = { handle: ++handles, at: NOW + ms, fn, unref() {} }; timers.push(t); return t; };
  globalThis.clearTimeout = timer => { timers = timers.filter(t => t !== timer); };
  const world = {
    busy: false, accepting: true, queuedUserTasks: 0, mailPending: 0, mailStopped: false, urgent: [], superId: null, userWork: false,
    cwdFails: false, hasRunner: true, waits: {}, messages: [], conversations: [], ...structuredClone(c.world ?? {}),
  };
  world.agent = agentFixture(c.agent);
  world.runner = fakeRunner(world);
  const m = manager(world);
  const hooks = m.hooksFor(A);
  const promises = [];
  const track = (name, promise) => {
    const n = promises.length;
    promises.push(name);
    promise.then(value => note('settled', n, name, value ?? null), error => note('failed', n, name, error.status ?? null, error.message));
  };
  const aborts = [];
  const steps = [];
  for (const [op, ...a] of c.steps) {
    NOW += 1000;
    calls = [];
    let value = null;
    let threw = null;
    try {
      switch (op) {
        case 'hook': {
          if (a[0] === 'approval') {
            const controller = new AbortController();
            aborts.push(controller);
            track('approval', hooks.approval(a[1], controller.signal));
          } else value = hooks[a[0]](...a.slice(1)) ?? null;
          break;
        }
        case 'abort': aborts[a[0]].abort(); break;
        case 'resolve': m.resolveApproval(a[0] === '?' ? 'nope' : [...m.approvals.keys()][a[0]], a[1]); break;
        case 'stop': track('stop', m.stop(A)); break;
        case 'newSession': track('newSession', m.newSession(A)); break;
        case 'settle': world.waits[a[0]].resolve(a[1]); break;
        case 'fail': world.waits[a[0]].reject(new Error(a[1])); break;
        case 'midTurnMail': value = m.midTurnMail(A); break;
        case 'tick': { const fns = deferred.splice(0); for (const fn of fns) fn(); break; }
        case 'advance': {
          const to = NOW + a[0];
          for (;;) {
            const due = timers.filter(t => t.at <= to).sort((x, y) => x.at - y.at)[0];
            if (!due) break;
            timers = timers.filter(t => t !== due);
            NOW = due.at;
            due.fn();
          }
          NOW = to;
          break;
        }
        case 'world': Object.assign(world, structuredClone(a[0])); break;
        case 'agent': Object.assign(world.agent, structuredClone(a[0])); break;
        default: throw new Error(`unknown op ${op}`);
      }
    } catch (error) {
      threw = { status: error instanceof HttpError ? error.status : null, message: error.message };
    }
    await settle();
    steps.push({ op, args: a, now: NOW, value, threw, calls, deferred: deferred.length, agent: structuredClone(world.agent), glue: glueState(m) });
  }
  return { name: c.name, world: c.world ?? {}, agent: c.agent ?? {}, steps };
}

const user = (summary, extra = {}) => ({ summary, source: 'user', entryId: `e-${summary}`, ...extra });
const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra });
const CASES = [
  {
    name: 'a user turn starts, works and ends done; the idle close is set and a claim prompt deferred',
    steps: [
      ['world', { busy: true }],
      ['hook', 'turnStart', user('Fix the header')],
      ['hook', 'activity', 'Reading files'],
      ['hook', 'activity', 'Reading files'],
      ['hook', 'turnEnd', ok('Done.\n\nThe header fits on one line now.', { costUsd: 0.25, tokens: 1200 })],
      ['tick'],
    ],
  },
  {
    name: 'a failed turn records the error, and a lost session is cleared',
    agent: { sessionId: 's1', context: { used: 10 } },
    steps: [
      ['world', { busy: true }],
      ['hook', 'turnStart', user('Build')],
      ['hook', 'turnEnd', { ok: false, summary: '', error: 'No conversation found with session ID s1' }],
    ],
  },
  {
    name: 'the provider closes on its own mid-turn',
    steps: [
      ['world', { busy: true }],
      ['hook', 'turnStart', user('Build')],
      ['hook', 'closed', 'The engine exited.'],
      ['tick'],
    ],
  },
];

const cases = [];
for (const c of CASES) cases.push(await run(c));
globalThis.setImmediate = realImmediate;
const text = `${JSON.stringify(cases, null, 1)}\n`;
const file = path.join(here, 'glue_cases.json');
const summary = `${cases.length} cases, ${cases.reduce((n, c) => n + c.steps.length, 0)} steps`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error('glue_cases.json is stale: TypeScript\'s turn-loop glue now behaves differently. Run this script without --check, then cargo test -p podcode-core glue.');
    process.exit(1);
  }
  console.log(`${summary} match glue_cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`${summary} -> glue_cases.json`);
}

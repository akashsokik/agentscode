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

/** A map or set another part of the manager owns (claims, wake-ups, tokens): its changes are calls. */
function shared(name, Base = Map, entries = []) {
  return new (class extends Base {
    set(k, v) { note(`${name}.set`, k, v); return super.set(k, v); }
    add(k) { note(`${name}.add`, k); return super.add(k); }
    delete(k) { note(`${name}.delete`, k); return super.delete(k); }
  })(entries);
}

/** A bare AgentManager: the glue's own methods from the prototype, the rest recorded fakes. */
function manager(world) {
  const m = Object.create(AgentManager.prototype);
  const runner = world.runner;
  Object.assign(m, {
    shuttingDown: false, idleProcessMs: 300_000, engineLimitNoted: null,
    approvals: new Map(), idleTimers: new Map(), podcodeTurns: new Map(), processCost: new Map(world.processCost ?? []), midTurnHints: new Map(), toolsInFlight: new Map(),
    claimTurns: shared('claimTurns'), claimSuggested: shared('claimSuggested', Map, world.claimSuggested ?? []), claimTouches: shared('claimTouches'),
    lapseWarnTurns: shared('lapseWarnTurns'), claimPromptedFor: shared('claimPromptedFor'), userWakesSent: shared('userWakesSent', Set, world.userWakesSent ?? []),
    turnActivityAt: shared('turnActivityAt'), pairedTurn: shared('pairedTurn', Set), tokens: shared('tokens'), sideTokens: shared('sideTokens', Map, world.sideTokens ?? []),
    engineSwitching: shared('engineSwitching', Set, world.switching ? [A] : []), runners: shared('runners'),
    store: {
      dataDir: '/data', agents: new Map([[A, world.agent]]),
      // Read live, so a `world` step that replaces them reaches the glue.
      get messages() { return world.messages; },
      get conversations() { return world.conversations; },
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
  m.finishSwitch = id => { note('switch.finish', id); m.engineSwitching.delete(id); };
  m.afterSwitch = (id, fn) => { note('switch.after', id); world.afterSwitch = fn; };
  if (world.hasRunner) Map.prototype.set.call(m.runners, A, runner);
  if (world.engineLimit) m.engineLimitNoted = (engine, window) => note('engineLimitNoted', engine, window);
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
  const start = structuredClone(world.agent);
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
          } else {
            // A hook's own answer; the tracker's promise (processStarted) is not one.
            const answer = hooks[a[0]](...a.slice(1));
            value = answer instanceof Promise ? null : answer ?? null;
          }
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
        case 'world': Object.assign(world, structuredClone(a[0])); if ('switching' in a[0]) { if (a[0].switching) Set.prototype.add.call(m.engineSwitching, A); else Set.prototype.delete.call(m.engineSwitching, A); } break;
        case 'shutdown': m.shuttingDown = true; break;
        case 'runAfterSwitch': { const fn = world.afterSwitch; world.afterSwitch = null; Set.prototype.delete.call(m.engineSwitching, A); fn(); break; }
        case 'dropRunner': Map.prototype.delete.call(m.runners, A); break;
        case 'agent': Object.assign(world.agent, structuredClone(a[0])); break;
        case 'unset': delete world.agent[a[0]]; break;
        default: throw new Error(`unknown op ${op}`);
      }
    } catch (error) {
      threw = { status: error instanceof HttpError ? error.status : null, message: error.message };
    }
    await settle();
    steps.push({ op, args: a, now: NOW, value, threw, calls, deferred: deferred.length, agent: structuredClone(world.agent), glue: glueState(m) });
  }
  return { name: c.name, world: c.world ?? {}, start, steps };
}

const user = (summary, extra = {}) => ({ summary, source: 'user', entryId: `e-${summary}`, ...extra });
const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra });
const tool = (id, status, extra = {}) => ({ id, kind: 'tool', text: '', tool: { name: 'Bash', status, summary: 'npm test', detail: 'npm test in ACH-7', ...extra } });
const mail = (id, from, text, extra = {}) => ({ id, fromAgentId: from.toLowerCase(), fromName: from, toAgentId: A, text, expectsReply: false, status: 'delivered', conversationId: 'c1', ...extra });
const HINT = '\n\nDecisions in force that may apply (check with ref_get): ACH-D7 Keep it short; ALL-D3 Research first.';
const CASES = [
  {
    name: 'a user turn: tools, words, folders and context while it works, done at the end; the idle close is set and a claim prompt deferred',
    steps: [
      ['world', { busy: true }],
      ['hook', 'turnStart', user('Fix the header')],
      ['hook', 'activity', 'Reading files'],
      ['hook', 'activity', 'Reading files'],
      ['hook', 'entry', tool('t1', 'running')],
      ['hook', 'entry', tool('t1', 'done')],
      ['hook', 'entry', tool('t2', 'running', { name: 'claim_issue' })],
      ['hook', 'entry', { id: 'm1', kind: 'agent', text: 'Working on ACH-7 now.' }],
      ['hook', 'touched', ['/work/a1/src/header.ts']],
      ['hook', 'processStarted', 4242, true],
      ['hook', 'context', { used: 1000, window: 200000 }],
      ['hook', 'context', { used: 1000, window: 200000 }],
      ['hook', 'context', { used: 5000 }],
      ['hook', 'turnEnd', ok('Done.\n\n```\ncode\n```\n\n## The header fits on *one* line now.', { costUsd: 0.25, tokens: 1200, usage: { input: 10, output: 20 } })],
      ['tick'],
      ['hook', 'ready'],
      ['tick'],
    ],
  },
  {
    name: 'a failed turn records the error and drops approvals; a lost session is cleared',
    agent: { sessionId: 's1', context: { used: 10 }, threadUsage: { thread: 't', usage: {} } },
    steps: [
      ['world', { busy: true }],
      ['hook', 'turnStart', user('Build')],
      ['hook', 'approval', { type: 'tool', toolName: 'Bash', title: 'Run rm', detail: '', description: '', canAlwaysAllow: false }],
      ['hook', 'turnEnd', { ok: false, summary: '', error: '  No conversation found with session ID s1  ' }],
      ['hook', 'turnEnd', { ok: false, summary: '', error: '' }],
    ],
  },
  {
    name: 'a stopped turn, then one ending with work still queued, then a stop with nothing queued',
    steps: [
      ['world', { busy: true, mailPending: 1 }],
      ['hook', 'turnStart', user('One')],
      ['hook', 'turnEnd', { ok: false, stopped: true, summary: '', error: 'Stopped by the user.', pending: 2 }],
      ['hook', 'turnStart', user('Two')],
      ['hook', 'turnEnd', ok('Two done.', { pending: 1 })],
      ['world', { mailPending: 0 }],
      ['hook', 'turnStart', user('Three')],
      ['hook', 'turnEnd', { ok: false, stopped: true, summary: '' }],
    ],
  },
  {
    name: 'what turns cost: a new process counts from zero; PodCode\'s own turns and the SuperAgent\'s count against the budget, the user\'s never',
    world: { superId: 'boss', userWakesSent: [A], claimSuggested: [['i1', { agentId: A }], ['i2', { agentId: 'b2' }]] },
    steps: [
      ['world', { busy: true }],
      ['hook', 'turnStart', { summary: 'Wake-up from PodCode', source: 'system' }],
      ['hook', 'turnEnd', ok('Woke.', { costUsd: 0.5 })],
      ['hook', 'turnStart', { summary: 'Ready issues from PodCode', source: 'system' }],
      ['hook', 'turnEnd', ok('Claimed.', { costUsd: 0.75 })],
      ['hook', 'turnStart', { summary: 'From the SuperAgent', source: 'agent', fromAgentId: 'boss', messageId: 'mm1' }],
      ['hook', 'turnEnd', ok('Did it.', { costUsd: 0.25 })],
      ['world', { userWork: true }],
      ['hook', 'turnStart', { summary: 'From the SuperAgent again', source: 'agent', fromAgentId: 'boss', messageId: 'mm2' }],
      ['hook', 'turnEnd', ok('Did it too.', { costUsd: 1 })],
      ['hook', 'turnStart', { summary: 'Mail from your last turn', source: 'system' }],
      ['hook', 'turnEnd', ok('Followed up.', { tokens: 5, threadUsage: { thread: 'th', usage: { input: 1 } } })],
    ],
  },
  {
    name: 'the SuperAgent\'s own turns count against its budget; peer work from a remote Mac marks the turn paired',
    agent: { role: 'super' },
    world: { messages: [{ id: 'mr', remote: true, conversationId: 'c1' }] },
    steps: [
      ['world', { busy: true }],
      ['hook', 'turnStart', { summary: 'Update', source: 'system' }],
      ['hook', 'turnEnd', ok('Updated.', { costUsd: 2 })],
      ['hook', 'turnStart', { summary: 'Remote mail', source: 'agent', fromAgentId: 'x', messageId: 'mr' }],
      ['hook', 'turnEnd', ok('Answered.', { costUsd: 2.5 })],
      ['hook', 'turnStart', { summary: 'Plain', source: 'agent', fromAgentId: 'x', messageId: 'none' }],
    ],
  },
  {
    name: 'a new session id notes where it started; the folder failing forgets it; the same id changes nothing',
    agent: { sessionCwd: '/old' },
    steps: [
      ['hook', 'session', 's1'],
      ['hook', 'session', 's1'],
      ['world', { cwdFails: true }],
      ['hook', 'session', 's2'],
    ],
  },
  {
    name: 'approvals: allowed, denied with a message, a question answered, a plan accepted, an unknown one refused, one aborted',
    agent: { autonomy: 'ask' },
    steps: [
      ['world', { busy: true }],
      ['hook', 'turnStart', user('Deploy')],
      ['hook', 'approval', { type: 'tool', toolName: 'Bash', title: 'Run deploy', detail: 'deploy.sh', description: '', canAlwaysAllow: true }],
      ['hook', 'approval', { type: 'tool', toolName: 'Bash', title: 'Run rm', detail: '', description: '', canAlwaysAllow: false }],
      ['resolve', 0, { allow: true, always: true }],
      ['resolve', 0, { allow: false, message: `No, ${'x'.repeat(250)}` }],
      ['hook', 'approval', { type: 'question', title: 'Which port?', detail: '', description: '', questions: [] }],
      ['resolve', 0, { allow: true, answers: { port: '4320', host: 'localhost' } }],
      ['hook', 'approval', { type: 'plan', title: 'The plan', detail: 'steps', description: '' }],
      ['resolve', 0, { allow: true }],
      ['resolve', '?', { allow: true }],
      ['world', { busy: false }],
      ['hook', 'approval', { type: 'tool', toolName: 'Edit', title: 'Edit file', detail: '', description: '', canAlwaysAllow: false }],
      ['abort', 4],
    ],
  },
  {
    name: 'stop: approvals cancelled, claims freed, check-backs and watches ended, then the provider stops',
    agent: { checkbacks: [{ id: 'cb1' }], watches: [{ issue: 'i1' }] },
    world: { sideTokens: [['tok1', A], ['tok2', 'b2']] },
    steps: [
      ['world', { busy: true, mailPending: 2 }],
      ['hook', 'turnStart', user('Long job')],
      ['hook', 'approval', { type: 'tool', toolName: 'Bash', title: 'Run it', detail: '', description: '', canAlwaysAllow: false }],
      ['stop'],
      ['settle', 'interrupt'],
      ['stop'],
      ['settle', 'interrupt'],
    ],
  },
  {
    name: 'new session: refused while busy or switching; otherwise the provider goes and a fresh session starts',
    agent: { sessionId: 's1', context: { used: 1 }, threadUsage: { thread: 't' }, stoppedByUser: true, currentTask: { summary: 'x', source: 'user' }, status: 'done', activity: 'x', error: 'old' },
    steps: [
      ['world', { busy: true }],
      ['newSession'],
      ['world', { busy: false }],
      ['newSession'],
      ['settle', 'dispose'],
      ['world', { switching: true }],
      ['newSession'],
    ],
  },
  {
    name: 'idle close: the provider retires when the time comes, then a dream; busy at the deadline waits again',
    steps: [
      ['world', { busy: true }],
      ['hook', 'turnStart', user('Work')],
      ['hook', 'turnEnd', ok('Worked.')],
      ['world', { busy: false }],
      ['advance', 300_000],
      ['settle', 'retireIfIdle', true],
      ['world', { busy: true }],
      ['hook', 'turnStart', user('More')],
      ['world', { busy: false }],
      ['hook', 'turnEnd', ok('More worked.')],
      ['world', { busy: true }],
      ['advance', 300_000],
      ['world', { busy: false }],
      ['advance', 300_000],
      ['settle', 'retireIfIdle', false],
    ],
  },
  {
    name: 'idle close does nothing without a provider or once PodCode is closing; a closed provider clears the timer',
    steps: [
      ['hook', 'turnEnd', ok('Ended.')],
      ['dropRunner'],
      ['advance', 300_000],
      ['hook', 'turnEnd', ok('Ended again.')],
      ['hook', 'closed'],
      ['advance', 300_000],
      ['shutdown'],
      ['hook', 'turnEnd', ok('Ended while closing.')],
    ],
  },
  {
    name: 'mid-turn mail: taken once while a turn runs, deferred in the user\'s turn, decisions told once; the follow-up lists what is still open',
    agent: { heldNotes: ['ACH-7 moved to review'] },
    world: {
      urgent: [mail('mq1', 'Bo', `Can you check the build?${HINT}`, { expectsReply: true }), mail('mq2', 'Cy', 'FYI: main moved.')],
      messages: [mail('mq1', 'Bo', 'Can you check the build?', { expectsReply: true }), mail('mq2', 'Cy', 'FYI: main moved.'), mail('mq3', 'Dee', 'Then do this.')],
    },
    steps: [
      ['midTurnMail'],
      ['world', { busy: true }],
      ['hook', 'turnStart', user('Feature')],
      ['midTurnMail'],
      ['midTurnMail'],
      ['world', { urgent: [mail('mq3', 'Dee', `Then do this.${HINT}`)] }],
      ['midTurnMail'],
      ['hook', 'turnEnd', ok('Feature done.')],
    ],
  },
  {
    name: 'the follow-up: nothing when every message was answered or wanted no reply outside a user\'s turn; after a switch, once it ends',
    world: {
      messages: [mail('ma1', 'Bo', 'Done?', { expectsReply: true }), { id: 'r1', fromAgentId: A, replyTo: 'ma1', conversationId: 'c1' }, mail('ma2', 'Cy', 'Note.')],
    },
    steps: [
      ['world', { busy: true, urgent: [mail('ma1', 'Bo', 'Done?', { expectsReply: true }), mail('ma2', 'Cy', 'Note.')] }],
      ['hook', 'turnStart', { summary: 'Peer work', source: 'agent', fromAgentId: 'bo', messageId: 'x' }],
      ['midTurnMail'],
      ['hook', 'turnEnd', ok('Peer work done.')],
      ['world', { urgent: [mail('mb1', 'Bo', 'Another?', { expectsReply: true })], messages: [mail('mb1', 'Bo', 'Another?', { expectsReply: true })] }],
      ['hook', 'turnStart', { summary: 'Peer work 2', source: 'agent', fromAgentId: 'bo', messageId: 'y' }],
      ['midTurnMail'],
      ['world', { switching: true }],
      ['hook', 'turnEnd', ok('Peer work 2 done.')],
      ['runAfterSwitch'],
    ],
  },
  {
    name: 'the follow-up is skipped when a stop is queued, after the user\'s stop, or when the mailbox stopped',
    world: { messages: [mail('mc1', 'Bo', 'Help?', { expectsReply: true }), mail('stopmsg', 'Dee', 'stop', { status: 'queued', stop: true })] },
    steps: [
      ['world', { busy: true, urgent: [mail('mc1', 'Bo', 'Help?', { expectsReply: true })] }],
      ['hook', 'turnStart', { summary: 'Peer', source: 'agent', fromAgentId: 'bo', messageId: 'z' }],
      ['midTurnMail'],
      ['hook', 'turnEnd', ok('Peer done.')],
      ['world', { messages: [mail('mc2', 'Bo', 'Help again?', { expectsReply: true })], urgent: [mail('mc2', 'Bo', 'Help again?', { expectsReply: true })] }],
      ['hook', 'turnStart', { summary: 'Peer 2', source: 'agent', fromAgentId: 'bo', messageId: 'z2' }],
      ['midTurnMail'],
      ['agent', { stoppedByUser: true }],
      ['hook', 'turnEnd', ok('Peer 2 done.')],
      ['unset', 'stoppedByUser'],
      ['world', { mailStopped: true, urgent: [mail('mc2', 'Bo', 'Help again?', { expectsReply: true })] }],
      ['hook', 'turnStart', { summary: 'Peer 3', source: 'agent', fromAgentId: 'bo', messageId: 'z3' }],
      ['midTurnMail'],
      ['hook', 'turnEnd', ok('Peer 3 done.')],
    ],
  },
  {
    name: 'a provider that closes on its own: idle, with an error, or because its session is gone',
    agent: { sessionId: 's9' },
    steps: [
      ['hook', 'closed'],
      ['world', { busy: true }],
      ['hook', 'turnStart', user('Build')],
      ['hook', 'closed', 'The engine exited.'],
      ['tick'],
      ['hook', 'turnStart', user('Again')],
      ['hook', 'closed', 'Error: session abc not found'],
    ],
  },
  {
    name: 'a turn that moved branches is placed again',
    agent: { workingIn: { root: '/work/a1', projectId: 'p1', branch: 'feat/x' }, worktree: { branch: 'feat/y' } },
    steps: [
      ['world', { busy: true }],
      ['hook', 'turnStart', user('Branchy')],
      ['hook', 'turnEnd', ok('Moved.')],
      ['agent', { worktree: { branch: 'feat/x' } }],
      ['hook', 'turnStart', user('Same')],
      ['hook', 'turnEnd', ok('Stayed.')],
    ],
  },
  {
    name: 'edges of a turn: activity while idle, a finished claim tool, a summary ending in code, a long error, ok and stopped at once',
    steps: [
      ['hook', 'activity', 'Idle words'],
      ['world', { busy: true }],
      ['hook', 'turnStart', user('Edges')],
      ['hook', 'entry', tool('t9', 'done', { name: 'claim_issue' })],
      ['hook', 'turnEnd', ok('All set.\n\n```\nnpm test\n```')],
      ['tick'],
      ['hook', 'turnStart', user('Long')],
      ['hook', 'turnEnd', { ok: false, summary: '', error: 'E'.repeat(400) }],
      ['hook', 'turnStart', user('Both')],
      ['hook', 'turnEnd', { ok: true, stopped: true, summary: '' }],
      ['tick'],
    ],
  },
  {
    name: 'a user\'s wake-up is the user\'s turn for mid-turn mail, which keeps the last 20; peer work on local mail is not paired',
    world: {
      userWakesSent: [A],
      messages: [{ id: 'mn', conversationId: 'c1' }],
      urgent: Array.from({ length: 21 }, (_, n) => mail(`mw${n}`, 'Bo', `Note ${n}.`)),
    },
    steps: [
      ['world', { busy: true }],
      ['hook', 'turnStart', { summary: 'Wake-up from PodCode', source: 'system' }],
      ['midTurnMail'],
      ['hook', 'turnEnd', ok('Woke.')],
      ['hook', 'turnStart', { summary: 'Local mail', source: 'agent', fromAgentId: 'x', messageId: 'mn' }],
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

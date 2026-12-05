#!/usr/bin/env node
// The TypeScript oracle for the Rust ScopedRunner (ACH-272): server/agents/scoped.ts's own ScopedRunner,
// one agent's FIFO, runs each case below against fake providers whose disposal and whose working folder
// are deferred where a case says so; the script settles them. After each step everything queued has
// run (settle), and the step records, in order, every hook call and every API handle that settled
// (interrupt, retireIfIdle, dispose, approvals), each provider's sends and whether it closed, and the
// runner's busy, accepting and queuedUserTasks. src/turns/scoped_tests.rs replays them.
//
//   node rust/podcode-core/testdata/turns/scoped_oracle.mjs           rewrites scoped_cases.json
//   node rust/podcode-core/testdata/turns/scoped_oracle.mjs --check   fails if it is stale (npm test)
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const { ScopedRunner } = await import('../../../../server/agents/scoped.ts');

/** Every pending reaction and timer turn has run. */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

const summary = task => task?.summary ?? null;

async function run(c) {
  const trace = [];
  const children = [];
  /** What the next provider does: its dispose 'resolve's (default), waits ('defer') or 'reject's; 'sync' has no dispose, only
   * close(); 'throw' fails to start. */
  const disposals = [...(c.disposals ?? [])];
  /** What each resolve() gives: 'sync' (default), 'defer', 'throw'; a cwd per call. */
  const resolutions = [...(c.resolutions ?? [])];
  const pendingResolves = [];
  const handles = [];
  const hooks = {
    session: id => trace.push(['session', id]),
    entry: entry => trace.push(['entry', entry.kind, entry.text]),
    activity: text => trace.push(['activity', text]),
    touched: paths => trace.push(['touched', paths]),
    turnStart: task => trace.push(['turnStart', summary(task)]),
    processStarted: (pid, longLived) => trace.push(['processStarted', pid, longLived ?? null]),
    turnEnd: result => trace.push(['turnEnd', result]),
    ready: () => trace.push(['ready']),
    context: reading => trace.push(['context', reading]),
    approval: async () => { trace.push(['approval']); return { allow: true }; },
    closed: error => trace.push(['closed', error ?? null]),
  };
  const runner = new ScopedRunner({
    resolve: () => {
      const r = resolutions.shift() ?? { mode: 'sync', cwd: '/w' };
      const execution = cwd => ({ cwd, context: h => ({ hooks: h }) });
      if (r.mode === 'throw') throw new Error(r.error);
      if (r.mode === 'defer') { const d = deferred(); pendingResolves.push(d); return d.promise.then(cwd => execution(cwd)); }
      return execution(r.cwd ?? '/w');
    },
    create: ctx => {
      const n = children.length;
      const how = disposals.shift() ?? 'resolve';
      if (how === 'throw') throw new Error('spawn failed');
      const child = { n, ctx, sent: [], closed: false, finish: null,
        send(text, task, images) { this.sent.push(images ? `${text} [${images.map(i => i.path).join(',')}]` : text); ctx.hooks.turnStart(task); },
        close() { this.closed = true; },
        async side() { return { text: '' }; },
        async setAutonomy() {}, async setModel() {}, async setEffort() {},
      };
      if (how === 'defer') { const d = deferred(); child.finish = d; child.dispose = async () => { await d.promise; child.close(); }; }
      else if (how === 'reject') child.dispose = async () => { throw new Error('still alive'); };
      else if (how === 'resolve') child.dispose = async () => { child.close(); };
      children.push(child);
      trace.push(['create', n]);
      return child;
    },
    hooks,
    retired: () => trace.push(['retired']),
    cancelled: (task, error) => trace.push(['cancelled', summary(task), error]),
  });
  /** An API call's promise, tracked: its settling goes into the trace when it happens. */
  const track = (name, promise) => {
    const id = handles.length;
    handles.push(name);
    promise.then(value => trace.push(['settled', id, name, value ?? null]), error => trace.push(['failed', id, name, error.message]));
  };
  const steps = [];
  for (const [op, ...a] of c.steps) {
    const before = trace.length;
    let threw = null;
    try {
      switch (op) {
        case 'send': runner.send(a[0], a[1] ?? undefined, a[2] ?? undefined); break;
        case 'interrupt': track('interrupt', runner.interrupt(a[0] ?? {})); break;
        case 'retireIfIdle': track('retireIfIdle', runner.retireIfIdle()); break;
        case 'dispose': track('dispose', runner.dispose()); break;
        case 'close': runner.close(); break;
        case 'setAutonomy': track('setAutonomy', runner.setAutonomy(a[0])); break;
        case 'side': trace.push(['side', runner.side('q', { allowedTools: [] }) === null ? 'none' : 'asked']); break;
        case 'finish': children[a[0]].finish.resolve(); break;
        case 'failDispose': children[a[0]].finish.reject(new Error(a[1])); break;
        case 'resolveExec': pendingResolves.shift().resolve(a[0]); break;
        case 'rejectExec': pendingResolves.shift().reject(new Error(a[0])); break;
        // A provider's own callbacks, as it would make them (a stale one's are ignored by the runner).
        case 'complete': { const h = children[a[0]].ctx.hooks; h.turnEnd(a[1] === false ? { ok: false, summary: '', error: a[2] ?? 'failed' } : { ok: true, summary: 'Finished the work.' }); h.ready?.(); break; }
        case 'turnEnd': children[a[0]].ctx.hooks.turnEnd(a[1]); break;
        case 'ready': children[a[0]].ctx.hooks.ready?.(); break;
        case 'entry': children[a[0]].ctx.hooks.entry({ id: 'e', kind: 'agent', text: a[1] }); break;
        case 'activity': children[a[0]].ctx.hooks.activity(a[1]); break;
        case 'touched': children[a[0]].ctx.hooks.touched?.(a[1]); break;
        case 'processStarted': children[a[0]].ctx.hooks.processStarted?.(a[1], a[2]); break;
        case 'session': children[a[0]].ctx.hooks.session(a[1]); break;
        case 'context': children[a[0]].ctx.hooks.context?.(a[1]); break;
        case 'childClosed': children[a[0]].ctx.hooks.closed(a[1] ?? undefined); break;
        case 'approval': track('approval', children[a[0]].ctx.hooks.approval({ type: 'tool', toolName: 'Bash', title: 't', detail: '', description: '', canAlwaysAllow: false }, new AbortController().signal)); break;
        default: throw new Error(`unknown op ${op}`);
      }
    } catch (error) {
      threw = error.message;
    }
    await settle();
    steps.push({
      op, args: a, threw, trace: trace.slice(before),
      children: children.map(ch => ({ sent: [...ch.sent], closed: ch.closed })),
      busy: runner.busy, accepting: runner.accepting, queuedUserTasks: runner.queuedUserTasks,
    });
  }
  return { name: c.name, disposals: c.disposals ?? [], resolutions: c.resolutions ?? [], steps };
}

const user = summary => ({ source: 'user', summary });
const CASES = [
  {
    name: 'one turn at a time, in order: queued work waits, ready runs the next, an empty queue says ready',
    steps: [['send', 'first', user('first')], ['send', 'second', user('second')], ['send', 'peer', { source: 'agent', summary: 'peer' }], ['complete', 0], ['complete', 0], ['complete', 0], ['entry', 0, 'late, ignored'], ['send', 'again']],
  },
  {
    name: 'a failed provider retires at ready, without cancelling queued work or overlapping the next process',
    disposals: ['defer'],
    steps: [['send', 'fails'], ['send', 'already queued', user('queued')], ['complete', 0, false, 'Provider rejected the request.'], ['send', 'arrives during disposal'], ['finish', 0], ['complete', 1], ['complete', 1], ['dispose']],
  },
  {
    name: 'idle retirement keeps the queue accepting and waits for disposal before a new turn',
    disposals: ['defer'],
    steps: [['send', 'work'], ['complete', 0], ['retireIfIdle'], ['send', 'new work'], ['finish', 0], ['retireIfIdle'], ['complete', 1], ['dispose']],
  },
  {
    name: 'a stop during idle retirement cannot revive queued work',
    disposals: ['defer'],
    steps: [['send', 'work'], ['complete', 0], ['retireIfIdle'], ['send', 'queued', user('queued')], ['interrupt'], ['finish', 0], ['send', 'after stop'], ['dispose']],
  },
  {
    name: 'a shutdown during idle retirement cannot revive queued work',
    disposals: ['defer'],
    steps: [['send', 'work'], ['complete', 0], ['retireIfIdle'], ['send', 'queued', user('queued')], ['dispose'], ['finish', 0], ['send', 'refused']],
  },
  {
    name: 'a disposal failure fails closed rather than starting a second provider; the rejected gate stays',
    disposals: ['reject'],
    steps: [['send', 'work'], ['complete', 0], ['retireIfIdle'], ['send', 'unsafe replacement'], ['dispose'], ['dispose']],
  },
  {
    name: 'a stop mid-turn: the turn ends stopped, queued work cancelled; keepQueue lets queued work run',
    steps: [['send', 'one', user('one')], ['send', 'two', user('two')], ['interrupt', { keepQueue: true }], ['complete', 1], ['send', 'three', user('three')], ['interrupt'], ['send', 'four']],
  },
  {
    name: 'a working folder resolved later; a failed resolution fails the turn and the next runs',
    resolutions: [{ mode: 'defer' }, { mode: 'defer' }, { mode: 'throw', error: 'no folder' }, { mode: 'sync', cwd: '/w' }],
    steps: [['send', 'a', user('a')], ['send', 'b', user('b')], ['resolveExec', '/w'], ['complete', 0], ['rejectExec', 'folder gone'], ['send', 'c', user('c')], ['send', 'd', user('d')]],
  },
  {
    name: 'a new working folder retires the provider first; full autonomy retires before the next turn',
    resolutions: [{ mode: 'sync', cwd: '/w' }, ...Array.from({ length: 7 }, () => ({ mode: 'sync', cwd: '/other' }))],
    steps: [['send', 'here'], ['complete', 0], ['send', 'there'], ['complete', 1], ['setAutonomy', 'full'], ['send', 'after full'], ['complete', 2], ['send', 'same provider'], ['setAutonomy', 'ask']],
  },
  {
    name: 'a provider that closes on its own: queued work cancelled, the turn ends, the scope closes',
    steps: [['send', 'running', user('running')], ['send', 'waiting', user('waiting')], ['session', 0, 's1'], ['activity', 0, 'reading'], ['childClosed', 0, 'crashed'], ['send', 'refused'], ['childClosed', 0]],
  },
  {
    name: 'callbacks of a retired provider are ignored; approvals after the turn ends are expired',
    disposals: ['resolve', 'resolve'],
    steps: [['send', 'one'], ['approval', 0], ['complete', 0, false, 'boom'], ['approval', 0], ['entry', 0, 'stale'], ['send', 'two'], ['entry', 1, 'live'], ['context', 1, { used: 10, window: 100 }], ['turnEnd', 0, { ok: true, summary: 'stale' }], ['complete', 1]],
  },
  {
    name: 'side answers only beside a turn really running; close() turns a disposal error into an entry',
    disposals: ['reject'],
    resolutions: [{ mode: 'defer' }],
    steps: [['side'], ['send', 'one'], ['side'], ['resolveExec', '/w'], ['side'], ['turnEnd', 0, { ok: true, summary: 'done' }], ['side'], ['ready', 0], ['close']],
  },
  {
    name: 'a stop while the working folder resolves: the turn starts and ends stopped, the late folder starts nothing',
    resolutions: [{ mode: 'defer' }, { mode: 'defer' }, { mode: 'defer' }],
    steps: [['send', 'a', user('a')], ['send', 'b', user('b')], ['interrupt', { keepQueue: true }], ['resolveExec', '/w'], ['send', 'c', user('c')], ['interrupt'], ['rejectExec', 'late'], ['send', 'd'], ['resolveExec', '/w']],
  },
  {
    name: 'a deferred disposal that fails during idle retirement closes the queue and cancels what waits',
    disposals: ['defer'],
    steps: [['send', 'work'], ['complete', 0], ['retireIfIdle'], ['send', 'queued', user('queued')], ['failDispose', 0, 'hung'], ['send', 'refused'], ['dispose']],
  },
  {
    name: 'a working-folder switch whose disposal fails closes the queue and fails the turn',
    disposals: ['defer'],
    resolutions: [{ mode: 'sync', cwd: '/w' }, { mode: 'sync', cwd: '/other' }],
    steps: [['send', 'here'], ['complete', 0], ['send', 'there', user('there')], ['send', 'queued', user('queued')], ['failDispose', 0, 'hung'], ['send', 'refused']],
  },
  {
    name: 'a stop during a working-folder switch owns the gate: the switched turn ends stopped and does not come back',
    disposals: ['defer'],
    resolutions: [{ mode: 'sync', cwd: '/w' }, { mode: 'sync', cwd: '/other' }, { mode: 'sync', cwd: '/other' }],
    steps: [['send', 'here'], ['complete', 0], ['send', 'there', user('there')], ['interrupt'], ['finish', 0], ['send', 'next'], ['complete', 1]],
  },
  {
    name: 'a failed turn whose provider cannot be closed says so in an error entry and closes the queue',
    disposals: ['reject'],
    steps: [['send', 'one'], ['complete', 0, false, 'boom'], ['send', 'refused']],
  },
  {
    name: 'retireIfIdle answers false when busy, without a provider or when closed; a stopped turn keeps its provider',
    steps: [['retireIfIdle'], ['send', 'one'], ['retireIfIdle'], ['turnEnd', 0, { ok: false, stopped: true, summary: '' }], ['ready', 0], ['retireIfIdle'], ['send', 'two'], ['complete', 1], ['dispose'], ['retireIfIdle']],
  },
  {
    name: 'a spurious ready while the folder resolves: the stale folder starts nothing',
    resolutions: [{ mode: 'sync', cwd: '/w' }, { mode: 'defer' }, { mode: 'defer' }],
    steps: [['send', 'one'], ['complete', 0], ['send', 'two', user('two')], ['send', 'three', user('three')], ['ready', 0], ['resolveExec', '/w'], ['resolveExec', '/w'], ['complete', 0]],
  },
  {
    name: 'two disposals while the first waits settle in order once the provider exits; the stopped turn is not reported',
    disposals: ['defer'],
    steps: [['send', 'one', user('one')], ['send', 'two', user('two')], ['dispose'], ['dispose'], ['finish', 0], ['send', 'refused']],
  },
  {
    name: 'a provider closing during a stop is not news; close() on a clean runner disposes quietly; images pass through',
    disposals: ['defer', 'sync'],
    steps: [['send', 'look', user('look'), [{ path: '/a.png', mediaType: 'image/png' }, { path: '/b.png', mediaType: 'image/png' }]], ['touched', 0, ['/w/a.ts']], ['processStarted', 0, 42, true], ['interrupt'], ['childClosed', 0, 'gone'], ['session', 0, 'late'], ['finish', 0], ['send', 'again'], ['close'], ['send', 'refused']],
  },
  {
    name: 'a provider that cannot start fails the turn and the next one still runs',
    disposals: ['throw'],
    resolutions: [{ mode: 'defer' }],
    steps: [['send', 'one', user('one')], ['send', 'two', user('two')], ['resolveExec', '/w'], ['complete', 0]],
  },
  {
    name: 'callbacks between turnEnd and ready are dropped, a second turnEnd is ignored, and a provider closing without a reason',
    steps: [['send', 'one'], ['turnEnd', 0, { ok: true, summary: 'done' }], ['entry', 0, 'after the end'], ['activity', 0, 'late'], ['approval', 0], ['turnEnd', 0, { ok: false, summary: '', error: 'late' }], ['ready', 0], ['send', 'two', user('two')], ['send', 'three', user('three')], ['childClosed', 0]],
  },
  {
    name: 'side waits while the folder resolves; full autonomy set before any provider is spent on the first',
    resolutions: [{ mode: 'sync', cwd: '/w' }, { mode: 'defer' }],
    steps: [['setAutonomy', 'full'], ['send', 'one'], ['complete', 0], ['send', 'two'], ['side'], ['resolveExec', '/w'], ['side'], ['complete', 0]],
  },
  {
    name: 'a switch puts its turn back at the front of the queue',
    disposals: ['defer'],
    resolutions: [{ mode: 'sync', cwd: '/w' }, ...Array.from({ length: 3 }, () => ({ mode: 'sync', cwd: '/other' }))],
    steps: [['send', 'here'], ['complete', 0], ['send', 'there', user('there')], ['send', 'after', user('after')], ['finish', 0], ['complete', 1], ['complete', 1]],
  },
  {
    name: 'a stop whose provider cannot be closed fails the turn and closes the queue',
    disposals: ['reject'],
    steps: [['send', 'one', user('one')], ['send', 'two', user('two')], ['interrupt', { keepQueue: true }], ['send', 'refused']],
  },
  {
    name: 'a second stop owns the gate: the first stop ending does not free it early',
    disposals: ['defer'],
    steps: [['send', 'one', user('one')], ['interrupt'], ['send', 'two', user('two')], ['interrupt', { keepQueue: true }], ['finish', 0], ['complete', 1]],
  },
  {
    name: 'a stale folder that fails fails nothing',
    resolutions: [{ mode: 'sync', cwd: '/w' }, { mode: 'defer' }, { mode: 'defer' }],
    steps: [['send', 'one'], ['complete', 0], ['send', 'two', user('two')], ['send', 'three', user('three')], ['ready', 0], ['rejectExec', 'stale'], ['resolveExec', '/w'], ['complete', 0]],
  },
];

const cases = [];
for (const c of CASES) cases.push(await run(c));
const text = `${JSON.stringify(cases, null, 1)}\n`;
const file = path.join(here, 'scoped_cases.json');
const summaryLine = `${cases.length} cases, ${cases.reduce((n, c) => n + c.steps.length, 0)} steps`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error('scoped_cases.json is stale: TypeScript\'s ScopedRunner now behaves differently. Run this script without --check, then cargo test -p podcode-core scoped.');
    process.exit(1);
  }
  console.log(`${summaryLine} match scoped_cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`${summaryLine} -> scoped_cases.json`);
}

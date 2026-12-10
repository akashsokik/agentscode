import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type { UsageWindow } from '../shared/types.ts';
import { createApp } from '../server/app.ts';
import { UsageError, UsageTracker } from '../server/usage.ts';
import { OPEN_AUTH } from '../server/userAuth.ts';
import { harness } from './helpers.ts';

// ACH-396: the golden trace the core's usage tracker (rust/podcode-core/src/core/usage_tracker.rs)
// replays under core=rust. TypeScript's UsageTracker behind its own routes (server/app.ts
// GET /api/usage/:engine and POST /api/usage/:engine/refresh), each engine's reads scripted and
// Date.now fixed per step. Each step is a request, two forced reads in the same moment (the tracker's
// own calls: two requests over HTTP do not reliably meet), a limit a turn noted, or what list_agents
// would see (cached). It records each answer as written (status and body) and how
// many reads each engine has had. Regenerate with PODCODE_WRITE_GOLDEN=1 when the tracker changes on
// purpose.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'usage', 'core-tracker-golden.json');
const T0 = 1_800_000_000_000;
/** What the core's engine detection would say: claude and codex installed, agy not, orcacode with no reader. */
const ENGINES = {
  claude: { available: true, path: '/opt/bin/claude', version: '2.0.0' },
  codex: { available: true, path: '/opt/bin/codex', version: '0.50.0' },
  orcacode: { available: true, path: '/opt/bin/orcacode', version: '1.0.0' },
  antigravity: { available: false, path: null, version: null },
};
/** Each engine's reads, in order: its windows, or the error it threw (UsageError's message and unavailable). */
type Outcome = { windows: UsageWindow[] } | { error: string; unavailable?: boolean };
const READS: Record<string, Outcome[]> = {
  claude: [
    { windows: [{ usedPercent: 12.5, minutes: 300 }, { usedPercent: 7, minutes: 10_080, resetsAt: T0 + 300_000 }] },
    { error: 'Claude usage updates after your next Claude message.' },
    { windows: [{ usedPercent: 20, minutes: 300 }, { usedPercent: 5, minutes: 10_080, model: 'Opus' }] },
    { windows: [{ usedPercent: 33, minutes: 300 }] },
    { error: 'Sign in with claude auth login, then refresh usage.', unavailable: true },
  ],
  codex: [
    { error: 'Sign in with codex login, then refresh usage.', unavailable: true },
  ],
};

type Step = { at: number } & (
  | { method: 'GET' | 'POST'; path: string }
  | { together: string }
  | { noteLimit: string; window: UsageWindow }
  | { cached: string }
);
const get = (at: number, engine: string): Step => ({ at, method: 'GET', path: `/api/usage/${engine}` });
const refresh = (at: number, engine: string): Step => ({ at, method: 'POST', path: `/api/usage/${engine}/refresh` });
const STEPS: Step[] = [
  /* 0 */ get(0, 'claude'), // the first read
  get(60_000, 'claude'), // fresh: kept
  refresh(120_000, 'claude'), // a failed read keeps the windows, with its error
  get(240_000, 'claude'), // fresh since the last try
  get(400_000, 'claude'), // a window has reset since, so 5 minutes count; the last try was 4m40s ago: kept
  /* 5 */ get(480_000, 'claude'), // and 6 minutes ago: read again
  get(660_000, 'claude'),
  refresh(7_500_000, 'codex'), // signed out
  { at: 7_510_000, noteLimit: 'codex', window: { usedPercent: 100, minutes: 10_080 } },
  get(7_520_000, 'codex'), // the noted limit, no read
  { at: 7_530_000, noteLimit: 'codex', window: { usedPercent: 40, minutes: 300 } },
  /* 10 */ { at: 7_540_000, noteLimit: 'codex', window: { usedPercent: 90, minutes: 10_080 } },
  { at: 7_540_000, noteLimit: 'claude', window: { usedPercent: 100, minutes: 10_080, model: 'Opus' } },
  { at: 7_545_000, cached: 'claude' },
  { at: 7_545_000, cached: 'codex' },
  { at: 7_545_000, cached: 'antigravity' },
  /* 15 */ { at: 7_545_000, cached: 'orcacode' },
  get(7_550_000, 'antigravity'), // not installed
  get(7_550_000, 'orcacode'), // installed, no reader
  get(7_550_000, 'nope'),
  refresh(7_550_000, 'nope'),
  /* 20 */ { at: 9_000_000, together: 'claude' }, // two forced reads at once: one read
  get(9_000_000, 'claude'),
  refresh(9_100_000, 'claude'), // signed out: the windows go
  { at: 9_100_000, cached: 'claude' },
  get(9_160_000, 'claude'),
];

async function run() {
  const realNow = Date.now;
  let now = T0;
  Date.now = () => now;
  const reads: Record<string, number> = {};
  const queues = Object.fromEntries(Object.entries(READS).map(([engine, outcomes]) => [engine, [...outcomes]]));
  const fetcher = (engine: string) => async () => {
    reads[engine] = (reads[engine] ?? 0) + 1;
    const outcome = queues[engine].shift();
    if (!outcome) throw new Error(`no read scripted for ${engine}`);
    // Not at once: a second request in the same moment finds this read in flight.
    await new Promise(resolve => setImmediate(resolve));
    if ('windows' in outcome) return outcome.windows;
    throw new UsageError(outcome.error, outcome.unavailable === true);
  };
  const tracker = new UsageTracker(() => ENGINES as never, { claude: fetcher('claude'), codex: fetcher('codex'), antigravity: fetcher('antigravity') });
  const h = harness();
  const server = createApp(h.manager, undefined, tracker, OPEN_AUTH).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const call = async (method: string, route: string) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${route}`, { method });
    return { status: response.status, body: await response.text() };
  };
  const steps = [];
  try {
    for (const step of STEPS) {
      now = T0 + step.at;
      let out: unknown;
      if ('method' in step) out = await call(step.method, step.path);
      else if ('together' in step) out = (await Promise.all([tracker.usage(step.together as never, true), tracker.usage(step.together as never, true)])).map(u => JSON.stringify(u));
      else if ('noteLimit' in step) out = tracker.noteLimit(step.noteLimit as never, step.window, Date.now()) ?? null;
      else out = tracker.cached(step.cached as never) ?? null;
      steps.push({ ...step, out, reads: { ...reads } });
    }
  } finally {
    server.close();
    Date.now = realNow;
  }
  return { now: T0, engines: ENGINES, reads: READS, steps };
}

test('the core usage tracker golden matches what the TypeScript tracker and its routes do', async () => {
  const golden = await run();
  if (process.env.PODCODE_WRITE_GOLDEN === '1') {
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, `${JSON.stringify(golden, null, 1)}\n`);
  }
  assert.deepEqual(golden, JSON.parse(fs.readFileSync(GOLDEN, 'utf8')));
});

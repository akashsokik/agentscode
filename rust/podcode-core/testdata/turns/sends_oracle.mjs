#!/usr/bin/env node
// The TypeScript oracle for the Rust send ids (ACH-272, ACH-228). It runs TypeScript's own code:
// shared/sendId.ts on raw ids, AgentManager's send line (send and noteSend, on a bare manager) on
// each case below, and Store.entryNearEnd on transcripts it writes. The manager's delivery and its
// transcript-tail check are fakes: a delivery is recorded and fails when the text is empty, and a check
// waits until a step answers it. After each step everything queued has run. The step records the
// deliveries, the checks and the settled sends in order, plus the agents with sends in line and the
// sends taken. src/turns/sends_tests.rs replays them.
//
//   node rust/podcode-core/testdata/turns/sends_oracle.mjs           rewrites sends_cases.json
//   node rust/podcode-core/testdata/turns/sends_oracle.mjs --check   fails if it is stale (npm test)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const { sendId } = await import('../../../../shared/sendId.ts');
const { AgentManager } = await import('../../../../server/manager.ts');
const { HttpError } = await import('../../../../server/errors.ts');
const { Store } = await import('../../../../server/store.ts');

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const uuid = n => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

// ---- sendId alone ---------------------------------------------------------------------------------
const U = '9b2f4c1e-7a3d-4e5f-8a6b-0c1d2e3f4a5b';
const raws = [U, U.toUpperCase(), 'ABCDEF01-2345-6789-abcd-ef0123456789', '', 'abc', `${U}x`, `${U}0`, `0${U}`, ` ${U}`, `${U}\n`, `../${U}`, U.replace(/-/g, ''), U.replace('-', '_'),
  '9b2f4c1e-7a3d-4e5f-8a6b-0c1d2e3f4a5g', 'Ａ'.repeat(36), 42, null, true, { id: U }, [U]];
const ids = raws.map(raw => ({ raw, id: sendId(raw) ?? null }));

// ---- the send line ---------------------------------------------------------------------------------
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function run(c) {
  const trace = [];
  const checks = [];
  const m = Object.create(AgentManager.prototype);
  Object.assign(m, {
    engineSwitching: new Set(), sendLines: new Map(), sendsUnderWay: new Map(), sendsTaken: new Set(),
    queues: { pending: false }, store: {
      pending: false,
      entryNearEnd: (agent, id) => { trace.push(['check', agent, id]); const d = deferred(); checks.push(d); return d.promise; },
    },
  });
  m.agent = () => ({});
  m.deliverSend = (agent, text, _images, _hints, _origin, entry) => {
    trace.push(['deliver', agent, text, entry ?? null]);
    if (!text) throw new HttpError(400, 'Message is empty.');
  };
  let sends = 0;
  const steps = [];
  for (const [op, ...a] of c.steps) {
    const before = trace.length;
    let threw = null;
    try {
      if (op === 'send') {
        const n = sends++;
        const promise = m.send(a[0], a[1], undefined, undefined, 'local', a[2]);
        promise.then(() => trace.push(['sent', n]), error => trace.push(['failed', n, error.status ?? null, error.message]));
      } else if (op === 'tail') checks.shift().resolve(a[0]);
      else if (op === 'tailFails') checks.shift().reject(new Error(a[0]));
      else if (op === 'forget') m.sendsTaken.clear();
      else if (op === 'fill') for (let i = 0; i < a[1]; i++) m.noteSend(uuid(a[0] + i));
      else throw new Error(`unknown op ${op}`);
    } catch (error) {
      threw = { status: error.status ?? null, message: error.message };
    }
    await settle();
    const taken = [...m.sendsTaken];
    steps.push({ op, args: a, threw, trace: trace.slice(before), pending: m.pendingWork(), taken: { size: taken.length, first: taken[0] ?? null, last: taken.at(-1) ?? null } });
  }
  return { name: c.name, steps };
}

const A = uuid(0xa), B = uuid(0xb), C = uuid(0xc);
const CASES = [
  {
    name: 'a send with no id and nothing in line goes at once; an empty one throws at once',
    steps: [['send', 'ada', 'hello'], ['send', 'ada', ''], ['send', 'ada', 'not an id', 'abc']],
  },
  {
    name: 'a send with an id checks the transcript tail first; a retry while it is checked gets its outcome',
    steps: [['send', 'ada', 'one', A], ['send', 'ada', 'one again', A], ['tail', false], ['send', 'ada', 'one, later', A], ['forget'], ['send', 'ada', 'after a restart', A], ['tail', true]],
  },
  {
    name: 'sends wait in line behind one being checked and keep their order, with or without ids',
    steps: [['send', 'ada', 'first', A], ['send', 'ada', 'second'], ['send', 'bo', 'other agent'], ['send', 'ada', 'third', B], ['send', 'ada', 'fourth'], ['tail', false], ['tail', false], ['send', 'ada', 'free again']],
  },
  {
    name: 'a refused send rejects its callers, the line goes on, and its id can be sent again',
    steps: [['send', 'ada', '', A], ['send', 'ada', 'retry joins', A], ['send', 'ada', 'next'], ['tail', false], ['send', 'ada', 'fixed', A], ['tail', false]],
  },
  {
    name: 'a transcript that cannot be read fails that send only',
    steps: [['send', 'ada', 'one', A], ['send', 'ada', 'two', B], ['tailFails', 'EIO: i/o error'], ['tail', true], ['send', 'ada', 'one', A], ['tail', false]],
  },
  {
    name: 'the sends taken keep the last 1000, oldest out first, and taking one again does not refresh it; one that fell off is checked in the transcript',
    steps: [['fill', 0x100, 999], ['send', 'ada', 'c', C], ['tail', false], ['send', 'ada', 'c again', C], ['fill', 0x1000, 2], ['send', 'ada', 'first filled', uuid(0x100)], ['tail', false],
      ['send', 'ada', 'pushed out by that send', uuid(0x102)], ['tail', true], ['fill', 0x103, 1], ['fill', 0x2000, 1], ['send', 'ada', 'still taken', uuid(0x104)]],
  },
];

const lines = [];
for (const c of CASES) lines.push(await run(c));

// ---- Store.entryNearEnd on real transcripts -------------------------------------------------------
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-sends-oracle-'));
let tails;
try {
  const store = new Store(root);
  const file = agent => store.transcriptPath(agent);
  const entry = (id, text) => `${JSON.stringify({ id, kind: 'user', text, ts: 1 })}\n`;
  fs.mkdirSync(path.dirname(file('ada')), { recursive: true });
  fs.writeFileSync(file('ada'), entry(A, 'one') + entry(B, 'two ✓ é'));
  fs.writeFileSync(file('big'), entry(A, 'early') + 'x'.repeat(600) + entry(B, 'late'));
  fs.writeFileSync(file('spaced'), `{"id": ${JSON.stringify(A)}}\n{"text":"${C}"}\n`);
  fs.mkdirSync(file('dir'), { recursive: true });
  const asks = [['ada', A], ['ada', B], ['ada', C], ['missing', A], ['big', A, 400], ['big', B, 400], ['big', A, 10_000], ['spaced', A], ['spaced', C], ['ada', 'two ✓ é']];
  tails = { transcripts: Object.fromEntries(['ada', 'big', 'spaced'].map(a => [a, fs.readFileSync(file(a), 'utf8')])), asks: [] };
  for (const [agent, id, bytes] of asks) tails.asks.push({ agent, id, bytes: bytes ?? null, found: await store.entryNearEnd(agent, id, bytes) });
  // A folder where the transcript should be never holds the entry. Whether reading it throws depends on
  // the filesystem, not on TypeScript: APFS and ext4 give a folder a size, so the read fails with EISDIR;
  // overlayfs (Docker) and tmpfs say 0 bytes, so nothing is read and the answer is false (ACH-369).
  let dirFound;
  try { dirFound = await store.entryNearEnd('dir', A); } catch { dirFound = false; }
  tails.directory = { found: dirFound };
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

const cases = { ids, lines, tails };
const text = `${JSON.stringify(cases, null, 1)}\n`;
const out = path.join(here, 'sends_cases.json');
const summary = `${ids.length} ids, ${lines.length} line cases, ${lines.reduce((n, c) => n + c.steps.length, 0)} steps, ${tails.asks.length} tails`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(out) || fs.readFileSync(out, 'utf8') !== text) {
    console.error('sends_cases.json is stale: TypeScript\'s send ids now answer differently. Run this script without --check, then cargo test -p podcode-core sends.');
    process.exit(1);
  }
  console.log(`${summary} match sends_cases.json`);
} else {
  fs.writeFileSync(out, text);
  console.log(`${summary} -> sends_cases.json`);
}

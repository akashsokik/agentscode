#!/usr/bin/env node
// The TypeScript oracle for the Rust prompt queues (ACH-272): server/promptQueues.ts's own PromptQueues
// runs each case below, flushed after every step so the file on disk is what the step left, and what
// it held (snapshot), what `has` answered, the log lines and every file in the dir go to
// queues_cases.json for src/turns/queues_tests.rs to replay byte for byte. Prompts are made up.
//
//   node rust/podcode-core/testdata/turns/queues_oracle.mjs           rewrites queues_cases.json
//   node rust/podcode-core/testdata/turns/queues_oracle.mjs --check   fails if it is stale (npm test)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let NOW = 0;
Date.now = () => NOW;
const here = path.dirname(new URL(import.meta.url).pathname);
const { PromptQueues } = await import('../../../../server/promptQueues.ts');

const T0 = 1796400000000;
const task = (summary, source = 'user') => ({ summary, source });
const prompt = (entryId, text, extra = {}) => ({ entryId, prompt: text, task: task(text.slice(0, 20)), images: [], state: 'queued', at: T0, ...extra });

function files(dir) {
  const out = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    out[name] = { text: fs.readFileSync(file, 'utf8'), mode: (fs.statSync(file).mode & 0o777).toString(8) };
  }
  return out;
}

const plain = map => Object.fromEntries([...map].map(([id, list]) => [id, list]));

function run(c) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-queues-oracle-'));
  try {
    const file = path.join(dir, 'queued-prompts.json');
    if (c.seed !== undefined) fs.writeFileSync(file, c.seed);
    const logged = [];
    const q = new PromptQueues(file, line => logged.push(line), { delayMs: 10_000 });
    const steps = c.steps.map(step => {
      NOW = step.now ?? T0;
      const a = step.args ?? [];
      let value = null;
      switch (step.op) {
        case 'load': value = plain(q.load()); break;
        case 'add': q.add(a[0], structuredClone(a[1])); break;
        case 'started': q.started(a[0], a[1]); break;
        case 'ended': q.ended(a[0]); break;
        case 'cancelled': q.cancelled(a[0], a[1]); break;
        case 'has': value = q.has(a[0], a[1] ?? undefined); break;
        case 'set': q.set(a[0], structuredClone(a[1])); break;
        case 'clear': q.clear(a[0]); break;
        case 'freeze': q.freeze(); break;
        case 'flush': break;
        default: throw new Error(`unknown op ${step.op}`);
      }
      q.flush();
      return { ...step, value, snapshot: plain(q.snapshot()), log: [...logged], files: files(dir) };
    });
    return { ...c, steps };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const CASES = [
  {
    name: 'no file: empty; prompts added, started, ended and cancelled; agents kept in the order they came',
    steps: [
      { op: 'load' },
      { op: 'flush' },
      { op: 'add', args: ['agent-b', prompt('e1', 'First prompt for b')] },
      { op: 'add', args: ['agent-a', prompt('e2', 'First for a', { images: [{ attachment: { id: 'img1', name: 'shot.png', mediaType: 'image/png', size: 12 }, path: '/tmp/att/img1.png' }] })] },
      { op: 'add', args: ['agent-b', prompt('e3', 'Second for b', { task: { summary: 'Second', source: 'agent', fromAgentId: 'x', messageId: 'm1' } })] },
      { op: 'add', args: ['agent-b', prompt('e1', 'First again, moved to the end')] },
      { op: 'has', args: ['agent-b', 'e1'] },
      { op: 'has', args: ['agent-b', null] },
      { op: 'has', args: ['nobody', 'e1'] },
      { op: 'started', args: ['agent-b', 'e3'] },
      { op: 'started', args: ['agent-b', 'e3'] },
      { op: 'started', args: ['agent-b', 'nope'] },
      { op: 'ended', args: ['agent-b'] },
      { op: 'ended', args: ['agent-b'] },
      { op: 'cancelled', args: ['agent-a', 'e2'] },
      { op: 'cancelled', args: ['agent-a', 'e2'] },
      { op: 'set', args: ['agent-c', [prompt('e9', 'Set whole', { state: 'running' })]] },
      { op: 'set', args: ['agent-b', []] },
      { op: 'clear', args: ['agent-c'] },
      { op: 'clear', args: ['agent-c'] },
      { op: 'load' },
    ],
  },
  {
    name: 'a file from the last run: bad entries dropped, empty lists left out, the rest kept as written',
    seed: JSON.stringify({
      version: 1,
      agents: {
        z: [prompt('a1', 'Kept "quoted"   🙂'), { entryId: 'bad' }, prompt('a2', 'Running', { state: 'running', extra: { kept: true } }), prompt('a3', 'Wrong state', { state: 'done' })],
        y: [],
        10: [prompt('n1', 'An agent with a number for an id')],
        x: 'not a list',
      },
    }),
    steps: [{ op: 'load' }, { op: 'add', args: ['y', prompt('y1', 'New for y')] }, { op: 'started', args: ['z', 'a1'] }, { op: 'ended', args: ['z'] }],
  },
  {
    name: 'a file that is not JSON is moved aside, without quoting it, and the queues start empty',
    seed: '{"version":1,"agents":{"a":[{"entryId":"secret prompt text"',
    steps: [{ now: T0 + 5, op: 'load' }, { op: 'add', args: ['a', prompt('e1', 'After the bad file')] }],
  },
  {
    name: 'a file that is JSON but not a queue file is moved aside too',
    seed: '{"version":1,"agents":null}',
    steps: [{ now: T0 + 7, op: 'load' }],
  },
  {
    name: 'frozen at shutdown: what was there is written, and nothing changes after',
    steps: [
      { op: 'add', args: ['a', prompt('e1', 'Waiting')] },
      { op: 'started', args: ['a', 'e1'] },
      { op: 'add', args: ['a', prompt('e2', 'Behind it')] },
      { op: 'freeze' },
      { op: 'add', args: ['a', prompt('e3', 'Too late')] },
      { op: 'started', args: ['a', 'e2'] },
      { op: 'ended', args: ['a'] },
      { op: 'cancelled', args: ['a', 'e2'] },
      { op: 'clear', args: ['a'] },
      { op: 'set', args: ['b', [prompt('s1', 'set still writes when frozen')]] },
    ],
  },
];

const cases = CASES.map(run);
const text = `${JSON.stringify(cases, null, 1)}\n`;
const file = path.join(here, 'queues_cases.json');
const summary = `${cases.length} cases, ${cases.reduce((n, c) => n + c.steps.length, 0)} steps`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error('queues_cases.json is stale: TypeScript\'s PromptQueues now behaves differently. Run this script without --check, then cargo test -p podcode-core turns.');
    process.exit(1);
  }
  console.log(`${summary} match queues_cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`${summary} -> queues_cases.json`);
}

#!/usr/bin/env node
// The TypeScript oracle for the Rust transcript reads (ACH-263). It runs server/store.ts's own
// Store through scripted scenarios and records, after each step, the exact bytes the entries route
// sends (`res.json(entries)`, and manager.entriesFrom with ?from=). The Rust tests replay the same
// file operations and must produce the same bytes (src/transcripts_tests.rs).
//
//   node rust/podcode-core/testdata/transcripts/oracle.mjs     rewrites cases.json beside this file
//
// Lines spanning reads are covered on the Rust side by replaying every case with tiny read chunks.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../../../server/store.ts';

const here = path.dirname(new URL(import.meta.url).pathname);
const line = entry => `${JSON.stringify(entry)}\n`;

/** FNV-1a, 64 bits, over the UTF-8 bytes: long answers are recorded by length and hash (the Rust test hashes the same way). */
function fnv(text) {
  let h = 0xcbf29ce484222325n;
  for (const b of Buffer.from(text, 'utf8')) h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  return h.toString(16).padStart(16, '0');
}
/** A read's answer: whole when short, else its length, hash and first 300 characters. */
const answer = text => (text.length <= 4000 ? { out: text } : { len: Buffer.byteLength(text, 'utf8'), fnv: fnv(text), head: text.slice(0, 300) });
const agent = 'agent-1';

/** manager.entriesFrom (manager.ts:1609-1613), on Store.readEntries. */
function entriesFrom(entries, from) {
  const at = entries.findIndex(e => e.id === from);
  return at === -1 ? { entries, complete: false } : { entries: entries.slice(at), complete: true };
}

/** Deterministic filler, so the file is the same on every run. */
let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const text = n => Array.from({ length: n }, () => 'abcdefghij klmnop'[Math.floor(rand() * 17)]).join('');

const cases = [];

function scenario(name, build) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-oracle-'));
  try {
    const store = new Store(dir);
    store.load();
    const file = path.join(dir, 'transcripts', `${agent}.jsonl`);
    const steps = [];
    const op = (kind, data) => {
      if (kind === 'append') fs.appendFileSync(file, data);
      else if (kind === 'replace') { fs.writeFileSync(`${file}.new`, data); fs.renameSync(`${file}.new`, file); }
      else if (kind === 'rewrite') fs.writeFileSync(file, data);
      else if (kind === 'truncate') fs.truncateSync(file, data);
      else if (kind === 'delete') fs.rmSync(file, { force: true });
      steps.push({ op: kind, data, reads: [] });
    };
    const read = (...froms) => {
      const entries = store.readEntries(agent);
      const step = steps[steps.length - 1];
      step.reads.push({ from: null, ...answer(JSON.stringify(entries)) });
      for (const from of froms) step.reads.push({ from, ...answer(JSON.stringify(entriesFrom(entries, from))) });
    };
    build(op, read);
    cases.push({ name, steps });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

scenario('upserts and values passed through as written', (op, read) => {
  op('append', [
    line({ id: 'e1', agentId: agent, kind: 'user', ts: 1796400000000, text: 'Fix the flaky test' }),
    line({ id: 'e2', agentId: agent, kind: 'tool', ts: 1796400000001, text: '', tool: { name: 'Bash', summary: 'ls', status: 'running' } }),
    line({ id: 'e3', agentId: agent, kind: 'agent', ts: 1796400000002, text: 'Unicode: é, 日本, emoji 😀, quote " and backslash \\ and newline \n tab \t, control \u0001' }),
    line({ id: 'e2', tool: { name: 'Bash', summary: 'ls', status: 'ok', output: 'a\nb' }, ts: 1796400000003 }),
    line({ id: 'e4', kind: 'system', text: 'numbers', n: [0, -0, 1, 1.5, 0.1, 1e21, 1e-7, 123456789012345680000, -2.5e-8], cost: 0.00227 }),
    line({ id: 'e5', kind: 'agent', text: `lone surrogate ${'\ud800'} and ${'\udfff'} kept` }),
    line({ id: 'e1', extra: { nested: { deep: [1, { a: null }] } }, text: 'Fix the flaky test (edited)' }),
  ].join(''));
  read('e1', 'e3', 'e5', 'missing');
});

scenario('lines that do not parse, and odd ids', (op, read) => {
  op('append', [
    line({ id: 'a', text: 'one' }),
    '{"id":"torn", "text": "cut off\n',
    'not json at all\n',
    '\n',
    line({ text: 'no id 1' }),
    line({ id: null, text: 'null id' }),
    line({ id: 5, text: 'number id' }),
    line({ id: '5', text: 'string id five' }),
    line({ text: 'no id 2', more: true }),
    line({ id: 'a', text: 'one, updated' }),
  ].join(''));
  read('a', '5', 'torn');
});

scenario('more than 500 ids: evicted ids ignore later lines, kept ids merge, warm appends', (op, read) => {
  const batch = (from, to) => Array.from({ length: to - from }, (_, i) => line({ id: `m${from + i}`, kind: 'agent', ts: from + i, text: text(20) })).join('');
  op('append', batch(0, 520));
  read('m0', 'm20', 'm25', 'm519');
  op('append', [line({ id: 'm3', text: 'evicted: ignored' }), line({ id: 'm30', text: 'kept: merged' }), batch(520, 530)].join(''));
  read('m25', 'm30', 'm529');
  op('append', [line({ id: 'm31', status: 'done' }), line({ id: 'm1', text: 'evicted: ignored' })].join(''));
  read('m31');
});

scenario('an unterminated last line counts while it parses, then completes', (op, read) => {
  op('append', [line({ id: 'p1', text: 'first' }), line({ id: 'p2', text: 'second' })].join(''));
  read();
  op('append', '{"id":"p3","text":"half');
  read('p3');
  op('append', ' done"}');
  read('p3');
  op('append', '\n');
  read('p3');
  op('append', '{"id":"p1","text":"pending update to a kept entry"}');
  read('p1');
  op('append', '\n{"id":"p4","text":"x"}\n');
  read('p4');
});

scenario('a full cache: a pending new id pushes the oldest out of that read only', (op, read) => {
  op('append', Array.from({ length: 500 }, (_, i) => line({ id: `f${i}`, text: `f${i}` })).join(''));
  read('f0', 'f1');
  op('append', '{"id":"f500","text":"pending"}');
  read('f0', 'f1', 'f500');
  op('append', '\n');
  read('f0', 'f1', 'f500');
});

scenario('the file replaced, cut, rewritten in place, removed', (op, read) => {
  op('append', [line({ id: 'r1', text: 'one' }), line({ id: 'r2', text: 'two' })].join(''));
  read();
  op('replace', [line({ id: 's1', text: 'a new file' })].join(''));
  read();
  op('append', line({ id: 's2', text: 'appended to the new file' }));
  read();
  op('truncate', Buffer.byteLength(line({ id: 's1', text: 'a new file' })));
  read();
  op('rewrite', [line({ id: 't1', text: 'rewritten, same inode, longer than before so it reads on' }), line({ id: 't2', text: 'x' })].join(''));
  read();
  op('delete', '');
  read();
  op('append', line({ id: 'u1', text: 'after a delete' }));
  read();
});

fs.writeFileSync(path.join(here, 'cases.json'), `${JSON.stringify(cases, null, 1)}\n`);
console.log(`${cases.length} scenarios, ${cases.reduce((n, c) => n + c.steps.reduce((m, s) => m + s.reads.length, 0), 0)} reads -> cases.json`);

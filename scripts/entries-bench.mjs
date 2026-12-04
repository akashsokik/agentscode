#!/usr/bin/env node
// Transcript read timings (ACH-231): the old full parse against the incremental cache, on synthetic
// transcripts sized like a busy day's (a 60 MB SuperAgent and eleven more), and a window reconnecting
// (every open transcript read at once). Writes only under a temp folder it removes.
// --live <dataDir> times the real transcripts there instead, read only (nothing is written to it).
// Usage: node --expose-gc scripts/entries-bench.mjs [--mb 60] [--live ~/.podcode]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Store } from '../server/store.ts';

const arg = name => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const mb = Number(arg('--mb')) || 60;
const live = arg('--live');
const dir = live ?? fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-entries-bench-'));
const store = new Store(dir);
if (!live) store.load(); // a live data dir is only read: no load, which could write
const file = id => path.join(dir, 'transcripts', `${id}.jsonl`);

/** Entries like a live session's: text, tool calls with results, later lines updating recent ones. */
function write(id, bytes) {
  const out = fs.openSync(file(id), 'w');
  let size = 0, n = 0;
  while (size < bytes) {
    let chunk = '';
    for (let i = 0; i < 200; i++, n++) {
      const kind = n % 3 === 0 ? 'agent' : 'tool';
      chunk += `${JSON.stringify({ id: `${id}-${n}`, agentId: id, kind, ts: 1796400000000 + n, text: 'x'.repeat(200 + (n % 7) * 300), ...(kind === 'tool' ? { tool: { name: 'Bash', input: { command: 'ls -la' }, result: 'y'.repeat(1500 + (n % 5) * 800) } } : {}) })}\n`;
      if (n % 4 === 0) chunk += `${JSON.stringify({ id: `${id}-${n}`, agentId: id, done: true })}\n`;
    }
    fs.writeSync(out, chunk);
    size += Buffer.byteLength(chunk);
  }
  fs.closeSync(out);
  return n;
}

/** The old readEntries: the whole file parsed on every read. */
function fullRead(id, limit = 500) {
  const byId = new Map();
  for (const line of fs.readFileSync(file(id), 'utf8').split('\n')) {
    if (!line) continue;
    try { const e = JSON.parse(line); byId.set(e.id, { ...byId.get(e.id), ...e }); } catch {}
  }
  return [...byId.values()].slice(-limit);
}

const time = fn => { const t = performance.now(); const r = fn(); return [performance.now() - t, r]; };
const heap = () => { globalThis.gc?.(); return Math.round(process.memoryUsage().heapUsed / 1e6); };

const sizes = live
  ? fs.readdirSync(path.join(dir, 'transcripts')).filter(n => n.endsWith('.jsonl')).map(n => [n.slice(0, -6), fs.statSync(path.join(dir, 'transcripts', n)).size]).sort((a, b) => b[1] - a[1]).slice(0, 12)
  : [mb, 24, 18, 17, 16, 5, 4, 4, 3, 2, 1, 1].map((m, i) => [`agent${i}`, m * 1e6]);
if (!live) for (const [id, bytes] of sizes) write(id, bytes);
const big = sizes[0][0];
console.log(`${live ? 'live (read only)' : 'synthetic'} transcripts: ${sizes.map(([, b]) => `${Math.round(b / 1e6)} MB`).join(', ')} (${Math.round(sizes.reduce((s, [, b]) => s + b, 0) / 1e6)} MB in all)`);

const bigMb = Math.round(sizes[0][1] / 1e6);
const [oldOne] = time(() => fullRead(big));
const [coldOne] = time(() => store.readEntries(big));
if (!live) fs.appendFileSync(file(big), `${JSON.stringify({ id: `${big}-new`, agentId: big, kind: 'agent', ts: 1, text: 'one more' })}\n`);
const [warmOne, warmResult] = time(() => store.readEntries(big));
const [oldAfter, oldResult] = time(() => fullRead(big));
// Live transcripts may grow between the two reads; then only their newest entries differ.
console.log(`one ${bigMb} MB transcript, last 500 entries: old full parse ${oldOne.toFixed(0)} ms; new first read ${coldOne.toFixed(0)} ms; new read ${live ? 'again' : 'after an append'} ${warmOne.toFixed(2)} ms (old: ${oldAfter.toFixed(0)} ms); same result: ${JSON.stringify(warmResult) === JSON.stringify(oldResult)}`);

// A window reconnecting: every open transcript read at once (web/store.ts reloads them all on 'snapshot').
const [oldFan] = time(() => { for (const [id] of sizes) fullRead(id); });
const h0 = heap();
for (const [id] of sizes) store.readEntries(id); // warm, as after the first load
const h1 = heap();
const [newFan] = time(() => { for (const [id] of sizes) store.readEntries(id); });
console.log(`reconnect fan-out over ${sizes.length} transcripts: old ${oldFan.toFixed(0)} ms; new ${newFan.toFixed(2)} ms${globalThis.gc ? `; the cache holds about ${h1 - h0} MB for them` : ''}`);
if (!live) fs.rmSync(dir, { recursive: true, force: true });

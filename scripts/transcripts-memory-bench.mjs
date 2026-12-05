#!/usr/bin/env node
// The memory bench for R4 (ACH-263; docs/rust-migration/PLAN.md section 3.1, #1): the peak RSS of one
// cold read of a synthetic 65 MB transcript, TypeScript's Store.readEntries against Rust's, each in a
// fresh process measured from outside by /usr/bin/time (macOS -l, Linux -v). The transient is the
// peak less the same process doing everything but the read. Writes only under a folder it makes in
// the temp folder and removes (it never lists the temp folder, ALL-N39).
//
//   cargo build --release -p podcode-core --example transcript_read   (in rust/)
//   node scripts/transcripts-memory-bench.mjs [--mb 65] [--runs 3]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const arg = (name, fallback) => (process.argv.includes(name) ? Number(process.argv[process.argv.indexOf(name) + 1]) : fallback);
const mb = arg('--mb', 65);
const runs = arg('--runs', 3);
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const rust = path.join(repo, 'rust', 'target', 'release', 'examples', 'transcript_read');
if (!fs.existsSync(rust)) throw new Error(`Build the Rust reader first: (cd rust && cargo build --release -p podcode-core --example transcript_read)`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-transcripts-bench-'));
const id = 'agent0';
fs.mkdirSync(path.join(dir, 'transcripts'));
const file = path.join(dir, 'transcripts', `${id}.jsonl`);

// The generator of scripts/entries-bench.mjs: text, tool calls with results, later lines updating
// earlier ones, so the bench reads what Lux measured the 188 MB against.
function write(bytes) {
  const out = fs.openSync(file, 'w');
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
  return { size, n };
}

/** Runs a command under /usr/bin/time: what it printed, and its peak RSS in MB. */
function run(cmd, args) {
  const r = spawnSync('/usr/bin/time', [process.platform === 'darwin' ? '-l' : '-v', cmd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr.slice(-1000)}`);
  return { out: r.stdout.trim(), peak: peakOf(r.stderr) };
}

function peakOf(stderr) {
  const mac = stderr.match(/(\d+)\s+maximum resident set size/);
  if (mac) return Number(mac[1]) / 1e6;
  const linux = stderr.match(/Maximum resident set size \(kbytes\):\s*(\d+)/);
  if (linux) return Number(linux[1]) / 1e3;
  throw new Error(`no peak RSS in: ${stderr.slice(-500)}`);
}

// TypeScript: the server's own Store, cold. The idle run imports and builds it, but reads nothing.
const tsRead = (read) => [
  '--input-type=module', '-e',
  [
    `import { Store } from ${JSON.stringify(path.join(repo, 'server', 'store.ts'))};`,
    `const store = new Store(${JSON.stringify(dir)});`,
    read
      ? `const t = performance.now(); const e = store.readEntries(${JSON.stringify(id)}); const ms = (performance.now() - t).toFixed(1); const body = Buffer.from(JSON.stringify(e)); let h = 0xcbf29ce484222325n; for (const b of body) h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n); console.log('cold', ms, 'ms,', body.length, 'bytes answered, fnv', h.toString(16).padStart(16, '0'));`
      : `console.log('idle');`,
  ].join('\n'),
];

try {
  const { size, n } = write(mb * 1e6);
  console.log(`synthetic transcript: ${(size / 1e6).toFixed(1)} MB, ${n} entries (${process.platform}, node ${process.version})`);
  const rows = [];
  for (let i = 0; i < runs; i++) {
    const tsIdle = run(process.execPath, tsRead(false));
    const tsCold = run(process.execPath, tsRead(true));
    const rsIdle = run(rust, ['--idle']);
    const rsCold = run(rust, [file]);
    rows.push({ tsIdle: tsIdle.peak, tsCold: tsCold.peak, tsOut: tsCold.out, rsIdle: rsIdle.peak, rsCold: rsCold.peak, rsOut: rsCold.out });
  }
  const median = key => rows.map(r => r[key]).sort((a, b) => a - b)[Math.floor(rows.length / 2)];
  const f = v => v.toFixed(1);
  console.log(`TypeScript Store.readEntries, cold: peak RSS ${f(median('tsCold'))} MB against ${f(median('tsIdle'))} MB idle: +${f(median('tsCold') - median('tsIdle'))} MB transient (${rows[0].tsOut})`);
  console.log(`Rust transcripts.rs, cold:          peak RSS ${f(median('rsCold'))} MB against ${f(median('rsIdle'))} MB idle: +${f(median('rsCold') - median('rsIdle'))} MB transient (${rows[0].rsOut})`);
  console.log(`(median of ${runs} runs each; every run a fresh process)`);
  const same = rows[0].tsOut.split('fnv ')[1] === rows[0].rsOut.split('fnv ')[1];
  console.log(`the same answer from both: ${same}`);
  if (!same) process.exitCode = 1;
  const warm = run(rust, [file, '--append', JSON.stringify({ id: `${id}-new`, agentId: id, kind: 'agent', ts: 1, text: 'one more' })]);
  console.log(`Rust, then a warm read after one append: ${warm.out}`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

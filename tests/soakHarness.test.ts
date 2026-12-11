import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { drive, pick, type OpRecord } from '../scripts/rust-soak/driver.ts';
import { assertScratch, buildTemplate, hashDir, prose, rng, seedSoakHome } from '../scripts/rust-soak/home.ts';
import { hourly, ownStalls, renderComparison, stalls, steadyByName, type Loaded } from '../scripts/rust-soak/compare.ts';
import { parseArgs, provenance } from '../scripts/rust-soak/run.ts';
import { cpuSeconds, quantile, renderSummary, sample, summarise, tree, type Sample } from '../scripts/rust-soak/sampler.ts';
import { tempDir } from './helpers.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-367 (R11-10a): the soak harness's own pieces. The soak itself (minutes to hours) never runs in
// npm test; scripts/rust-soak/run.ts does, and docs/rust-migration/R11-soak.md has its numbers.

test('soak home: seeded text is the same every time and varies inside', () => {
  assert.equal(prose(rng(7), 500), prose(rng(7), 500));
  assert.notEqual(prose(rng(7), 500), prose(rng(8), 500));
  const text = prose(rng(1), 20_000);
  assert.equal(text.length, 20_000);
  const words = new Set(text.split(/\s+/));
  assert.ok(words.size > 500, `varied words, not one repeated string (${words.size})`);
});

test('soak home: never the live data folder', () => {
  assert.throws(() => assertScratch(path.join(os.homedir(), '.podcode')), /never writes the live data folder/);
  assert.throws(() => assertScratch(path.join(os.homedir(), '.podcode', 'x')), /never writes the live data folder/);
  assert.doesNotThrow(() => assertScratch(os.tmpdir()));
  assert.throws(() => parseArgs(['--core', 'rust', '--target', 'ts']), /--core rust needs --target rust/);
  assert.equal(parseArgs(['--minutes', '10']).target, 'rust', 'core=ts behind podcode-core by default, as a build ships');
});

test('soak home: a tiny template loads through Rust HTTP and seeds a run with its own paths', { timeout: 120_000 }, async () => {
  const dir = path.join(tempDir('soak-template'), 'tpl');
  const { manifest } = await buildTemplate({ scale: 0.01, seed: 3 }, dir);
  assert.ok(manifest.agents >= 4 && manifest.messages >= 20 && manifest.conversations >= 3, JSON.stringify(manifest));
  assert.equal(hashDir(path.join(dir, 'data')).sha256, manifest.sha256, 'the manifest hashes the template as written');
  // Built once: a second call reuses it.
  assert.equal((await buildTemplate({ scale: 0.01, seed: 3 }, dir)).manifest.sha256, manifest.sha256);

  const target = await startRust({ seed: seedSoakHome(dir) });
  try {
    const state = fs.readFileSync(path.join(target.home, 'state.json'), 'utf8');
    assert.ok(!state.includes('$DATA') && !state.includes('$FILES'), 'this run\'s paths in place');
    const snapshot = await target.api.state();
    const mail = await target.api.call('GET', '/api/core/messages');
    assert.equal(snapshot.agents.length, manifest.agents);
    assert.equal(mail.length, manifest.messages);
    for (const project of snapshot.projects) assert.ok(fs.existsSync(project.path), project.path);
    assert.ok((await target.api.entries(snapshot.agents[0].id)).length > 0, 'its transcript reads');
  } finally { await target.stop(); }
});

test('soak sampler: ps times, the process tree, quantiles', () => {
  assert.equal(cpuSeconds('0:01.50'), 1.5);
  assert.equal(cpuSeconds('1:02:03'), 3723);
  assert.equal(cpuSeconds('2-00:00:01'), 172_801);
  const rows = [
    { pid: 10, ppid: 1, rssKb: 100, cpuSec: 1, command: 'podcode-core' },
    { pid: 11, ppid: 10, rssKb: 200, cpuSec: 2, command: 'node server/index.ts' },
    { pid: 12, ppid: 11, rssKb: 50, cpuSec: 0, command: 'node tests/contract/engine/stub.mjs' },
    { pid: 99, ppid: 1, rssKb: 999, cpuSec: 9, command: 'other' },
  ];
  assert.deepEqual(tree(rows, 10).map(r => r.pid), [10, 11, 12]);
  // A ps the server runs is a helper, never the server's memory; a stand-in engine is counted apart.
  const s = sample(10, [...rows, { pid: 13, ppid: 11, rssKb: 70, cpuSec: 0, command: '(ps)' }]);
  assert.deepEqual([s.server.pids, s.server.byName, s.engines.count, s.helpers], [[10, 11], { 'podcode-core': 100, 'ts-server': 200 }, 1, { count: 1, rssKb: 70 }]);
  // Under core=rust the engine host is the server's, and the stand-ins it starts are still engines (ACH-349).
  const host = sample(10, [...rows, { pid: 14, ppid: 10, rssKb: 30, cpuSec: 1, command: '/x/rust/target/release/podcode-engines' }, { pid: 15, ppid: 14, rssKb: 40, cpuSec: 0, command: '/run/bin/agy acp' }]);
  assert.deepEqual([host.server.pids, host.server.byName, host.engines.count], [[10, 11, 14], { 'podcode-core': 100, 'ts-server': 200, 'podcode-engines': 30 }, 2]);
  assert.equal(quantile([5, 1, 3, 2, 4], 0.5), 3);
  assert.equal(quantile([], 0.5), 0);
});

test('soak summary: RSS peak and steady, CPU from time deltas, stalls, events and operations', () => {
  const t0 = 1_000_000;
  const samples: Sample[] = [0, 1, 2, 3].map(i => ({
    at: t0 + i * 10_000, load1: 2 + i,
    server: { pids: [1], rssKb: [100, 300, 200, 200][i] * 1024, cpuSec: i * 2, byName: { 'ts-server': [100, 300, 200, 200][i] * 1024 } },
    engines: { count: 1, rssKb: 10 * 1024, cpuSec: 0 },
  }));
  const s = summarise(samples, [{ at: 0, ms: 5, status: 200 }, { at: 0, ms: 250, status: 200 }, { at: 0, ms: 0, status: -1 }],
    [{ at: 0, type: 'entry', bytes: 1000 }, { at: 0, type: 'entry', bytes: 3000 }, { at: 0, type: 'super', bytes: 600_000 }],
    [{ op: 'turn', status: 202, ms: 10 }, { op: 'claim', status: 503, ms: 1, error: '{"error":"core route not ported"}' }], 3);
  assert.deepEqual(s.server.rssMb, { peak: 300, steady: 200, start: 100, end: 200 });
  assert.equal(s.server.cpuPercent.mean, 20, '6 s of CPU over 30 s');
  assert.equal(s.probes.over200ms, 1);
  assert.equal(s.probes.failed, 1);
  assert.equal(s.events.byType.entry.count, 2);
  assert.equal(s.ops.claim.errors['503'], '{"error":"core route not ported"}');
  assert.equal(s.tsStallLines, 3);
  assert.match(renderSummary(s, 'x'), /\| claim \| 1 \| 503: 1 \|/);
});

test('soak driver: against a server that ports nothing (every answer 503), it counts and carries on', async () => {
  const records: OpRecord[] = [];
  const no = { status: 503, headers: new Headers(), text: '{"error":"core route not ported"}', json: { error: 'core route not ported' } };
  const fake = {
    http: async () => no,
    ws: async () => ({ socket: { close() {} } }),
    api: { comms: async () => no },
    engines: { nextTurn: async () => { await new Promise(resolve => setTimeout(resolve, 20)); throw new Error('no turn'); }, turns: [] },
  } as never;
  const roster = { agents: [{ id: 'a1', name: 'A', role: 'dev', projectIds: ['p1'] }, { id: 'a2', name: 'B', role: 'dev', projectIds: ['p1'] }], projects: [{ id: 'p1' }], channels: [{ id: 'c1' }] };
  await drive(fake, { durationMs: 600, paceMs: 10, record: r => records.push(r), roster });
  assert.ok(records.length > 5, `ops recorded (${records.length})`);
  assert.ok(records.every(r => r.status === 503 || r.status === 0 || r.status === -2), JSON.stringify(records.slice(0, 5)));
  assert.ok(records.some(r => r.error?.includes('core route not ported')));
  const mix = new Set(Array.from({ length: 400 }, (_, i) => pick(rng(i))));
  assert.ok(mix.size >= 6, 'every kind of traffic comes up');
});

test('soak comparison: steady by process, hours, stalls with their load, both runs side by side (ACH-349)', () => {
  const t0 = 1_000_000;
  const run = (core: string, rss: number[], cpu: number[], probeMs: number[]): Loaded => {
    const samples: Sample[] = rss.map((mbs, i) => {
      const byName: Record<string, number> = core === 'rust' ? { 'podcode-core': (mbs - 100) * 1024, 'ts-server': 100 * 1024 } : { 'ts-server': mbs * 1024 };
      return { at: t0 + i * 1_800_000, load1: 10 + i, server: { pids: [1], rssKb: mbs * 1024, cpuSec: cpu[i], byName }, engines: { count: 1, rssKb: 0, cpuSec: 0 } };
    });
    const probes = probeMs.map((ms, i) => ({ at: t0 + i * 1_200_000, ms, status: 200 }));
    return { label: `core=${core}`, run: {}, samples, probes, summary: summarise(samples, probes, [], [{ op: 'turn', status: 202, ms: 5 }], null) };
  };
  // Five samples half an hour apart: two hours. core=rust has one stall in its first minute, one later.
  const rust = run('rust', [200, 300, 250, 250, 250], [0, 36, 72, 108, 144], [300, 5, 5, 250, 5, 5, 5]);
  const ts = run('ts', [300, 400, 350, 350, 350], [0, 72, 144, 216, 288], [5, 5, 5, 5, 5, 5, 5]);
  assert.deepEqual(steadyByName(rust.samples), { 'podcode-core': 150, 'ts-server': 100 });
  const hours = hourly(rust.samples);
  assert.deepEqual(hours.map(h => [h.hour, h.rssMax, h.cpuPercent]), [[1, 300, 2], [2, 250, 2]]);
  assert.deepEqual(stalls(rust.probes, rust.samples).map(s => [s.minute, s.ms, s.load]), [[0, 300, 10], [60, 250, 12]]);
  const md = renderComparison(rust, ts, { warmupMinutes: 10 });
  assert.match(md, /\| Server RSS steady \| 250 MB \| 350 MB \| 71% \|/);
  assert.match(md, /\| Server CPU, mean \(one core = 100%\) \| 2% \| 4% \| 50% \|/);
  assert.match(md, /\| Stalls over 200 ms: all \/ after the first 10 min \| 2 \/ 1 \| 0 \/ 0 \|/);
  assert.match(md, /\| podcode-core: steady \/ peak \| 150 \/ 200 MB \| - \|/);
  assert.match(md, /core=ts: probes over 200 ms\*\* \(0\): none\./);
  assert.match(md, /the other run did not have \(within 5 s\): all \/ after the first 10 min \| 2 \/ 1 \| 0 \/ 0 \|/);
  // A pause both runs saw within 5 s is the machine's: it is marked shared, and not counted as the run's own.
  const mine = [{ at: 10_000, ms: 300, load: 1, minute: 0 }, { at: 100_000, ms: 300, load: 1, minute: 1 }];
  assert.deepEqual(ownStalls(mine, [{ at: 14_000, ms: 250, load: 1, minute: 0 }]).map(s => s.at), [100_000]);
});

test('run.json says what was measured: the source HEAD and the podcode-core binary\'s sha256 (ACH-499)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soak-provenance-'));
  try {
    const binary = path.join(dir, 'podcode-core');
    fs.writeFileSync(binary, 'not really a binary');
    const root = path.join(dir, 'repo');
    fs.mkdirSync(root);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'fixture');
    const source = provenance(root, binary);
    assert.equal(source.head, git('rev-parse', 'HEAD'));
    assert.match(source.head ?? '', /^[0-9a-f]{40}$/);
    assert.deepEqual(source.coreBinary, { path: binary, sha256: createHash('sha256').update('not really a binary').digest('hex') });
    assert.deepEqual(provenance(dir, path.join(dir, 'missing')), { head: null, coreBinary: null }, 'no checkout, no binary: it says so');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

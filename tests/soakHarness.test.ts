import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { drive, pick, type OpRecord } from '../scripts/rust-soak/driver.ts';
import { assertScratch, buildTemplate, hashDir, prose, rng, seedSoakHome } from '../scripts/rust-soak/home.ts';
import { parseArgs } from '../scripts/rust-soak/run.ts';
import { cpuSeconds, quantile, renderSummary, sample, summarise, tree, type Sample } from '../scripts/rust-soak/sampler.ts';
import { tempDir } from './helpers.ts';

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

test('soak home: a tiny template loads through the server\'s Store and seeds a run with its own paths', { timeout: 120_000 }, async () => {
  const dir = path.join(tempDir('soak-template'), 'tpl');
  const { manifest } = await buildTemplate({ scale: 0.01, seed: 3 }, dir);
  assert.ok(manifest.agents >= 4 && manifest.messages >= 20 && manifest.conversations >= 3, JSON.stringify(manifest));
  assert.equal(hashDir(path.join(dir, 'data')).sha256, manifest.sha256, 'the manifest hashes the template as written');
  // Built once: a second call reuses it.
  assert.equal((await buildTemplate({ scale: 0.01, seed: 3 }, dir)).manifest.sha256, manifest.sha256);

  const run = tempDir('soak-run');
  const data = path.join(run, 'data');
  seedSoakHome(dir)(data, run);
  const state = fs.readFileSync(path.join(data, 'state.json'), 'utf8');
  assert.ok(!state.includes('$DATA') && !state.includes('$FILES'), 'this run\'s paths in place');
  const { Store } = await import('../server/store.ts');
  const store = new Store(data);
  store.load();
  assert.equal(store.agents.size, manifest.agents);
  assert.equal(store.messages.length, manifest.messages);
  for (const project of store.projects.values()) assert.ok(fs.existsSync(project.path), project.path);
  const agent = [...store.agents.values()][0];
  assert.ok(store.readEntries(agent.id, 50).length > 0, 'its transcript reads');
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

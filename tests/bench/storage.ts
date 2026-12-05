/** ACH-305: compare the native and TS scans of the same disposable home.
 * Build only the benchmark: cargo build --manifest-path rust/Cargo.toml -p podcode-core --example storage_scan
 * Run: node tests/bench/storage.ts [file-count=100000] [samples=5]
 * No installed app, live data folder, engine or GitHub is used. The fixtures are retained for inspection.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv[2] === '--child') {
  const { scanStorage } = await import('../../server/storage.ts');
  const source = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  const start = performance.now();
  const snapshot = await scanStorage(source);
  console.log(JSON.stringify({ elapsedMs: performance.now() - start, snapshot }));
} else {
  assert.equal(process.platform, 'darwin', 'this benchmark uses macOS time -l and reports RSS in bytes');
  const count = Number(process.argv[2] ?? 100_000), samples = Number(process.argv[3] ?? 5);
  assert.ok(Number.isSafeInteger(count) && count >= 1000 && count <= 1_000_000);
  assert.ok(Number.isSafeInteger(samples) && samples >= 1 && samples <= 20);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-storage-benchmark-'));
  const data = path.join(root, 'data');
  const source = { dataDir: data, worktreesRoot: path.join(data, 'worktrees'), agents: [
    { id: 'a', name: 'A', color: '#02b5a2', nameOrder: 0, role: 'dev', avatar: { shape: 'disc', color: 'teal', eyes: 'round' }, worktree: { path: path.join(data, 'agents/a/workspace/tree') } },
  ] };
  for (let i = 0; i < count; i++) {
    const category = ['agents/a/workspace/tree', 'agents/a/workspace', 'agents/a/home', 'transcripts', 'channels', 'backups', 'agents/unknown', 'worktrees/unknown'][i % 8];
    const folder = path.join(data, category, String(Math.floor(i / 1000)));
    fs.mkdirSync(folder, { recursive: true });
    // Lots of entries with a mixture of empty and allocated files: both metadata and blocks matter.
    fs.writeFileSync(path.join(folder, String(i)), i % 100 === 0 ? Buffer.alloc(65_536, 1) : '');
  }
  fs.symlinkSync(data, path.join(data, 'ignored-cycle'));
  const sourcePath = path.join(root, 'source.json');
  fs.writeFileSync(sourcePath, JSON.stringify(source));
  const binary = path.resolve('rust/target/debug/examples/storage_scan');
  const measured: { target: string; elapsedMs: number; maxRssBytes: number }[] = [];
  let baseline: unknown;
  for (let round = 0; round < samples; round++) for (const target of round % 2 ? ['rust', 'ts'] : ['ts', 'rust']) {
    const executable = target === 'ts' ? process.execPath : binary;
    const args = target === 'ts' ? [fileURLToPath(import.meta.url), '--child', sourcePath] : [sourcePath];
    const resourceFile = path.join(root, `${round}-${target}.resources`);
    const stdout = execFileSync('/usr/bin/time', ['-l', '-o', resourceFile, executable, ...args], { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
    const { elapsedMs, snapshot } = JSON.parse(stdout);
    delete snapshot.startedAt; delete snapshot.measuredAt;
    if (baseline) assert.deepEqual(snapshot, baseline, 'the native scan must account for exactly the same bytes');
    else baseline = snapshot;
    const resources = fs.readFileSync(resourceFile, 'utf8');
    const maxRssBytes = Number(resources.match(/(\d+)\s+maximum resident set size/)?.[1]);
    assert.ok(Number.isFinite(maxRssBytes));
    measured.push({ target, elapsedMs, maxRssBytes });
  }
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const summary = Object.fromEntries(['ts', 'rust'].map(target => {
    const rows = measured.filter(r => r.target === target);
    return [target, { medianMs: median(rows.map(r => r.elapsedMs)), medianMaxRssBytes: median(rows.map(r => r.maxRssBytes)) }];
  }));
  const result = { count, samples, root, platform: process.platform, node: process.version, compilerProfile: 'debug', note: 'Fresh process per sample, alternating order; shared filesystem cache is warm after fixture creation. RSS includes each runtime. No HTTP or server work.', summary, measured, snapshot: baseline };
  fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}

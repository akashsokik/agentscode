import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
// @ts-expect-error: a plain .mjs script with no type declarations
import { buildReport, fileStatus, parseTap, renderMarkdown, unportedRoutes, loadTemplates, loadOwners, CORE_NOT_ACTIVE } from '../scripts/contract-core-report.mjs';
import { CORE_MARKER, UNPORTED_ERROR, coreKind, noteUnported, seedRustCore, start } from './contract/target.ts';
import { tempDir } from './helpers.ts';

// ACH-340 (R11-2): the contract harness's core=rust mode and its coverage report, the progress view for
// the switch-over (ACH-276). merge_issue runs only tests/*.test.ts (ALL-N45), so the harness's own
// pieces are pinned here; the contract files themselves run in CI's contract job.

test('core kind: ts by default; rust only with the rust target; anything else refused', () => {
  assert.equal(coreKind({}), 'ts');
  assert.equal(coreKind({ PODCODE_CONTRACT_TARGET: 'rust' }), 'ts');
  assert.equal(coreKind({ PODCODE_CONTRACT_TARGET: 'rust', PODCODE_CONTRACT_CORE: 'rust' }), 'rust');
  assert.throws(() => coreKind({ PODCODE_CONTRACT_CORE: 'rust' }), /needs PODCODE_CONTRACT_TARGET=rust; got inproc/);
  assert.throws(() => coreKind({ PODCODE_CONTRACT_TARGET: 'ts', PODCODE_CONTRACT_CORE: 'rust' }), /got ts/);
  assert.throws(() => coreKind({ PODCODE_CONTRACT_TARGET: 'rust', PODCODE_CONTRACT_CORE: 'go' }), /ts or rust; got go/);
});

test('core=rust seeding: front and core on Rust, merged into what a test seeded, its families kept', () => {
  const fresh = tempDir('core-seed-fresh');
  seedRustCore(fresh);
  assert.equal(fs.readFileSync(path.join(fresh, 'rust.json'), 'utf8'), '{"front":"rust","core":"rust"}\n');

  const seeded = tempDir('core-seed-merge');
  fs.writeFileSync(path.join(seeded, 'rust.json'), JSON.stringify({ front: 'ts', families: { prs: 'rust' }, engines: { codex: 'rust' } }));
  seedRustCore(seeded);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(seeded, 'rust.json'), 'utf8')), { front: 'rust', families: { prs: 'rust' }, engines: { codex: 'rust' }, core: 'rust' });
});

test('an unported core route goes on the log: only the exact 503, the route without its query', () => {
  const log = path.join(tempDir('core-log'), 'unported.jsonl');
  const env = { PODCODE_CONTRACT_CORE_LOG: log };
  noteUnported('POST', '/api/super/routines?x=1', 503, { error: UNPORTED_ERROR }, env);
  noteUnported('GET', '/api/state', 503, { error: 'busy' }, env);
  noteUnported('GET', '/api/state', 500, { error: UNPORTED_ERROR }, env);
  noteUnported('GET', '/api/state', 503, undefined, env);
  noteUnported('GET', '/api/other', 503, { error: UNPORTED_ERROR }, {});
  assert.equal(fs.readFileSync(log, 'utf8'), '{"method":"POST","route":"/api/super/routines"}\n');
});

test('report pieces: tap counts, file status, routes by template, the markdown', () => {
  const tap = 'TAP version 13\nok 1 - a\n1..1\n# tests 3\n# suites 0\n# pass 1\n# fail 1\n# cancelled 0\n# skipped 1\n# todo 0\n';
  const counts = parseTap(tap);
  assert.deepEqual(counts, { tests: 3, pass: 1, fail: 1, skipped: 1, cancelled: 0 });
  assert.equal(parseTap('Error: cannot find module'), null);
  assert.equal(fileStatus(counts, tap), 'fail');
  assert.equal(fileStatus({ ...counts!, fail: 0 }, tap), 'pass');
  assert.equal(fileStatus({ tests: 1, pass: 0, fail: 0, skipped: 1, cancelled: 0 }, tap), 'skip');
  assert.equal(fileStatus(null, 'boom'), 'error');
  assert.equal(fileStatus(counts, tap, { timedOut: true }), 'timeout');
  assert.equal(fileStatus(counts, `Error: ${CORE_NOT_ACTIVE}: no marker`), CORE_NOT_ACTIVE, 'never a pass or fail when nothing was measured');

  const templates = loadTemplates();
  assert.ok(templates.length > 100, 'routes.json read');
  const log = ['{"method":"PATCH","route":"/api/super/routines/r1"}', '{"method":"PATCH","route":"/api/super/routines/r2"}', '{"method":"GET","route":"/api/nowhere"}', 'not json', ''].join('\n');
  const routes = unportedRoutes(log, templates);
  assert.deepEqual(routes, [{ route: 'GET /api/nowhere', times: 1 }, { route: 'PATCH /api/super/routines/:routineId', times: 2 }]);

  const md = renderMarkdown({ core: 'rust', at: '', files: [
    { file: 'tests/contract/a.test.ts', status: 'fail', counts, unported: routes, unportedInOutput: true },
    { file: 'tests/contract/b.test.ts', status: 'pass', counts: { ...counts!, fail: 0 }, unported: [], unportedInOutput: false },
  ] });
  assert.match(md, /^Contract suite with core=rust \(2 files\)\n\nfail: 1, pass: 1\n/);
  assert.match(md, /\| tests\/contract\/a\.test\.ts \| fail \| 1 \| 1 \| 1 \| GET \/api\/nowhere; PATCH \/api\/super\/routines\/:routineId \(2\) \|/);
  assert.match(md, /- PATCH \/api\/super\/routines\/:routineId: tests\/contract\/a\.test\.ts/);
  // A route an unfinished slice owns names its owner (ACH-345, tests/contract/core-owners.json).
  const owned = renderMarkdown({ core: 'rust', at: '', files: [{ file: 'tests/contract/b.test.ts', status: 'fail', counts: { tests: 1, pass: 0, fail: 1, skipped: 0, cancelled: 0 }, unported: [{ route: 'POST /api/comms', times: 1 }], unportedInOutput: false }] }, { 'POST /api/comms': 'ACH-342 (the agents\' tools)' });
  assert.match(owned, /- POST \/api\/comms: tests\/contract\/b\.test\.ts \(owner: ACH-342 \(the agents' tools\)\)/);
  // A family's row, which stays: a slice's row leaves the table when that slice lands (ACH-342's did).
  assert.equal(loadOwners()['GET /api/storage'], 'family storage', 'the owners table is read');
});

test('the report goes on after a failure and keeps each file apart', async () => {
  const seen: string[] = [];
  const report = await buildReport(['tests/contract/a.test.ts', 'tests/contract/b.test.ts'], {
    templates: [],
    run: async (file: string, options: { core: string }) => {
      seen.push(`${file} ${options.core}`);
      return file.endsWith('a.test.ts')
        ? { output: '# tests 1\n# pass 0\n# fail 1\n', timedOut: false, logText: '{"method":"GET","route":"/api/x"}\n' }
        : { output: '', timedOut: true, logText: '' };
    },
  });
  assert.deepEqual(seen, ['tests/contract/a.test.ts rust', 'tests/contract/b.test.ts rust']);
  assert.deepEqual(report.files.map((f: { status: string }) => f.status), ['fail', 'timeout']);
  assert.deepEqual(report.files[0].unported, [{ route: 'GET /api/x', times: 1 }]);
});

/** A stand-in podcode-core: /api/health, with or without the Rust core's marker; every other route the 503. */
function fakeCore(dir: string, marker: boolean): string {
  const file = path.join(dir, 'podcode-core');
  fs.writeFileSync(file, `#!${process.execPath}
const http = require('node:http');
const headers = ${JSON.stringify(marker ? { [CORE_MARKER]: 'rust' } : {})};
http.createServer((req, res) => {
  if (req.url === '/api/health') { res.writeHead(200, { 'content-type': 'application/json', ...headers }); res.end('{"ok":true}'); return; }
  res.writeHead(503, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify({ error: ${JSON.stringify(UNPORTED_ERROR)} }));
}).listen(Number(process.env.PORT), '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`);
  fs.chmodSync(file, 0o755);
  return file;
}

test('end to end, core=rust: a contract file against a core that ports nothing fails, and names the route', { skip: process.platform === 'win32', timeout: 120_000 }, async () => {
  const env = { ...process.env, PODCODE_RUST_BIN: fakeCore(tempDir('fake-core-on'), true) };
  const report = await buildReport(['tests/contract/routines.test.ts'], { env, timeoutMs: 90_000 });
  const [file] = report.files;
  assert.equal(file.status, 'fail', JSON.stringify(file));
  assert.ok(file.unported.some((u: { route: string }) => u.route === 'POST /api/super/routines'), JSON.stringify(file.unported));
});

test('end to end, core=rust: a binary without the marker is "core not active", never a pass', { skip: process.platform === 'win32', timeout: 120_000 }, async () => {
  const env = { ...process.env, PODCODE_RUST_BIN: fakeCore(tempDir('fake-core-off'), false) };
  const report = await buildReport(['tests/contract/routines.test.ts'], { env, timeoutMs: 90_000 });
  assert.equal(report.files[0].status, CORE_NOT_ACTIVE, JSON.stringify(report.files[0]));
});

test('ci runs the contract suite on Linux and macOS: core ts must pass, core rust reports and never fails the workflow', () => {
  const ci = fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = ci.slice(ci.indexOf('\n  contract:\n'));
  assert.ok(job.length > 1, 'a contract job');
  assert.match(job, /os: \[ubuntu-latest, macos-latest\]\n\s+core: \[ts, rust\]/);
  assert.match(job, /continue-on-error: \$\{\{ matrix\.core == 'rust' \}\}/);
  assert.match(job, /PODCODE_CONTRACT_TARGET: rust/);
  // podcode-engines beside the core: the core=rust turns start it (ACH-418).
  assert.match(job, /cargo build --locked --release -p podcode-core -p engine-host/);
  assert.match(job, /if: matrix\.core == 'ts'\n\s+run: npm run -s test:contract:now/);
  assert.match(job, /node scripts\/contract-core-report\.mjs --core rust/);
  assert.doesNotMatch(job, /--strict/, 'the rust leg is not required until the flip (ACH-350)');
});

test('start() refuses core=rust with any target but rust, before it starts anything (ACH-340 review L1)', async () => {
  const saved = { target: process.env.PODCODE_CONTRACT_TARGET, core: process.env.PODCODE_CONTRACT_CORE };
  try {
    delete process.env.PODCODE_CONTRACT_TARGET;
    process.env.PODCODE_CONTRACT_CORE = 'rust';
    await assert.rejects(start(), /PODCODE_CONTRACT_CORE=rust needs PODCODE_CONTRACT_TARGET=rust; got inproc/);
    process.env.PODCODE_CONTRACT_TARGET = 'url';
    await assert.rejects(start(), /needs PODCODE_CONTRACT_TARGET=rust; got url/);
  } finally {
    for (const [name, value] of [['PODCODE_CONTRACT_TARGET', saved.target], ['PODCODE_CONTRACT_CORE', saved.core]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

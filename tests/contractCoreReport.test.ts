import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
// @ts-expect-error: a plain .mjs script with no type declarations
import { buildReport, fileStatus, ownerOf, parseTap, renderMarkdown, tapFailures, typescriptRoutes, unportedRoutes, loadTemplates, loadOwners, CORE_NOT_ACTIVE, strictFailure } from '../scripts/contract-core-report.mjs';
import { CORE_MARKER, NO_TS_ERROR, UNPORTED_ERROR, coreKind, noteUnported, seedRustCore, start, targetKind, tsServerKind } from './contract/target.ts';
import { tempDir } from './helpers.ts';

// ACH-340 (R11-2): the contract harness's core=rust mode and its coverage report, the progress view for
// the switch-over (ACH-276). merge_issue runs only tests/*.test.ts (ALL-N45), so the harness's own
// pieces are pinned here; the contract files themselves run in CI's contract job.

test('core kind: rust by default; the retired ts rollback and anything else refused', () => {
  assert.equal(coreKind({}), 'rust');
  assert.equal(coreKind({ PODCODE_CONTRACT_TARGET: 'rust' }), 'rust');
  assert.equal(coreKind({ PODCODE_CONTRACT_TARGET: 'rust', PODCODE_CONTRACT_CORE: 'rust' }), 'rust');
  assert.throws(() => coreKind({ PODCODE_CONTRACT_TARGET: 'inproc', PODCODE_CONTRACT_CORE: 'rust' }), /needs PODCODE_CONTRACT_TARGET=rust; got inproc/);
  // ACH-579, ACH-589: the TypeScript target retired at R14, and every merge gate is rebuilt: ts is refused.
  assert.throws(() => targetKind({ PODCODE_CONTRACT_TARGET: 'ts' }), /PODCODE_CONTRACT_TARGET must be one of inproc, rust, url; got ts\./);
  assert.throws(() => coreKind({ PODCODE_CONTRACT_TARGET: 'ts', PODCODE_CONTRACT_CORE: 'rust' }), /must be one of inproc, rust, url; got ts\./);
  assert.throws(() => coreKind({ PODCODE_CONTRACT_TARGET: 'rust', PODCODE_CONTRACT_CORE: 'go' }), /must be rust; got go/);
  // ACH-590: the rollback mode has no TypeScript core behind it; asking for it fails rather than running on Rust.
  assert.throws(() => coreKind({ PODCODE_CONTRACT_TARGET: 'rust', PODCODE_CONTRACT_CORE: 'ts' }), /PODCODE_CONTRACT_CORE=ts retired at R14/);
  assert.throws(() => coreKind({ PODCODE_CONTRACT_CORE: 'ts' }), /retired at R14/);
});

test('core=rust seeding: front and core on Rust, merged into what a test seeded, its families kept', () => {
  const fresh = tempDir('core-seed-fresh');
  seedRustCore(fresh);
  assert.equal(fs.readFileSync(path.join(fresh, 'rust.json'), 'utf8'), '{"server":"none","front":"rust","core":"rust"}\n');

  const seeded = tempDir('core-seed-merge');
  fs.writeFileSync(path.join(seeded, 'rust.json'), JSON.stringify({ front: 'ts', families: { prs: 'rust' }, engines: { codex: 'rust' } }));
  seedRustCore(seeded);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(seeded, 'rust.json'), 'utf8')), { server: 'none', front: 'rust', families: { prs: 'rust' }, engines: { codex: 'rust' }, core: 'rust' });
  fs.writeFileSync(path.join(seeded, 'rust.json'), JSON.stringify({ server: 'none' }));
  seedRustCore(seeded);
  assert.equal(JSON.parse(fs.readFileSync(path.join(seeded, 'rust.json'), 'utf8')).server, 'none', 'an explicit no-TS startup case stays alone');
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
  // ACH-581: a route nobody serves is the core's own 503 now, noted as the stand-in noted it.
  noteUnported('GET', '/api/browser/tabs?x=1', 503, { error: NO_TS_ERROR, route: 'GET /api/browser/tabs' }, env);
  assert.equal(fs.readFileSync(log, 'utf8').split('\n')[1], '{"method":"GET","route":"/api/browser/tabs","needs":"typescript"}');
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

// Node's tap reporter, as a contract file prints it: an assertion's block message, a thrown error's
// quoted one, and a failing subtest under its parent.
const FAILING_TAP = [
  'TAP version 13',
  '# Subtest: passes',
  'ok 1 - passes',
  '  ---',
  '  duration_ms: 0.5',
  '  ...',
  '# Subtest: a strict equal fails',
  'not ok 2 - a strict equal fails',
  '  ---',
  '  duration_ms: 0.5',
  '  type: \'test\'',
  `  location: '${path.join(process.cwd(), 'tests', 'contract', 'dreams.test.ts')}:4:1'`,
  '  failureType: \'testCodeFailure\'',
  '  error: |-',
  '    one is not two',
  '    ',
  '    1 !== 2',
  '    ',
  '  code: \'ERR_ASSERTION\'',
  '  stack: |-',
  '    TestContext.<anonymous> (file:///x.ts:4:45)',
  '  ...',
  '# Subtest: throws',
  'not ok 3 - throws: it\'s gone',
  '  ---',
  '  failureType: \'testCodeFailure\'',
  '  error: "ENOENT: no such file or directory, open \'/x/usage/linger.json\'"',
  '  ...',
  '# Subtest: outer',
  '    # Subtest: inner',
  '    not ok 1 - inner',
  '      ---',
  "      error: 'a ''quoted'' failure'",
  '      ...',
  'not ok 4 - outer',
  '  ---',
  '  failureType: \'subtestsFailed\'',
  "  error: '1 subtest failed'",
  '  ...',
  '1..4',
  '# tests 5',
  '# pass 1',
  '# fail 4',
  '',
].join('\n');

test('a failing case keeps its message: in the report\'s JSON and its markdown (ACH-489)', async () => {
  const failures = tapFailures(FAILING_TAP);
  assert.deepEqual(failures.map((f: { name: string }) => f.name), ['a strict equal fails', 'throws: it\'s gone', 'inner', 'outer']);
  assert.equal(failures[0].message, 'one is not two\n\n1 !== 2', 'a block message whole, with no stack');
  assert.equal(failures[0].location, 'tests/contract/dreams.test.ts:4:1');
  assert.equal(failures[1].message, "ENOENT: no such file or directory, open '/x/usage/linger.json'");
  assert.equal(failures[2].message, "a 'quoted' failure");
  assert.equal(failures[3].failureType, 'subtestsFailed');
  assert.deepEqual(tapFailures('TAP version 13\nok 1 - passes\n# pass 1\n'), []);

  const report = await buildReport(['tests/contract/dreams.test.ts', 'tests/contract/b.test.ts'], {
    templates: [],
    run: async (file: string) => file.endsWith('dreams.test.ts')
      ? { output: FAILING_TAP, timedOut: false, logText: '' }
      : { output: 'Error: Cannot find module x\n    at boot (y.js:1:1)\n', timedOut: false, logText: '' },
  });
  assert.equal(report.files[0].status, 'fail');
  assert.equal(report.files[0].failures.length, 4);
  assert.match(JSON.stringify(report), /1 !== 2/, 'the JSON keeps the message');
  assert.equal(report.files[0].tail, undefined, 'a file with failing cases needs no tail');
  assert.equal(report.files[1].status, 'error');
  assert.deepEqual(report.files[1].failures, []);
  assert.equal(report.files[1].tail, 'Error: Cannot find module x\n    at boot (y.js:1:1)', 'a file that died before any test keeps its last lines');
  const markdown = renderMarkdown(report, {}, {});
  assert.match(markdown, /Failures \(5\):/);
  assert.match(markdown, /- tests\/contract\/dreams\.test\.ts: "a strict equal fails" \(tests\/contract\/dreams\.test\.ts:4:1\)\n  ```\n  one is not two\n\n  1 !== 2\n  ```/);
  assert.match(markdown, /ENOENT: no such file or directory/);
  assert.match(markdown, /- tests\/contract\/b\.test\.ts: error, its output's last lines\n  ```\n  Error: Cannot find module x/);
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
// As a real core says when it starts no TypeScript server (main.rs): the harness waits for nothing else.
console.error('podcode-core: no TypeScript server behind the front door (a stand-in)');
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

test('CI requires Rust-only contracts on Linux and macOS (ACH-279)', () => {
  const ci = fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = ci.slice(ci.indexOf('\n  contract:\n'));
  assert.match(job, /os: \[ubuntu-latest, macos-latest\]/);
  assert.doesNotMatch(job, /continue-on-error|matrix\.core/);
  assert.doesNotMatch(job, /sparse-checkout/, 'server/ is deleted (ACH-587): nothing to leave out of the checkout');
  assert.match(job, /test ! -e server/);
  assert.match(job, /cargo fetch --locked --manifest-path rust\/Cargo\.toml[\s\S]*npm run build:desktop[\s\S]*test ! -e out\/server/);
  const ledger = JSON.parse(fs.readFileSync(new URL('./fixtures/r14-reference/e4-ledger.json', import.meta.url), 'utf8'));
  assert.match(job, /run: node scripts\/test-without-server\.mjs\s*\n/);
  const runner = path.resolve(import.meta.dirname, '../scripts/test-without-server.mjs');
  const native = new Set<string>(JSON.parse(execFileSync(process.execPath, [runner, '--list'], { encoding: 'utf8' })));
  assert.match(job, /cargo test --locked --release .*issue_index_tests:: .*decision_issues_tests:: --test-threads=1/);
  assert.ok(native.size >= 262, 'the server-free job should retain the migrated suites');
  for (const name of ['coreOnly', 'packagedCoreStartup', 'websocket', 'envHygiene', 'engineUsage', 'processTracker', 'askingUser', 'autonomy', 'heldMailHealth', 'checkbackSlots', 'userWorkWakeBudget', 'lateReports', 'mailboxPendingIndex', 'runnerKeepQueue', 'transcriptCache', 'turnUsage', 'turnStartIo', 'promptQueues', 'transcriptResume', 'decisionIssuesStall', 'issueLinksStall', 'quietHoursUserWork', 'remoteArchive', 'remoteRoutes']) {
    assert.ok(native.has(`tests/${name}.test.ts`), name);
  }
  for (const [file, suite] of Object.entries(ledger.files)) {
    assert.deepEqual((suite as { serverImportsLeft: string[] }).serverImportsLeft, [], file);
    assert.ok(native.has(file), `CI should exercise ${file} without server/`);
  }
  assert.match(job, /PODCODE_CONTRACT_TARGET: rust/);
  assert.match(job, /PODCODE_CONTRACT_CORE: rust/);
  assert.match(job, /PODCODE_CONTRACT_TS_SERVER: none/);
  assert.match(job, /cargo build --locked --release --workspace --bins/);
  assert.match(job, /set -o pipefail\n\s+node scripts\/contract-core-report\.mjs --core rust --no-ts-server --strict /);
});

test('start() refuses core=rust with any target but rust, before it starts anything (ACH-340 review L1)', async () => {
  const saved = { target: process.env.PODCODE_CONTRACT_TARGET, core: process.env.PODCODE_CONTRACT_CORE };
  try {
    process.env.PODCODE_CONTRACT_TARGET = 'inproc';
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

// ACH-446, the R13 gate: a run with no TypeScript server behind podcode-core.
test('no TypeScript server: only with the rust target and core; anything else refused', () => {
  assert.equal(tsServerKind({}), 'none');
  assert.equal(tsServerKind({ PODCODE_CONTRACT_TARGET: 'rust', PODCODE_CONTRACT_CORE: 'rust', PODCODE_CONTRACT_TS_SERVER: 'none' }), 'none');
  assert.throws(() => tsServerKind({ PODCODE_CONTRACT_TARGET: 'rust', PODCODE_CONTRACT_CORE: 'ts', PODCODE_CONTRACT_TS_SERVER: 'none' }), /PODCODE_CONTRACT_CORE=ts retired at R14/);
  // ACH-590: a TypeScript server behind the core cannot be asked for any more.
  assert.throws(() => tsServerKind({ PODCODE_CONTRACT_TS_SERVER: 'behind' }), /PODCODE_CONTRACT_TS_SERVER=behind retired at R14/);
  assert.throws(() => tsServerKind({ PODCODE_CONTRACT_TARGET: 'ts', PODCODE_CONTRACT_TS_SERVER: 'none' }), /must be one of inproc, rust, url; got ts\./, 'the retired ts target is refused (ACH-579, ACH-589)');
  assert.throws(() => tsServerKind({ PODCODE_CONTRACT_TS_SERVER: 'off' }), /must be none; got off/);
});

test('no TypeScript server: what reached the stand-in is kept apart from unported core routes, and named with its owner', () => {
  const templates = [{ method: 'GET', path: '/api/browser/tabs', match: /^\/api\/browser\/tabs$/ }];
  const log = [
    JSON.stringify({ method: 'POST', route: '/api/internal/machines/mirror', needs: 'typescript' }),
    JSON.stringify({ method: 'POST', route: '/api/internal/machines/mirror', needs: 'typescript' }),
    JSON.stringify({ method: 'GET', route: '/api/browser/tabs', needs: 'typescript' }),
    JSON.stringify({ method: 'GET', route: '/api/usage/claude' }),
  ].join('\n');
  assert.deepEqual(typescriptRoutes(log, templates), [{ route: 'GET /api/browser/tabs', times: 1 }, { route: 'POST /api/internal/machines/mirror', times: 2 }]);
  assert.deepEqual(unportedRoutes(log, templates), [{ route: 'GET /api/usage/claude', times: 1 }], 'an unported route stays an unported route');
  const owners = { 'POST /api/internal/machines/*': 'ACH-1 (machines)', 'GET /api/browser/tabs': 'ACH-2 (tabs)' };
  assert.equal(ownerOf('POST /api/internal/machines/mirror', owners), 'ACH-1 (machines)', 'by prefix');
  assert.equal(ownerOf('GET /api/browser/tabs', owners), 'ACH-2 (tabs)');
  assert.equal(ownerOf('GET /api/other', owners), undefined);
  const report = { core: 'rust', tsServer: 'none', files: [
    { file: 'tests/contract/a.test.ts', status: 'pass', counts: { pass: 2, fail: 0, skipped: 0 }, unported: [], typescript: typescriptRoutes(log, templates) },
    { file: 'tests/contract/b.test.ts', status: 'pass', counts: { pass: 1, fail: 0, skipped: 0 }, unported: [], typescript: [] },
  ] };
  const md = renderMarkdown(report, {}, owners);
  assert.match(md, /^Contract suite with core=rust and no TypeScript server \(2 files\)/);
  assert.match(md, /Still needs the TypeScript server \(2\):\n\n- GET \/api\/browser\/tabs: tests\/contract\/a\.test\.ts \(owner: ACH-2 \(tabs\)\)\n- POST \/api\/internal\/machines\/mirror: tests\/contract\/a\.test\.ts \(owner: ACH-1 \(machines\)\)/);
  assert.match(renderMarkdown({ ...report, files: [report.files[1]] }, {}, owners), /Still needs the TypeScript server \(0\):\n\n- nothing: every file ran with no TypeScript server behind podcode-core/);
  assert.doesNotMatch(renderMarkdown({ ...report, tsServer: 'behind' }, {}, owners), /Still needs the TypeScript server/, 'only in that mode');
});

// ACH-350: the required CI leg runs --strict on Linux too, where restartArming and restartWorker skip by
// design. A skipped file is not a failure; a failing, crashing or core-less one is.
test('--strict fails on a failing, crashed or core-less file, never on one that skipped (ACH-350)', () => {
  const report = (...statuses: string[]) => ({ files: statuses.map((status, i) => ({ file: `f${i}`, status })) });
  assert.equal(strictFailure(report('pass', 'skip', 'skip')), false);
  for (const bad of ['fail', 'error', 'timeout', CORE_NOT_ACTIVE]) assert.equal(strictFailure(report('pass', 'skip', bad)), true, bad);
});

test('the Rust-only gate detects a backend handoff even when every assertion passed', () => {
  const file = { status: 'pass', typescript: [{ route: 'GET /api/example', count: 1 }] };
  assert.equal(strictFailure({ tsServer: 'none', files: [file] }), true);
  assert.equal(strictFailure({ tsServer: 'none', files: [{ status: 'pass', unported: [{ route: 'GET /api/archive/agents', times: 1 }] }] }), true);
  assert.equal(strictFailure({ tsServer: 'none', files: [{ ...file, typescript: [] }] }), false);
  assert.equal(strictFailure({ tsServer: 'behind', files: [file] }), false);
});

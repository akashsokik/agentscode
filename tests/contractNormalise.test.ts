// The contract normaliser (ACH-260, tests/contract/normalise.ts): two answers from servers that behaved
// the same normalise to the same value, and answers that differ in behaviour still differ.
import assert from 'node:assert/strict';
import test from 'node:test';
import { differences, Normaliser, normaliseEvent, runPlaceholders } from './contract/normalise.ts';

const ADA = '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e';
const BO = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

test('ids are labelled by first appearance, keys in sorted order, the same id the same label wherever it is', () => {
  const n = new Normaliser();
  // `agents` sorts before `id`, so Bo is met first.
  const first = n.normalise({ id: ADA, agents: [{ id: BO }], memberIds: [BO, ADA], issueId: 'a77535f8' });
  assert.deepEqual(first, { agents: [{ id: '<id:1>' }], id: '<id:2>', issueId: '<id:3>', memberIds: ['<id:1>', '<id:2>'] });
  // Later in the same trace: in a route, in prose, and in upper case.
  assert.equal(n.string(`/api/agents/${ADA}/entries`), '/api/agents/<id:2>/entries');
  assert.equal(n.string('/api/super/issues/a77535f8/move'), '/api/super/issues/<id:3>/move');
  assert.deepEqual(n.normalise({ toAgentId: ADA.toUpperCase() }), { toAgentId: '<id:2>' });
  // An id met before the field that defines it, as in a superPatch's order and upsert.
  assert.deepEqual(new Normaliser().normalise({ order: ['50b66fdb'], upsert: [{ id: '50b66fdb' }] }), { order: ['<id:1>'], upsert: [{ id: '<id:1>' }] });
  // A terminal id inside any string.
  assert.equal(n.string('closed term_0123456789ab'), 'closed <id:4>');
});

test('ids people chose stay as they are', () => {
  const n = new Normaliser();
  assert.deepEqual(n.normalise({ id: 'ACH-D7', key: 'WEB-1', issueId: 'WEB-12', projectId: 'web', channelId: 'release' }),
    { channelId: 'release', id: 'ACH-D7', issueId: 'WEB-12', key: 'WEB-1', projectId: 'web' });
});

test('times, builds and secrets become markers; other numbers stay', () => {
  const n = new Normaliser();
  assert.deepEqual(n.normalise({ ts: 1796492939243, createdAt: '2026-12-05T10:00:00.000Z', lockedUntil: 5, at: 1, costUsd: 0.5, order: 3, version: '0.4.3', commit: 'abc', note: 'x' }),
    { at: '<ts>', commit: '<build>', costUsd: 0.5, createdAt: '<ts>', lockedUntil: '<ts>', note: 'x', order: 3, ts: '<ts>', version: '<build>' });
  // A time key holding something that is not a time stays.
  assert.deepEqual(n.normalise({ at: '08:30' }), { at: '08:30' });
  assert.equal(n.string(`key ${'ab'.repeat(32)} sent`), 'key <secret> sent');
  assert.deepEqual(normaliseEvent(n, { type: 'build', id: 'deadbeef' }), { type: 'build', id: '<build>' });
  assert.deepEqual(normaliseEvent(n, { type: 'build', id: null }), { type: 'build', id: null });
  // The SuperAgent view's version (ACH-257): a run id and a count, by its shape only.
  assert.deepEqual(n.normalise({ version: 'a1b2c3d4:17', from: 'a1b2c3d4:16', to: 'a1b2c3d4:17' }), { from: '<version>', to: '<version>', version: '<version>' });
  assert.deepEqual(n.normalise({ kind: 'status', from: 'todo', to: 'done' }), { from: 'todo', kind: 'status', to: 'done' });
});

test('paths and the port become placeholders, longest first, with and without /private', () => {
  const run = { root: '/tmp/podcode-contract-x', home: '/tmp/podcode-contract-x/home', data: '/tmp/podcode-contract-x/podcode' };
  const n = new Normaliser({ replace: runPlaceholders(run, '/repo/checkout'), ports: [4321] });
  assert.equal(n.string('/tmp/podcode-contract-x/files/web and /private/tmp/podcode-contract-x/podcode/state.json'), '$FILES/web and $DATA/state.json');
  assert.equal(n.string('/tmp/podcode-contract-x/home/.zshrc in /tmp/podcode-contract-x'), '$HOME/.zshrc in $RUN');
  assert.equal(n.string('/repo/checkout/server/index.ts'), '$REPO/server/index.ts');
  assert.equal(n.string('http://127.0.0.1:4321/api and ws://localhost:4321/ws, not :43210 or 10.0.0.1:4321'), 'http://127.0.0.1:$PORT/api and ws://localhost:$PORT/ws, not :43210 or 10.0.0.1:4321');
});

test('path roots stop at a segment boundary when the checkout is /work (ACH-505)', () => {
  const run = { root: '/scratch/run', home: '/scratch/run/home', data: '/scratch/run/podcode' };
  const n = new Normaliser({ replace: runPlaceholders(run, '/work') });
  const otherPaths = '/workspace /worktree /work-copy /work.txt';
  assert.equal(n.string(otherPaths), otherPaths);
  assert.equal(n.string('/scratch/run/podcode/agents/ada/workspace'), '$DATA/agents/ada/workspace');
  for (const suffix of ['', '/server/index.ts', '\\server', ' next', '\nnext', '"', "'", '`']) {
    assert.equal(n.string(`/work${suffix}`), `$REPO${suffix}`);
  }
  assert.equal(n.string('/scratch/run/home/.zshrc'), '$HOME/.zshrc', 'longest root still wins');
  const literal = new Normaliser({ replace: [['/work[1]', '$ROOT$&']] });
  assert.equal(literal.string('/work[1]/file'), '$ROOT$&/file', 'paths and placeholders stay literal');
});

test('reorderable lists are sorted before ids are numbered, so insertion order does not matter', () => {
  const a = new Normaliser().normalise({ agents: [{ name: 'Bo', id: BO }, { name: 'Ada', id: ADA }] });
  const b = new Normaliser().normalise({ agents: [{ name: 'Ada', id: ADA }, { name: 'Bo', id: BO }] });
  assert.deepEqual(a, b);
  assert.deepEqual(a, { agents: [{ id: '<id:1>', name: 'Ada' }, { id: '<id:2>', name: 'Bo' }] });
  // Lists in a meaningful order (entries, posts, issues) keep it.
  assert.deepEqual(new Normaliser().normalise({ entries: [{ text: 'b' }, { text: 'a' }] }), { entries: [{ text: 'b' }, { text: 'a' }] });
});

test('volatile keys become markers unless kept', () => {
  const value = { models: { claude: ['x'] }, platform: 'darwin', avatar: { shape: 'disc' } };
  assert.deepEqual(new Normaliser().normalise(value), { avatar: '<look>', models: '<models>', platform: '<platform>' });
  assert.deepEqual(new Normaliser({ keep: ['avatar'] }).normalise(value), { avatar: { shape: 'disc' }, models: '<models>', platform: '<platform>' });
});

test('differences are listed as JSON paths, and none for equal values', () => {
  assert.deepEqual(differences({ a: [1, { b: 'x' }] }, { a: [1, { b: 'x' }] }), []);
  assert.deepEqual(differences({ a: [1, { b: 'x' }], c: 1 }, { a: [2, { b: 'y' }] }), [
    '$.a[0]: expected 1, got 2',
    '$.a[1].b: expected "x", got "y"',
    '$.c: expected 1, got undefined',
  ]);
  assert.equal(differences({ list: Array.from({ length: 40 }, (_, i) => i) }, { list: [] }).length, 25);
});

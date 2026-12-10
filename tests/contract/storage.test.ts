// ACH-305: read-only scans on recorded homes; every file and cleanup target is this run's fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import type { StorageSnapshot } from '../../shared/storage.ts';
import { ERAS, seedHome, type Era } from './homes/homes.ts';
import { coreKind, start, targetKind, type Target } from './target.ts';

async function fixture(era: Era = '2026-12-05', extra?: (data: string, run: string) => void) {
  const t = await start({ seed: (data, run) => {
    seedHome(era)(data, run);
    const statePath = path.join(data, 'state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    // No autonomous work during a filesystem accounting contract.
    state.settings.superPaused = true;
    for (const a of state.agents) a.dreaming = false;
    fs.writeFileSync(statePath, JSON.stringify(state));
    extra?.(data, run);
    if (targetKind() === 'rust') fs.writeFileSync(path.join(data, 'rust.json'), JSON.stringify({ front: 'rust', families: { storage: 'rust' } }));
  } });
  await t.idle();
  return t;
}
function accounting(s: StorageSnapshot) {
  const { startedAt, measuredAt, ...stable } = s;
  assert.ok(Number.isFinite(Date.parse(startedAt)));
  assert.ok(Date.parse(measuredAt) >= Date.parse(startedAt));
  assert.equal(s.total, s.agents.reduce((n, a) => n + a.total, 0) + Object.values(s.shared).reduce((a, b) => a + b, 0));
  for (const a of s.agents) assert.equal(a.total, a.home + a.workspace + a.worktrees);
  return stable;
}
async function scan(t: Target, route = '/api/storage') {
  const result = await t.http('GET', route);
  assert.equal(result.status, 200, result.text);
  if (t.kind === 'rust') assert.equal(result.headers.get('etag'), null, 'the switched scan is answered by Rust');
  accounting(result.json);
  return result.json as StorageSnapshot;
}
function write(home: string, rel: string, size: number) {
  const file = path.join(home, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(size, 1));
  return file;
}

for (const era of ERAS) test(`storage accounts for recorded home ${era} and caches the snapshot`, async () => {
  const t = await fixture(era);
  try {
    const result = await scan(t);
    assert.equal(result.status, 'complete');
    assert.equal(result.errors, 0);
    assert.equal(result.agents.length, 4);
    assert.ok(result.total > 0);
    assert.deepEqual(await scan(t), result);
    assert.deepEqual(await scan(t, '/api/storage?refresh=true&refresh=true'), result, 'an array is not the string true');
    assert.deepEqual(await scan(t, '/api/storage?refresh=1'), result);
    const head = await t.http('HEAD', '/api/storage');
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    // Under core=rust TypeScript has no storage of its own to compare with (ACH-355, ACH-364).
    if (t.kind === 'rust' && coreKind() !== 'rust') {
      // Compare with TS on the same recorded home and filesystem, so allocated directory blocks
      // and the Rust lock file are identical. This is HTTP only: no TS server internals imported.
      const health = (await t.http('GET', '/__core/health')).json;
      const oracle = await fetch(`http://127.0.0.1:${health.upstream}/api/storage?refresh=true`, { headers: { 'x-podcode-user': t.key } });
      assert.equal(oracle.status, 200);
      assert.deepEqual(accounting(await oracle.json() as StorageSnapshot), accounting(result));
    }
  } finally { await t.stop(); }
});

test('storage keeps hardlinks once, ignores child symlinks, attributes nested worktrees and refreshes', async () => {
  let agentId = '';
  const t = await fixture('2026-12-05', data => {
    const file = path.join(data, 'state.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    agentId = state.agents[0].id;
    const tree = path.join(data, 'agents', agentId, 'workspace', 'tree');
    state.agents[0].worktree = { path: tree, branch: 'fixture', mainRepo: path.join(data, 'unused'), baseBranch: 'main' };
    fs.writeFileSync(file, JSON.stringify(state));
    const owned = write(data, `agents/${agentId}/workspace/tree/payload`, 32768);
    fs.mkdirSync(path.join(data, 'attachments'), { recursive: true });
    fs.linkSync(owned, path.join(data, 'attachments', 'hardlink'));
    fs.symlinkSync(data, path.join(data, 'attachments', 'cycle'));
    fs.symlinkSync('/no/such/fixture', path.join(data, 'attachments', 'broken'));
    write(data, 'worktrees/unassigned/file', 16384);
    write(data, 'agents/deleted/file', 8192);
  });
  try {
    const first = await scan(t);
    assert.ok(first.agents.find(a => a.id === agentId)!.worktrees >= 32768);
    assert.ok(first.shared.unassignedAgents >= 8192);
    assert.ok(first.shared.unassignedWorktrees >= 16384);
    const added = write(t.home, 'attachments/new', 65536);
    assert.deepEqual(await scan(t), first, 'ordinary reads retain the 60-second cache');
    const next = await scan(t, '/api/storage/?refresh=%74rue');
    assert.equal(next.shared.attachments - first.shared.attachments, fs.lstatSync(added).blocks * 512);
    write(t.home, 'attachments/post', 65536);
    const post = await t.http('POST', '/api/storage/refresh', {});
    assert.equal(post.status, 200);
    if (t.kind === 'rust') assert.equal(post.headers.get('etag'), null);
    assert.ok(post.json.shared.attachments > next.shared.attachments);
    assert.deepEqual(await scan(t), post.json);
  } finally { await t.stop(); }
});

test('the internal storage source is local and desktop-key-only', async () => {
  const t = await fixture();
  const route = '/api/internal/storage/source';
  try {
    const result = await t.http('GET', route);
    assert.equal(result.status, 200);
    assert.equal(result.json.dataDir, t.home);
    assert.equal(typeof result.json.generation, 'string');
    assert.deepEqual(result.json.agents.map((a: any) => a.nameOrder).sort(), [0, 1, 2, 3]);
    for (const headers of [{}, { Authorization: 'Bearer agent-fixture' }, { Cookie: `podcode_user=${t.key}` }, { 'x-podcode-user': 'wrong-key' }]) {
      const response = await fetch(t.base + route, { headers });
      assert.equal(response.status, 401, JSON.stringify(headers));
    }
    const foreign = await new Promise<number>((resolve, reject) => {
      const req = http.get(t.base + route, { headers: { Host: 'foreign.invalid', 'x-podcode-user': t.key } }, res => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject);
    });
    assert.equal(foreign, 403);
    // Browser sessions can read public storage, but not the core bridge.
    const login = await fetch(`${t.base}/login?code=${await t.loginCode()}`);
    assert.equal(login.status, 200);
    const session = (await login.text()).match(/token: '([0-9a-f]+)'/)?.[1];
    assert.ok(session);
    assert.equal((await fetch(t.base + '/api/storage', { headers: { 'x-podcode-user': session } })).status, 200);
    assert.equal((await fetch(t.base + route, { headers: { 'x-podcode-user': session } })).status, 401);
  } finally { await t.stop(); }
});

test('cleanup invalidation during a scan forces a fresh snapshot instead of retaining its old epoch', async () => {
  const t = await fixture('2026-12-05', data => {
    const folder = path.join(data, 'archive', 'wide');
    fs.mkdirSync(folder, { recursive: true });
    for (let i = 0; i < 20_000; i++) fs.writeFileSync(path.join(folder, String(i)), '');
  });
  try {
    await scan(t);
    const before = (await t.http('GET', '/api/internal/storage/source')).json.generation;
    let finished = false;
    const pending = scan(t, '/api/storage?refresh=true').finally(() => { finished = true; });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(finished, false, 'large scan is still pending when cleanup is requested');
    const payload = write(t.home, 'attachments/after-start', 4 * 1024 * 1024);
    const cleanup = await t.http('POST', '/api/storage/cleanup', { ids: [] });
    assert.equal(cleanup.status, 200);
    assert.notEqual((await t.http('GET', '/api/internal/storage/source')).json.generation, before);
    await pending;
    const after = await scan(t);
    assert.ok(after.shared.attachments >= fs.lstatSync(payload).blocks * 512);
    assert.deepEqual(await scan(t), after, 'only the fresh epoch is cached');
    assert.equal((await t.http('POST', '/api/storage/backups/empty', { confirm: false })).status, 400);
    assert.equal((await t.http('POST', '/api/storage/reveal', { agentId: 'missing' })).status, 404);
    assert.equal((await t.http('POST', '/api/storage/refresh', {}, { Origin: 'http://foreign.invalid' })).status, 403);
    assert.equal((await t.http('POST', '/api/storage/refresh', Buffer.from('{}'), { 'Content-Type': 'application/json; charset=iso-8859-1' })).status, 415);
    assert.equal((await t.http('POST', '/api/storage/refresh', Buffer.from('{broken'), { 'Content-Type': 'application/json' })).status, 400);
  } finally { await t.stop(); }
});

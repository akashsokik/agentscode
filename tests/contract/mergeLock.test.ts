// ACH-406/ACH-517: two Rust processes contend for the same repository merge lock.
// Keep the recorded refusal text, verify ownership in both directions, then release and retry.
// Real processes and Git operate only on this test's disposable repository (ALL-D20).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { coreKind, targetKind, start, startRust, type Target } from './target.ts';

const families = (process.env.PODCODE_CONTRACT_FAMILIES ?? '').split(',').map(f => f.trim());
const rustMerges = targetKind() === 'rust' && (coreKind() === 'rust' || families.includes('process'));
const LOCKED = 'Another PodCode merge is holding the repository lock.';

/** main with checks that wait for a gate file; two branches to merge. */
function fixture(t: Target) {
  const repo = t.dir('merge-lock-repo');
  const gate = path.join(t.dir('merge-lock-gates'), 'open');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|AUTHOR_.*|COMMITTER_.*)$/.test(key)));
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Contract Fixture');
  git('config', 'user.email', 'contract@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const wait = `node -e "const fs=require('fs');(function w(){if(!fs.existsSync(${JSON.stringify(gate).replace(/"/g, "'")}))setTimeout(w,50)})()"`;
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'merge-lock-fixture', private: true, scripts: { typecheck: wait, test: 'node -e ""' } }, null, 2));
  git('add', '-A');
  git('commit', '-qm', 'base');
  const branch = (name: string) => {
    git('checkout', '-qb', name);
    fs.writeFileSync(path.join(repo, `${name}.txt`), `${name}\n`);
    git('add', '-A');
    git('commit', '-qm', name);
    const sha = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    return sha;
  };
  return { repo, gate, git, one: branch('one'), two: branch('two') };
}

async function core(t: Target, route: string, body: unknown) {
  const response = await fetch(`${t.base}/__core/process/merge/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-podcode-user': t.key }, body: JSON.stringify(body) });
  assert.equal(response.status, 200, `${route}: ${response.status}`);
  return await response.json() as { state: string; error?: string; result?: { mergeSha: string } };
}

async function until<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, ms = 90_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test('two Rust processes share the merge lock and preserve the recorded refusal bytes', { skip: rustMerges ? false : 'podcode-core merges only on target=rust with the process family (core=rust or PODCODE_CONTRACT_FAMILIES=process)', timeout: 240_000 }, async () => {
  const t = await start();
  const peer = await startRust();
  try {
    const f = fixture(t);
    const lock = path.join(f.repo, '.git', 'podcode-merge.lock');
    // The core merges only a project's repository (ACH-419): add it, and wait until the core knows it
    // (under the explicit rollback target it reads the saved state.json).
    const added = await t.http('POST', '/api/projects', { path: f.repo });
    assert.ok(added.status < 300, `adding the project: ${added.status} ${added.text}`);
    await peer.api.addProject({ path: f.repo });
    await until('the core to know the project', async () => (await fetch(`${t.base}/__core/process/merge/status`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-podcode-user': t.key }, body: JSON.stringify({ repo: f.repo, sha: f.one }) })).status === 200 || undefined, 10_000);
    // The first core holds its typecheck; the peer is refused and touches nothing.
    const one = { repo: f.repo, branch: 'one', sha: f.one, issueKey: 'ACH-1' };
    assert.equal((await core(t, 'start', one)).state, 'running');
    await until('the Rust merge to hold the lock', () => fs.existsSync(lock) || undefined);
    const held = fs.readFileSync(lock, 'utf8');
    const two = { repo: f.repo, branch: 'two', sha: f.two, issueKey: 'ACH-2' };
    await core(peer, 'start', two);
    const blocked = await until('the peer refusal', async () => { const s = await core(peer, 'status', two); return s.state === 'running' ? undefined : s; });
    assert.deepEqual([blocked.state, blocked.error], ['failed', LOCKED]);
    assert.equal(fs.readFileSync(lock, 'utf8'), held, 'the Rust merge still holds it');
    fs.writeFileSync(f.gate, '');
    const merged = await until('the Rust merge', async () => { const s = await core(t, 'status', one); return s.state === 'running' ? undefined : s; });
    assert.equal(merged.state, 'merged', merged.error ?? '');
    assert.equal(f.git('rev-parse', 'main'), merged.result!.mergeSha);
    assert.ok(!fs.existsSync(lock), 'released');
    // Reverse the owner: the second process can retry after the first releases the lock.
    fs.rmSync(f.gate);
    await core(peer, 'start', two);
    await until('the peer to hold the lock', () => fs.existsSync(lock) || undefined);
    const peerHeld = fs.readFileSync(lock, 'utf8');
    await core(t, 'start', two);
    const refused = await until('the first process refusal', async () => { const s = await core(t, 'status', two); return s.state === 'running' ? undefined : s; });
    assert.deepEqual([refused.state, refused.error], ['failed', LOCKED]);
    assert.equal(fs.readFileSync(lock, 'utf8'), peerHeld, 'the peer still owns the lock');
    fs.writeFileSync(f.gate, '');
    const result = await until('the peer merge', async () => { const s = await core(peer, 'status', two); return s.state === 'running' ? undefined : s; });
    assert.equal(result.state, 'merged', result.error ?? '');
    assert.equal(f.git('rev-parse', 'main'), result.result!.mergeSha);
    assert.ok(!fs.existsSync(lock));

  } finally {
    await peer.stop();
    await t.stop();
  }
});

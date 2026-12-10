// ACH-406: the shared merge lock between merges on either side. With podcode-core owning the "process"
// family, merge_issue's merges run in Rust; TypeScript's mergeIssue still exists (the family off, an
// older build). Both take <common git dir>/podcode-merge.lock, so a merge on one side stops the other's.
// Real processes, real git, a fixture repository in the run's own folder (ALL-D20).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { mergeIssue } from '../../server/mergeIssue.ts';
import { start, type Target } from './target.ts';

const families = (process.env.PODCODE_CONTRACT_FAMILIES ?? '').split(',').map(f => f.trim());
const rustMerges = process.env.PODCODE_CONTRACT_TARGET === 'rust' && (process.env.PODCODE_CONTRACT_CORE === 'rust' || families.includes('process'));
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

test('a Rust merge holds the lock against TypeScript\'s, and TypeScript\'s against Rust\'s', { skip: rustMerges ? false : 'podcode-core merges only on target=rust with the process family (core=rust or PODCODE_CONTRACT_FAMILIES=process)', timeout: 240_000 }, async () => {
  const t = await start();
  try {
    const f = fixture(t);
    const lock = path.join(f.repo, '.git', 'podcode-merge.lock');
    // The core merges only a project's repository (ACH-419): add it, and wait until the core knows it
    // (under core=ts it reads TypeScript's state.json, saved a moment after the change).
    const added = await t.http('POST', '/api/projects', { path: f.repo });
    assert.ok(added.status < 300, `adding the project: ${added.status} ${added.text}`);
    await until('the core to know the project', async () => (await fetch(`${t.base}/__core/process/merge/status`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-podcode-user': t.key }, body: JSON.stringify({ repo: f.repo, sha: f.one }) })).status === 200 || undefined, 10_000);
    // 1. Rust's merge, held at its typecheck: TypeScript's merge is refused, and touches nothing.
    const one = { repo: f.repo, branch: 'one', sha: f.one, issueKey: 'ACH-1' };
    assert.equal((await core(t, 'start', one)).state, 'running');
    await until('the Rust merge to hold the lock', () => fs.existsSync(lock) || undefined);
    const held = fs.readFileSync(lock, 'utf8');
    await assert.rejects(mergeIssue({ repo: f.repo, branch: 'two', sha: f.two, check: async () => assert.fail('never checked') }), new RegExp(`^Error: ${LOCKED}$`));
    assert.equal(fs.readFileSync(lock, 'utf8'), held, 'the Rust merge still holds it');
    fs.writeFileSync(f.gate, '');
    const merged = await until('the Rust merge', async () => { const s = await core(t, 'status', one); return s.state === 'running' ? undefined : s; });
    assert.equal(merged.state, 'merged', merged.error ?? '');
    assert.equal(f.git('rev-parse', 'main'), merged.result!.mergeSha);
    assert.ok(!fs.existsSync(lock), 'released');
    // 2. TypeScript's merge, held at its check: the Rust merge is refused with the same words.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const typescript = mergeIssue({ repo: f.repo, branch: 'two', sha: f.two, issueKey: 'ACH-2', check: async (name, cwd) => { if (name === 'typecheck') await gate; return { name, exitCode: 0, log: path.join(cwd, `${name}.log`) }; } });
    await until('the TypeScript merge to hold the lock', () => fs.existsSync(lock) || undefined);
    const two = { repo: f.repo, branch: 'two', sha: f.two, issueKey: 'ACH-2' };
    await core(t, 'start', two);
    const refused = await until('the Rust merge to finish', async () => { const s = await core(t, 'status', two); return s.state === 'running' ? undefined : s; });
    assert.deepEqual([refused.state, refused.error], ['failed', LOCKED]);
    release();
    const result = await typescript;
    assert.equal(f.git('rev-parse', 'main'), result.mergeSha, 'TypeScript\'s merge went through');
    assert.ok(!fs.existsSync(lock));
  } finally {
    await t.stop();
  }
});

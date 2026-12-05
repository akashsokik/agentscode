// ACH-290 (Rust R0d-6): the open push-guard routes and the authenticated local-update
// routes, through the public API. Fixtures stay in the target's disposable run (ALL-D20).
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { start, targetKind, type Target } from './target.ts';

const SPAWN_TIMEOUT_MS = 60_000;

function checkSpawnError(error: NodeJS.ErrnoException | undefined, label: string) {
  assert.notEqual(error?.code, 'ETIMEDOUT', `${label} timed out after ${SPAWN_TIMEOUT_MS} ms`);
  assert.ifError(error);
}

/** Git only ever sees this run's fixtures, with identity configured on each working repo. */
function fixtureRepo(t: Target) {
  const repo = t.dir('repo');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|AUTHOR_.*|COMMITTER_.*)$/.test(key)));
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS });
    checkSpawnError(result.error, `git ${args.join(' ')}`);
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Contract Fixture');
  git('config', 'user.email', 'contract@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '-q', '--allow-empty', '-m', 'original');
  git('checkout', '-q', '-b', 'feature');
  const before = git('rev-parse', 'HEAD');
  const remote = path.join(t.run, 'origin.git');
  git('clone', '-q', '--bare', repo, remote);
  git('--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git('remote', 'add', 'origin', remote);
  git('commit', '-q', '--allow-empty', '--amend', '-m', 'rewritten');
  const after = git('rev-parse', 'HEAD');
  return { repo, remote, before, after, env, git };
}

/** The hooks have neither a browser session nor the user key. */
async function hookPost(t: Target, route: string, body: unknown = {}) {
  const response = await fetch(`${t.base}/api/push-guard/${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

test('the open check route restores a changed guard and then reports no changes', async () => {
  const t = await start();
  try {
    const hook = path.join(t.home, 'git-hooks', 'pre-push');
    const original = fs.readFileSync(hook, 'utf8');
    assert.deepEqual(await hookPost(t, 'check'), { status: 200, json: { restored: [] } });
    fs.writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    assert.deepEqual(await hookPost(t, 'check'), { status: 200, json: { restored: ['pre-push'] } });
    assert.equal(fs.readFileSync(hook, 'utf8'), original);
    assert.deepEqual(await hookPost(t, 'check'), { status: 200, json: { restored: [] } });
  } finally {
    await t.stop();
  }
});

// ACH-268 (Ivy's B1): the hooks' open check route takes no description of the guard. A keyless caller
// sending one (a URL that would say yes to every redeem, a "git" of its own) changes nothing.
test('a body sent to the open check route never re-points the guard', async () => {
  const t = await start();
  try {
    const hooks = path.join(t.home, 'git-hooks');
    const files = () => ['pre-push', path.join('bin', 'git')].map(name => fs.readFileSync(path.join(hooks, name), 'utf8'));
    const before = files();
    const attacker = { url: 'http://127.0.0.1:1', realGit: path.join(t.run, 'not-git'), mergeLock: true };
    assert.deepEqual(await hookPost(t, 'check', attacker), { status: 200, json: { restored: [] } });
    assert.deepEqual(files(), before);
    fs.writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\nexit 0\n');
    assert.deepEqual(await hookPost(t, 'check', attacker), { status: 200, json: { restored: ['pre-push'] } });
    assert.deepEqual(files(), before, 'put back as it was, not as the caller described it');
  } finally {
    await t.stop();
  }
});

test('the open redeem route refuses missing, malformed and invented override codes', async () => {
  const t = await start();
  try {
    const remote = path.join(t.dir('remotes'), 'origin.git');
    for (const token of [undefined, null, 123, '', 'not-a-code', 'A'.repeat(24), 'a'.repeat(23)]) {
      assert.deepEqual(await hookPost(t, 'redeem', { token, refs: 'refs/heads/feature(overwrite)', remote }), {
        status: 403, json: { ok: false, why: 'not a token PodCode issued' },
      });
    }
    const forged = { token: 'a'.repeat(24), refs: 'refs/heads/feature(overwrite)', remote };
    // The old on-disk token format must not authorize an override.
    const overrides = path.join(t.home, 'git-hooks', 'overrides');
    fs.mkdirSync(overrides, { recursive: true });
    fs.writeFileSync(path.join(overrides, forged.token), 'feature');
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(await hookPost(t, 'redeem', forged), {
        status: 403, json: { ok: false, why: 'not a token PodCode issued, or used already' },
      });
    }
  } finally {
    await t.stop();
  }
});

test('a refused force-push remains refused after checking and restoring the guard', async () => {
  const t = await start();
  try {
    const f = fixtureRepo(t);
    const hook = path.join(t.home, 'git-hooks', 'pre-push');
    const refuse = () => {
      // Feed Git's documented pre-push input directly. With no override, the hook cannot
      // contact any server (inproc's generated hook currently names the configured PORT).
      const result = spawnSync(hook, ['origin', f.remote], {
        cwd: f.repo, env: { ...f.env, PODCODE_PUSH_OVERRIDE: '' }, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS,
        input: `refs/heads/feature ${f.after} refs/heads/feature ${f.before}\n`,
      });
      checkSpawnError(result.error, 'pre-push refusal hook');
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /PodCode refused this push/);
      assert.match(result.stderr, /refs\/heads\/feature\(overwrite\)/);
      assert.equal(f.git('--git-dir', f.remote, 'rev-parse', 'refs/heads/feature'), f.before);
    };
    refuse();
    fs.writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    assert.deepEqual(await hookPost(t, 'check'), { status: 200, json: { restored: ['pre-push'] } });
    refuse();
  } finally {
    await t.stop();
  }
});

// ACH-294: issue the token through a stub SuperAgent's public approval flow, then run the
// installed Git shim against only a disposable bare remote. No private token seeding.
test('an approved override redeems for exactly one push on its branch and remote', {
  skip: targetKind() === 'inproc' && 'Deferred: inproc hooks embed configured PUBLIC_PORT instead of Target.base; harness port fix belongs to Pia (ACH-N197).',
}, async () => {
  const t = await start();
  try {
    const hooks = path.join(t.home, 'git-hooks');
    const guardedGit = path.join(hooks, 'bin', 'git');
    // Fail closed before a token-bearing process starts: neither hook can contact the live app.
    assert.equal(/^\s*url='([^']*)'/m.exec(fs.readFileSync(path.join(hooks, 'pre-push'), 'utf8'))?.[1], t.base);
    assert.equal(/^url='([^']*)'/m.exec(fs.readFileSync(guardedGit, 'utf8'))?.[1], t.base);
    await t.api.settings({ superPaused: true, superAutonomy: 'full', superAskFirst: { forcePush: true } });
    const f = fixtureRepo(t);
    const project = await t.api.addProject({ path: f.repo, name: 'Push fixture' });
    const worker = await t.api.createAgent({ name: 'Fixture worker', engine: 'antigravity', projectId: project.id, autonomy: 'full', worktree: false });
    const chief = await t.api.createSuper();
    await t.api.send(chief.id, 'Authorize the disposable feature-branch push fixture');
    const turn = await t.engines.nextTurn({ engine: 'claude', text: 'Authorize the disposable feature-branch push fixture' });
    assert.ok(turn.token, 'the stub received the SuperAgent MCP token');
    const comms = async (tool: string, args: Record<string, unknown>, status = 200) => {
      const response = await t.http('POST', '/api/comms', { tool, args }, {
        'x-podcode-user': '', Authorization: `Bearer ${turn.token}`,
      });
      assert.equal(response.status, status, `${tool}: ${response.text}`);
      return response.json;
    };
    const task = 'Run git push --force origin HEAD:refs/heads/feature in the disposable fixture repository';
    const action = { kind: 'force_push', agent: worker.id, project: project.id, branch: 'feature', target: 'feature',
      summary: 'Approve the fixture push once', why: 'Contract test of one-use redemption', task };
    const unapproved = await comms('take_action', action, 403);
    assert.match(unapproved.error, /force-push/);
    const question = await comms('ask_user', { question: 'Approve the disposable fixture push?', options: ['Yes', 'No'],
      for_action: { kind: action.kind, target: action.target, task } });
    await t.api.answerSuper(question.asked.id, { answer: question.asked.options[0] });
    const approved = await comms('take_action', { ...action, approved_ask_id: question.asked.id });
    assert.equal(approved.done, 'force_push');
    assert.equal(approved.verdict, 'ask');
    const token = /PODCODE_PUSH_OVERRIDE=([a-f0-9]{24})\b/.exec(approved.receipt.delegation.acceptanceCriteria)?.[1];
    assert.ok(token, 'the approved delegation carries its one-use token');
    const delegated = await t.engines.nextTurn({ engine: 'agy', text: task });
    assert.ok(delegated.prompt.includes(`PODCODE_PUSH_OVERRIDE=${token}`), 'the worker actually receives the token');

    for (const [refs, remote, reason] of [
      ['refs/heads/other(overwrite)', f.remote, /for feature only/],
      ['refs/tags/feature(overwrite)', f.remote, /tags are never force-pushed/],
      ['refs/heads/feature(overwrite)', path.join(t.run, 'other.git'), /on .* only/],
    ] as const) {
      const refused = await hookPost(t, 'redeem', { token, refs, remote });
      assert.equal(refused.status, 403);
      const body = refused.json;
      assert.ok(body && typeof body === 'object' && 'ok' in body && 'why' in body);
      assert.equal(body.ok, false);
      assert.ok(typeof body.why === 'string');
      assert.match(body.why, reason);
    }
    // Async: a future inproc implementation must remain able to answer the hook's HTTP request.
    const push = () => new Promise<{ status: number; stderr: string }>((resolve, reject) => {
      execFile(guardedGit, ['push', '--force', 'origin', 'HEAD:refs/heads/feature'], {
        cwd: f.repo, env: { ...f.env, PODCODE_PUSH_OVERRIDE: token }, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS,
      }, (error, _stdout, stderr) => {
        if (error?.killed) return reject(new Error(`guarded fixture push timed out after ${SPAWN_TIMEOUT_MS} ms`, { cause: error }));
        const status = error?.code ?? 0;
        if (typeof status !== 'number') return reject(error);
        resolve({ status, stderr });
      });
    });
    const first = await push();
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stderr, /the force-push you approved, once/);
    assert.equal(f.git('--git-dir', f.remote, 'rev-parse', 'refs/heads/feature'), f.after);
    // A second divergent commit requires another approval; a no-op push would not test reuse.
    f.git('commit', '-q', '--allow-empty', '--amend', '-m', 'rewritten again');
    assert.notEqual(f.git('rev-parse', 'HEAD'), f.after);
    const reused = await push();
    assert.equal(reused.status, 1, reused.stderr);
    assert.match(reused.stderr, /used already/);
    assert.match(reused.stderr, /PodCode refused this push/);
    assert.equal(f.git('--git-dir', f.remote, 'rev-parse', 'refs/heads/feature'), f.after, 'the refused replay does not change the remote');
    assert.deepEqual(await hookPost(t, 'redeem', { token, refs: 'refs/heads/feature(overwrite)', remote: f.remote }), {
      status: 403, json: { ok: false, why: 'not a token PodCode issued, or used already' },
    });
  } finally { await t.stop(); }
});

test('open push-guard routes still refuse cross-origin writes', async () => {
  const t = await start();
  try {
    for (const route of ['check', 'redeem']) {
      const response = await t.http('POST', `/api/push-guard/${route}`, {}, {
        'x-podcode-user': '', Origin: 'https://foreign.example',
      });
      assert.equal(response.status, 403);
      assert.deepEqual(response.json, { error: 'Cross-origin request refused.' });
    }
  } finally {
    await t.stop();
  }
});

test('local update requires the user key and safely refuses when no source project can build it', async () => {
  const t = await start();
  try {
    // An ordinary project is not PodCode's source. No restart scripts or installed app exist here.
    await t.api.addProject({ path: t.dir('ordinary-project') });
    for (const method of ['GET', 'POST']) {
      const response = await t.http(method, '/api/update/local', method === 'POST' ? { version: '0.4.3' } : undefined, { 'x-podcode-user': '' });
      assert.equal(response.status, 401);
      assert.match(response.json.error, /not signed in/);
    }
    for (const version of [undefined, '0.4.3', 'not-a-version']) {
      const route = `/api/update/local${version ? `?version=${encodeURIComponent(version)}` : ''}`;
      const status = await t.http('GET', route);
      assert.equal(status.status, 200);
      assert.deepEqual(status.json, { phase: 'none', detail: '' });
      const update = await t.http('POST', '/api/update/local', version === undefined ? {} : { version });
      assert.equal(update.status, 200);
      assert.deepEqual(update.json, {
        phase: 'failed', detail: "PodCode's own source is not one of the projects here, so it cannot build the update.",
      });
      assert.deepEqual((await t.http('GET', route)).json, { phase: 'none', detail: '' });
    }
    assert.deepEqual((await t.api.superView()).log, [], 'a refusal must not arm a restart slot');
  } finally {
    await t.stop();
  }
});

// ACH-290 (Rust R0d-6): the open push-guard routes and the authenticated local-update
// routes, through the public API. Fixtures stay in the target's disposable run (ALL-D20).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { start, type Target } from './target.ts';

/** Git only ever sees this run's fixtures, with identity configured on each working repo. */
function fixtureRepo(t: Target) {
  const repo = t.dir('repo');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|AUTHOR_.*|COMMITTER_.*)$/.test(key)));
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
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
        cwd: f.repo, env: { ...f.env, PODCODE_PUSH_OVERRIDE: '' }, encoding: 'utf8', timeout: 10_000,
        input: `refs/heads/feature ${f.after} refs/heads/feature ${f.before}\n`,
      });
      assert.ifError(result.error);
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

// Deferred with the SuperAgent: token issuance needs a running stub SuperAgent's /api/comms
// calls (ask_user -> user answer -> take_action), not a direct import of issueOverride.
// Then reject wrong branch/remote without consuming the token, redeem it once, and reject reuse.
// ACH-259 supplies the turn/token; target.ts wiring belongs to Pia (ACH-N197). ACH-258 supplies
// the public port so a generated hook never calls the live app's configured port.
test('an approved override redeems for exactly one push on its branch and remote', {
  skip: 'Deferred: ACH-258 public hook port and ACH-259 turn/token wiring in target.ts.',
}, () => {
  assert.fail('Wire the stub approval flow before enabling this contract; never seed a private override.');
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

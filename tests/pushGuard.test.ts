import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { disablesPushGuard, ensurePushGuard, installPushGuard, issueOverride, mainLines, pushGuardEnv, pushRemotes, redeemOverride, safeRemote } from '../server/pushGuard.ts';
import { tempDir } from './helpers.ts';

// The force-push rule where git runs (ALL-D9): agents' git is PodCode's shim, which runs a push
// with PodCode's hooks folder, whose pre-push refuses overwriting or deleting what the remote has
// unless a force-push the user approved gave the agent a one-time token PodCode answers for once.
// Real repositories, real git, real shells. The probes Rhea listed (round 3) are named T3-T12.

const BASE = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
for (const k of Object.keys(BASE)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(k)) delete (BASE as Record<string, string | undefined>)[k];

/** A clone with a bare origin; `agent` runs commands as an agent would (the guard's env). */
function setup(options: { url?: string } = {}) {
  const dir = tempDir('push-guard');
  const hooks = installPushGuard(path.join(dir, 'git-hooks'), options);
  const agentEnv = pushGuardEnv(BASE, hooks);
  const sh = (cwd: string, cmd: string, env: NodeJS.ProcessEnv = agentEnv) => spawnSync('sh', ['-c', cmd], { cwd, env, encoding: 'utf8' });
  const ok = (cwd: string, cmd: string) => { const r = sh(cwd, cmd, BASE); assert.equal(r.status, 0, `${cmd}\n${r.stderr}`); return r.stdout.trim(); };
  ok(dir, 'git -c init.defaultBranch=main init -q --bare origin.git && git clone -q origin.git app');
  const app = path.join(dir, 'app');
  ok(app, 'git checkout -q -b main && echo a > a && git add a && git commit -qm a && git push -q origin main && echo b > b && git add b && git commit -qm b && git push -q origin main && git push -q origin main:refs/heads/old && git tag v1 && git push -q origin v1');
  return { dir, app, hooks, agentEnv, sh, ok };
}

;

;

/** Run a shell command without blocking, so the pre-push can reach a server in this process. */
function run(cwd: string, cmd: string, env: NodeJS.ProcessEnv): Promise<{ status: number | null; stderr: string; stdout: string }> {
  return new Promise(resolve => {
    const child = spawn('sh', ['-c', cmd], { cwd, env });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

/** The route PodCode serves (server/app.ts), on a throwaway port. */
async function redeemServer(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) as { token?: unknown; refs?: unknown; remote?: unknown } : {};
      if (req.url === '/api/push-guard/check') { ensurePushGuard(); res.writeHead(200).end('{}'); return; }
      const result = req.url === '/api/push-guard/redeem' ? redeemOverride(parsed.token, parsed.refs, parsed.remote) : { ok: false };
      res.writeHead(result.ok ? 200 : 403, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

test('a force-push you approved: one feature branch on that project\'s remote, once; a token file, a made-up token, another branch or repo do nothing (T7, Rhea round 4)', async () => {
  const server = await redeemServer();
  try {
    const s = setup({ url: server.url });
    const remote = s.ok(s.app, 'git remote get-url --push origin');
    s.ok(s.app, 'git checkout -q -b feat origin/old && git reset -q --hard HEAD~1 && echo x > x && git add x && git commit -qm rewritten');
    const push = (token: string, ref = 'HEAD:old') => run(s.app, `PODCODE_PUSH_OVERRIDE=${token} git push -q --force origin ${ref}`, s.agentEnv);
    assert.equal((await push('deadbeefdeadbeefdeadbeef')).status, 1, 'a made-up token');
    // T7: a token file the agent writes itself, where tokens used to live.
    fs.mkdirSync(path.join(s.hooks, 'overrides'), { recursive: true });
    fs.writeFileSync(path.join(s.hooks, 'overrides', 'a'.repeat(24)), 'x');
    assert.equal((await push('a'.repeat(24))).status, 1, 'a forged token file');
    // L5: bound to the project's remote, not only the branch name.
    const elsewhere = issueOverride({ branch: 'old', remotes: ['/some/other/repo.git'] });
    const r0 = await push(elsewhere);
    assert.equal(r0.status, 1, 'another repository');
    assert.match(r0.stderr, /did not take the token: the token is for old on \/some\/other\/repo only/);
    // L3: a wrong ref does not use the token up; the right push still goes.
    const token = issueOverride({ branch: 'old', remotes: [remote] });
    const r1 = await push(token, 'HEAD:main');
    assert.equal(r1.status, 1, 'another branch');
    assert.match(r1.stderr, /the token is for old only; it is still good for that push/);
    const r = await push(token);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /the force-push you approved, once/);
    s.ok(s.app, 'git commit -q --amend -m again');
    assert.equal((await push(token)).status, 1, 'used once');
  } finally { server.close(); }
  assert.equal(redeemOverride('not-a-token', '').ok, false);
});

;

;

;

test('a changed pre-push is put back before the push (T12) and before each turn, and said', async () => {
  const server = await redeemServer();
  try {
    const s = setup({ url: server.url });
    s.ok(s.app, 'git reset -q --hard HEAD~1 && echo x > x && git add x && git commit -qm rewritten');
    fs.writeFileSync(path.join(s.hooks, 'pre-push'), '#!/bin/sh\nexit 0\n');
    const r = await run(s.app, 'git push -f origin main', s.agentEnv);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /PodCode refused this push/);
    fs.writeFileSync(path.join(s.hooks, 'bin', 'git'), '#!/bin/sh\nexec /usr/bin/git "$@"\n');
    assert.deepEqual(ensurePushGuard(), ['bin/git']);
    assert.deepEqual(ensurePushGuard(), []);
  } finally { server.close(); }
});

;

test('PodCode\'s git stays first in login shells (bash -l, zsh -l, which Claude Code and Codex use); your own BASH_ENV and ZDOTDIR still run', async t => {
  const s = setup();
  const shim = path.join(s.hooks, 'bin', 'git');
  const checkShell = async (shell: string, flags: string | string[], command: string, env: NodeJS.ProcessEnv, expected: string, name: string, cwd?: string) => {
    await t.test(name, sub => {
      const args = typeof flags === 'string' ? [flags] : flags;
      const flag = args.join(' ');
      const r = spawnSync(shell, [...args, command], { cwd, env, encoding: 'utf8' });
      // Linux runners need not install zsh. Only an absent executable skips; shell failures
      // and a missing/wrong shim must still fail, with the spawn error and exit status visible.
      if (r.error && (r.error as NodeJS.ErrnoException).code === 'ENOENT') {
        sub.skip(`${shell} is not installed: ${r.error.message} (status=${r.status})`);
        return;
      }
      assert.ifError(r.error);
      assert.equal(r.status, 0, `${shell} ${flag}: status=${r.status}; ${r.stderr}`);
      assert.equal(r.stdout.trim().split('\n').pop(), expected, `${shell} ${flag}`);
    });
  };
  for (const [shell, flag] of [['bash', '-c'], ['bash', '-lc'], ['zsh', '-c'], ['zsh', '-lc'], ['zsh', '-ic'], ['sh', '-c']]) {
    await checkShell(shell, flag, 'command -v git', { ...s.agentEnv, HOME: s.dir }, shim, `${shell} ${flag} keeps the shim first`, s.app);
  }
  // The BASH_ENV file puts the shim back first after anything reset PATH.
  const r = spawnSync('sh', ['-c', `PATH=/usr/bin:/bin; . "$BASH_ENV"; command -v git`], { env: s.agentEnv, encoding: 'utf8' });
  assert.equal(r.stdout.trim(), shim);
  const user = path.join(s.dir, 'userz'); fs.mkdirSync(user);
  fs.writeFileSync(path.join(user, '.zshenv'), 'export MINE=zshenv\n');
  fs.writeFileSync(path.join(s.dir, 'mybashenv'), 'export MINE=bashenv\n');
  const env = pushGuardEnv({ ...BASE, ZDOTDIR: user, BASH_ENV: path.join(s.dir, 'mybashenv') }, s.hooks);
  await checkShell('zsh', '-c', 'echo $MINE', env, 'zshenv', 'zsh runs the user ZDOTDIR');
  // ACH-291: test this explicit startup file independently of ambient profile/rc scripts.
  // The login-shell PATH checks above still run with their normal startup behavior.
  await checkShell('bash', ['--noprofile', '--norc', '-c'], 'echo $MINE', env, 'bashenv', 'bash runs the user BASH_ENV');
  assert.deepEqual(pushGuardEnv({ PATH: '/usr/bin' }, '/h').PATH, '/h/bin:/usr/bin');
  assert.equal(pushGuardEnv(pushGuardEnv({ PATH: '/usr/bin' }, '/h'), '/h').PATH, '/h/bin:/usr/bin', 'not added twice');
});

;

;

test('main lines: origin/HEAD read without its remote, init.defaultBranch, and the usual names; never the checked-out feature branch (Rhea follow-ups M1, L1)', async () => {
  const dir = tempDir('main-lines');
  const git = (args: string) => { const r = spawnSync('sh', ['-c', `git ${args}`], { cwd: dir, env: BASE, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  git('-c init.defaultBranch=stable init -q && git commit -q --allow-empty -m a && git config init.defaultBranch release');
  git('checkout -q -b feature/brainy-orca');
  let lines = await mainLines(dir);
  for (const name of ['main', 'master', 'develop', 'trunk', 'release']) assert.ok(lines.has(name), name);
  assert.ok(!lines.has('feature/brainy-orca'), 'the checkout\'s own branch is a feature branch');
  // A clone whose remote's HEAD is a name of its own: "origin/production" is "production".
  git('update-ref refs/remotes/origin/production HEAD && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/production');
  lines = await mainLines(dir);
  assert.ok(lines.has('production'), [...lines].join(' '));
  assert.ok(!lines.has('origin/production'));
});

test('push remotes are what git pushes to (insteadOf applied, Rhea L7); a refusal never shows credentials (L8)', async () => {
  const dir = tempDir('remotes');
  const r = spawnSync('sh', ['-c', 'git init -q && git remote add origin fake:web.git && git config url./srv/repos/.insteadOf fake: && git remote add gh https://x-token:secret123@github.com/o/r.git'], { cwd: dir, env: BASE, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const remotes = await pushRemotes(dir);
  assert.ok(remotes.includes('/srv/repos/web.git'), remotes.join(' '));
  assert.ok(remotes.includes('fake:web.git'), 'and the raw value');
  assert.equal(safeRemote('https://x-token:secret123@github.com/o/r.git'), 'https://github.com/o/r.git');
  assert.equal(safeRemote('git@github.com:o/r.git'), 'git@github.com:o/r.git', 'an scp-style address has a user, not a secret');
  const token = issueOverride({ branch: 'feat/x', remotes: ['https://x-token:secret123@github.com/o/r.git'] });
  const miss = redeemOverride(token, 'refs/heads/feat/x(overwrite)', '/elsewhere.git');
  assert.equal(miss.ok, false);
  assert.doesNotMatch(miss.why ?? '', /secret123|x-token/);
  assert.match(miss.why ?? '', /on https:\/\/github\.com\/o\/r only/);
});

test('a hooks-path override on init, commit or config runs under the shim; a push drops it, so the check still runs (test fixtures, ac7b814 regression)', () => {
  const s = setup();
  const dir = path.join(s.dir, 'fixture');
  // What the test fixtures do in an agent's shell: their own repo, hooks off for speed.
  const fixture = s.sh(s.dir, 'git -c core.hooksPath=/dev/null init -q fixture && cd fixture && echo a > a && git add a && git -c core.hooksPath=/dev/null -c user.name=t -c user.email=t@t commit -qm a && git -c core.hooksPath=/dev/null config user.name T');
  assert.equal(fixture.status, 0, fixture.stderr);
  assert.ok(fs.existsSync(path.join(dir, '.git')));
  // An alias or include defined with -c on an ordinary command is harmless too.
  assert.equal(s.sh(dir, 'git -c alias.st=status -c include.path=/dev/null status -s').status, 0);
  // A push with the override goes through PodCode's check all the same: the override is dropped,
  // so a fast-forward push (what fixtures do) goes, and a force-push is refused by the check.
  const ff = s.sh(s.app, 'echo y > y && git add y && git commit -qm y && git -c init.defaultBranch=main -c core.hooksPath=/dev/null push -q origin main');
  assert.equal(ff.status, 0, ff.stderr);
  s.ok(s.app, 'git reset -q --hard HEAD~1 && echo x > x && git add x && git commit -qm rewritten');
  for (const cmd of ['git -c core.hooksPath=/dev/null push -f origin main', 'git -c core.hooksPath=/dev/null -c user.name=t push -f origin main', 'git config alias.pp push && git -c core.hooksPath=/dev/null pp -f origin main']) {
    const r = s.sh(s.app, cmd);
    assert.notEqual(r.status, 0, cmd);
    assert.match(r.stderr, /PodCode refused/, cmd);
  }
  // The Claude text check matches: a hooks-path mention is refused only next to a push.
  assert.equal(disablesPushGuard('git -c core.hooksPath=/dev/null init -q repo'), null);
  assert.equal(disablesPushGuard('git -c core.hooksPath=/dev/null commit -qm x'), null);
  assert.ok(disablesPushGuard('git -c core.hooksPath=/dev/null push -f origin main'));
});

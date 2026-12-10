import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { checkPushGuard, ensurePushGuard, handPushGuardToRust, installPushGuard, issuePushOverride, redeemPushOverride } from '../server/pushGuard.ts';
import { tempDir } from './helpers.ts';

// ACH-268 (R9a): with rust.json's front door and "process" family on Rust, podcode-core owns the push
// guard's files and the force-push tokens. This server writes none and keeps none: it asks the core's
// keyed /__core/push-guard/ routes, and refuses an approval when the core does not answer.

/** A stand-in for podcode-core's process family: records each call, answers as told. */
async function fakeCore(answer: (route: string, body: Record<string, unknown>) => { status: number; json: unknown }) {
  const calls: { route: string; key: string | undefined; body: Record<string, unknown> }[] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      const route = String(req.url).replace('/__core/push-guard/', '');
      const body = JSON.parse(text || '{}') as Record<string, unknown>;
      calls.push({ route, key: req.headers['x-podcode-user'] as string | undefined, body });
      const reply = answer(route, body);
      res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.json));
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, calls, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
};

test('the guard handed to the core: no file written here, the core told the hooks\' URL and the real git, with the key', async () => {
  const core = await fakeCore(route => (route === 'check' ? { status: 200, json: { restored: ['pre-push'] } } : { status: 404, json: {} }));
  const dir = path.join(tempDir('guard-rust'), 'git-hooks');
  try {
    handPushGuardToRust({ url: core.url, key: 'k'.repeat(64) });
    installPushGuard(dir, { url: 'http://127.0.0.1:4320', realGit: '/usr/bin/git' });
    assert.equal(fs.existsSync(dir), false, 'the core writes the guard, not this server');
    await until(() => core.calls.length === 1);
    assert.deepEqual(core.calls[0], { route: 'check', key: 'k'.repeat(64), body: { url: 'http://127.0.0.1:4320', realGit: '/usr/bin/git', mergeLock: true } }, 'this checkout has scripts/hooks/podcode-merge-lock');
    // Before a turn: asked, not awaited, nothing written here.
    assert.deepEqual(ensurePushGuard(), []);
    await until(() => core.calls.length === 2);
    assert.equal(core.calls[1].route, 'check');
    // The shim's open check route: the core's answer.
    assert.deepEqual(await checkPushGuard(), ['pre-push']);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    handPushGuardToRust(null);
    await core.close();
  }
});

test('an approved force-push gets its token from the core, and a core that does not answer approves nothing', async () => {
  const core = await fakeCore((route, body) => {
    if (route === 'override') return body.branch === 'main' ? { status: 400, json: { error: 'main is never force-pushed.' } } : { status: 200, json: { token: 'a'.repeat(24) } };
    if (route === 'redeem') return body.token === 'a'.repeat(24) ? { status: 200, json: { ok: true } } : { status: 403, json: { ok: false, why: 'not a token PodCode issued' } };
    return { status: 404, json: {} };
  });
  try {
    handPushGuardToRust({ url: core.url, key: 'k'.repeat(64) });
    assert.equal(await issuePushOverride({ branch: 'feature', remotes: ['/tmp/r.git'] }), 'a'.repeat(24));
    assert.deepEqual(core.calls.at(-1), { route: 'override', key: 'k'.repeat(64), body: { branch: 'feature', remotes: ['/tmp/r.git'] } });
    await assert.rejects(issuePushOverride({ branch: 'main', remotes: [] }), /main is never force-pushed/);
    assert.deepEqual(await redeemPushOverride('a'.repeat(24), ' refs/heads/feature(overwrite)', '/tmp/r'), { ok: true });
    assert.deepEqual(await redeemPushOverride('b'.repeat(24), ' refs/heads/feature(overwrite)', '/tmp/r'), { ok: false, why: 'not a token PodCode issued' });
  } finally {
    await core.close();
  }
  // The core gone: no token anywhere, rather than one this server would keep and the core never see.
  await assert.rejects(issuePushOverride({ branch: 'feature', remotes: [] }), (e: Error & { status?: number }) => e.status === 503 && /did not answer, so the force-push could not be approved/.test(e.message));
  assert.deepEqual(await redeemPushOverride('a'.repeat(24), 'refs/heads/feature', '/tmp/r'), { ok: false, why: 'PodCode\'s push check (podcode-core) did not answer' });
  handPushGuardToRust(null);
});

test('the core not answering: this server writes the guard itself, so agents are never left unguarded', async () => {
  const core = await fakeCore(() => ({ status: 404, json: {} }));
  const dir = path.join(tempDir('guard-silent'), 'git-hooks');
  try {
    // A core without the key yet: the front door hands its /__core/ call back here, which has no such route.
    handPushGuardToRust({ url: core.url, key: 'k'.repeat(64) });
    installPushGuard(dir, { url: 'http://127.0.0.1:4320', realGit: '/usr/bin/git' });
    await until(() => fs.existsSync(path.join(dir, 'bin', 'git')));
    assert.ok(fs.existsSync(path.join(dir, 'pre-push')) && fs.existsSync(path.join(dir, 'bin', 'git')));
    fs.writeFileSync(path.join(dir, 'pre-push'), 'exit 0\n');
    assert.deepEqual(await checkPushGuard(), ['pre-push']);
  } finally {
    handPushGuardToRust(null);
    await core.close();
  }
});

test('without the hand-off the guard is written and checked here, as before', async () => {
  handPushGuardToRust(null);
  const dir = path.join(tempDir('guard-ts'), 'git-hooks');
  installPushGuard(dir, { url: 'http://127.0.0.1:4320', realGit: '/usr/bin/git' });
  assert.ok(fs.existsSync(path.join(dir, 'pre-push')));
  fs.writeFileSync(path.join(dir, 'pre-push'), 'exit 0\n');
  assert.deepEqual(await checkPushGuard(), ['pre-push']);
  const token = await issuePushOverride({ branch: 'feature', remotes: ['/tmp/r.git'] });
  assert.match(token, /^[a-f0-9]{24}$/);
  assert.deepEqual(await redeemPushOverride(token, ' refs/heads/feature(overwrite)', '/tmp/r'), { ok: true });
});

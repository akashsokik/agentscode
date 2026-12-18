// Ported from tests/userAuth.test.ts (ACH-256): the user's key on every /api route, browser sign-in and
// the sockets, against any PODCODE_CONTRACT_TARGET. The route sweep reads the routes from routes.json
// (kept equal to the app's by tests/contractRoutes.test.ts), since the server here may be a black box.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { coreKind, start, UNPORTED_ERROR } from './target.ts';

const USER_HEADER = 'x-podcode-user';
const USER_COOKIE = 'podcode_user';
const oracle = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'routes.json'), 'utf8')) as { routes: { method: string; path: string }[]; open: string[] };

test('every /api route needs the key but the open few; with it, none is refused (a new route cannot skip the check)', async () => {
  const t = await start();
  try {
    const refused: string[] = [];
    const unported: string[] = [];
    const open: string[] = [];
    for (const { method, path: route } of oracle.routes) {
      const url = t.base + route.replace(/:(\w+)/g, 'x');
      const init = { method, headers: { 'content-type': 'application/json', Origin: t.base }, body: method === 'GET' || method === 'HEAD' ? undefined : '{}' };
      const without = await fetch(url, init);
      // The key's refusal is marked (WWW-Authenticate: PodCode-User); an open route may still refuse on its own check.
      const keyRefused = without.status === 401 && without.headers.get('www-authenticate') === 'PodCode-User';
      if (oracle.open.includes(`${method} ${route}`)) { open.push(`${method} ${route}`); assert.ok(!keyRefused, `${method} ${route} is open`); }
      else if (!keyRefused) refused.push(`${method} ${route}: ${without.status}`);
      await without.body?.cancel();
      // Another casing of the path never reaches a route without the key (Rhea H1): /API/state, /Api/state.
      for (const variant of [route.replace('/api', '/API'), route.replace('/api', '/Api'), route.toUpperCase()]) {
        const cased = await fetch(t.base + variant.replace(/:(\w+)/gi, 'x'), init);
        if (cased.status !== 401 && cased.status !== 404) refused.push(`${method} ${variant}: ${cased.status}`);
        await cased.body?.cancel();
      }
      const withKey = await fetch(url, { ...init, headers: { ...init.headers, [USER_HEADER]: t.key } });
      assert.notEqual(withKey.headers.get('www-authenticate'), 'PodCode-User', `${method} ${route} with the key`);
      if (withKey.status === 503) {
        const error = await withKey.json() as { error?: string };
        if (error.error === UNPORTED_ERROR) unported.push(`${method} ${route}`);
      } else await withKey.body?.cancel();
    }
    // All app routes need a native handler: none reports an unported route. The four endpoints that
    // lived on the TypeScript side of the old two-process bridge stay unreachable on the Rust core, as
    // routes the app does not have (ACH-596).
    if (coreKind() === 'rust') {
      assert.deepEqual(unported, [], 'no route reports an unported route');
      for (const [method, route] of [['GET', '/api/internal/browser/bridge-token'], ['POST', '/api/internal/machines/x'], ['POST', '/api/internal/refs/x'], ['POST', '/api/internal/work/x']]) {
        const res = await fetch(t.base + route, { method, headers: { 'content-type': 'application/json', Origin: t.base, [USER_HEADER]: t.key }, body: method === 'POST' ? '{}' : undefined });
        assert.equal(res.status, 404, `${method} ${route}`);
        assert.deepEqual(await res.json(), { error: 'Not found.' }, `${method} ${route}`);
      }
    }
    assert.deepEqual(refused, [], 'every other route refuses without the key');
    assert.deepEqual(open.sort(), [...oracle.open].sort(), 'the open routes are exactly the listed ones');
    // A wrong key, a key of the wrong length and the Bearer form all fail.
    for (const headers of [{ [USER_HEADER]: 'f'.repeat(64) }, { [USER_HEADER]: t.key.slice(1) }, { authorization: `Bearer ${t.key}` }]) {
      assert.equal((await fetch(`${t.base}/api/state`, { headers })).status, 401);
    }
  } finally {
    await t.stop();
  }
});

test('browser sign-in never issues a usable cookie or the desktop key; legacy cookies cannot be replayed', async () => {
  const t = await start();
  try {
    const base = t.base;
    assert.equal((await fetch(`${base}/login?code=nope`)).status, 403);
    const code = await t.loginCode();
    const signIn = await fetch(`${base}/login?code=${code}&to=/issues`);
    assert.equal(signIn.status, 200);
    assert.match(signIn.headers.get('set-cookie')!, /Max-Age=0/);
    assert.equal(signIn.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(signIn.headers.get('cache-control'), 'no-store');
    const html = await signIn.text();
    assert.ok(!html.includes(t.key));
    assert.match(html, /serviceWorker.register/);
    assert.match(html, /location.replace\("\/issues"\)/);
    const token = /token: '([a-f0-9]{64})'/.exec(html)![1];
    for (const stolen of [t.key, token]) {
      assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: `${USER_COOKIE}=${stolen}` } })).status, 401);
    }
    assert.equal((await fetch(`${base}/api/state`, { headers: { [USER_HEADER]: token } })).status, 200);
    assert.equal((await fetch(`${base}/login?code=${code}`)).status, 403);
    let last = code;
    for (const to of ['//evil.example', '/\\evil.example', '/\t/evil.example', 'https://evil.example']) {
      last = await t.loginCode(last);
      const again = await fetch(`${base}/login?code=${last}&to=${encodeURIComponent(to)}`);
      assert.match(await again.text(), /location.replace\("\/"\)/);
    }
    const worker = await fetch(`${base}/browser-auth-sw.js`);
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get('content-type')!, /javascript/);
  } finally {
    await t.stop();
  }
});

// ACH-454 with ACH-452: under core=rust the core holds browser sessions and issues /ws's tickets, and
// a terminal's or a browser tab's ticket still comes from TypeScript; a signed-in page gets all three.
test('a signed-in browser\'s session gets socket tickets: /ws\'s opens the app socket once; a terminal\'s and a tab\'s too', async () => {
  const t = await start();
  try {
    const base = t.base;
    const html = await (await fetch(`${base}/login?code=${await t.loginCode()}`)).text();
    const session = /token: '([a-f0-9]{64})'/.exec(html)![1];
    const ticket = (path: string, user: string) => fetch(`${base}/api/auth/socket-ticket`, { method: 'POST', headers: { [USER_HEADER]: user, Origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ path }) });
    assert.equal((await ticket('/ws', 'f'.repeat(64))).status, 401, 'not a session');
    for (const path of ['/ws', '/ws/terminal/t1', '/ws/browser/tab-1']) {
      const answer = await ticket(path, session);
      assert.equal(answer.status, 200, `${path}: ${answer.status}`);
      assert.match(((await answer.json()) as { ticket: string }).ticket, /^[0-9a-f]{64}$/, path);
    }
    const issued = ((await (await ticket('/ws', session)).json()) as { ticket: string }).ticket;
    const open = () => new Promise<'open' | 'refused'>(resolve => {
      const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`, [`podcode-ticket.${issued}`], { headers: { Origin: base } });
      ws.on('open', () => { ws.close(); resolve('open'); });
      ws.on('error', () => resolve('refused'));
    });
    assert.equal(await open(), 'open');
    assert.equal(await open(), 'refused', 'once only');
  } finally {
    await t.stop();
  }
});

test('a used sign-in code prints the next one, for another browser (Rhea L3); health says no window until one signs in', async () => {
  const t = await start();
  try {
    const base = t.base;
    const health = async () => ((await (await fetch(`${base}/api/health`)).json()) as { window: boolean }).window;
    assert.equal(await health(), false, 'no window yet');
    const first = await t.loginCode();
    assert.equal((await fetch(`${base}/login?code=${first}`, { redirect: 'manual' })).status, 200);
    const next = await t.loginCode(first);
    assert.equal((await fetch(`${base}/login?code=${next}`, { redirect: 'manual' })).status, 200, 'the next code works for a second browser');
    assert.equal((await fetch(`${base}/login?code=${first}`, { redirect: 'manual' })).status, 403, 'the first is still used up');
    assert.equal(await health(), false, 'the window flag waits for an authenticated request');
    await fetch(`${base}/api/state`, { headers: { [USER_HEADER]: t.key } });
    assert.equal(await health(), true);
  } finally {
    await t.stop();
  }
});

test('the app socket and terminal sockets need the key too', async () => {
  const t = await start();
  try {
    const host = new URL(t.base).host;
    const open = (url: string, headers: Record<string, string> = {}) => new Promise<'open' | 'refused'>(resolve => {
      // No Origin, like the desktop app's own requests; the Origin rule is tested in websocket.test.ts.
      const ws = new WebSocket(url, { headers });
      ws.on('open', () => { ws.close(); resolve('open'); });
      ws.on('error', () => resolve('refused'));
    });
    assert.equal(await open(`ws://${host}/ws`), 'refused');
    assert.equal(await open(`ws://${host}/ws/terminal/t1`), 'refused');
    assert.equal(await open(`ws://${host}/ws`, { [USER_HEADER]: t.key }), 'open');
    assert.equal(await open(`ws://${host}/ws`, { cookie: `${USER_COOKIE}=${t.key}` }), 'refused');
  } finally {
    await t.stop();
  }
});

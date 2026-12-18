// ACH-596: with the TypeScript server retired (R14), a request a Rust family hands back, or one in the
// lane TypeScript used to answer, ends at the core router or the front door's last answer. In core-only
// mode none may end in a 503 ("core route not ported", "no TypeScript server behind podcode-core"):
// every condition that used to hand a request on is answered as server/app.ts answered it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startRust, type Target } from './target.ts';

const HANDED_ON = /core route not ported|no TypeScript server behind podcode-core/;
const ROUTES = JSON.parse(fs.readFileSync(new URL('./routes.json', import.meta.url), 'utf8')).routes as { method: string; path: string }[];
const EVIL = { Origin: 'https://evil.example' };

async function core(ctx: TestContext): Promise<Target> {
  const t = await startRust();
  ctx.after(() => t.stop());
  await t.api.settings({ superPaused: true });
  return t;
}

/**
 * A request fetch will not make: a GET with a JSON body, or a POST that declares a body larger than it
 * sends (`declared`), which the server answers before reading it. Always settles: on the answer, or on
 * an error or a 10 s timeout, never left waiting on a connection the server closed.
 */
function raw(t: Target, method: string, route: string, body: string, declared?: number): Promise<{ status: number; text: string }> {
  const url = new URL(t.base);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };
    const req = http.request({ host: url.hostname, port: url.port, method, path: route, headers: { 'x-podcode-user': t.key, 'content-type': 'application/json', 'content-length': declared ?? Buffer.byteLength(body) } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => { finish(() => resolve({ status: res.statusCode ?? 0, text })); req.destroy(); });
    });
    const timer = setTimeout(() => { finish(() => reject(new Error(`${method} ${route}: no answer in 10 s`))); req.destroy(); }, 10_000);
    req.on('error', error => finish(() => reject(error)));
    if (declared === undefined) req.end(body);
    else req.flushHeaders();
  });
}

/** One request: its status and body, and never a hand-back's 503. */
async function ask(t: Target, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await t.http(method, route, body, headers);
  assert.ok(res.status !== 503 && !HANDED_ON.test(res.text), `${method} ${route}: ${res.status} ${res.text.slice(0, 200)}`);
  return res;
}

test('every route TypeScript had is answered in Rust, none with a hand-back 503', async ctx => {
  const t = await core(ctx);
  // The usage reads ask the engines' accounts; their stand-ins answer, but the sweep needs no reads.
  const handedOn: string[] = [];
  for (const r of ROUTES.filter(r => !r.path.startsWith('/api/usage/'))) {
    const route = r.path.replace(/:([A-Za-z]+)\*?/g, (_, name: string) => `x${name}`);
    // And with the one trailing slash Express's routing takes (ACH-596: core routes 503'd on it).
    for (const variant of [route, `${route}/`]) {
      const res = await t.http(r.method, variant, r.method === 'GET' || r.method === 'DELETE' ? undefined : {});
      if (res.status === 503 || HANDED_ON.test(res.text)) handedOn.push(`${r.method} ${variant}: ${res.status} ${res.text.slice(0, 120)}`);
    }
  }
  assert.deepEqual(handedOn, [], 'no route ends in a hand-back 503');
});

test('paths and methods no route has, under the lanes TypeScript used to answer, are app.ts\'s 404', async ctx => {
  const t = await core(ctx);
  for (const [method, route] of [['GET', '/api/remote/nope'], ['PUT', '/api/remote'], ['GET', '/api/auth/nope'], ['DELETE', '/api/auth/sessions']]) {
    const res = await ask(t, method, route);
    assert.equal(res.status, 404, `${method} ${route}`);
    assert.deepEqual(res.json, { error: 'Not found.' }, `${method} ${route}`);
  }
  // Its guards come first: without the user's key, the 401.
  const anonymous = await t.http('GET', '/api/remote/nope', undefined, { 'x-podcode-user': '' });
  assert.equal(anonymous.status, 401);
  // A page path no route has, the event stream without its upgrade among them: finalhandler's page.
  for (const route of ['/ws', '/browser-bridge', '/nope']) {
    const res = await ask(t, 'GET', route);
    assert.equal(res.status, 404, route);
    assert.match(res.text, new RegExp(`Cannot GET ${route}`), route);
  }
});

test('a cross-origin write the remote admin routes hand back is localOnly\'s 403', async ctx => {
  const t = await core(ctx);
  for (const [method, route] of [['PATCH', '/api/remote'], ['POST', '/api/remote/pairing'], ['DELETE', '/api/remote/pairing'], ['DELETE', '/api/remote/devices/d1']]) {
    const res = await ask(t, method, route, method === 'DELETE' ? undefined : { enabled: false }, EVIL);
    assert.equal(res.status, 403, `${method} ${route}`);
    assert.deepEqual(res.json, { error: 'Cross-origin request refused.' }, `${method} ${route}`);
  }
  // The push guard's open routes alike (the process family hands a foreign Origin back).
  const guard = await ask(t, 'POST', '/api/push-guard/check', {}, EVIL);
  assert.equal(guard.status, 403);
});

test('the retired /api/internal bridge routes are routes the app does not have', async ctx => {
  const t = await core(ctx);
  for (const [method, route] of [['GET', '/api/internal/browser/bridge-token'], ['POST', '/api/internal/machines/mirror'], ['POST', '/api/internal/refs/read'], ['POST', '/api/internal/work/view']]) {
    const res = await ask(t, method, route, method === 'POST' ? {} : undefined);
    assert.equal(res.status, 404, `${method} ${route}`);
    assert.deepEqual(res.json, { error: 'Not found.' }, `${method} ${route}`);
  }
  // The one a family still answers, the storage source, keeps its answer.
  assert.equal((await ask(t, 'GET', '/api/internal/storage/source')).status, 200);
});

test('notes reads with a query Express read leniently are answered, not handed back', async ctx => {
  const t = await core(ctx);
  const index = await ask(t, 'GET', '/api/refs?view=all');
  assert.equal(index.status, 200, 'the index ignores its query');
  for (const query of ['q=a&q=b&code=ACH', 'q=%zz', 'q=x&other=1', 'code=ACH&code=ALL']) {
    const res = await ask(t, 'GET', `/api/refs/search?${query}`);
    assert.equal(res.status, 200, query);
    assert.ok(Array.isArray(res.json.hits), query);
  }
  const detail = await ask(t, 'GET', '/api/refs/ALL-D1?x=1');
  assert.equal(detail.status, 404, 'a detail ignores its query');
  assert.deepEqual(detail.json, { error: 'There is no note or decision ALL-D1.' });
  const bad = await ask(t, 'GET', '/api/refs/not-an-id?x=1');
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.json, { error: 'Give an id such as ACH-D7.' });
});

test('pull request reads with a query the family could not parse are answered', async ctx => {
  const t = await core(ctx);
  const list = await ask(t, 'GET', '/api/github/prs?refresh=%ff');
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.json.pullRequests));
  const detail = await ask(t, 'GET', '/api/github/prs/detail?repo=%ff&number=1');
  assert.equal(detail.status, 400);
  assert.deepEqual(detail.json, { error: 'Give a repo (owner/name) and a pull request number.' });
});

test('storage reads and refreshes the family handed back are answered as app.ts and express.json did', async ctx => {
  const t = await core(ctx);
  // fetch sends no GET body: the request as a client that does would send it.
  const withBody = await raw(t, 'GET', '/api/storage', '{"ignored":true}');
  assert.equal(withBody.status, 200, `a GET with a body: the route ignores it (${withBody.text.slice(0, 200)})`);
  assert.doesNotMatch(withBody.text, HANDED_ON);
  const encoded = await ask(t, 'POST', '/api/storage/refresh', {}, { 'content-encoding': 'br' });
  assert.equal(encoded.status, 415);
  assert.deepEqual(encoded.json, { error: 'unsupported content encoding "br"' });
  const foreign = await ask(t, 'POST', '/api/storage/refresh', {}, EVIL);
  assert.equal(foreign.status, 403);
  // express.json's 2 MB limit, from the declared length: answered before the body is sent.
  const big = await raw(t, 'POST', '/api/storage/refresh', '', 3 * 1024 * 1024);
  assert.equal(big.status, 413, big.text.slice(0, 200));
  assert.deepEqual(JSON.parse(big.text), { error: 'request entity too large' });
});

test('the families whose hand-backs reach a core route still end there: entries, work, a project removed', async ctx => {
  const t = await core(ctx);
  const web = await t.api.addProject({ path: t.dir('web') });
  const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: web.id, worktree: false });
  for (const query of ['from=a%20b', 'x[y]=1']) assert.equal((await ask(t, 'GET', `/api/agents/${ada.id}/entries?${query}`)).status, 200, query);
  assert.equal((await ask(t, 'GET', '/api/agents/nobody/entries?from=a%20b')).status, 404);
  assert.equal((await ask(t, 'GET', '/api/work')).status, 200);
  // A paired machine's project no paired machine takes: a project this Mac does not have.
  const remote = await ask(t, 'POST', '/api/terminals', { projectId: 'mach_0123456789ab--p1' });
  assert.equal(remote.status, 404);
  assert.deepEqual(remote.json, { error: 'No project with that id.' });
  // The entries and a lead's pick with a trailing slash reach their routes.
  assert.equal((await ask(t, 'GET', `/api/agents/${ada.id}/entries/`)).status, 200);
  assert.equal((await ask(t, 'PATCH', `/api/projects/${web.id}/lead/`, {})).status, 400);
  const empty = await t.api.addProject({ path: t.dir('empty') });
  assert.equal((await ask(t, 'DELETE', `/api/projects/${empty.id}`)).status, 204, 'the terminals family hands a project removal to the core');
  // A usage read whatever the engine's executable: the family never hands it on under core=rust.
  fs.rmSync(path.join(t.run, 'bin', 'agy'), { force: true });
  await ask(t, 'GET', '/api/usage/antigravity/read');
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { createApp, createServer } from '../server/app.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { isOpenRoute, OPEN_ROUTES, USER_COOKIE, USER_HEADER, UserKey } from '../server/userAuth.ts';
import { tempDir } from './helpers.ts';

// The user's key to PodCode's API (issue 4fc2ba28): a process on this Mac without it (an agent's
// shell running curl) gets 401 on every route but the few with their own check.

function boot(key = new UserKey()) {
  const dir = tempDir('user-auth');
  const store = new Store(path.join(dir, 'data'));
  store.load();
  const hub = new Hub();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine });
  manager.init();
  return { key, manager, hub };
}

async function listen(server: { listen(port: number, host: string): unknown; address(): unknown; once(event: string, cb: () => void): unknown }) {
  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('every /api route needs the key but the open few; with it, none is refused (a new route cannot skip the check)', async () => {
  const { key, manager } = boot();
  const app = createApp(manager, undefined, undefined, key);
  // A route can be registered under several paths (an array); a pattern that is not a string would escape this walk, so there must be none.
  const layers = (app as unknown as { router: { stack: { route?: { path: unknown; methods: Record<string, boolean> } }[] } }).router.stack.filter(layer => layer.route);
  const paths = (p: unknown): unknown[] => (Array.isArray(p) ? p : [p]);
  assert.deepEqual(layers.flatMap(l => paths(l.route!.path)).filter(p => typeof p !== 'string'), [], 'every route path is a string');
  const routes = layers.flatMap(layer => paths(layer.route!.path).filter((p): p is string => typeof p === 'string' && p.startsWith('/api'))
    .flatMap(p => Object.keys(layer.route!.methods).map(method => ({ method: method.toUpperCase(), path: p }))));
  assert.ok(routes.length > 60, `found ${routes.length} routes`);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const refused: string[] = [];
    const open: string[] = [];
    for (const { method, path: route } of routes) {
      const url = base + route.replace(/:(\w+)/g, 'x');
      const init = { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' || method === 'HEAD' ? undefined : '{}' };
      const without = await fetch(url, init);
      // The key's refusal is marked (WWW-Authenticate: PodCode-User); an open route may still refuse on its own check.
      const keyRefused = without.status === 401 && without.headers.get('www-authenticate') === 'PodCode-User';
      if (isOpenRoute(method, route)) { open.push(`${method} ${route}`); assert.ok(!keyRefused, `${method} ${route} is open`); }
      else if (!keyRefused) refused.push(`${method} ${route}: ${without.status}`);
      await without.body?.cancel();
      // Another casing of the path never reaches a route without the key (Rhea H1): /API/state, /Api/state.
      for (const variant of [route.replace('/api', '/API'), route.replace('/api', '/Api'), route.toUpperCase()]) {
        const cased = await fetch(base + variant.replace(/:(\w+)/gi, 'x'), init);
        if (cased.status !== 401 && cased.status !== 404) refused.push(`${method} ${variant}: ${cased.status}`);
        await cased.body?.cancel();
      }
      const withKey = await fetch(url, { ...init, headers: { ...init.headers, [USER_HEADER]: key.token } });
      assert.notEqual(withKey.headers.get('www-authenticate'), 'PodCode-User', `${method} ${route} with the key`);
      await withKey.body?.cancel();
    }
    assert.deepEqual(refused, [], 'every other route refuses without the key');
    assert.deepEqual(open.sort(), OPEN_ROUTES.filter(r => r.includes(' /api/')).sort(), 'the open routes are exactly the listed ones');
    // A wrong key, a key of the wrong length and the Bearer form all fail.
    for (const headers of [{ [USER_HEADER]: 'f'.repeat(64) }, { [USER_HEADER]: key.token.slice(1) }, { authorization: `Bearer ${key.token}` }]) {
      assert.equal((await fetch(`${base}/api/state`, { headers })).status, 401);
    }
    // Health tells a script only that the server answers, how many agents are busy and how many of
    // those only wait for the user's answer to a question (ACH-117), how many messages wait behind
    // their turns (ACH-103), how many are held for the SuperAgent by its own limits (ACH-119), and
    // whether a window has signed in this run (the key hand-off worked; Rhea M2). The walk above used the key.
    assert.deepEqual(await (await fetch(`${base}/api/health`)).json(), { ok: true, busyAgents: 0, askingUser: 0, queued: 0, held: 0, window: true });
    // Agents' tool calls keep their own check (a Bearer comms token), never the user's key.
    const comms = await fetch(`${base}/api/comms`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer nope' }, body: JSON.stringify({ tool: 'list_agents', args: {} }) });
    assert.notEqual(comms.headers.get('www-authenticate'), 'PodCode-User', 'judged by its own Bearer check');
  } finally { server.close(); }
});

test('browser sign-in never issues a usable cookie or the desktop key; legacy cookies cannot be replayed', async () => {
  const { key, manager } = boot();
  const server = createApp(manager, undefined, undefined, key).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/login?code=nope`)).status, 403);
    const code = key.newLoginCode();
    const signIn = await fetch(`${base}/login?code=${code}&to=/issues`);
    assert.equal(signIn.status, 200);
    assert.match(signIn.headers.get('set-cookie')!, /Max-Age=0/);
    assert.equal(signIn.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(signIn.headers.get('cache-control'), 'no-store');
    const html = await signIn.text();
    assert.ok(!html.includes(key.token));
    assert.match(html, /serviceWorker.register/);
    assert.match(html, /location.replace\("\/issues"\)/);
    const token = /token: '([a-f0-9]{64})'/.exec(html)![1];
    for (const stolen of [key.token, token]) {
      assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: `${USER_COOKIE}=${stolen}` } })).status, 401);
    }
    assert.equal((await fetch(`${base}/api/state`, { headers: { [USER_HEADER]: token } })).status, 200);
    assert.equal((await fetch(`${base}/login?code=${code}`)).status, 403);
    for (const to of ['//evil.example', '/\\evil.example', '/\t/evil.example', 'https://evil.example']) {
      const again = await fetch(`${base}/login?code=${key.newLoginCode()}&to=${encodeURIComponent(to)}`);
      assert.match(await again.text(), /location.replace\("\/"\)/);
    }
    const worker = await fetch(`${base}/browser-auth-sw.js`);
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get('content-type')!, /javascript/);
  } finally { server.close(); }
});

test('a used sign-in code prints the next one, for another browser (Rhea L3); health says no window until one signs in', async () => {
  const { key, manager } = boot();
  const printed: string[] = [];
  key.onLoginUsed = () => printed.push(key.newLoginCode());
  const server = createApp(manager, undefined, undefined, key).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal(((await (await fetch(`${base}/api/health`)).json()) as { window: boolean }).window, false, 'no window yet');
    const first = key.newLoginCode();
    assert.equal((await fetch(`${base}/login?code=${first}`, { redirect: 'manual' })).status, 200);
    assert.equal(printed.length, 1);
    assert.equal((await fetch(`${base}/login?code=${printed[0]}`, { redirect: 'manual' })).status, 200, 'the next code works for a second browser');
    assert.equal((await fetch(`${base}/login?code=${first}`, { redirect: 'manual' })).status, 403, 'the first is still used up');
    assert.equal(((await (await fetch(`${base}/api/health`)).json()) as { window: boolean }).window, false, 'the window flag waits for an authenticated request');
    await fetch(`${base}/api/state`, { headers: { [USER_HEADER]: key.token } });
    assert.equal(((await (await fetch(`${base}/api/health`)).json()) as { window: boolean }).window, true);
  } finally { server.close(); }
});

test('the app socket and terminal sockets need the key too', async () => {
  const { key, manager, hub } = boot();
  const server = createServer(manager, hub, { auth: key });
  const host = await listen(server);
  const open = (url: string, headers: Record<string, string> = {}) => new Promise<'open' | 'refused'>(resolve => {
    // No Origin, like the desktop app's own requests; the Origin rule is tested in websocket.test.ts.
    const ws = new WebSocket(url, { headers });
    ws.on('open', () => { ws.close(); resolve('open'); });
    ws.on('error', () => resolve('refused'));
  });
  try {
    assert.equal(await open(`ws://${host}/ws`), 'refused');
    assert.equal(await open(`ws://${host}/ws/terminal/t1`), 'refused');
    assert.equal(await open(`ws://${host}/ws`, { [USER_HEADER]: key.token }), 'open');
    assert.equal(await open(`ws://${host}/ws`, { cookie: `${USER_COOKIE}=${key.token}` }), 'refused');
  } finally { server.close(); }
});

test('an API made without a key refuses everything rather than being open', async () => {
  const { manager } = boot();
  const server = createApp(manager).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    assert.equal((await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/state`)).status, 401);
  } finally { server.close(); }
});

test('browser sessions expire; socket tickets are short-lived, single-use, path and Origin bound', () => {
  const key = new UserKey();
  const session = key.newBrowserSession();
  assert.equal(key.allows({ [USER_HEADER]: session }), true);
  const ticket = key.socketTicket('/ws', 'http://127.0.0.1:5174');
  assert.equal(key.redeemSocketTicket(ticket, '/ws/terminal/x', 'http://127.0.0.1:5174'), false);
  assert.equal(key.redeemSocketTicket(ticket, '/ws', 'http://127.0.0.1:9999'), false);
  assert.equal(key.redeemSocketTicket(ticket, '/ws', undefined), false);
  assert.equal(key.redeemSocketTicket(ticket, '/ws', 'http://127.0.0.1:5174'), true);
  assert.equal(key.redeemSocketTicket(ticket, '/ws', 'http://127.0.0.1:5174'), false);
  const expires = key.socketTicket('/ws', 'http://localhost:5174');
  const now = Date.now;
  try {
    Date.now = () => now() + 12 * 60 * 60 * 1000 + 1;
    assert.equal(key.allows({ [USER_HEADER]: session }), false);
    assert.equal(key.redeemSocketTicket(expires, '/ws', 'http://localhost:5174'), false);
    assert.equal(key.allows({ [USER_HEADER]: key.token }), true, 'Electron run key is unchanged');
  } finally { Date.now = now; }
});

// Real browser regression: SW interception matters for native image loads/navigation as well
// as fetch. Chrome is optional on CI; set PODCODE_TEST_CHROME to a Chromium executable there.
test('Chromium: origin-scoped browser login, reload, images, downloads, sockets and hostile cross-port replay', async t => {
  const { existsSync, readFileSync } = await import('node:fs');
  const { spawn } = await import('node:child_process');
  const http = await import('node:http');
  const chrome = process.env.PODCODE_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!existsSync(chrome)) { t.skip('Set PODCODE_TEST_CHROME to run real Chromium coverage'); return; }
  const { key, manager, hub } = boot();
  const app = createApp(manager, undefined, undefined, key);
  // Isolated synthetic subresources behind the same API middleware as real attachments/downloads.
  app.get('/api/test-image', (_req, res) => res.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'));
  app.get('/api/test-download', (_req, res) => res.type('text/plain').send('private download'));
  app.get('/signed-in', (_req, res) => res.type('html').send('<!doctype html><title>signed-in</title>'));
  // Move test-only resources before createApp's final /api 404 handler.
  const stack = (app as any).router.stack;
  const resources = stack.splice(-3);
  stack.splice(-2, 0, ...resources);
  const observed: { url: string; auth: string | undefined; site: string | undefined }[] = [];
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/')) observed.push({ url: req.url, auth: req.headers[USER_HEADER] as string | undefined, site: req.headers['sec-fetch-site'] as string | undefined });
    app(req, res);
  });
  const host = await listen(server);
  const base = `http://${host}`;
  // Separate isolated socket server exercises real upgrade code, with the same session authority.
  const sockets = createServer(manager, hub, { auth: key });
  await listen(sockets);
  // Share its upgrade implementation with the isolated page server.
  server.on('upgrade', (req, socket, head) => sockets.emit('upgrade', req, socket, head));
  let capturedCookie = '';
  const hostile = http.createServer((req, res) => {
    capturedCookie = req.headers.cookie ?? '';
    if (req.url?.startsWith('/redirect?')) {
      res.writeHead(302, { Location: `${base}/api/test-download?probe=${new URL(req.url, base).searchParams.get('probe')}` });
      res.end(); return;
    }
    if (req.url?.startsWith('/opener?')) {
      const probe = new URL(req.url, base).searchParams.get('probe');
      res.end(`<!doctype html><title>hostile popup</title><script>opener.location = ${JSON.stringify(`${base}/api/test-download?probe=${probe}`)};</script>`);
      return;
    }
    res.end('<!doctype html><title>untrusted</title>');
  });
  const hostileHost = await listen(hostile);
  // Vite's relevant behavior: serve the public worker on the page origin, proxy /login,
  // /api and socket upgrades to the API. Use an ephemeral port, never a live Vite process.
  const proxy = http.createServer((req, res) => {
    if (req.url === '/browser-auth-sw.js') {
      res.setHeader('Content-Type', 'application/javascript');
      res.end(readFileSync(new URL('../public/browser-auth-sw.js', import.meta.url)));
      return;
    }
    const upstream = http.request(`${base}${req.url}`, { method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode!, response.headers); response.pipe(res);
    });
    upstream.on('error', () => { res.statusCode = 502; res.end(); });
    req.pipe(upstream);
  });
  proxy.on('upgrade', (req, socket, head) => sockets.emit('upgrade', req, socket, head));
  const proxyHost = await listen(proxy);

  const profile = tempDir('auth-chromium-profile');
  const child = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let cdp: WebSocket | undefined;
  try {
    const active = path.join(profile, 'DevToolsActivePort');
    for (let n = 0; !existsSync(active) && n < 200; n++) await new Promise(r => setTimeout(r, 50));
    assert.ok(existsSync(active), 'Chromium debugging endpoint started');
    const port = readFileSync(active, 'utf8').split('\n')[0];
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json() as { webSocketDebuggerUrl: string };
    cdp = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => { cdp!.once('open', resolve); cdp!.once('error', reject); });
    let id = 0;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    cdp.on('message', raw => {
      const msg = JSON.parse(String(raw));
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error))); else waiter.resolve(msg.result);
    });
    const command = (method: string, params = {}): Promise<any> => new Promise((resolve, reject) => {
      const request = ++id; pending.set(request, { resolve, reject }); cdp!.send(JSON.stringify({ id: request, method, params }));
    });
    const evaluate = async (expression: string) => {
      const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const waitFor = async (expression: string) => {
      for (let n = 0; n < 200; n++) {
        try { if (await evaluate(expression)) return; } catch { /* navigation changes execution context */ }
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error(`Browser did not reach ${expression}; ${await evaluate('document.body.innerText')}`);
    };
    await command('Page.navigate', { url: `${base}/login?code=${key.newLoginCode()}&to=/signed-in` });
    await waitFor("location.pathname === '/signed-in' && !!navigator.serviceWorker.controller");
    assert.equal(await evaluate("fetch('/api/state').then(r => r.status)"), 200);
    assert.equal(await evaluate("new Promise(resolve => { const i = new Image(); i.onload = () => resolve(true); i.onerror = () => resolve(false); i.src = '/api/test-image'; })"), true);
    // Native navigation/new-tab download path: not a JS fetch with manual headers.
    assert.equal(await evaluate("new Promise(resolve => { const f = document.createElement('iframe'); f.src = '/api/test-download'; f.onload = () => resolve(f.contentDocument.body.innerText); document.body.append(f); })"), 'private download');
    await command('Page.reload');
    await waitFor("location.pathname === '/signed-in' && !!navigator.serviceWorker.controller");
    assert.equal(await evaluate("fetch('/api/state').then(r => r.status)"), 200, 'worker session survives reload');
    await evaluate("setTimeout(() => { location.href = '/api/test-download'; }, 0); true");
    await waitFor("document.body.innerText === 'private download'");
    // Browser reload carries no fresh initiating-document evidence. Do not
    // recover trust from the API document being replaced.
    const beforeReload = observed.length;
    await command('Page.reload');
    await waitFor("document.body.innerText.includes('not signed in')");
    assert.ok(observed.slice(beforeReload).some(r => r.url === '/api/test-download'));
    assert.ok(observed.slice(beforeReload).every(r => r.auth === undefined), 'ambiguous API reload receives no auth');
    await command('Page.navigate', { url: `${base}/signed-in` });
    await waitFor("location.pathname === '/signed-in' && !!navigator.serviceWorker.controller");
    const issued = await evaluate("fetch('/api/auth/socket-ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '/ws' }) }).then(r => r.json())");
    assert.match(issued.ticket, /^[a-f0-9]{64}$/);
    const openTicket = (ticket: string) => evaluate(`new Promise(resolve => { const ws = new WebSocket('ws://${host}/ws', 'podcode-ticket.${ticket}'); ws.onopen = () => { ws.close(); resolve(true); }; ws.onerror = () => resolve(false); })`);
    assert.equal(await openTicket(issued.ticket), true, 'browser socket accepts minted protocol ticket');
    assert.equal(await openTicket(issued.ticket), false, 'socket ticket cannot be replayed');
    await command('Page.navigate', { url: `http://${hostileHost}/` });
    await waitFor("document.title === 'untrusted'");
    assert.equal(capturedCookie, '', 'untrusted same-host server receives no browser credential');
    assert.equal(await evaluate("indexedDB.databases().then(d => d.some(x => x.name === 'podcode-browser-auth'))"), false, 'storage is port isolated');
    assert.equal(await evaluate(`fetch('${base}/api/state').then(r => r.status).catch(() => 'blocked')`), 'blocked', 'hostile origin cannot read API');
    assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: capturedCookie } })).status, 401, 'server cannot replay collected cookies');
    // CORS unreadability is insufficient: destination workers intercept incoming
    // navigations too. Assert what the API actually RECEIVED, before auth middleware.
    const assertUnauthenticated = async (probe: string, hostileMetadata = true) => {
      for (let n = 0; n < 200 && !observed.some(r => r.url.includes(`probe=${probe}`)); n++) await new Promise(r => setTimeout(r, 50));
      const requests = observed.filter(r => r.url.includes(`probe=${probe}`));
      assert.ok(requests.length, `${probe} reached API (not merely CORS-blocked)`);
      assert.ok(requests.every(r => r.auth === undefined), `${probe}: server must receive NO auth: ${JSON.stringify(requests)}`);
      if (hostileMetadata) assert.ok(requests.every(r => r.site !== 'same-origin'), `${probe}: original hostile metadata is not laundered`);
    };
    for (const redirected of [false, true]) {
      const probe = redirected ? 'hostile-iframe-redirect' : 'hostile-iframe';
      const url = redirected ? `http://${hostileHost}/redirect?probe=${probe}` : `${base}/api/test-download?probe=${probe}`;
      await evaluate(`new Promise(resolve => { const f = document.createElement('iframe'); f.onload = () => resolve(true); f.src = ${JSON.stringify(url)}; document.body.append(f); })`);
      await assertUnauthenticated(probe);
    }
    for (const redirected of [false, true]) {
      const probe = redirected ? 'hostile-top-redirect' : 'hostile-top';
      const url = redirected ? `http://${hostileHost}/redirect?probe=${probe}` : `${base}/api/test-download?probe=${probe}`;
      // Use a real hostile document navigation, not CDP's browser-initiated navigation.
      await evaluate(`setTimeout(() => { location.href = ${JSON.stringify(url)}; }, 0); true`);
      await assertUnauthenticated(probe);
      await command('Page.navigate', { url: `http://${hostileHost}/` });
      await waitFor("document.title === 'untrusted'");
    }

    await command('Page.navigate', { url: `${base}/signed-in` });
    await waitFor("location.pathname === '/signed-in' && !!navigator.serviceWorker.controller");
    assert.equal(await evaluate("fetch('/api/state').then(r => r.status)"), 200, 'returning to trusted origin still works');
    // A signed-in page opens an unrelated-origin popup. That popup can navigate
    // its trusted opener, but the replaced destination is NOT the initiator.
    const popup = await command('Runtime.evaluate', {
      expression: `!!window.open('http://${hostileHost}/opener?probe=hostile-opener', '_blank')`,
      userGesture: true, returnByValue: true,
    });
    assert.equal(popup.result.value, true, 'hostile popup was actually opened');
    await assertUnauthenticated('hostile-opener');
    await waitFor("location.search === '?probe=hostile-opener'");
    await command('Page.navigate', { url: `${base}/signed-in` });
    await waitFor("location.pathname === '/signed-in' && !!navigator.serviceWorker.controller");
    // Even a trusted destination cannot authorize a navigation whose original
    // referrer was suppressed. Explicit normal links/images above still work.
    await evaluate("const a = document.createElement('a'); a.href = '/api/test-download?probe=no-referrer'; a.referrerPolicy = 'no-referrer'; document.body.append(a); a.click(); true");
    await assertUnauthenticated('no-referrer', false);

    await command('Page.navigate', { url: `http://${proxyHost}/login?code=${key.newLoginCode()}&to=/signed-in` });
    await waitFor("location.pathname === '/signed-in' && !!navigator.serviceWorker.controller");
    assert.equal(await evaluate("fetch('/api/state').then(r => r.status)"), 200, 'Vite-style proxy login and fetch');
    assert.equal(await evaluate("new Promise(resolve => { const i = new Image(); i.onload = () => resolve(true); i.onerror = () => resolve(false); i.src = '/api/test-image'; })"), true, 'Vite-style native image');
    assert.equal(await evaluate(`fetch('/api/auth/socket-ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '/ws' }) }).then(r => r.json()).then(({ ticket }) => new Promise(resolve => { const ws = new WebSocket('ws://${proxyHost}/ws', 'podcode-ticket.' + ticket); ws.onopen = () => { ws.close(); resolve(true); }; ws.onerror = () => resolve(false); }))`), true, 'Vite-style socket upgrade');

  } finally {
    cdp?.close(); child.kill();
    server.closeAllConnections(); server.close(); sockets.close(); hostile.closeAllConnections(); hostile.close(); proxy.closeAllConnections(); proxy.close();
  }
});

test('ACH-129: worker and app shell work in dot-directories, and shell cannot be framed off-origin', async () => {
  const fs = await import('node:fs');
  const { key, manager, hub } = boot();
  const dist = path.join(tempDir('auth-shell'), '.hidden', 'dist');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>PodCode</title>');
  const server = createServer(manager, hub, { auth: key, distDir: dist });
  const host = await listen(server);
  try {
    const worker = await fetch(`http://${host}/browser-auth-sw.js`);
    assert.equal(worker.status, 200, 'worker serves even when the checkout is in a dot-directory');
    assert.match(await worker.text(), /self.addEventListener/);
    for (const route of ['/', '/index.html', '/issues']) {
      const shell = await fetch(`http://${host}${route}`);
      assert.equal(shell.status, 200);
      assert.match(await shell.text(), /<title>PodCode/);
      assert.equal(shell.headers.get('content-security-policy'), "frame-ancestors 'self'");
    }
  } finally { server.close(); }
});

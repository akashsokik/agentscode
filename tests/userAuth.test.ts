import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
import { launchChrome, type ChromeHandle } from '../scripts/capture-kit/chrome.ts';
import { connect, type Browser } from '../scripts/capture-kit/cdp.ts';

await ensureRustTestBinaries();

// The user's key to PodCode's API (issue 4fc2ba28): a process on this Mac without it (an agent's
// shell running curl) gets 401 on every route but the few with their own check.
// ACH-556 (R14 final): what this file still holds runs against the Rust core alone. The route sweep,
// the sign-in page, the next sign-in code and the sockets' key are tests/contract/userAuth.test.ts
// (this file's port, ACH-256); sessions, tickets and a core with no key are podcode-core's own tests.
// fixtures/r14-reference/ach556-ledger.json maps every original assertion.

const USER_HEADER = 'x-podcode-user';
const oracle = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'contract', 'routes.json'), 'utf8')) as { routes: { method: string; path: string }[]; open: string[] };

async function listen(server: { listen(port: number, host: string): unknown; address(): unknown; once(event: string, cb: () => void): unknown }) {
  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('the route list is the app\'s; health says only what a script may know; an agent\'s tool call is judged by its own check', async () => {
  const t = await startRust();
  try {
    const base = t.base;
    // The sweep itself (every route without the key, in other casings, and with it) is
    // tests/contract/userAuth.test.ts, over these same routes.
    assert.ok(oracle.routes.length > 60, `found ${oracle.routes.length} routes`);
    await fetch(`${base}/api/state`, { headers: { [USER_HEADER]: t.key } });
    // Health tells a script only that the server answers, how many agents are busy and how many of
    // those only wait for the user's answer to a question (ACH-117), how many messages wait behind
    // their turns (ACH-103), how many are held for the SuperAgent by its own limits (ACH-119), and
    // whether a window has signed in this run (the key hand-off worked; Rhea M2), and the window's last
    // uncaught renderer error (ACH-201; none without a desktop app). The request above used the key.
    assert.deepEqual(await (await fetch(`${base}/api/health`)).json(), { ok: true, busyAgents: 0, askingUser: 0, queued: 0, held: 0, window: true, rendererError: null });
    // Agents' tool calls keep their own check (a Bearer comms token), never the user's key.
    const comms = await fetch(`${base}/api/comms`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer nope' }, body: JSON.stringify({ tool: 'list_agents', args: {} }) });
    assert.notEqual(comms.headers.get('www-authenticate'), 'PodCode-User', 'judged by its own Bearer check');
  } finally { await t.stop(); }
});

// Real browser regression: SW interception matters for native image loads/navigation as well
// as fetch. Chrome is optional on CI; set PODCODE_TEST_CHROME to a Chromium executable there.
test('Chromium: origin-scoped browser login, reload, images, downloads, sockets and hostile cross-port replay', async t => {
  const { existsSync, readFileSync } = fs;
  const chrome = process.env.PODCODE_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!existsSync(chrome)) { t.skip('Set PODCODE_TEST_CHROME to run real Chromium coverage'); return; }
  const target = await startRust();
  const core = new URL(target.base);
  let lastCode = '';
  const nextCode = async () => (lastCode = await target.loginCode(lastCode || undefined));
  // The page's origin is this server: it notes what each /api request carried, then hands it to the
  // Rust core. Three test-only resources sit behind the core's own check of the same request's
  // credentials (the old test put them behind the API middleware): signed in, they answer; else the
  // core's own refusal goes back.
  const observed: { url: string; auth: string | undefined; site: string | undefined }[] = [];
  const toCore = (req: http.IncomingMessage, res: http.ServerResponse, url = req.url!) => {
    const upstream = http.request({ host: core.hostname, port: core.port, path: url, method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode!, response.headers); response.pipe(res);
    });
    upstream.on('error', () => { res.statusCode = 502; res.end(); });
    req.pipe(upstream);
  };
  const guarded = (req: http.IncomingMessage, res: http.ServerResponse, send: () => void) => {
    const probe = http.request({ host: core.hostname, port: core.port, path: '/api/state', method: 'GET', headers: { ...req.headers, 'content-length': '0' } }, response => {
      if (response.statusCode === 200) { response.resume(); send(); return; }
      res.writeHead(response.statusCode!, response.headers); response.pipe(res);
    });
    probe.on('error', () => { res.statusCode = 502; res.end(); });
    probe.end();
  };
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/')) observed.push({ url: req.url, auth: req.headers[USER_HEADER] as string | undefined, site: req.headers['sec-fetch-site'] as string | undefined });
    const route = (req.url ?? '').split('?')[0];
    if (route === '/api/test-image') return guarded(req, res, () => { res.setHeader('Content-Type', 'image/svg+xml'); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'); });
    if (route === '/api/test-download') return guarded(req, res, () => { res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end('private download'); });
    if (route === '/signed-in') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end('<!doctype html><title>signed-in</title>'); return; }
    toCore(req, res);
  });
  // A socket upgrade goes to the core as it came: the handshake's Host and Origin are the page's.
  const tunnel = (req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    const upstream = net.connect(Number(core.port), core.hostname, () => {
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(req.headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  };
  server.on('upgrade', tunnel);
  const host = await listen(server);
  const base = `http://${host}`;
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
  proxy.on('upgrade', (req, socket, head) => tunnel(req, socket, head));
  const proxyHost = await listen(proxy);

  let chromeProcess: ChromeHandle | undefined;
  let browser: Browser | undefined;
  try {
    // ACH-291: all CDP calls are bounded, and failed setup still closes the isolated Chrome group.
    chromeProcess = await launchChrome({ chromePath: chrome, timeoutMs: 60_000, extraArgs: ['--no-sandbox', '--disable-gpu'] });
    browser = await connect(chromeProcess.wsUrl, 60_000);
    const page = await browser.newPage();
    const command = page.send<any>;
    const evaluate = page.eval<any>;
    const waitFor = async (expression: string) => {
      // A slow/failed CDP call consumes this deadline too, rather than getting 200 full call budgets.
      for (const until = Date.now() + 30_000; Date.now() < until;) {
        try { if (await evaluate(expression)) return; } catch { /* navigation changes execution context */ }
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error(`Browser did not reach ${expression}; ${await evaluate('document.body.innerText')}`);
    };
    await command('Page.navigate', { url: `${base}/login?code=${await nextCode()}&to=/signed-in` });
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

    await command('Page.navigate', { url: `http://${proxyHost}/login?code=${await nextCode()}&to=/signed-in` });
    await waitFor("location.pathname === '/signed-in' && !!navigator.serviceWorker.controller");
    assert.equal(await evaluate("fetch('/api/state').then(r => r.status)"), 200, 'Vite-style proxy login and fetch');
    assert.equal(await evaluate("new Promise(resolve => { const i = new Image(); i.onload = () => resolve(true); i.onerror = () => resolve(false); i.src = '/api/test-image'; })"), true, 'Vite-style native image');
    assert.equal(await evaluate(`fetch('/api/auth/socket-ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '/ws' }) }).then(r => r.json()).then(({ ticket }) => new Promise(resolve => { const ws = new WebSocket('ws://${proxyHost}/ws', 'podcode-ticket.' + ticket); ws.onopen = () => { ws.close(); resolve(true); }; ws.onerror = () => resolve(false); }))`), true, 'Vite-style socket upgrade');


  } finally {
    browser?.close();
    await chromeProcess?.close();
    server.closeAllConnections(); server.close(); hostile.closeAllConnections(); hostile.close(); proxy.closeAllConnections(); proxy.close();
    await target.stop();
  }
});

test('ACH-129: worker and app shell work in dot-directories, and shell cannot be framed off-origin', async () => {
  // The built app in a dot-directory; the worker is the checkout's own public/ file.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-auth-shell-'));
  const dist = path.join(root, '.hidden', 'dist');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>PodCode</title>');
  const t = await startRust({ assets: { dist, public: path.join(import.meta.dirname, '..', 'public'), demos: path.join(import.meta.dirname, '..', 'docs', 'demos') } });
  try {
    const host = new URL(t.base).host;
    const worker = await fetch(`http://${host}/browser-auth-sw.js`);
    assert.equal(worker.status, 200, 'worker serves even when the checkout is in a dot-directory');
    assert.match(await worker.text(), /self.addEventListener/);
    for (const route of ['/', '/index.html', '/issues']) {
      const shell = await fetch(`http://${host}${route}`);
      assert.equal(shell.status, 200);
      assert.match(await shell.text(), /<title>PodCode/);
      assert.equal(shell.headers.get('content-security-policy'), "frame-ancestors 'self'");
    }
  } finally {
    await t.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

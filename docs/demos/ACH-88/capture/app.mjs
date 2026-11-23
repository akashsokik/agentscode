// Drives the real app from a vite build with mocked data (ACH-88): Chrome's Fetch interception
// serves the build at http://podcode.test and answers /api from fixture.mjs; a stand-in WebSocket
// hands the page the snapshot. No PodCode server runs, and nothing listens on 4320.
import fs from 'node:fs';
import path from 'node:path';
import { connect } from './cdp.mjs';
import { CLOCK, entries, snapshot } from './fixture.mjs';

export const ORIGIN = 'https://podcode.test'; // secure, so BarcodeDetector exists
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };

/** The mock's state for one scenario; handlers read it at request time. */
export const mock = { remote: null, machines: [], localNetwork: 'granted', pairing: null, refuse: new Set(), addError: null, calls: [] };

function answer(method, url, body) {
  const p = url.pathname;
  mock.calls.push(`${method} ${p}`);
  const json = (status, data) => ({ status, data });
  if (p === '/api/remote' && method === 'GET') return json(200, mock.remote);
  if (p === '/api/remote' && method === 'PATCH') {
    const change = body ? JSON.parse(body) : {};
    if (typeof change.address === 'string' && mock.refuse.has(change.address)) return json(400, { error: `${change.address} is not allowed.`, code: 'address-refused' });
    mock.remote = { ...mock.remote, ...change };
    return json(200, mock.remote);
  }
  if (p === '/api/remote/pairing' && method === 'POST') {
    mock.remote = { ...mock.remote, pairing: { expiresAt: mock.pairing.expiresAt } };
    return json(201, mock.pairing);
  }
  if (p === '/api/remote/pairing' && method === 'DELETE') { mock.remote = { ...mock.remote, pairing: null }; return { status: 204 }; }
  if (p.startsWith('/api/remote/devices/') && method === 'DELETE') return { status: 204 };
  if (p === '/api/remote/local-network') return json(200, { state: mock.localNetwork, reason: mock.localNetwork === 'blocked' ? 'unreachable' : 'connected', message: '', checkedAt: CLOCK });
  if (p === '/api/machines' && method === 'GET') return json(200, mock.machines);
  if (p === '/api/machines' && method === 'POST') return mock.addError ? json(502, mock.addError) : json(201, mock.machines[0]);
  const entriesMatch = /^\/api\/agents\/([^/]+)\/entries$/.exec(p);
  if (entriesMatch) return json(200, entries(decodeURIComponent(entriesMatch[1])));
  // The socket's snapshot, for the scenario's machines (the stand-in socket fetches it).
  if (p === '/api/__snapshot') return json(200, snapshot(mock.machines));
  if (p === '/api/github/prs') return json(200, { pullRequests: [], skipped: [], fetchedAt: CLOCK });
  // Anything else the app asks for on its way up (usage, git status, dreams, seen): empty answers.
  if (method === 'GET') return json(200, /\/(status|usage\/[a-z]+)$/.test(p) ? {} : []);
  return { status: 204 };
}

/** A page on the mocked app, with the clock fixed so countdowns and "last seen" are the same every run. */
export async function openApp(distDir, port = Number(process.env.CDP_PORT ?? 9388)) {
  const page = await connect(port);
  await page.send('Fetch.enable', { patterns: [{ urlPattern: `${ORIGIN}/*` }] });
  page.on('Fetch.requestPaused', async ({ requestId, request }) => {
    const url = new URL(request.url);
    let status = 200, headers = [], body = '';
    if (url.pathname.startsWith('/api/')) {
      const out = answer(request.method, url, request.postData);
      status = out.status;
      headers = [{ name: 'Content-Type', value: 'application/json' }];
      body = out.data === undefined ? '' : JSON.stringify(out.data);
    } else {
      const file = url.pathname === '/' || url.pathname === '/blank' ? 'index.html' : url.pathname.slice(1);
      const full = path.join(distDir, file);
      if (url.pathname === '/blank') { body = '<!doctype html><title>blank</title>'; headers = [{ name: 'Content-Type', value: 'text/html' }]; }
      else if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        headers = [{ name: 'Content-Type', value: TYPES[path.extname(full)] ?? 'application/octet-stream' }];
        await page.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: headers, body: fs.readFileSync(full).toString('base64') });
        return;
      } else status = 404;
    }
    await page.send('Fetch.fulfillRequest', { requestId, responseCode: status, responseHeaders: headers, body: Buffer.from(body).toString('base64') }).catch(() => {});
  });
  // The socket: open, then the scenario's snapshot. Terminal sockets and the rest stay quiet.
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    (() => {
      // A stopped clock: countdowns and "last seen" read the same on every run.
      const RealDate = Date;
      globalThis.Date = class extends RealDate { constructor(...a) { a.length ? super(...a) : super(${CLOCK}); } static now() { return ${CLOCK}; } };
      class FakeSocket extends EventTarget {
        constructor(url) { super(); this.url = url; this.readyState = 0; this.binaryType = 'blob';
          setTimeout(() => { this.readyState = 1; this.onopen?.({}); this.dispatchEvent(new Event('open'));
            if (/\\/ws$/.test(url)) fetch('/api/__snapshot').then(r => r.text()).then(data => { const e = new MessageEvent('message', { data: '{"type":"snapshot","data":' + data + '}' }); this.onmessage?.(e); this.dispatchEvent(e); }); }, 5); }
        send() {} close() { this.readyState = 3; }
      }
      FakeSocket.CONNECTING = 0; FakeSocket.OPEN = 1; FakeSocket.CLOSING = 2; FakeSocket.CLOSED = 3;
      globalThis.WebSocket = FakeSocket;
    })();` });
  return page;
}

/** Loads the app with a layout and theme, as a user who left it that way. */
export async function load(page, { theme, layout, width = 1240, height = 840 }) {
  await page.viewport(width, height, 2);
  await page.dark(theme === 'dark');
  await page.goto(`${ORIGIN}/blank`, 50);
  await page.eval(`localStorage.clear(); localStorage.setItem('podcode:theme', ${JSON.stringify(theme)}); localStorage.setItem('podcode:layout', ${JSON.stringify(JSON.stringify(layout))});`);
  await page.goto(`${ORIGIN}/`, 900);
}

/** Opens Settings at a section, as the user does: the gear, then the section. */
export async function openSettings(page, section) {
  await page.click('[data-settings-gear]');
  await page.sleep(250);
  await page.click(`[data-section="${section}"] button`);
  await page.sleep(500);
}

/** Clicks the first button whose text includes `label` (within `scope`). */
export async function clickButton(page, label, scope = 'body', index = 0) {
  const ok = await page.eval(`(() => { const b = [...document.querySelector(${JSON.stringify(scope)}).querySelectorAll('button')].filter(b => b.textContent.includes(${JSON.stringify(label)}))[${index}]; if (!b) return false; b.click(); return true; })()`);
  if (!ok) throw new Error(`no button "${label}"`);
  await page.sleep(350);
}

/** Types into an input as React sees it. */
export async function typeInto(page, selector, text) {
  await page.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(text)}); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.sleep(250);
}

const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [] };
export const settingsLayout = { tabs: [{ id: 't-ada', content: { kind: 'agent', agentId: 'ada' } }], panes: [{ id: 'p1', tabId: 't-ada' }], focused: 'p1', ...COLUMNS, projectId: 'p-ach' };
export const agentLayout = (ids, focus = 0) => ({
  tabs: ids.map(id => ({ id: `t-${id}`, content: { kind: 'agent', agentId: id } })),
  panes: ids.map((id, i) => ({ id: `p${i + 1}`, tabId: `t-${id}` })),
  focused: `p${focus + 1}`, ...COLUMNS, projectId: 'p-ach',
});

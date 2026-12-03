// ACH-157 after-shots (ACH-154): the built app, at the demo's size (900 x 560 at 2x), dark and light,
// in the demo's 5 states, so each sits next to its demo shot (docs/demos/ACH-154/png).
// A Vite build of this branch is served by Chrome's Fetch interception at https://podcode.test, /api is
// answered from fixture.mjs and a stand-in WebSocket hands the page the snapshot, as in ACH-121's
// harness (docs/demos/ACH-121/capture/app.mjs). No PodCode server runs. Chrome headless on CDP_PORT.
//   npx vite build --outDir /tmp/ach157-dist --emptyOutDir
//   CDP_PORT=<port> node docs/demos/ACH-154/after/shots.mjs /tmp/ach157-dist
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from '../../ACH-116/capture/cdp.mjs';
import { CLOCK, entries, scene, snapshot } from './fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(process.argv[2] ?? '/tmp/ach157-dist');
const out = path.join(here, 'png');
fs.mkdirSync(out, { recursive: true });
const ORIGIN = 'https://podcode.test';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };
const calls = [];

function answer(method, url, body) {
  const p = url.pathname;
  calls.push(`${method} ${p}${body ? ` ${body}` : ''}`);
  const match = /^\/api\/agents\/([^/]+)\/entries$/.exec(p);
  if (match) return { status: 200, data: entries(decodeURIComponent(match[1])) };
  if (p === '/api/__snapshot') return { status: 200, data: snapshot() };
  if (method === 'GET') return { status: 200, data: /\/(status|usage\/[a-z]+)$/.test(p) ? {} : [] };
  return { status: 204 };
}

const page = await connect(Number(process.env.CDP_PORT ?? 9333));
// The desktop app's user agent, as ACH-140's shots: its socket needs no sign-in ticket (web/browserAuth.ts).
await page.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) PodCode/0.3.3 Chrome/142.0.0.0 Electron/39.0.0 Safari/537.36', platform: 'MacIntel' });
await page.send('Fetch.enable', { patterns: [{ urlPattern: `${ORIGIN}/*` }] });
page.on('Fetch.requestPaused', async ({ requestId, request }) => {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/')) {
    const { status, data } = answer(request.method, url, request.postData);
    await page.send('Fetch.fulfillRequest', { requestId, responseCode: status, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(data === undefined ? '' : JSON.stringify(data)).toString('base64') }).catch(() => {});
    return;
  }
  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const full = path.join(dist, file);
  if (url.pathname === '/blank') {
    await page.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: Buffer.from('<!doctype html><title>blank</title>').toString('base64') });
  } else if (fs.existsSync(full) && fs.statSync(full).isFile()) {
    await page.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: TYPES[path.extname(full)] ?? 'application/octet-stream' }], body: fs.readFileSync(full).toString('base64') });
  } else {
    await page.send('Fetch.fulfillRequest', { requestId, responseCode: 404, responseHeaders: [], body: '' }).catch(() => {});
  }
});
// A fixed clock and a stand-in socket that hands the page the snapshot (ACH-121's harness, trimmed).
await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
  (() => {
    const RealDate = Date;
    globalThis.Date = class extends RealDate { constructor(...a) { a.length ? super(...a) : super(${CLOCK}); } static now() { return ${CLOCK}; } };
    class FakeSocket extends EventTarget {
      constructor(url) { super(); this.url = url; this.readyState = 0;
        const deliver = text => { const e = new MessageEvent('message', { data: text }); this.onmessage?.(e); this.dispatchEvent(e); };
        setTimeout(() => { this.readyState = 1; this.onopen?.({}); this.dispatchEvent(new Event('open'));
          if (/\\/ws$/.test(url)) fetch('/api/__snapshot').then(r => r.text()).then(data => deliver('{"type":"snapshot","data":' + data + '}')); }, 5); }
      send() {} close() { this.readyState = 3; }
    }
    FakeSocket.CONNECTING = 0; FakeSocket.OPEN = 1; FakeSocket.CLOSING = 2; FakeSocket.CLOSED = 3;
    globalThis.WebSocket = FakeSocket;
  })();` });

// Ana's pane alone, filling the window as the demo's page does: no sidebar or rail.
const layout = { tabs: [{ id: 't-ana', content: { kind: 'agent', agentId: 'ana' } }], panes: [{ id: 'p1', tabId: 't-ana' }], focused: 'p1', sidebar: false, sidebarView: 'agents', rail: false, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [], projectId: 'p-ach' };
const still = async () => {
  await page.eval(`(() => { const st = document.createElement('style'); st.textContent = '*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}'; document.head.appendChild(st); document.getAnimations().forEach(a => { try { a.finish(); } catch {} }); return 1; })()`);
  for (let k = 0; k < 4; k++) { await page.sleep(120); await page.eval('new Promise(r => requestAnimationFrame(() => r(1)))'); }
};
const click = async (selector, label = '') => {
  const ok = await page.eval(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => (e.getAttribute('aria-label') ?? e.textContent).includes(${JSON.stringify(label)})); if (!el) return false; el.click(); return true; })()`);
  if (!ok) {
    // What the page shows instead, to see why.
    await page.shot('/tmp/ach157-debug.png');
    throw new Error(`no ${selector} ${label}; page: ${JSON.stringify(await page.eval('document.body.innerText.slice(0, 600)'))}; errors: ${JSON.stringify(page.errors)}; calls: ${calls.slice(-12).join(' | ')}`);
  }
  await page.sleep(350);
};

const STATES = {
  current: '1-picker-current-engine',
  other: '2-picker-another-engine',
  missing: '3-refused-not-installed',
  working: '4-refused-mid-turn',
  switched: '5-transcript-after-switch',
};
const files = [];
const lines = [];
for (const theme of ['dark', 'light']) for (const [state, name] of Object.entries(STATES)) {
  scene.state = state;
  await page.viewport(900, 560, 2);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.goto(`${ORIGIN}/blank`, 50);
  await page.eval(`localStorage.clear(); sessionStorage.clear(); localStorage.setItem('podcode:theme', ${JSON.stringify(theme)}); localStorage.setItem('podcode:layout', ${JSON.stringify(JSON.stringify(layout))}); localStorage.setItem('podcode:avatars', 'colour');`);
  await page.goto(`${ORIGIN}/`, 1200);
  if (state !== 'switched') {
    await click('button[data-model-picker-trigger]');
    // The pointer on the Model row, as a user's: it is highlighted and opens the flyout.
    await page.hover('[role="menu"] button[role="menuitem"][aria-haspopup="menu"]', await page.eval(`[...document.querySelectorAll('[role="menu"] button[role="menuitem"][aria-haspopup="menu"]')].findIndex(b => b.textContent.startsWith('Model'))`));
    await page.sleep(350);
    if (state === 'other' || state === 'working') await click('[role="tablist"][aria-label="Engines"] button', 'Codex');
    if (state === 'missing') await click('[role="tablist"][aria-label="Engines"] button', 'Antigravity');
    // As in the demo: gpt-6 under the pointer on Codex's list.
    if (state === 'other') await page.hover('[role="listbox"][aria-label="Models"] [role="option"]', 1);
    lines.push(`${theme} ${state}: label "${await page.eval(`document.querySelector('[data-engine-label]')?.textContent ?? ''`)}", note "${await page.eval(`document.querySelector('[data-engine-switch-note]')?.textContent ?? [...document.querySelectorAll('[role="listbox"][aria-label="Models"] p')].map(p => p.textContent).join(' | ')`)}"`);
  } else {
    lines.push(`${theme} ${state}: line "${await page.eval(`document.querySelector('[data-engine-switch]')?.textContent ?? ''`)}", earlier turn shown: ${await page.eval(`document.body.textContent.includes('The orders migration fails on staging')`)}`);
  }
  await still();
  const file = path.join(out, `${name}-${theme}.png`);
  await page.shot(file);
  files.push(path.relative(here, file));
}
fs.writeFileSync(path.join(here, 'shots.log'), `${lines.join('\n')}\n`);
console.log(files.join('\n'));
console.log(lines.join('\n'));
console.log('page errors', JSON.stringify(page.errors));
await page.close();
process.exit(0);

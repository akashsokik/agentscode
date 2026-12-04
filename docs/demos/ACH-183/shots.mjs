// ACH-183 before and after shots: the built app (main, unchanged), Vic on Antigravity at 100% of the
// weekly window. "Before" is the app as it is. "After" is the same app with only the composer's
// placeholder text set to a proposed wording, which is the whole change: no new element.
// Chrome's Fetch interception serves a Vite build at https://podcode.test and answers /api from
// fixture.mjs; a stand-in WebSocket gives the snapshot (ACH-121's harness). No PodCode server runs.
//   npx vite build --outDir /tmp/ach183-dist --emptyOutDir
//   CDP_PORT=<port> node docs/demos/ACH-183/shots.mjs /tmp/ach183-dist
// With --built, on a build of the change itself: nothing is set by the script, and each shot checks the
// app's own placeholder is the approved wording (ACH-D184).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from '../ACH-116/capture/cdp.mjs';
import { CLOCK, USAGE, entries, snapshot } from './fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(process.argv[2] ?? '/tmp/ach183-dist');
const out = path.join(here, 'png');
fs.mkdirSync(out, { recursive: true });
const ORIGIN = 'https://podcode.test';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };

export const WORDINGS = {
  // The brief's wording (ACH-183).
  brief: "Antigravity's weekly limit is used until Tue 8 Dec 21:28. Switch engine from the model picker, or queue for later.",
  // PodCode does not hold a message until the reset: a turn now fails on the quota, as Vic's last one did.
  accurate: "Antigravity's weekly limit is used up until Tue 8 Dec 21:28, so a message to Vic would fail. Switch engine from the model picker.",
};

function answer(method, url) {
  const p = url.pathname;
  const match = /^\/api\/agents\/([^/]+)\/entries$/.exec(p);
  if (match) return { status: 200, data: entries(decodeURIComponent(match[1])) };
  if (p === '/api/__snapshot') return { status: 200, data: snapshot() };
  if (p === '/api/usage/antigravity') return { status: 200, data: USAGE };
  if (method === 'GET') return { status: 200, data: /\/(status|usage\/[a-z]+)$/.test(p) ? {} : [] };
  return { status: 204 };
}

const page = await connect(Number(process.env.CDP_PORT ?? 9333));
await page.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) PodCode/0.4.1 Chrome/142.0.0.0 Electron/39.0.0 Safari/537.36', platform: 'MacIntel' });
await page.send('Fetch.enable', { patterns: [{ urlPattern: `${ORIGIN}/*` }] });
page.on('Fetch.requestPaused', async ({ requestId, request }) => {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/')) {
    const { status, data } = answer(request.method, url);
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

const layout = { tabs: [{ id: 't-vic', content: { kind: 'agent', agentId: 'vic' } }], panes: [{ id: 'p1', tabId: 't-vic' }], focused: 'p1', sidebar: false, sidebarView: 'agents', rail: false, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [], projectId: 'p-ach' };
const still = async () => {
  await page.eval(`(() => { const st = document.createElement('style'); st.textContent = '*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}'; document.head.appendChild(st); document.getAnimations().forEach(a => { try { a.finish(); } catch {} }); document.activeElement?.blur?.(); return 1; })()`);
  for (let k = 0; k < 4; k++) { await page.sleep(120); await page.eval('new Promise(r => requestAnimationFrame(() => r(1)))'); }
};

const built = process.argv.includes('--built');
const SHOTS = built ? [
  { name: '5-built', width: 900, expect: 'accurate' },
  { name: '6-built-narrow', width: 560, expect: 'accurate' },
] : [
  { name: '1-before', width: 900 },
  { name: '2-after-brief-wording', width: 900, wording: 'brief' },
  { name: '3-after-accurate-wording', width: 900, wording: 'accurate' },
  { name: '4-after-accurate-wording-narrow', width: 560, wording: 'accurate' },
];
const files = [];
const lines = [];
for (const theme of ['dark', 'light']) for (const shot of SHOTS) {
  await page.viewport(shot.width, 560, 2);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.goto(`${ORIGIN}/blank`, 50);
  await page.eval(`localStorage.clear(); sessionStorage.clear(); localStorage.setItem('podcode:theme', ${JSON.stringify(theme)}); localStorage.setItem('podcode:layout', ${JSON.stringify(JSON.stringify(layout))}); localStorage.setItem('podcode:avatars', 'colour');`);
  await page.goto(`${ORIGIN}/`, 1500);
  await still();
  if (shot.wording) {
    const ok = await page.eval(`(() => { const t = document.querySelector('textarea[placeholder]'); if (!t) return false; t.setAttribute('placeholder', ${JSON.stringify(WORDINGS[shot.wording])}); return true; })()`);
    if (!ok) throw new Error(`no composer: ${JSON.stringify(await page.eval('document.body.innerText.slice(0, 400)'))}`);
    await still();
  }
  const seen = await page.eval(`JSON.stringify({ placeholder: document.querySelector('textarea[placeholder]')?.getAttribute('placeholder'), chip: document.querySelector('[data-usage-chip]')?.textContent, overflow: (() => { const t = document.querySelector('textarea[placeholder]'); return t ? t.scrollHeight > t.clientHeight : null; })() })`);
  lines.push(`${theme} ${shot.name} (${shot.width}px): ${seen}`);
  if (shot.expect && JSON.parse(seen).placeholder !== WORDINGS[shot.expect]) throw new Error(`${shot.name}: the app's placeholder is not the approved wording: ${seen}`);
  const file = path.join(out, `${shot.name}-${theme}.png`);
  await page.shot(file);
  files.push(path.relative(here, file));
}
fs.writeFileSync(path.join(here, built ? 'shots-built.log' : 'shots.log'), `${lines.join('\n')}\n`);
console.log(files.join('\n'));
console.log(lines.join('\n'));
console.log('page errors', JSON.stringify(page.errors));
await page.close();
process.exit(0);

// ACH-169: an Antigravity agent's plan limit in the usage footer, from the built app at 900 x 560 2x,
// dark and light: the chip, and its card open. /api/usage/antigravity answers with the real recording
// of `agy usage --json` at the quota (tests/fixtures/antigravity/usage-limit-reached.json), read by the
// server's own parser, so the footer shows exactly what PodCode would. No PodCode server runs; Chrome
// is headless on CDP_PORT, as ACH-154's after-shots (docs/demos/ACH-154/after/shots.mjs).
//   npx vite build --outDir /tmp/ach169-dist --emptyOutDir
//   CDP_PORT=<port> node docs/demos/ACH-169/shots.mjs /tmp/ach169-dist
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from '../ACH-116/capture/cdp.mjs';
import { DEFAULT_SETTINGS } from '../../../shared/types.ts';
import { parseAntigravityUsage } from '../../../server/usage.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(process.argv[2] ?? '/tmp/ach169-dist');
const out = path.join(here, 'png');
fs.mkdirSync(out, { recursive: true });
const ORIGIN = 'https://podcode.test';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };
// The recording was made at 20:00 on 2026-12-03; agy's weekly limit resets at 21:28 on the 8th.
const CLOCK = Date.UTC(2026, 11, 3, 20, 0);
const recorded = JSON.parse(fs.readFileSync(path.join(here, '../../../tests/fixtures/antigravity/usage-limit-reached.json'), 'utf8'));
const usage = { windows: parseAntigravityUsage(recorded), updatedAt: CLOCK };
const option = (value, label) => ({ value, label, description: '', efforts: ['low', 'medium', 'high'] });
const snapshot = () => ({
  agents: [{
    id: 'vic', name: 'Vic', engine: 'antigravity', projectIds: ['p-ach'], worktree: null, home: '/Users/demo/.podcode/agents/vic',
    model: '', effort: 'high', autonomy: 'edits', useMcp: false, role: 'dev', instructions: '', dreaming: false,
    status: 'done', activity: '', currentTask: null, sessionId: 's-vic', createdAt: CLOCK - 86_400_000, lastActiveAt: CLOCK - 60_000,
    turnStartedAt: null, unread: false, costUsd: 0, tokens: 0, turns: 1, queued: 0, lastSummary: '', error: null,
    avatar: { shape: 'kite', color: 'plum', eyes: 'wide' },
  }],
  projects: [{ id: 'p-ach', name: 'agent-comms-harness', path: '/Users/demo/Workspace/agent-comms-harness', exists: true, isGit: true, createdAt: CLOCK - 60 * 86_400_000 }],
  approvals: [], messages: [], conversations: [], channels: [],
  settings: { ...DEFAULT_SETTINGS, superWake: false },
  engines: {
    claude: { available: true, path: '/usr/local/bin/claude', version: '2.4.1' },
    codex: { available: true, path: '/opt/homebrew/bin/codex', version: '0.98.0' },
    orcacode: { available: false, path: null, version: null },
    antigravity: { available: true, path: '/Users/demo/.local/bin/agy', version: '1.5.23' },
  },
  models: {
    claude: { defaultLabel: 'Opus 5.5', defaultEffort: 'high', discovered: true, efforts: [], models: [] },
    codex: { defaultLabel: 'gpt-6', defaultEffort: 'high', discovered: true, efforts: [], models: [] },
    orcacode: { defaultLabel: 'Default', defaultEffort: null, discovered: false, efforts: [], models: [] },
    antigravity: { defaultLabel: 'Gemini 4 Hydrogen', defaultEffort: 'high', discovered: true, efforts: ['low', 'medium', 'high'], models: [option('gemini-4-hydrogen', 'Gemini 4 Hydrogen')] },
  },
  home: '/Users/demo', platform: 'darwin',
  profile: { entries: [], proposals: [], file: '/Users/demo/.podcode/user.md' },
  super: { agentId: null, asks: [], log: [], issues: [], routines: [] },
  machines: [],
});
const entries = [
  { id: 'u1', agentId: 'vic', ts: CLOCK - 10 * 60_000, kind: 'user', text: 'Why does agy not show its limit in PodCode?' },
  { id: 'turn-1', agentId: 'vic', ts: CLOCK - 10 * 60_000 + 1000, kind: 'turn', text: '', turn: { source: 'user', entryId: 'u1' } },
  { id: 'a1', agentId: 'vic', ts: CLOCK - 6 * 60_000, kind: 'agent', text: 'The usage footer read only Claude and Codex. It now reads agy too, from `agy usage --json`.' },
  { id: 'd1', agentId: 'vic', ts: CLOCK - 6 * 60_000 + 1000, kind: 'done', text: '', meta: { durationMs: 240_000, costUsd: 0 } },
];
const calls = [];
function answer(method, url, body) {
  const p = url.pathname;
  calls.push(`${method} ${p}${body ? ` ${body}` : ''}`);
  if (p === '/api/usage/antigravity') return { status: 200, data: usage };
  if (/^\/api\/agents\/vic\/entries$/.test(p)) return { status: 200, data: entries };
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

const layout = { tabs: [{ id: 't-vic', content: { kind: 'agent', agentId: 'vic' } }], panes: [{ id: 'p1', tabId: 't-vic' }], focused: 'p1', sidebar: false, sidebarView: 'agents', rail: false, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [], projectId: 'p-ach' };
const still = async () => {
  await page.eval(`(() => { const st = document.createElement('style'); st.textContent = '*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}'; document.head.appendChild(st); document.getAnimations().forEach(a => { try { a.finish(); } catch {} }); return 1; })()`);
  for (let k = 0; k < 4; k++) { await page.sleep(120); await page.eval('new Promise(r => requestAnimationFrame(() => r(1)))'); }
};
const files = [];
const lines = [];
for (const theme of ['dark', 'light']) for (const open of [false, true]) {
  await page.viewport(900, 560, 2);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.goto(`${ORIGIN}/blank`, 50);
  await page.eval(`localStorage.clear(); sessionStorage.clear(); localStorage.setItem('podcode:theme', ${JSON.stringify(theme)}); localStorage.setItem('podcode:layout', ${JSON.stringify(JSON.stringify(layout))}); localStorage.setItem('podcode:avatars', 'colour');`);
  await page.goto(`${ORIGIN}/`, 1500);
  const chip = await page.eval(`document.querySelector('[data-usage-chip="antigravity"]')?.getAttribute('aria-label') ?? null`);
  if (!chip) throw new Error(`no Antigravity usage chip; calls: ${calls.slice(-10).join(' | ')}; page: ${JSON.stringify(await page.eval('document.body.innerText.slice(0, 400)'))}`);
  if (open) { await page.eval(`document.querySelector('[data-usage-chip="antigravity"]').click()`); await page.sleep(400); }
  lines.push(`${theme} ${open ? 'card' : 'chip'}: chip "${chip}"${open ? `, card "${await page.eval(`[...document.querySelectorAll('[role="dialog"], [data-popover]')].map(e => e.innerText.replace(/\\s+/g, ' ')).join(' | ') || document.body.innerText.slice(-300).replace(/\\s+/g, ' ')`)}"` : ''}`);
  await still();
  const file = path.join(out, `agy-limit-${open ? 'card' : 'chip'}-${theme}.png`);
  await page.shot(file);
  files.push(path.relative(here, file));
}
fs.writeFileSync(path.join(here, 'shots.log'), `${lines.join('\n')}\n`);
console.log(files.join('\n'));
console.log(lines.join('\n'));
console.log('page errors', JSON.stringify(page.errors));
await page.close();
process.exit(0);

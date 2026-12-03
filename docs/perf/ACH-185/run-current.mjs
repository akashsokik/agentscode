// ACH-185: read-only synthetic app baseline, adapted from docs/perf/ACH-69/run.mjs.
//
// A vite build of web/ is served by Chrome's request interception and answers /api from the fixture
// below; a stand-in WebSocket hands the page the snapshot, then the page feeds itself what a busy
// server sends: per agent, a tool call that starts and finishes, an activity change and, now and then,
// a reply. No PodCode server runs and nothing touches ~/.podcode. The clock is real (relative times
// and spinners tick as in the app).
//
//   node docs/perf/ACH-185/run-current.mjs <dist> <idle|busy|stream> [seconds=20] [profile]   (Chrome headless on CDP_PORT)
//
// It prints the main thread's busy share (TaskDuration over wall time) and its parts, and with
// `profile` the functions that took the most self time.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { connect } from '../../demos/ACH-92/capture/cdp.mjs';
import { snapshot as baseSnapshot } from '../../demos/ACH-92/capture/fixture.mjs';

const [dist, mode = 'busy', secondsArg = '20', profileArg] = process.argv.slice(2);
const SECONDS = Number(secondsArg);
const ORIGIN = 'https://podcode.test';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };
// SHOT=<prefix> (screenshots) runs on a frozen clock, so two builds show the same times.
const SHOT = process.env.SHOT;
const NOW = SHOT ? 1_795_000_000_000 : Date.now();
const MIN = 60_000;
const BUSY = ['ada', 'cy', 'fen'];

// Three agents at work, each with a long transcript; two more idle.
const snap = baseSnapshot({ machines: [] });
for (const a of snap.agents) {
  a.lastActiveAt = NOW - 30 * MIN;
  a.projectIds = null;
  if (BUSY.includes(a.id)) Object.assign(a, { status: 'working', activity: 'Running npm test', turnStartedAt: NOW - 3 * MIN, lastActiveAt: NOW - 10_000 });
}
const PARA = 'The four routes match the contract: create takes every field a local create does, delete keeps or removes the worktree, `POST /api/projects` adds a folder by path, and the folder list stays inside the home.';
function entries(agentId) {
  const out = [];
  let t = NOW - 60 * MIN;
  for (let i = 0; i < 50; i++) {
    out.push({ id: `${agentId}-u${i}`, agentId, ts: (t += 20_000), kind: 'user', text: `Step ${i}: check the routes again and run the tests.` });
    out.push({ id: `${agentId}-t${i}`, agentId, ts: (t += 5_000), kind: 'tool', text: '', tool: { name: 'Bash', summary: 'npm test', detail: 'npm test -- --test-reporter=spec', output: Array.from({ length: 20 }, (_, k) => `ok ${k + 1} - test number ${k + 1}`).join('\n'), status: 'ok' } });
    out.push({ id: `${agentId}-a${i}`, agentId, ts: (t += 10_000), kind: 'agent', text: `${PARA}\n\n- one\n- two with \`code\`\n\n\`\`\`ts\nconst x = ${i};\n\`\`\`` });
  }
  return out;
}

function answer(method, url) {
  const p = url.pathname;
  const json = (status, data) => ({ status, data });
  if (p === '/api/auth/socket-ticket') return json(200, {ticket:'synthetic-only'});
  if (p === '/api/__snapshot') return json(200, snap);
  const m = /^\/api\/agents\/([^/]+)\/entries$/.exec(p);
  if (m) return json(200, entries(decodeURIComponent(m[1])));
  if (p === '/api/github/prs') return json(200, { pullRequests: [], skipped: [], fetchedAt: NOW });
  if (method === 'GET') return json(200, /\/(status|usage\/[a-z]+)$/.test(p) ? {} : []);
  return { status: 204 };
}

const page = await connect(Number(process.env.CDP_PORT ?? 9393));
try {
await page.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
page.on('Fetch.requestPaused', async ({ requestId, request }) => {
  const url = new URL(request.url);
  if (url.origin === ORIGIN && url.pathname.startsWith('/api/')) {
    const out = answer(request.method, url);
    const body = out.data === undefined ? '' : JSON.stringify(out.data);
    await page.send('Fetch.fulfillRequest', { requestId, responseCode: out.status, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(body).toString('base64') }).catch(() => {});
    return;
  }
  if (url.origin !== ORIGIN) { await page.send('Fetch.fulfillRequest', {requestId,responseCode:404,body:''}).catch(()=>{}); return; }
  const file = url.pathname === '/' || url.pathname === '/blank' ? 'index.html' : url.pathname.slice(1);
  const full = path.join(dist, file);
  const rel = path.relative(path.resolve(dist), path.resolve(full));
  if (rel.startsWith('..') || path.isAbsolute(rel)) { await page.send('Fetch.fulfillRequest', {requestId,responseCode:404,body:''}).catch(()=>{}); return; }
  if (url.pathname !== '/blank' && fs.existsSync(full) && fs.statSync(full).isFile()) {
    await page.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: TYPES[path.extname(full)] ?? 'application/octet-stream' }], body: fs.readFileSync(full).toString('base64') }).catch(() => {});
  } else {
    await page.send('Fetch.fulfillRequest', { requestId, responseCode: url.pathname === '/blank' ? 200 : 404, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: Buffer.from('<!doctype html><title>blank</title>').toString('base64') }).catch(() => {});
  }
});
await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
  (() => {
    ${SHOT ? `{ const fixed = ${NOW + 5000}; const Real = Date; globalThis.Date = class extends Real { constructor(...a) { super(...(a.length ? a : [fixed])); } static now() { return fixed; } }; }` : ''}
    class FakeSocket extends EventTarget {
      constructor(url) { super(); this.url = url; this.readyState = 0;
        const deliver = text => { const e = new MessageEvent('message', { data: text }); this.onmessage?.(e); this.dispatchEvent(e); };
        if (/\\/ws$/.test(url)) window.__feed = event => deliver(JSON.stringify(event));
        setTimeout(() => { this.readyState = 1; this.onopen?.({}); this.dispatchEvent(new Event('open'));
          if (/\\/ws$/.test(url)) fetch('/api/__snapshot').then(r => r.json()).then(data => { window.__snap = data; deliver(JSON.stringify({ type: 'snapshot', data })); }); }, 5); }
      send() {} close() { this.readyState = 3; }
    }
    FakeSocket.CONNECTING = 0; FakeSocket.OPEN = 1; FakeSocket.CLOSING = 2; FakeSocket.CLOSED = 3;
    globalThis.WebSocket = FakeSocket;
    // What a busy server sends, per agent: a tool call every 1.2 s that finishes 0.6 s later, an
    // activity change with each, and a reply every 4 s.
    window.__startBusy = ids => {
      let n = 0;
      const agents = Object.fromEntries(window.__snap.agents.filter(a => ids.includes(a.id)).map(a => [a.id, a]));
      for (const [k, id] of ids.entries()) {
        setTimeout(() => setInterval(() => {
          const i = n++; const ts = Date.now();
          const tool = { id: id + '-live-t' + i, agentId: id, ts, kind: 'tool', text: '', tool: { name: 'Bash', summary: 'npm test ' + i, detail: 'npm test', status: 'running' } };
          window.__feed({ type: 'entry', entry: tool });
          agents[id] = { ...agents[id], activity: 'Running npm test ' + i, lastActiveAt: ts, tokens: (agents[id].tokens || 0) + 1200 };
          window.__feed({ type: 'agent', agent: agents[id] });
          setTimeout(() => window.__feed({ type: 'entry', entry: { ...tool, tool: { ...tool.tool, status: 'ok', output: 'ok 1 - passes\\nok 2 - passes' } } }), 600);
          if (i % 3 === 0) window.__feed({ type: 'entry', entry: { id: id + '-live-a' + i, agentId: id, ts, kind: 'agent', text: 'Tests pass; moving on to the next route. ' + i } });
        }, 1200), k * 400);
      }
    };
  })();` });

// Three panes, one per busy agent; the sidebar and the right panel open, as the user works.
const layout = {
  tabs: BUSY.map(id => ({ id: `t-${id}`, content: { kind: 'agent', agentId: id } })),
  panes: BUSY.map((id, i) => ({ id: `p${i + 1}`, tabId: `t-${id}` })),
  focused: 'p1', sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: true, rightView: 'overview', superPanelShown: true, hiddenPanelTabs: [],
};
await page.viewport(1600, 1000, Number(process.env.SCALE ?? 1));
await page.dark(process.env.THEME !== 'light');
await page.goto(`${ORIGIN}/blank`, 50);
await page.eval(`localStorage.clear(); localStorage.setItem('podcode:layout', ${JSON.stringify(JSON.stringify(layout))}); localStorage.setItem('podcode:theme', ${JSON.stringify(process.env.THEME === 'light' ? 'light' : 'dark')});`);
await page.goto(`${ORIGIN}/`, 1500);
await page.sleep(3000);
// Experiments only: DISABLE=avatar,spin,shimmer stops those animations, to weigh each one's cost.
const OFF = { avatar: '.avatar-eye, .avatar-eyes', spin: '.animate-spin', shimmer: '.shimmer-text, .shimmer-sweep, .shimmer-copy' };
const off = (process.env.DISABLE ?? '').split(',').filter(Boolean).map(k => OFF[k]).join(', ');
const extra = (off ? `${off} { animation: none !important; }` : '') + (process.env.EXTRA_CSS ?? '');
if (extra) await page.eval(`{ const s = document.createElement('style'); s.textContent = ${JSON.stringify(extra)}; document.head.append(s); }`);
const shown = await page.eval(`document.querySelectorAll('[data-agent-row]').length + ' agent rows, ' + document.querySelectorAll('[data-transcript-turn]').length + ' transcript turns, ' + (document.body.innerText.match(/Step 49/g) || []).length + ' panes show the last step'`);

if (SHOT) {
  // Every looping animation held at the same moment of its loop (one-off transitions left to finish), then a screenshot: 0, 250, 500 and 750 ms in.
  for (const t of (process.env.PHASES ?? '0,250,500,750').split(',').map(Number)) {
    await page.eval(`document.getAnimations().filter(a => a.effect?.getTiming().iterations === Infinity).forEach(a => { a.pause(); a.currentTime = ${t}; })`);
    await page.sleep(400);
    await page.shot(`${SHOT}-${t}.png`);
  }
  console.log('shots', shown, JSON.stringify(page.errors.map(e => String(e).split('\n')[0]).slice(0, 5)));
  await page.close();
  process.exit(0);
}
if (process.env.LAYERS) { // experiments: the composited layers and why each is one
  const layers = []; page.on('LayerTree.layerTreeDidChange', p => { if (p.layers) layers.splice(0, layers.length, ...p.layers); });
  await page.send('LayerTree.enable'); await page.sleep(1500);
  const why = {};
  for (const l of layers) { try { const r = await page.send('LayerTree.compositingReasons', { layerId: l.layerId }); const k = (r.compositingReasonIds || r.compositingReasons || []).join('+') + ` ${Math.round(l.width)}x${Math.round(l.height)}`; why[k] = (why[k] || 0) + 1; } catch {} }
  console.log('layers', layers.length, JSON.stringify(why, null, 1));
}
await page.eval(`(() => { if (!window.__feed || !window.__snap || (document.body.innerText.match(/Step 49/g)||[]).length !== 3) throw new Error('Fixture did not show three real transcripts'); })()`);
if (process.env.PROBE) console.log('probe', await page.eval(process.env.PROBE)); // experiments: any expression, its value printed
await page.send('Performance.enable', { timeDomain: 'timeTicks' });
const metrics = async () => Object.fromEntries((await page.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
if (mode === 'busy') await page.eval(`window.__startBusy(${JSON.stringify(BUSY)})`);
if (mode === 'stream') await page.eval(`(() => {
 const ids = ${JSON.stringify(BUSY)}, text = Object.fromEntries(ids.map(id=>[id,'']));
 window.__streamCount = 0;
 const begun = Date.now();
 setInterval(() => {
   for (const id of ids) {
     text[id] += 'Reading the route, checking its types. ';
     window.__feed({type:'entry',entry:{id:id+'-streaming',agentId:id,kind:'agent',ts:begun,text:text[id]}});
     window.__streamCount++;
   }
 },50);
})()`);

await page.sleep(2000); // settle into the steady state
if (profileArg) { await page.send('Profiler.enable'); await page.send('Profiler.setSamplingInterval', { interval: 500 }); await page.send('Profiler.start'); }
// TRACE=1: where the main thread's time goes, by trace event (self time, top-level frame work).
const traceEvents = [];
let traceDone;
if (process.env.TRACE) {
  page.on('Tracing.dataCollected', ({ value }) => traceEvents.push(...value));
  page.on('Tracing.tracingComplete', () => traceDone());
  await page.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,blink,cc,v8', transferMode: 'ReportEvents' });
}
// CHROME_DIR (the headless Chrome's --user-data-dir): its renderer and GPU processes' CPU seconds.
function processCpu() {
  if (!process.env.CHROME_DIR) return {};
  const out = {};
  for (const line of execFileSync('ps', ['-A', '-o', 'time=,command='], { encoding: 'utf8' }).split('\n')) {
    if (!line.includes(`--user-data-dir=${process.env.CHROME_DIR}`)) continue;
    const type = /--type=(renderer|gpu-process)/.exec(line)?.[1];
    if (!type) continue;
    const [clock] = line.trim().split(/\s+/);
    const parts = clock.split(':').map(Number); // [[hh:]mm:]ss.cc
    const sec = parts.reduce((acc, v) => acc * 60 + v, 0);
    out[type] = (out[type] ?? 0) + sec;
  }
  return out;
}
const cpuA = processCpu();
const a = await metrics();
await page.sleep(SECONDS * 1000);
const b = await metrics();
const cpuB = processCpu();
const d = k => (b[k] ?? 0) - (a[k] ?? 0);
if (process.env.TRACE) {
  const done = new Promise(r => { traceDone = r; });
  await page.send('Tracing.end');
  await done;
  const main = traceEvents.find(e => e.name === 'thread_name' && e.args?.name === 'CrRendererMain');
  const ev = traceEvents.filter(e => e.ph === 'X' && main && e.pid === main.pid && e.tid === main.tid).sort((x, y) => x.ts - y.ts || y.dur - x.dur);
  // Self time: each event's duration less its children's.
  const selfBy = new Map(); const stack = [];
  for (const e of ev) {
    while (stack.length && stack.at(-1).ts + stack.at(-1).dur <= e.ts) stack.pop();
    if (stack.length) stack.at(-1).self -= e.dur;
    const node = { ts: e.ts, dur: e.dur, self: e.dur, name: e.name }; stack.push(node); e.node = node;
  }
  for (const e of ev) selfBy.set(e.name, (selfBy.get(e.name) ?? 0) + e.node.self);
  const wallUs = SECONDS * 1e6;
  console.log('trace self time on the main thread (share of wall time):');
  for (const [k, us] of [...selfBy].sort((x, y) => y[1] - x[1]).slice(0, 20)) console.log(`  ${((us / wallUs) * 100).toFixed(2).padStart(6)}%  ${k}`);
}
const wall = d('Timestamp');
const pct = k => `${((d(k) / wall) * 100).toFixed(1)}%`;
if (process.env.PROBE_AFTER) console.log('probe after', await page.eval(process.env.PROBE_AFTER));
console.log(JSON.stringify({ mode, seconds: SECONDS, shown, mainThreadBusy: pct('TaskDuration'), script: pct('ScriptDuration'), layout: pct('LayoutDuration'), style: pct('RecalcStyleDuration'), layouts: Math.round(d('LayoutCount')), styleRecalcs: Math.round(d('RecalcStyleCount')), heapMB: Math.round((b.JSHeapUsedSize ?? 0) / 1e6), nodes: b.Nodes, ...Object.fromEntries(Object.keys(cpuB).map(k => [`${k}CPU`, `${(((cpuB[k] - (cpuA[k] ?? 0)) / SECONDS) * 100).toFixed(1)}%`])) }));

if (profileArg) {
  // What is animating right now: each running animation, its keyframes' properties and its target.
  const anims = await page.eval(`document.getAnimations().map(a => { const t = a.effect && a.effect.target; const kf = a.effect && a.effect.getKeyframes ? a.effect.getKeyframes() : []; const props = [...new Set(kf.flatMap(k => Object.keys(k).filter(x => !['offset','computedOffset','easing','composite'].includes(x))))]; return (a.animationName || a.transitionProperty || a.constructor.name) + ' [' + props.join(',') + '] on ' + (t ? t.tagName.toLowerCase() + '.' + String(t.className && t.className.baseVal !== undefined ? t.className.baseVal : t.className).split(' ').slice(0, 6).join('.') : '?'); })`);
  const counts = {}; for (const x of anims) counts[x] = (counts[x] || 0) + 1;
  console.log('running animations:'); for (const [k, n] of Object.entries(counts).sort((x, y) => y[1] - x[1])) console.log(`  ${n} x ${k}`);
  const { profile } = await page.send('Profiler.stop');
  fs.writeFileSync(process.env.PROFILE_OUT ?? '/tmp/podcode-synthetic.cpuprofile', JSON.stringify(profile));
  const byId = new Map(profile.nodes.map(n => [n.id, n]));
  const self = new Map();
  profile.samples.forEach((id, i) => { const dt = profile.timeDeltas[i] ?? 0; self.set(id, (self.get(id) ?? 0) + dt); });
  const total = [...self.values()].reduce((x, y) => x + y, 0);
  const agg = new Map();
  for (const [id, us] of self) {
    const f = byId.get(id).callFrame;
    const key = `${f.functionName || '(anonymous)'} ${f.url ? path.basename(f.url) : ''}:${f.lineNumber + 1}`;
    agg.set(key, (agg.get(key) ?? 0) + us);
  }
  console.log('top self time (share of samples):');
  for (const [k, us] of [...agg].sort((x, y) => y[1] - x[1]).slice(0, 25)) console.log(`  ${((us / total) * 100).toFixed(1).padStart(5)}%  ${k}`);
}
console.log('errors', JSON.stringify(page.errors.map(e => String(e).split('\n')[0]).slice(0, 5)));
} finally { await page.close(); }

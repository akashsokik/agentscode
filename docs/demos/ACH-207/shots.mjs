// ACH-207: the built board, captured from a vite build of web/ on ACH-121's mocked app (no PodCode server),
// to compare with the approved demo (docs/demos/ACH-208, ACH-D187): the list with the toggle, the board,
// and a card held over another column. Its own headless Chrome, closed at the end (ALL-D20, ALL-N33).
//   ./node_modules/.bin/vite build --outDir /tmp/ach207-dist && node docs/demos/ACH-207/shots.mjs /tmp/ach207-dist
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { feed, load, openApp } from '../ACH-121/capture/app.mjs';
import { CLOCK, snapshot } from '../ACH-121/capture/fixture.mjs';

const dist = path.resolve(process.argv[2] ?? '/tmp/ach207-dist');
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'png');
fs.mkdirSync(out, { recursive: true });

// The demo's 20 issues (docs/demos/ACH-208/page.tsx), on the demo team.
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
let order = 0;
const issue = (key, title, status, extra = {}) => ({
  id: key.toLowerCase(), key, title, text: title, projectId: 'p-ach', status, priority: 'normal', labels: [], relations: [],
  order: order++, createdAt: CLOCK - 2 * DAY, updatedAt: CLOCK - 30 * MIN, by: 'super', activity: [], ...extra,
});
const claimed = (agentId, minutesAgo, leaseMinutes = 30) => ({
  agentId, claim: { agentId, claimedAt: CLOCK - minutesAgo * MIN, leaseUntil: CLOCK + leaseMinutes * MIN },
  activity: [{ at: CLOCK - minutesAgo * MIN, by: { kind: 'agent', id: agentId }, kind: 'claim' }],
});
const blocks = (...keys) => ({ relations: keys.map(k => ({ type: 'blocks', issueId: k.toLowerCase() })) });
const ISSUES = [
  issue('ACH-207', 'Lease renewal races a release after a restart', 'needs_you', { priority: 'urgent', agentId: 'eli', failed: { at: CLOCK - 20 * MIN, agentId: 'eli', reason: 'The release test fails one run in five.' }, updatedAt: CLOCK - 20 * MIN }),
  issue('ACH-212', 'Pick the default view for new projects', 'needs_you', { priority: 'high', forUser: true, updatedAt: CLOCK - 8 * MIN }),
  issue('ACH-205', 'Role lines in list_agents and the sidebar hover', 'in_review', { ...claimed('lux', 70), review: { agentId: 'kai', claimedAt: CLOCK - 10 * MIN, leaseUntil: CLOCK + 20 * MIN } }),
  issue('ACH-201', 'Stop button names the conversations it ends', 'in_review', { ...claimed('hal', 2 * 60), priority: 'low' }),
  issue('ACH-208', 'Kanban board view of Issues', 'in_progress', { ...claimed('hal', 12), priority: 'high', labels: ['ui'], ...blocks('ACH-209', 'ACH-210') }),
  issue('ACH-203', 'engine_usage tool and a usage field in list_agents', 'in_progress', { ...claimed('lux', 25), priority: 'high' }),
  issue('ACH-188', 'No background polling while the window is hidden', 'in_progress', { ...claimed('gus', 40) }),
  issue('ACH-196', 'Pair the Mac mini for remote tests', 'waiting', { priority: 'low', agentId: 'dee' }),
  issue('ACH-199', 'Release CI run for v0.4.2', 'waiting', {}),
  issue('ACH-209', 'Drag a card to another column to change its status', 'todo', { priority: 'high' }),
  issue('ACH-210', 'Remember the List / Board choice', 'todo', {}),
  issue('ACH-204', 'Usage line under the composer', 'todo', { agentId: 'ada', dueDate: '2026-12-02' }),
  issue('ACH-211', "Board view in the right panel's Issues tab", 'todo', { priority: 'low' }),
  issue('ACH-214', 'Move a card with Alt and the arrow keys', 'backlog', { priority: 'low' }),
  issue('ACH-213', 'Swimlanes by assignee', 'backlog', { priority: 'none' }),
  issue('ACH-215', 'Work-in-progress limits per column', 'backlog', { priority: 'none' }),
  issue('ACH-200', 'Builds fail on a node_modules self-link', 'done', { doneAt: CLOCK - 2 * HOUR, updatedAt: CLOCK - 2 * HOUR }),
  issue('ACH-187', 'Cheaper activity marks and per-second clocks', 'done', { doneAt: CLOCK - 4 * HOUR, updatedAt: CLOCK - 4 * HOUR }),
  issue('ACH-192', 'Reserved names refused case-insensitively', 'done', { doneAt: CLOCK - DAY, updatedAt: CLOCK - DAY }),
  issue('ACH-202', 'Engine usage in one issue (split into ACH-203 to ACH-205)', 'canceled', { priority: 'none', updatedAt: CLOCK - 3 * HOUR }),
];
const data = snapshot();
data.projects = data.projects.map(p => (p.id === 'p-ach' ? { ...p, code: 'ACH' } : p));
data.super = { ...data.super, issues: ISSUES };

// The Issues page alone in the window, as in the demo: no sidebar, rail or right panel.
const layout = { tabs: [{ id: 't-issues', content: { kind: 'issues' } }], panes: [{ id: 'p1', tabId: 't-issues' }], focused: 'p1', sidebar: false, sidebarView: 'agents', rail: false, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [], projectId: null, openSection: 'agents' };
const DISPLAY = 'podcode.issues.display';

const exe = process.env.PODCODE_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ach207-chrome-'));
const chrome = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank'], { stdio: 'ignore' });
const stop = () => new Promise(resolve => {
  if (chrome.exitCode !== null || chrome.signalCode !== null) return resolve();
  chrome.once('exit', resolve);
  chrome.kill('SIGTERM');
  setTimeout(() => chrome.kill('SIGKILL'), 3000).unref();
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { chrome.kill('SIGTERM'); process.exit(1); });

let page;
try {
  let port = '';
  const start = Date.now();
  while (!/^\d+$/.test(port)) {
    if (Date.now() - start > 20_000) throw new Error('No Chrome debugging port within 20 seconds.');
    try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); } catch {}
    if (!/^\d+$/.test(port)) await new Promise(r => setTimeout(r, 50));
  }
  page = await openApp(dist, Number(port));
  await page.send('Page.bringToFront');
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  // As the desktop app: its window opens the socket without a browser ticket (web/browserAuth.ts, ACH-129).
  await page.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) PodCode/0.4.2 Chrome/142.0.0.0 Electron/39.0.0 Safari/537.36', platform: 'MacIntel' });
  const settle = async () => {
    await page.eval(`(() => { const st = document.createElement('style'); st.textContent = '*,*::before,*::after{transition:none!important;animation:none!important}'; document.head.appendChild(st); document.getAnimations().forEach(a => { try { a.finish(); } catch {} }); document.activeElement?.blur?.(); return 1; })()`);
    for (let k = 0; k < 4; k++) { await page.sleep(120); await page.eval('new Promise(r => requestAnimationFrame(() => r(1)))'); }
  };
  const files = [];
  const shot = async name => { const file = path.join(out, name); await page.shot(file); files.push(path.relative(here, file)); };
  for (const theme of ['dark', 'light']) {
    for (const view of ['list', 'board']) {
      await load(page, { theme, layout, width: 1440, height: 860, scale: 2 });
      await page.eval(`localStorage.setItem(${JSON.stringify(DISPLAY)}, ${JSON.stringify(JSON.stringify({ layout: view }))})`);
      await page.goto('https://podcode.test/', 900);
      await feed(page, { type: 'snapshot', data });
      await settle();
      await shot(`${view === 'list' ? '1-list-with-toggle' : '2-board'}-${theme}.png`);
    }
    // A card in the hand: ACH-209 from Todo, held over In progress below ACH-208, as a hand drags it.
    const from = await page.eval(`(() => { const r = document.querySelector('[data-board-card="ach-209"] [data-card-face]').getBoundingClientRect(); return { x: r.left + 120, y: r.top + 40 }; })()`);
    const to = await page.eval(`(() => { const r = document.querySelector('[data-board-card="ach-208"]').getBoundingClientRect(); return { x: r.left + 140, y: r.bottom + 30 }; })()`);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 12; i++) {
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + (to.x - from.x) * i / 12, y: from.y + (to.y - from.y) * i / 12, button: 'left', buttons: 1 });
      await page.sleep(30);
    }
    await settle();
    await shot(`3-board-dragging-${theme}.png`);
    // Let go elsewhere: Escape the drag by releasing over the header, where no column takes it.
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 20, y: 10, button: 'left', buttons: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 20, y: 10, button: 'left', buttons: 0, clickCount: 1 });
  }
  console.log(files.join('\n'));
  console.log('page errors', JSON.stringify(page.errors));
} finally {
  await page?.close().catch(() => {});
  await stop();
  fs.rmSync(profile, { recursive: true, force: true });
}

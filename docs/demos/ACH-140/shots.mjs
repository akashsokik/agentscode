// ACH-140 (ACH-D169): the project lead picker in the real app, before (main 40ac523, with ACH-138's
// server side and no picker) and after (this branch), at the demo's width (780 x 560, 2x), dark and light.
// Vite builds of each, with ACH-121's mocked app (no PodCode server; Chrome headless on CDP_PORT).
//   (main 40ac523) npx vite build --outDir /tmp/ach140-before-dist --emptyOutDir
//   (this branch) npx vite build --outDir /tmp/ach140-after-dist --emptyOutDir
//   node docs/demos/ACH-140/shots.mjs /tmp/ach140-before-dist before
//   node docs/demos/ACH-140/shots.mjs /tmp/ach140-after-dist after
// After: the menu's picks go out as PATCH /api/projects/:id/lead (checked in the mock's calls), then
// the project event the server broadcasts is fed in, and the sidebar must change with no reload.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { feed, load, mock, openApp } from '../ACH-121/capture/app.mjs';
import { snapshot } from '../ACH-121/capture/fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(process.argv[2] ?? '/tmp/ach140-after-dist');
const tag = process.argv[3] ?? 'after';
const out = path.join(here, 'png');
fs.mkdirSync(out, { recursive: true });
const page = await openApp(dist, Number(process.env.CDP_PORT ?? 9423));
await page.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) PodCode/0.3.3 Chrome/142.0.0.0 Electron/39.0.0 Safari/537.36', platform: 'MacIntel' });

const PROJECT = 'p-ach';
const data = snapshot();
const project = data.projects.find(p => p.id === PROJECT);
const layout = { tabs: [], panes: [{ id: 'p1', tabId: null }], focused: 'p1', sidebar: true, sidebarView: 'agents', rail: false, workspace: true, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [], projectId: PROJECT, openSection: 'projects' };
const lines = [];
const text = js => page.eval(js);
const leadLine = () => text(`document.querySelector('[data-lead-line]')?.textContent ?? null`);
const roles = () => text(`[...document.querySelectorAll('aside[aria-label$="workspace"] button .shrink-\\\\[999\\\\]')].map(e => e.textContent).join(' | ')`);
const still = async () => {
  await page.eval(`(() => { const st = document.createElement('style'); st.textContent = '*,*::before,*::after{transition:none!important;animation:none!important}'; document.head.appendChild(st); document.getAnimations().forEach(a => { try { a.finish(); } catch {} }); return 1; })()`);
  for (let k = 0; k < 4; k++) { await page.sleep(120); await page.eval('new Promise(r => requestAnimationFrame(() => r(1)))'); }
};
const shot = async name => { await still(); const file = path.join(out, `${name}.png`); await page.shot(file); lines.push(path.relative(here, file)); };
const openMenu = async () => {
  await page.click(`aside[aria-label$="workspace"] button[aria-label="${project.name} actions"]`);
  await page.sleep(300);
};
const openLead = async () => {
  const ok = await text(`(() => { const b = [...document.querySelectorAll('[role="menu"] button')].find(b => b.textContent.trim().startsWith('Lead')); if (!b) return false; b.click(); return true; })()`);
  if (!ok) throw new Error('no Lead row in the project menu');
  await page.sleep(400);
};
const rowIn = (label, title) => `[...document.querySelectorAll('[role="menu"][aria-label="${label}"] button')].find(b => b.textContent.trim().startsWith(${JSON.stringify(title)}))`;
const hover = async (label, title) => {
  const box = await text(`(() => { const b = ${rowIn(label, title)}; if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!box) throw new Error(`no ${title} row`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await page.sleep(200);
};
const pick = async (label, title) => { if (!(await text(`(() => { const b = ${rowIn(label, title)}; if (!b) return false; b.click(); return true; })()`))) throw new Error(`no ${title} row`); await page.sleep(300); };
const sent = () => mock.calls.filter(c => c.startsWith('PATCH /api/projects/'));

for (const theme of ['dark', 'light']) {
  mock.snapshot = {};
  mock.calls.length = 0;
  await load(page, { theme, layout, width: 780, height: 560 });
  await feed(page, { type: 'snapshot', data });
  await page.eval(`document.activeElement?.blur?.()`);
  await page.sleep(500);
  if (tag === 'before') {
    await shot(`before-agents-${theme}`);
    await openMenu();
    await shot(`before-menu-${theme}`);
    continue;
  }
  const sub = `Lead of ${project.name}`;
  // 1. No lead: the SuperAgent stands in.
  lines.push(`  ${theme} 1 line: ${await leadLine()}`);
  await shot(`after-1-no-lead-${theme}`);
  // 2. Choosing: the menu's Lead row (value SuperAgent) and its submenu, pointing at Gus.
  await openMenu();
  await openLead();
  await hover(sub, 'Gus');
  await shot(`after-2-choosing-a-lead-${theme}`);
  // 2b. All-projects agents are offered too, after the project's own (Kai's MINOR 1): pointing at Fen.
  const listed = await text(`[...document.querySelectorAll('[role="menu"][aria-label="${sub}"] button')].map(b => b.textContent.trim()).join(' | ')`);
  lines.push(`  ${theme} submenu: ${listed}`);
  await hover(sub, 'Fen');
  await shot(`after-5-all-projects-agent-${theme}`);
  await hover(sub, 'Gus');
  // 3. Gus picked: the request, then the server's broadcast; the column changes with no reload.
  await pick(sub, 'Gus');
  lines.push(`  ${theme} sent: ${sent().join(' ; ')}`);
  await feed(page, { type: 'project', project: { ...project, leadId: 'gus' } });
  await page.eval(`document.activeElement?.blur?.()`);
  lines.push(`  ${theme} 3 line: ${await leadLine()} / roles: ${await roles()}`);
  await shot(`after-3-lead-set-${theme}`);
  // 4. Clearing: the submenu with Gus in force, pointing at None; then None picked.
  await openMenu();
  await openLead();
  await hover(sub, 'None');
  await shot(`after-4-clearing-the-lead-${theme}`);
  await pick(sub, 'None');
  await feed(page, { type: 'project', project: { ...project } });
  lines.push(`  ${theme} sent: ${sent().join(' ; ')}`);
  lines.push(`  ${theme} 4 line after None: ${await leadLine()} / roles: ${await roles()}`);
}
// A short window (420 px): the Lead submenu stays inside it and scrolls; its last row can be reached.
if (tag === 'after') for (const theme of ['dark', 'light']) {
  mock.calls.length = 0;
  await load(page, { theme, layout, width: 780, height: 420 });
  await feed(page, { type: 'snapshot', data });
  await page.eval(`document.activeElement?.blur?.()`);
  await page.sleep(500);
  await openMenu();
  await openLead();
  const sub = `Lead of ${project.name}`;
  const box = await text(`(() => { const m = document.querySelector('[role="menu"][aria-label="${sub}"]'); const r = m.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), scrollHeight: m.scrollHeight, clientHeight: m.clientHeight, innerHeight }; })()`);
  lines.push(`  ${theme} short window: ${JSON.stringify(box)}`);
  if (!(box.bottom <= box.innerHeight && box.scrollHeight > box.clientHeight)) throw new Error('the submenu does not stay in the window and scroll');
  await text(`(() => { const m = document.querySelector('[role="menu"][aria-label="${sub}"]'); m.scrollTop = m.scrollHeight; return m.scrollTop; })()`);
  await page.sleep(200);
  await hover(sub, 'Mo');
  const last = await text(`(() => { const m = document.querySelector('[role="menu"][aria-label="${sub}"]'); const b = ${rowIn(sub, 'Mo')}; const r = b.getBoundingClientRect(), q = m.getBoundingClientRect(); return { lastRowBottom: Math.round(r.bottom), menuBottom: Math.round(q.bottom), visible: r.bottom <= q.bottom + 1 && r.top >= q.top - 1 }; })()`);
  lines.push(`  ${theme} last row (Mo) after scrolling: ${JSON.stringify(last)}`);
  if (!last.visible) throw new Error('the last row is not reachable');
  await shot(`after-6-short-window-scrolled-${theme}`);
}
console.log(lines.join('\n'));
console.log('page errors', JSON.stringify(page.errors));
await page.close();
process.exit(page.errors.length ? 1 : 0);

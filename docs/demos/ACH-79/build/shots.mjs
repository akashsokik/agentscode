// Screenshots of the built Overview (the real components, on the fixture's data): the team in its
// four states, one agent's Overview, and what opens, at 360 and 280px, dark and light.
// node docs/demos/ACH-79/build/shots.mjs <fixture.json> <outDir>
// Take them on a fresh fixture: the states are gone through once, in order.
import fs from 'node:fs';
import path from 'node:path';
import { connect } from './cdp.mjs';

const info = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const out = process.argv[3];
fs.mkdirSync(out, { recursive: true });
const { ids, project, origin, control } = info;
const page = await connect();
await page.viewport(1440, 1100, 2);
await page.dark(true);
await page.goto(info.login, 1200);

const tabs = Object.entries(ids).map(([name, agentId]) => ({ id: `t-${name}`, content: { kind: 'agent', agentId } }));
async function show(who, { width = 360, theme = 'dark', wait = 1700 } = {}) {
  await page.dark(theme === 'dark');
  // Overview is hidden by default (ACH-D103): show every tab.
  const layout = { tabs, panes: [{ id: 'p1', tabId: `t-${who}` }], focused: 'p1', sidebar: true, sidebarView: 'agents', rail: true, rightPanel: true, rightView: 'overview', superView: 'overview', superPanelShown: true, hiddenPanelTabs: [], widths: { panel: width }, projectId: project };
  await page.goto(origin + '/', 200);
  await page.eval(`localStorage.setItem('podcode:layout', ${JSON.stringify(JSON.stringify(layout))}); localStorage.setItem('podcode:theme', ${JSON.stringify(theme)})`);
  await page.goto(origin + '/', wait);
}
/** The panel, down to the end of the Overview's content. */
async function shot(name) {
  const clip = await page.eval(`(() => { const a = document.querySelector('aside[aria-label="Panel"]'), c = document.querySelector('[data-overview-sheet] > div'); if (!a || !c) return null; const r = a.getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: Math.min(r.height, c.getBoundingClientRect().bottom - r.top) }; })()`);
  if (!clip) { console.log('MISSING', name); return; }
  await page.shot(path.join(out, `${name}.png`), clip);
  console.log('shot', name, `${Math.round(clip.width)}x${Math.round(clip.height)}`);
}
const click = async sel => { const ok = await page.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`); if (!ok) console.log('NO SUCH', sel); await page.sleep(350); };
const row = id => `[data-panel-row="${id}"] [data-panel-row-main]`;
const state = async name => { const res = await fetch(`${control}/state/${name}`); if (!res.ok) throw new Error(`state ${name}: ${await res.text()}`); };
const each = async fn => { for (const theme of ['dark', 'light']) for (const width of [360, 280]) await fn(theme, width, `${width}${theme === 'light' ? '-light' : ''}`); };
const wide = async fn => { for (const theme of ['dark', 'light']) await fn(theme, theme === 'light' ? '-light' : ''); };

await state('idle');
await each(async (theme, width, tag) => { await show('SuperAgent', { theme, width }); await shot(`team-idle-${tag}`); });
await each(async (theme, width, tag) => { await show('Jun', { theme, width }); await shot(`agent-idle-${tag}`); });

await state('busy');
await each(async (theme, width, tag) => { await show('SuperAgent', { theme, width }); await shot(`team-busy-${tag}`); });
await each(async (theme, width, tag) => { await show('Jun', { theme, width }); await shot(`agent-working-${tag}`); });
await each(async (theme, width, tag) => { await show('Jun', { theme, width }); await click(row('task')); await shot(`agent-task-open-${tag}`); });
await wide(async (theme, tag) => { await show('SuperAgent', { theme }); await click(row('idle')); await shot(`open-idle-unfolded${tag}`); });
await wide(async (theme, tag) => { await show('SuperAgent', { theme }); await click(row(`member:${ids.Jun}`)); await shot(`open-member${tag}`); });

await state('needs');
await each(async (theme, width, tag) => { await show('SuperAgent', { theme, width }); await shot(`team-needs-${tag}`); });
await each(async (theme, width, tag) => { await show('Cy', { theme, width }); await shot(`agent-needs-you-${tag}`); });
await wide(async (theme, tag) => { await show('SuperAgent', { theme }); await click('[data-overview-need="q-push"] > button'); await shot(`open-question${tag}`); });

await state('day');
await each(async (theme, width, tag) => { await show('SuperAgent', { theme, width }); await shot(`team-day-${tag}`); });
await each(async (theme, width, tag) => { await show('Jun', { theme, width }); await shot(`agent-day-${tag}`); });
await wide(async (theme, tag) => { await show('SuperAgent', { theme }); await click(row('kind:report')); await click(row('report:r-80')); await shot(`open-reports${tag}`); });

console.log('errors', JSON.stringify(page.errors));
await page.close();
process.exit(0);

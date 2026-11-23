// Screenshots of the built tabs (the real components, on the fixture's data), dark and light.
// node docs/demos/ACH-77/build/shots.mjs <fixture.json> <outDir> [login]
import fs from 'node:fs';
import path from 'node:path';
import { connect } from './cdp.mjs';

const info = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const out = process.argv[3];
fs.mkdirSync(out, { recursive: true });
const { ids, project, origin } = info;
const page = await connect();
await page.viewport(1440, 900, 2);
if (process.argv[4] === 'login') { await page.dark(true); await page.goto(info.login, 1200); }

const tabs = Object.entries(ids).map(([name, agentId]) => ({ id: `t-${name}`, content: { kind: 'agent', agentId } }));
export async function show(who, view, { width = 340, theme = 'dark', wait = 1800 } = {}) {
  await page.dark(theme === 'dark');
  // Every tab shown: the four built here are hidden by default (ACH-D103).
  const layout = { tabs, panes: [{ id: 'p1', tabId: `t-${who}` }], focused: 'p1', sidebar: true, sidebarView: 'agents', rail: true, rightPanel: true, rightView: view, superView: view, superPanelShown: true, hiddenPanelTabs: [], widths: { panel: width }, projectId: project };
  await page.goto(origin + '/', 200);
  await page.eval(`localStorage.setItem('podcode:layout', ${JSON.stringify(JSON.stringify(layout))}); localStorage.setItem('podcode:theme', ${JSON.stringify(theme)})`);
  await page.goto(origin + '/', wait);
}
const PANEL = 'aside[aria-label="Panel"]';
const shot = async (name, height = 700) => {
  const clip = await page.box(PANEL, 0);
  if (!clip) { console.log('MISSING', name); return; }
  clip.height = Math.min(clip.height, height);
  await page.shot(path.join(out, `${name}.png`), clip);
  console.log('shot', name, `${Math.round(clip.width)}x${Math.round(clip.height)}`);
};
const click = sel => page.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
const clickText = (sel, text) => page.eval(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find(e => e.textContent.trim().startsWith(${JSON.stringify(text)})); if (!el) return false; el.click(); return true; })()`);
const type = (sel, text) => page.eval(`(() => { const i = document.querySelector(${JSON.stringify(sel)}); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify(text)}); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);

for (const theme of ['dark', 'light']) {
  const t = theme === 'dark' ? '' : '-light';
  await show('Ellis', 'overview', { theme }); await shot(`overview-working${t}`);
  await show('Rowan', 'overview', { theme }); await shot(`overview-needs-you${t}`);
  await show('June', 'overview', { theme }); await shot(`overview-idle${t}`);
  await show('SuperAgent', 'overview', { theme }); await shot(`overview-team${t}`, 900);

  await show('Ellis', 'notes', { theme }); await shot(`notes${t}`);
  await clickText(`${PANEL} button[aria-expanded]`, 'Replaced'); await page.sleep(300); await shot(`notes-replaced${t}`, 760);
  await type(`${PANEL} input`, 'scroll'); await page.sleep(900); await shot(`notes-search${t}`);
  await show('Ellis', 'notes', { theme });
  await click(`${PANEL} [data-panel-row="SAP-D4"] [data-panel-row-main]`); await page.sleep(700); await shot(`notes-open${t}`, 760);

  await show('SuperAgent', 'decisions', { theme }); await shot(`decisions${t}`);
  await click(`${PANEL} [data-panel-row] [data-panel-row-main]`); await page.sleep(400); await shot(`decisions-open${t}`);
  await clickText(`${PANEL} [role=group] button`, 'Asked you'); await page.sleep(400); await shot(`decisions-asked${t}`);
  await show('SuperAgent', 'decisions', { theme, width: 280 }); await shot(`decisions-280${t}`);

  await show('SuperAgent', 'routines', { theme }); await shot(`routines${t}`);
  await click(`${PANEL} [data-panel-row] [data-panel-row-main]`); await page.sleep(400); await shot(`routines-open${t}`);
  await click(`${PANEL} [data-panel-add]`); await page.sleep(400); await shot(`routines-add${t}`);
}
console.log('errors', JSON.stringify(page.errors));
await page.close();

// Screenshots of the built composer (the real component, on the fixture's data): idle, typing and
// running, at a wide and a narrow pane, dark and light.
// node docs/demos/ACH-82/build/shots.mjs <fixture.json> <outDir>
import fs from 'node:fs';
import path from 'node:path';
import { connect } from './cdp.mjs';

const info = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const out = process.argv[3];
fs.mkdirSync(out, { recursive: true });
const { ids, project, origin, control } = info;
const page = await connect();
await page.viewport(900, 700, 2);
await page.dark(true);
await page.goto(info.login, 1200);

const tabs = Object.entries(ids).map(([name, agentId]) => ({ id: `t-${name}`, content: { kind: 'agent', agentId } }));
/** One agent's pane alone, as wide as the window: the composer is the pane's width, up to its own 768px. */
async function show(who, { width, theme }) {
  await page.viewport(width, 700, 2);
  await page.dark(theme === 'dark');
  const layout = { tabs, panes: [{ id: 'p1', tabId: `t-${who}` }], focused: 'p1', sidebar: false, rail: false, rightPanel: false, superPanelShown: false, hiddenPanelTabs: [], projectId: project };
  await page.goto(origin + '/', 200);
  await page.eval(`localStorage.setItem('podcode:layout', ${JSON.stringify(JSON.stringify(layout))}); localStorage.setItem('podcode:theme', ${JSON.stringify(theme)})`);
  await page.goto(origin + '/', 1500);
}
const type = text => page.eval(`(() => { const t = document.querySelector('[data-composer] textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, ${JSON.stringify(text)}); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
async function shot(name) {
  await page.sleep(250);
  const clip = await page.box('[data-composer]', 0);
  if (!clip) { console.log('MISSING', name); return; }
  await page.shot(path.join(out, `${name}.png`), clip);
  console.log('shot', name, `${Math.round(clip.width)}x${Math.round(clip.height)}`);
}
const state = async name => { const res = await fetch(`${control}/state/${name}`); if (!res.ok) throw new Error(await res.text()); };
const TYPED = 'Keep the ring beside the number, and say where it works in a word.';
for (const theme of ['dark', 'light']) for (const [w, width] of [['wide', 734], ['narrow', 340]]) {
  const tag = `${w}${theme === 'light' ? '-light' : ''}`;
  await state('idle');
  await show('Jun', { width, theme });
  await shot(`jun-idle-${tag}`);
  await type(TYPED); await shot(`jun-typing-${tag}`); await type('');
  await state('running'); await page.sleep(400);
  await shot(`jun-running-${tag}`);
  if (w === 'wide') { await show('SuperAgent', { width, theme }); await shot(`super-running-${tag}`); await show('Cody', { width, theme }); await shot(`cody-running-${tag}`); await show('Solo', { width, theme }); await page.eval(`document.querySelector('[data-composer] button[aria-label="Session actions"]').click()`); await page.sleep(400); const clip = await page.eval(`(() => { const c = document.querySelector('[data-composer]').getBoundingClientRect(); const m = document.querySelector('[data-composer-folder]')?.closest('[role=dialog], [data-popover], div[class*="absolute"], div[style*="position"]')?.getBoundingClientRect(); const top = Math.min(c.top, m ? m.top : c.top) - 8; return { x: c.left, y: top, width: c.width, height: c.bottom - top }; })()`); await page.shot(path.join(out, `solo-menu-${tag}.png`), clip); console.log('shot', `solo-menu-${tag}`); }
}
console.log('errors', JSON.stringify(page.errors));
await page.close();
process.exit(0);

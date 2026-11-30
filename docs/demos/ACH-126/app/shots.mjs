// ACH-126 build (ACH-D163): the app before (main a349a9e, dots) and after (Solid on the Dark tile, the
// default), from vite builds with the ACH-121 fixture (docs/demos/ACH-121/capture). Each screen in dark
// and light: Home (the sidebar at 20 px, the crew at 34 px, the SuperAgent at 40), Cy's transcript with
// the overview open (the tab at 14 px, the turn lines at 22, the overview header at 25), and 4x close-ups
// of the sidebar rows, the crew, the overview header and the avatar picker; the close-ups also after in Ink. Reduce motion
// is on, so no face is caught mid-blink. Chrome headless on CDP_PORT (default 9431); no PodCode server.
//   (main)   npx vite build --outDir /tmp/ach126-before-dist --emptyOutDir
//   (branch) npx vite build --outDir /tmp/ach126-after-dist --emptyOutDir
//   node docs/demos/ACH-126/app/shots.mjs /tmp/ach126-before-dist /tmp/ach126-after-dist
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, mock, openApp } from '../../ACH-121/capture/app.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const builds = { before: path.resolve(process.argv[2] ?? '/tmp/ach126-before-dist'), after: path.resolve(process.argv[3] ?? '/tmp/ach126-after-dist') };
const out = path.join(here, 'png');
fs.mkdirSync(out, { recursive: true });

const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [] };
const HOME = { tabs: [], panes: [{ id: 'p1', tabId: null }], focused: 'p1', ...COLUMNS, projectId: null, openSection: 'agents' };
const CY = { tabs: [{ id: 't-cy', content: { kind: 'agent', agentId: 'cy' } }], panes: [{ id: 'p1', tabId: 't-cy' }], focused: 'p1', ...COLUMNS, projectId: null, openSection: 'agents', rightPanel: true, rightView: 'overview' };
// On first load the app opens the most recently active agent (App.tsx); closing its tab shows Home.
const toHome = async page => { await page.eval(`document.querySelector('button[aria-label^="Close "]')?.click()`); await page.sleep(400); };

const SCREENS = [
  { id: 'home', layout: HOME, after: toHome },
  { id: 'agent', layout: CY },
];
const CLOSE = [
  { id: 'sidebar', layout: CY, clip: '[data-agent-row]', pad: 4 },
  { id: 'crew', layout: HOME, after: toHome, clip: 'svg.size-10, svg.size-\\[34px\\]', pad: 6 },
  { id: 'header', layout: CY, clip: '[data-overview-sheet] header', pad: 6 },
  // Agent settings: the avatar picker's chosen look (40 px), twelve heads and eighteen colours (always in colour).
  { id: 'picker', layout: CY, clip: '[role="radiogroup"][aria-label="Head"], [role="radiogroup"][aria-label="Colour"]', pad: 6,
    after: async page => { await page.eval(`document.querySelector('button[aria-label="Agent settings"]')?.click()`); await page.sleep(500); await page.eval(`document.querySelector('[role="radiogroup"][aria-label="Head"]')?.scrollIntoView({ block: 'center' })`); await page.sleep(300); } },
];

const files = [];
const errors = [];
for (const [when, dist] of Object.entries(builds)) {
  const page = await openApp(dist, Number(process.env.CDP_PORT ?? 9431));
  for (const theme of ['dark', 'light']) {
    for (const s of SCREENS) {
      mock.snapshot = {};
      await load(page, { theme, layout: s.layout });
      await page.eval(`document.activeElement?.blur?.()`);
      if (s.after) await s.after(page);
      await page.sleep(500);
      const file = path.join(out, `${s.id}-${when}-${theme}.png`);
      await page.shot(file);
      files.push(path.relative(here, file));
    }
    for (const s of CLOSE) for (const avatars of when === 'after' ? ['colour', 'ink'] : ['colour']) {
      mock.snapshot = {};
      await load(page, { theme, layout: s.layout, scale: 4, avatars });
      await page.eval(`document.activeElement?.blur?.()`);
      if (s.after) await s.after(page);
      await page.sleep(500);
      const clip = await page.box(s.clip, s.pad);
      if (!clip) throw new Error(`${when} ${s.id}: nothing matches ${s.clip}`);
      const file = path.join(out, `closeup-${s.id}-${when}${avatars === 'ink' ? '-ink' : ''}-${theme}.png`);
      await page.shot(file, clip);
      files.push(path.relative(here, file));
    }
  }
  // The after build draws Solid on the Dark tile by default: check it did, so a stale build is caught.
  if (when === 'after' && !(await page.eval(`Boolean(document.querySelector('svg.avatar-bot > rect'))`))) throw new Error('the after build drew no tile');
  errors.push(...page.errors.map(e => `${when}: ${e}`));
  await page.close();
}
console.log(files.join('\n'));
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
process.exit(0);

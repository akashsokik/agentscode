// ACH-123 (ACH-D160): Settings > Messaging's awareness row before and after the relabel, in the real
// app, from a vite build of main 5750d64 (before) and of feat/ACH-123-awareness-label (after), with
// ACH-121's harness and demo data. Chrome headless on CDP_PORT (default 9421), with its own profile;
// no PodCode server runs.
//   git stash / checkout 5750d64: npx vite build --outDir /tmp/ach123-before --emptyOutDir
//   on the branch:                npx vite build --outDir /tmp/ach123-after --emptyOutDir
//   node docs/demos/ACH-123/capture/shots.mjs /tmp/ach123-before before
//   node docs/demos/ACH-123/capture/shots.mjs /tmp/ach123-after after
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { feed, load, openApp } from '../../ACH-121/capture/app.mjs';
import { snapshot } from '../../ACH-121/capture/fixture.mjs';

const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.resolve(process.argv[2] ?? '/tmp/ach123-after');
const tag = process.argv[3] ?? 'after';
const page = await openApp(dist, Number(process.env.CDP_PORT ?? 9421));

const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [] };
// Settings never reopen at start (web/layout.ts), but the section is kept: Cmd+, opens Messaging.
const layout = { tabs: [{ id: 't-cy', content: { kind: 'agent', agentId: 'cy' } }], panes: [{ id: 'p1', tabId: 't-cy' }], focused: 'p1', ...COLUMNS, projectId: null, openSection: 'agents', settingsSection: 'messaging' };

/** Settings > Messaging open, with the awareness level the server would broadcast. */
async function messaging(theme, awareness) {
  await load(page, { theme, layout });
  await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', code: 'Comma', metaKey: true, bubbles: true }))`);
  await page.sleep(500);
  await feed(page, { type: 'settings', settings: { ...snapshot().settings, awareness } });
  await page.eval(`document.activeElement?.blur?.()`);
  await page.sleep(400);
  const row = await page.eval(`(() => { const el = document.querySelector('[data-setting-id="awareness"]'); if (!el) return null; return { label: el.querySelector('[role="radio"][aria-checked="true"]')?.textContent, text: el.textContent }; })()`);
  if (!row) throw new Error('no awareness row: Settings > Messaging did not open');
  return row;
}

const out = [];
fs.mkdirSync(path.join(demo, 'shots'), { recursive: true });
const shots = [
  ...['off', 'project', 'all'].map(level => ({ theme: 'dark', level, clip: true })),
  { theme: 'light', level: 'off', clip: true },
  { theme: 'dark', level: 'off', clip: false },
];
for (const s of shots) {
  const row = await messaging(s.theme, s.level);
  const file = path.join(demo, 'shots', s.clip ? `row-${tag}-${s.level}-${s.theme}.png` : `page-${tag}-${s.level}-${s.theme}.png`);
  await page.shot(file, s.clip ? await page.box('[data-setting-id="awareness"]', 8) : undefined);
  out.push(`${path.basename(file)}  picked: ${row.label}  row: ${row.text}`);
}
console.log(out.join('\n'));
console.log('page errors', JSON.stringify(page.errors));
await page.close();
process.exit(page.errors.length ? 1 : 0);

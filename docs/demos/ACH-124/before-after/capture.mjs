// ACH-124 before and after: the app icon, the sidebar's mark in dark and light, and the menu bar icon,
// on main 9b24a94 (before) and on feat/ACH-124-logo-build (after). The sidebar crops are from the real
// app: vite builds of both, driven by ACH-121's harness (docs/demos/ACH-121/capture) with its demo data.
//   node docs/demos/ACH-124/before-after/capture.mjs <before-repo> <before-dist> <after-dist>
// <before-repo> is a checkout of main 9b24a94 (its build/icon.png and electron/trayMark.ts).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const [beforeRepo, beforeDist, afterDist] = process.argv.slice(2).map(p => path.resolve(p));
const { openApp, load } = await import(path.join(repo, 'docs/demos/ACH-121/capture/app.mjs'));
const { png } = await import(path.join(repo, 'scripts/logoRaster.ts'));
const port = Number(process.env.CDP_PORT ?? 9425);
const raw = path.join(here, 'raw');
fs.mkdirSync(raw, { recursive: true });

// The menu bar templates (black, the alpha is the shape) as PNGs: before, the Block; after, the cells.
const before = await import(path.join(beforeRepo, 'electron/trayMark.ts'));
const after = await import(path.join(repo, 'electron/trayMark.ts'));
fs.writeFileSync(path.join(raw, 'tray-before.png'), png(36, before.blockTemplatePixels(36)));
fs.writeFileSync(path.join(raw, 'tray-after.png'), png(36, after.logoTemplatePixels(36)));
fs.copyFileSync(path.join(beforeRepo, 'build/icon.png'), path.join(raw, 'icon-before.png'));
fs.copyFileSync(path.join(repo, 'build/icon.png'), path.join(raw, 'icon-after.png'));

// The sidebar's mark and name, from each build, in dark and light, at 3x.
const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [] };
const layout = { tabs: [{ id: 't-cy', content: { kind: 'agent', agentId: 'cy' } }], panes: [{ id: 'p1', tabId: 't-cy' }], focused: 'p1', ...COLUMNS, projectId: null, openSection: 'agents' };
for (const [which, dist] of [['before', beforeDist], ['after', afterDist]]) {
  const page = await openApp(dist, port);
  for (const theme of ['dark', 'light']) {
    await load(page, { theme, layout, width: 900, height: 600, scale: 3 });
    // The mark and the name beside it, a little room round them.
    const clip = await page.eval(`(() => { const mark = document.querySelector('nav[aria-label="PodCode"] svg'); const name = [...mark.parentElement.querySelectorAll('*')].find(e => e !== mark && !e.closest('svg') && e.textContent.trim() === 'PodCode') ?? mark; const a = mark.getBoundingClientRect(), b = name.getBoundingClientRect(); const x0 = Math.min(a.left, b.left) - 10, y0 = Math.min(a.top, b.top) - 8, x1 = Math.max(a.right, b.right) + 10, y1 = Math.max(a.bottom, b.bottom) + 8; return { x: Math.max(0, x0), y: Math.max(0, y0), width: x1 - x0, height: y1 - y0 }; })()`);
    await page.shot(path.join(raw, `sidebar-${theme}-${which}.png`), clip);
  }
  if (page.errors.length) throw new Error(`${which}: ${page.errors.join('; ')}`);
  await page.close();
}

// The sheet: each item before and after, side by side, one PNG per item.
const page = await openApp(afterDist, port);
await page.viewport(1100, 700, 2);
const img = name => `raw/${name}`; // relative: index.html sits beside raw/
const ITEMS = [
  { id: 'app-icon', title: 'macOS app icon (1024 px, shown at 240, and the Dock at 64)', cell: w => `<img src="${img(`icon-${w}.png`)}" width="240"><img src="${img(`icon-${w}.png`)}" width="64">` },
  { id: 'sidebar-dark', title: 'Sidebar mark, dark (the real app, 3x)', cell: w => `<img src="${img(`sidebar-dark-${w}.png`)}" height="108">` },
  { id: 'sidebar-light', title: 'Sidebar mark, light (the real app, 3x)', cell: w => `<img src="${img(`sidebar-light-${w}.png`)}" height="108">` },
  { id: 'menu-bar', title: 'Menu bar icon (18 pt template, on a light and a dark bar, at 3x and true size)', cell: w => ['light', 'dark'].map(bar => `<div class="bar ${bar}"><img class="px" src="${img(`tray-${w}.png`)}" width="54"><img src="${img(`tray-${w}.png`)}" width="18"></div>`).join('') },
];
const html = `<!doctype html><meta charset="utf-8"><style>
  body { margin: 0; padding: 20px 24px; background: #0f0f0f; color: #e8e8e8; font: 13px/1.5 -apple-system, BlinkMacSystemFont, sans-serif; }
  section { margin: 0 0 22px; } h2 { font-size: 14px; margin: 0 0 8px; font-weight: 600; }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; } .cell { background: #181818; border-radius: 10px; padding: 12px 14px; display: flex; align-items: flex-end; gap: 16px; flex-wrap: wrap; }
  .cell b { width: 100%; font-size: 11px; font-weight: 500; color: #9a9a9a; } img { display: block; } img.px { image-rendering: pixelated; }
  .bar { display: flex; align-items: center; gap: 14px; padding: 8px 14px; border-radius: 6px; } .bar.light { background: #ececec; } .bar.dark { background: #2b2b2b; } .bar.dark img { filter: invert(1); }
</style>${ITEMS.map(it => `<section id="${it.id}"><h2>${it.title}</h2><div class="pair"><div class="cell"><b>Before (main 9b24a94)</b>${it.cell('before')}</div><div class="cell"><b>After (ACH-124)</b>${it.cell('after')}</div></div></section>`).join('')}`;
fs.writeFileSync(path.join(here, 'index.html'), html);
await page.goto(pathToFileURL(path.join(here, 'index.html')).href, 600);
for (const it of ITEMS) {
  const clip = await page.box(`#${it.id}`, 8);
  await page.shot(path.join(here, `${it.id}.png`), clip);
  console.log(`${it.id}.png`);
}
await page.close();
process.exit(0);

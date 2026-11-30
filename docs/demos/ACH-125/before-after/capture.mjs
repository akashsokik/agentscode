// ACH-125 before and after from the real app: Home in a vite build of main bb89469 (the Block) and of
// feat/ACH-125-home-drift (the logo head), driven by ACH-121's harness (docs/demos/ACH-121/capture)
// with its demo data. The harness turns Reduce motion on, so Home shows its one still frame: the head,
// held (t = 12 s).
//   node docs/demos/ACH-125/before-after/capture.mjs <before-dist> <after-dist>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const [beforeDist, afterDist] = process.argv.slice(2).map(p => path.resolve(p));
const { openApp, load } = await import(path.join(repo, 'docs/demos/ACH-121/capture/app.mjs'));
const port = Number(process.env.CDP_PORT ?? 9427);
const raw = path.join(here, 'raw');
fs.mkdirSync(raw, { recursive: true });

const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [] };
const home = { tabs: [], panes: [{ id: 'p1', tabId: null }], focused: 'p1', ...COLUMNS, projectId: null, openSection: 'agents' };
for (const [which, dist] of [['before', beforeDist], ['after', afterDist]]) {
  const page = await openApp(dist, port);
  for (const theme of ['dark', 'light']) {
    await load(page, { theme, layout: home });
    // On first load the app opens the most recent agent; closing its tab shows Home.
    await page.eval(`document.querySelector('button[aria-label^="Close "]')?.click()`);
    await page.sleep(900);
    await page.shot(path.join(raw, `home-${theme}-${which}.png`));
  }
  if (page.errors.length) throw new Error(`${which}: ${page.errors.join('; ')}`);
  await page.close();
}

// One PNG per theme: before and after side by side.
const page = await openApp(afterDist, port);
await page.viewport(1700, 700, 2);
const html = `<!doctype html><meta charset="utf-8"><style>
  body { margin: 0; padding: 18px 22px; background: #0f0f0f; color: #e8e8e8; font: 13px/1.5 -apple-system, BlinkMacSystemFont, sans-serif; }
  h2 { font-size: 14px; margin: 0 0 8px; font-weight: 600; } section { margin: 0 0 20px; }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; } figure { margin: 0; } img { display: block; width: 100%; border-radius: 8px; }
  figcaption { font-size: 11.5px; color: #9a9a9a; margin-top: 4px; }
</style>${['dark', 'light'].map(theme => `<section id="${theme}"><h2>Home, ${theme}: the background's still frame (Reduce motion: the shape, held)</h2><div class="pair"><figure><img src="raw/home-${theme}-before.png"><figcaption>Before: main bb89469, the Block</figcaption></figure><figure><img src="raw/home-${theme}-after.png"><figcaption>After: ACH-125, the logo head, solid</figcaption></figure></div></section>`).join('')}`;
fs.writeFileSync(path.join(here, 'index.html'), html);
await page.goto(pathToFileURL(path.join(here, 'index.html')).href, 800);
for (const theme of ['dark', 'light']) {
  await page.shot(path.join(here, `home-${theme}.png`), await page.box(`#${theme}`, 8));
  console.log(`home-${theme}.png`);
}
await page.close();
process.exit(0);

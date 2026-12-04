// ACH-220 demo: lays the frames from frames.ts out as strips (old above new, one column per time) and
// renders each to a PNG offscreen.   node docs/demos/ACH-220/strip.ts <framesDir> <outDir>
import fs from 'node:fs';
import path from 'node:path';
import { connect } from '../../../scripts/capture-kit/cdp.ts';
import { launchChrome } from '../../../scripts/capture-kit/chrome.ts';

const [dir, out] = process.argv.slice(2);
const times = [0, 120, 300, 500, 800, 1100];
const chrome = await launchChrome();
const browser = await connect(chrome.wsUrl);
const page = await browser.newPage();
try {
  fs.mkdirSync(out, { recursive: true });
  for (const kind of ['short', 'long']) {
    const img = (label: string, t: number) => `data:image/png;base64,${fs.readFileSync(path.join(dir, `${label}-${kind}-${String(t).padStart(4, '0')}.png`)).toString('base64')}`;
    const row = (label: string, title: string) => `<div class="label">${title}</div>${times.map(t => `<img src="${img(label, t)}">`).join('')}`;
    const html = `<!doctype html><style>body{margin:0;background:#171717;color:#d4d4d4;font:13px -apple-system,system-ui,sans-serif;padding:20px}
      .grid{display:grid;grid-template-columns:120px repeat(${times.length},1fr);gap:10px;align-items:start}
      .label{padding-top:6px;color:#a3a3a3} .t{color:#737373;text-align:center} img{width:100%;border-radius:6px;background:#1f1f1f}
      h1{font-size:15px;font-weight:500;margin:0 0 14px}</style>
      <h1>${kind === 'short' ? 'Short reply (20 words): word by word, unchanged' : 'Long reply (about 120 words): word by word before, block by block after'}</h1>
      <div class="grid"><div></div>${times.map(t => `<div class="t">${t} ms</div>`).join('')}${row('old', 'Before (main)')}${row('new', 'After (ACH-220)')}</div>`;
    await page.viewport(2400, 300, 1);
    await page.goto(`data:text/html;base64,${Buffer.from(html).toString('base64')}`);
    const height = await page.eval<number>('document.documentElement.scrollHeight');
    await page.viewport(2400, height, 1);
    await page.screenshot(path.join(out, `strip-${kind}.png`));
  }
} finally {
  await page.close().catch(() => {});
  browser.close();
  await chrome.close();
}
process.exit(0);

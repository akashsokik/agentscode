// ACH-241 captures, offscreen (ALL-D20): headless Chrome from the capture kit, on index.html from disk.
// Each style behind a conversation and Home, dark and light; the cards; the Settings rows; a WebM of
// each style (both frames, dark, 4 s at 15 fps); and each style's draw cost per frame.
//   node docs/demos/ACH-241/capture.ts        (after build.mjs; needs ffmpeg for the clips)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchChrome } from '../../../scripts/capture-kit/chrome.ts';
import { connect, type Page } from '../../../scripts/capture-kit/cdp.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'png');
const clips = path.join(here, 'clips');
fs.mkdirSync(out, { recursive: true });
fs.mkdirSync(clips, { recursive: true });
const STYLES = ['orb', 'field', 'contours', 'gateway', 'drift', 'tunnel'];
const url = (query: string) => `${pathToFileURL(path.join(here, 'index.html')).href}?${query}`;
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function open(page: Page, query: string, scale = 2) {
  await page.viewport(1440, 1700, scale);
  await page.goto(url(query));
  await settle(600);
}
async function crop(page: Page, selector: string, file: string) {
  const box = await page.box(selector, 0);
  if (!box) throw new Error(`${selector}: nothing matched`);
  return page.screenshot(path.join(out, file), box);
}
/** A PNG kept small for the repo: 128 colours (characters and text survive it). */
const shrink = (file: string) => {
  const small = `${file}.small.png`;
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', file, '-vf', 'split[a][b];[a]palettegen=max_colors=128:stats_mode=full[p];[b][p]paletteuse=dither=none', small]);
  fs.renameSync(small, file);
};

const chrome = await launchChrome();
try {
  const browser = await connect(chrome.wsUrl);
  const page = await browser.newPage();
  const cost: Record<string, number> = {};
  for (const theme of ['dark', 'light'] as const) {
    await page.colorScheme(theme);
    for (const style of STYLES) {
      await open(page, `theme=${theme}&freeze=1&t=8&style=${style}`);
      shrink(await crop(page, '[data-frame="conversation"]', `${style}-conversation-${theme}.png`));
      shrink(await crop(page, '[data-frame="home"]', `${style}-home-${theme}.png`));
      if (theme === 'dark') {
        // Draw cost: the two in-place frames (each about 680 x 460) drawn 60 times at moving moments.
        const t = await page.eval<Record<string, { ms: number; n: number }>>(`(() => { const t = window.__asciiTiming; for (const k in t) delete t[k]; for (let i = 0; i < 60; i++) window.__asciiAt(8 + i / 15); return JSON.parse(JSON.stringify(t)); })()`);
        const framed = Object.entries(t).filter(([k]) => k.startsWith(`${style}-`) && !k.endsWith('x200'));
        cost[style] = +(framed.reduce((s, [, v]) => s + v.ms / v.n, 0) / framed.length).toFixed(2);
      }
    }
    await open(page, `theme=${theme}&freeze=1&t=8`);
    shrink(await crop(page, '[data-settings]', `settings-${theme}.png`));
    for (const style of STYLES) shrink(await crop(page, `[data-card="${style}"]`, `card-${style}-${theme}.png`));
  }
  fs.writeFileSync(path.join(here, 'cost.json'), `${JSON.stringify({ frame: 'about 680 x 460 CSS px at 2x', msPerFrame: cost, fps: 15 }, null, 2)}\n`);
  console.log('ms per frame', cost);

  // Clips: both frames together, dark, 4 s at 15 frames a second, stepped through window.__asciiAt.
  await page.colorScheme('dark');
  const frames = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ach241-frames-'));
  try {
    for (const style of STYLES) {
      await open(page, `theme=dark&freeze=1&t=8&style=${style}`, 1);
      const a = await page.box('[data-frame="conversation"]', 0), b = await page.box('[data-frame="home"]', 0);
      if (!a || !b) throw new Error('frames not found');
      const box = { x: a.x, y: a.y, width: b.x + b.width - a.x, height: Math.max(a.height, b.height) };
      const dir = path.join(frames, style);
      fs.mkdirSync(dir);
      for (let i = 0; i < 60; i++) {
        await page.eval(`window.__asciiAt(${8 + i / 15})`);
        await page.screenshot(path.join(dir, `${String(i).padStart(4, '0')}.png`), box);
      }
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', '15', '-i', path.join(dir, '%04d.png'), '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '36', '-pix_fmt', 'yuv420p', path.join(clips, `${style}-dark.webm`)]);
    }
  } finally {
    fs.rmSync(frames, { recursive: true, force: true });
  }
  console.log('errors', page.errors);
  await page.close();
  browser.close();
} finally {
  await chrome.close();
}

// ACH-125 demo PNGs: each Home pane (1040 x 800 at 2x) old and new, dark and light, at three moments
// of the loop (drifting, gathering, held), the frame the page draws itself under Reduce motion, and the
// whole comparison. Chrome headless on CDP_PORT (default 9426). Run build.mjs first, then:
//   node docs/demos/ACH-125/shots.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { connect } = await import(path.resolve(here, '../ACH-116/capture/cdp.mjs'));
const page = await connect(Number(process.env.CDP_PORT ?? 9426));
const url = pathToFileURL(path.join(here, 'index.html')).href;
const out = path.join(here, 'png');
fs.mkdirSync(out, { recursive: true });
const files = [];
const NAME = { block: 'today', solid: 'new-solid', dots: 'new-dots' };

const motion = reduce => page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }] });
const paneClip = (shape, theme) => page.box(`.pane[data-shape="${shape}"][data-theme="${theme}"]`, 0);

await page.viewport(3300, 1900, 2);
await motion(false);
await page.goto(url, 600);
// Three moments of the 24 s loop: drifting (no shape), gathering, and held (the Reduce motion still).
for (const [moment, t, shapes] of [['drift', 3, ['solid']], ['gather', 8.5, ['block', 'solid']], ['held', 12, ['block', 'solid', 'dots']]]) {
  await page.eval(`window.freeze(${t})`);
  await page.sleep(150);
  for (const theme of ['dark', 'light']) for (const shape of shapes) {
    const file = path.join(out, `${moment === 'drift' ? 'drift' : NAME[shape]}-${moment === 'drift' ? '' : `${moment}-`}${theme}.png`.replace('--', '-'));
    await page.shot(file, await paneClip(shape, theme));
    files.push(path.relative(here, file));
  }
}
// The sheet at 1x: every pane, held, and gathering.
await page.viewport(3300, 1900, 1);
for (const [moment, t] of [['held', 12], ['gather', 8.5]]) {
  await page.eval(`window.freeze(${t})`);
  await page.sleep(150);
  const file = path.join(here, `comparison-${moment}.png`);
  await page.shot(file, await page.box('body', 0));
  files.push(path.relative(here, file));
}
// Reduce motion: reload with it on, and take the frame the page draws itself (no freeze).
await page.viewport(3300, 1900, 2);
await motion(true);
await page.goto(url, 800);
for (const theme of ['dark', 'light']) for (const shape of ['block', 'solid']) {
  const file = path.join(out, `${NAME[shape]}-reduce-motion-${theme}.png`);
  await page.shot(file, await paneClip(shape, theme));
  files.push(path.relative(here, file));
}
console.log(files.join('\n'));
console.log('clock', await page.eval(`document.getElementById('clock').textContent`), '|', await page.eval(`document.getElementById('size').textContent`));
console.log('errors', JSON.stringify(page.errors));
await page.close();
process.exit(page.errors.length ? 1 : 0);

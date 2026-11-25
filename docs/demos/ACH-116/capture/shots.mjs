// Screenshots of the sidebar (the nav column, 200 px) for each variant, screen and theme, from the
// real app built by build.mjs. Chrome headless on CDP_PORT (default 9416), with its own profile.
// node docs/demos/ACH-116/capture/shots.mjs <variant> <dist>
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openApp } from './app.mjs';
import { SCENARIOS, show } from './scenarios.mjs';

const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const variant = process.argv[2] ?? 'today';
const page = await openApp(path.resolve(process.argv[3] ?? `/tmp/ach116-${variant}-dist`), Number(process.env.CDP_PORT ?? 9416));
const out = [];
for (const theme of ['dark', 'light']) {
  for (const s of SCENARIOS) {
    await show(page, s, theme);
    const clip = await page.box('nav[aria-label="PodCode"]', 0);
    const file = path.join(demo, `${variant}-${s.id}-${theme}.png`);
    await page.shot(file, clip);
    out.push(`${path.basename(file)} ${Math.round(clip.width)}x${Math.round(clip.height)}`);
  }
}
console.log(out.join('\n'));
console.log('page errors', JSON.stringify(page.errors));
await page.close();
process.exit(page.errors.length ? 1 : 0);

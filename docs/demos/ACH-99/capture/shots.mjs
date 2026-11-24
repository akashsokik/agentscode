// Screenshots of every state, dark and light, from disk at 2x.
// Start Chrome first: chrome --headless=new --remote-debugging-port=9399 --user-data-dir=<tmp>
// node docs/demos/ACH-99/capture/shots.mjs
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connect } from './cdp.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const page = await connect(Number(process.env.CDP_PORT ?? 9399));
await page.viewport(2000, 1200, 2);
for (const theme of ['dark', 'light']) {
  await page.dark(theme === 'dark');
  await page.goto(`${pathToFileURL(path.join(root, 'index.html'))}?theme=${theme}`, 800);
  const screens = await page.eval('window.SCREENS');
  for (const [i, s] of screens.entries()) {
    const clip = await page.box(`#s-${s.id} .win`, 0);
    const file = path.join(root, `${String(i + 1).padStart(2, '0')}-${s.id}-${theme}.png`);
    await page.shot(file, clip);
    console.log(path.basename(file), `${Math.round(clip.width)}x${Math.round(clip.height)}`);
  }
}
console.log('errors', JSON.stringify(page.errors));
await page.close();
process.exit(page.errors.length ? 1 : 0);

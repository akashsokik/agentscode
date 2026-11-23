// Screenshots of the real app (ACH-88): a vite build with mocked data, every scenario, dark and light.
// Build: npx vite build --outDir <dist>. Start Chrome headless with --remote-debugging-port=9388, then
// node docs/demos/ACH-88/capture/shots.mjs <dist>
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openApp } from './app.mjs';
import { SCENARIOS, show } from './scenarios.mjs';

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const page = await openApp(path.resolve(process.argv[2] ?? 'dist'));
for (const theme of ['dark', 'light']) {
  for (const [i, s] of SCENARIOS.entries()) {
    await show(page, s, theme);
    const file = path.join(out, `${String(i + 1).padStart(2, '0')}-${s.id}-${theme}.png`);
    await page.shot(file);
    console.log(path.basename(file));
  }
}
console.log('errors', JSON.stringify(page.errors));
await page.close();
process.exit(page.errors.length ? 1 : 0);

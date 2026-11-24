// The demo's screenshots (ACH-96): every scenario, dark and light, from the build.mjs output.
// Start Chrome headless with --remote-debugging-port=9396 (or set CDP_PORT), then
// node docs/demos/ACH-96/capture/shots.mjs <dist> [outDir]   (outDir: docs/demos/ACH-96, or its app/)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openApp } from './app.mjs';
import { SCENARIOS, show } from './scenarios.mjs';

const out = path.resolve(process.argv[3] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
fs.mkdirSync(out, { recursive: true });
const only = process.env.ONLY?.split(',');
const page = await openApp(path.resolve(process.argv[2] ?? 'dist'));
for (const theme of ['dark', 'light']) {
  for (const [i, s] of SCENARIOS.entries()) {
    if (only && !only.includes(s.id)) continue;
    await show(page, s, theme);
    // Screens only the build has (07): not on the demo build.
    if (s.build && await page.eval(`typeof window.__remoteBrowser === 'function'`)) continue;
    const file = path.join(out, `${String(i + 1).padStart(2, '0')}-${s.id}-${theme}.png`);
    await page.shot(file);
    console.log(path.basename(file));
  }
}
console.log('errors', JSON.stringify(page.errors));
await page.close();
process.exit(page.errors.length ? 1 : 0);

// ACH-154 demo PNGs: each state, dark and light, at 2x. Chrome headless on CDP_PORT (default 9333).
// Run build.mjs first, then: node docs/demos/ACH-154/shots.mjs
// Transitions are off and frames are pumped before each shot (ALL-N21, ALL-N22).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { connect } = await import(path.resolve(here, '../ACH-116/capture/cdp.mjs'));
const page = await connect(Number(process.env.CDP_PORT ?? 9333));
const out = path.join(here, 'png');
fs.mkdirSync(out, { recursive: true });
const STATES = {
  current: '1-picker-current-engine',
  other: '2-picker-another-engine',
  missing: '3-refused-not-installed',
  working: '4-refused-mid-turn',
  switched: '5-transcript-after-switch',
};
await page.viewport(900, 560, 2);
const files = [];
for (const theme of ['dark', 'light']) for (const [state, name] of Object.entries(STATES)) {
  await page.goto(`${pathToFileURL(path.join(here, 'index.html')).href}?state=${state}&theme=${theme}`, 500);
  await page.eval(`(() => { const st = document.createElement('style'); st.textContent = '*,*::before,*::after{transition:none!important;animation:none!important}'; document.head.appendChild(st); return 1; })()`);
  await page.eval(`(() => { document.getAnimations().forEach(a => { try { a.finish(); } catch {} }); document.activeElement?.blur?.(); return 1; })()`);
  for (let k = 0; k < 4; k++) { await page.sleep(120); await page.eval('new Promise(r => requestAnimationFrame(() => r(1)))'); }
  const file = path.join(out, `${name}-${theme}.png`);
  await page.shot(file);
  files.push(path.relative(here, file));
}
console.log(files.join('\n'));
console.log('page errors', JSON.stringify(page.errors));
await page.close();
process.exit(0);

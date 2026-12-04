// Builds bench.tsx and runs it in headless Chrome (offscreen, ALL-D20); writes cost.json.
// From the repo root: node docs/demos/ACH-240/app/bench.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import react from '@vitejs/plugin-react';
import { build } from 'vite';
import { launchChrome } from '../../../../scripts/capture-kit/chrome.ts';
import { connect } from '../../../../scripts/capture-kit/cdp.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = '/tmp/ach240-bench';
await build({ configFile: false, logLevel: 'warn', root: here, plugins: [react()], define: { 'process.env.NODE_ENV': '"production"' },
  build: { outDir: out, emptyOutDir: true, minify: true, lib: { entry: path.join(here, 'bench.tsx'), formats: ['iife'], name: 'Bench', fileName: () => 'bench.js' } } });
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><meta charset="utf-8"><body><script src="bench.js"></script>');
const chrome = await launchChrome();
try {
  const browser = await connect(chrome.wsUrl);
  const page = await browser.newPage();
  await page.viewport(1600, 1000, 2);
  await page.goto(pathToFileURL(path.join(out, 'index.html')).href);
  let cost;
  for (let i = 0; i < 50 && !cost; i++) { await new Promise(r => setTimeout(r, 200)); cost = await page.eval('window.__bench'); }
  fs.writeFileSync(path.join(here, 'cost.json'), `${JSON.stringify({ size: '760 px square at 2x (the largest the orb draws)', msPerFrame: cost, fps: 15 }, null, 2)}\n`);
  console.log(JSON.stringify(cost), page.errors);
  await page.close();
  browser.close();
} finally {
  await chrome.close();
}

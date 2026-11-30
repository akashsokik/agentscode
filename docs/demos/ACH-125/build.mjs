// Bundles the ACH-125 demo (page.ts, demo.ts and what they import from web/ and shared/) into one
// classic script, assets/demo.js, so index.html opens from disk. Run from the repo root:
//   node docs/demos/ACH-125/build.mjs
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
await build({
  configFile: false,
  logLevel: 'warn',
  root: here,
  build: {
    outDir: path.join(here, 'assets'),
    emptyOutDir: true,
    minify: false,
    lib: { entry: path.join(here, 'page.ts'), formats: ['iife'], name: 'Ach125', fileName: () => 'demo.js' },
  },
});
console.log('assets/demo.js');

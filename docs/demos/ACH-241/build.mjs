// Bundles the ACH-241 demo (page.tsx and the web/ primitives it imports, plus the app's stylesheet)
// into assets/demo.js and assets/demo.css, so index.html opens from disk. From the repo root:
//   node docs/demos/ACH-241/build.mjs            (OUT_DIR=<dir> to build elsewhere, as for the before shots)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
await build({
  configFile: false,
  logLevel: 'warn',
  root: here,
  plugins: [react(), tailwindcss()],
  resolve: { alias: { mermaid: path.join(here, 'mermaid-stub.js') } },
  define: { 'process.env.NODE_ENV': '"production"', __PODCODE_BUILD__: JSON.stringify({ version: 'demo', commit: '', date: '' }) },
  build: {
    outDir: process.env.OUT_DIR || path.join(here, 'assets'),
    emptyOutDir: true,
    minify: true,
    cssCodeSplit: false,
    lib: { entry: path.join(here, 'page.tsx'), formats: ['iife'], name: 'Ach241', fileName: () => 'demo.js', cssFileName: 'demo' },
  },
});
console.log('assets/demo.js, assets/demo.css');

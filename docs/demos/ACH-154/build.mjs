// Bundles the ACH-154 demo (page.tsx and the web/ primitives it imports, plus the app's stylesheet)
// into assets/demo.js and assets/demo.css, so index.html opens from disk. From the repo root:
//   node docs/demos/ACH-154/build.mjs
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
  define: { 'process.env.NODE_ENV': '"production"', __PODCODE_BUILD__: JSON.stringify({ version: 'demo', commit: '', date: '' }) },
  build: {
    outDir: path.join(here, 'assets'),
    emptyOutDir: true,
    minify: false,
    cssCodeSplit: false,
    lib: { entry: path.join(here, 'page.tsx'), formats: ['iife'], name: 'Ach154', fileName: () => 'demo.js', cssFileName: 'demo' },
  },
});
console.log('assets/demo.js, assets/demo.css');

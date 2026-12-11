// ACH-449: bundle Electron's imported helpers into Electron, so out/server is never shipped.
// The app's Node dependencies are only electron-updater and ws; the Rust binaries run the backend.
import { build } from 'rolldown';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { serverSourceGuard } from './bundle-guard.mjs';

export async function buildElectron(root = path.resolve(import.meta.dirname, '..')) {
  const out = path.join(root, 'out');
  // tsc never clears deleted modules (ACH-N5). Clear only our generated desktop output.
  for (const dir of ['electron', 'server', 'shared']) fs.rmSync(path.join(out, dir), { recursive: true, force: true });
  const external = ['electron', 'electron-updater', 'ws'];
  await build({
    input: { main: path.join(root, 'electron/main.ts'), updater: path.join(root, 'electron/updater.ts') },
    platform: 'node', external, plugins: [serverSourceGuard(root)],
    output: { dir: path.join(out, 'electron'), format: 'esm', entryFileNames: '[name].js', chunkFileNames: '[name]-[hash].js' },
  });
  await build({
    input: path.join(root, 'electron/preload.cts'), platform: 'node', external: ['electron'], plugins: [serverSourceGuard(root)],
    output: { file: path.join(out, 'electron/preload.cjs'), format: 'cjs' },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await buildElectron();

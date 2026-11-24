// Builds the demo (ACH-92): the app at the commit the demo was drawn on (BASE, Hal's contract), with
// next.patch applied, the web/ change it proposed. The approved build (ACH-D136) is that patch in
// web/; its screenshots (app/) come from a plain vite build of the branch.
// node docs/demos/ACH-92/capture/build.mjs <outDir>   (from the repo root, with node_modules)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(demo, '../../..');
const out = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'ach92-demo-dist'));
const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'ach92-demo-tree-'));
const run = (cmd, args, cwd, input) => execFileSync(cmd, args, { cwd, input, stdio: [input ? 'pipe' : 'ignore', 'inherit', 'inherit'] });

const BASE = 'ad30f18';
const files = ['web', 'shared', 'public', 'index.html', 'quick.html', 'vite.config.ts', 'tsconfig.json', 'package.json'];
const archive = execFileSync('git', ['-C', repo, 'archive', BASE, ...files], { maxBuffer: 1 << 30 });
run('tar', ['-x', '-C', tree], repo, archive);
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(tree, 'node_modules'));
run('git', ['apply', '--verbose', path.join(demo, 'next.patch')], tree);
run('npx', ['vite', 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'warn'], tree);
fs.rmSync(tree, { recursive: true, force: true });
console.log(`built ${out}`);

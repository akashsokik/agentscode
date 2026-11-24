// Builds the demo (ACH-98): the app at the commit the demo is drawn on (BASE: Dee's ACH-99 sidebar,
// ACH-D137), with next.patch applied, the web/ change it proposes. web/ is not changed until the
// user approves it.
// node docs/demos/ACH-98/capture/build.mjs <outDir>   (from the repo root, with node_modules)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(demo, '../../..');
const out = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'ach98-demo-dist'));
const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'ach98-demo-tree-'));
const run = (cmd, args, cwd, input) => execFileSync(cmd, args, { cwd, input, stdio: [input ? 'pipe' : 'ignore', 'inherit', 'inherit'] });

const BASE = '329d991';
const files = ['web', 'shared', 'public', 'index.html', 'quick.html', 'vite.config.ts', 'tsconfig.json', 'package.json'];
const archive = execFileSync('git', ['-C', repo, 'archive', BASE, ...files], { maxBuffer: 1 << 30 });
run('tar', ['-x', '-C', tree], repo, archive);
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(tree, 'node_modules'));
run('git', ['apply', '--verbose', path.join(demo, 'next.patch')], tree);
run('npx', ['vite', 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'warn'], tree);
fs.rmSync(tree, { recursive: true, force: true });
console.log(`built ${out}`);

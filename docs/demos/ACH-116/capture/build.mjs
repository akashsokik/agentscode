// Builds the app for one variant of the demo (ACH-116): main a87f908 as it is ("today"), or with an
// option's patch (options/<id>.patch) applied to web/ in a temporary folder. web/ in the repo is
// never changed. node docs/demos/ACH-116/capture/build.mjs <today|a|b|c> <outDir>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(demo, '../../..');
const variant = process.argv[2] ?? 'today';
const out = path.resolve(process.argv[3] ?? path.join(os.tmpdir(), `ach116-${variant}-dist`));
const tree = fs.mkdtempSync(path.join(os.tmpdir(), `ach116-${variant}-tree-`));
const run = (cmd, args, cwd, input) => execFileSync(cmd, args, { cwd, input, stdio: [input ? 'pipe' : 'ignore', 'inherit', 'inherit'] });

const BASE = 'a87f908';
const files = ['web', 'shared', 'public', 'index.html', 'quick.html', 'vite.config.ts', 'tsconfig.json', 'package.json'];
run('tar', ['-x', '-C', tree], repo, execFileSync('git', ['-C', repo, 'archive', BASE, ...files], { maxBuffer: 1 << 30 }));
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(tree, 'node_modules'));
if (variant !== 'today') run('git', ['apply', '--verbose', path.join(demo, 'options', `${variant}.patch`)], tree);
run('npx', ['vite', 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'warn'], tree);
fs.rmSync(tree, { recursive: true, force: true });
console.log(`built ${variant} -> ${out}`);

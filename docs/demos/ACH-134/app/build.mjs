// ACH-134 app shots: builds a commit's web app with vite, from a clean copy (git archive), for shots.mjs.
//   node docs/demos/ACH-134/app/build.mjs c595149 /tmp/ach134-before-dist   (before: the ACH-131 UI)
//   node docs/demos/ACH-134/app/build.mjs HEAD /tmp/ach134-after-dist       (after: this branch)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [ref = 'HEAD', dist = '/tmp/ach134-after-dist'] = process.argv.slice(2);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const copy = `${dist}-src`;
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });
fs.rmSync(copy, { recursive: true, force: true });
fs.mkdirSync(copy, { recursive: true });
run('sh', ['-c', `git -C "${repo}" archive "${ref}" | tar -x -C "${copy}"`]);
fs.symlinkSync(fs.realpathSync(path.join(repo, 'node_modules')), path.join(copy, 'node_modules'));
run('npx', ['vite', 'build', '--outDir', dist, '--emptyOutDir', '--logLevel', 'warn'], { cwd: copy });
console.log(`built ${ref} to ${dist}`);

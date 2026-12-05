// ACH-249 before and after (ACH-D204): the left sidebar after Cmd+B, in the real app, offscreen through
// the capture kit (ALL-D20). Before is main (a033575), where Cmd+B hides it; after is this branch,
// where it folds to the icon rail and back.
// From the repo root: node docs/demos/ACH-249/shots.mjs <before-worktree>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const before = process.argv[2];
if (!before) throw new Error('Give a worktree of main before ACH-249.');
// Added to a /tmp build only: ?press=N sends Cmd+B N times after the app loads, as the keyboard does.
const shim = `<script>addEventListener('load', () => { const n = Number(new URLSearchParams(location.search).get('press') || 0);
  for (let i = 0; i < n; i++) setTimeout(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', metaKey: true, bubbles: true, cancelable: true })), 1800 + i * 500); });</script>`;
const state = {
  projects: ['web'],
  agents: [
    { name: 'Ada', state: 'working', prompt: 'Fix the flaky board test.', activity: 'Reading IssueBoard.tsx' },
    { name: 'Bo', state: 'done', prompt: 'Add the export button.', reply: 'Added the export button, with a test.' },
    { name: 'Cy' },
  ],
};
const out = path.join(here, 'png');
const shots = { before: [['expanded', 0], ['cmd-b', 1]], after: [['expanded', 0], ['cmd-b', 1], ['cmd-b-twice', 2]] };
for (const [when, tree] of [['before', before], ['after', root]]) {
  const dist = `/tmp/ach249-dist-${when}`;
  execFileSync(path.join(root, 'node_modules/.bin/vite'), ['build', '--outDir', dist, '--emptyOutDir', '--logLevel', 'warn'], { cwd: tree, stdio: 'inherit', timeout: 300_000 });
  const index = path.join(dist, 'index.html');
  fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace('<head>', `<head>\n${shim}`));
  for (const [name, press] of shots[when]) {
    const options = `/tmp/ach249-shot-${when}-${name}.json`;
    fs.writeFileSync(options, JSON.stringify({ state, theme: 'dark', scale: 2, width: 1440, height: 900, path: `/?press=${press}`, settleMs: 3500, distDir: dist, crops: {}, out, name: `${when}-${name}-dark` }));
    const result = execFileSync(process.execPath, [path.join(root, 'scripts/capture-kit/shot.ts'), options], { cwd: root, encoding: 'utf8', timeout: 180_000 });
    const file = JSON.parse(result.slice(result.indexOf('{'))).full;
    // Kept small for the repo: 1440 px wide, 128 colours.
    execFileSync('sips', ['-Z', '1440', file], { stdio: 'ignore' });
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', file, '-vf', 'split[a][b];[a]palettegen=max_colors=128:stats_mode=full[p];[b][p]paletteuse=dither=none', `${file}.small.png`]);
    fs.renameSync(`${file}.small.png`, file);
    console.log(when, name, 'ok');
  }
}

// ACH-244 before and after (ACH-D202): Home and a transcript, dark, in the real app, offscreen through
// the capture kit (ALL-D20). Before is main with the orb (f1c637c); after is this branch.
// From the repo root: node docs/demos/ACH-244/shots.mjs <before-worktree>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const before = process.argv[2];
if (!before) throw new Error('Give a worktree of main before ACH-244.');
// The ACH-240 shot shim: clicks panes open (`?open=`). It is added to a /tmp build only.
// ?home=1 closes whichever tab is open after load, so the pane shows Home.
const shim = `${fs.readFileSync(path.join(root, 'docs/demos/ACH-240/app/shim.html'), 'utf8')}
<script>if (new URLSearchParams(location.search).get('home') === '1') addEventListener('load', () => { const close = () => { const b = document.querySelector('[data-tab-close]'); if (b) b.click(); else setTimeout(close, 150); }; setTimeout(close, 1500); });</script>`;
const state = {
  projects: ['web'],
  agents: [
    { name: 'Ada', state: 'working', prompt: 'Fix the flaky board test and tell me what caused it.', activity: 'Reading IssueBoard.tsx' },
    { name: 'Bo', state: 'done', prompt: 'Add the export button to the Issues board.', reply: 'Added the export button to the Issues board header.\n\n- It exports the visible columns as CSV, in board order.\n- Each row carries the key, title, status, priority, assignee and due date.\n\nTests cover the column order and an empty board. The typecheck and the full suite pass.' },
    { name: 'Cy' },
  ],
};
const out = path.join(here, 'png');
for (const [when, tree] of [['before', before], ['after', root]]) {
  const dist = `/tmp/ach244-dist-${when}`;
  execFileSync(path.join(root, 'node_modules/.bin/vite'), ['build', '--outDir', dist, '--emptyOutDir', '--logLevel', 'warn'], { cwd: tree, stdio: 'inherit', timeout: 300_000 });
  const index = path.join(dist, 'index.html');
  fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace('<head>', `<head>\n${shim}`));
  for (const [view, query] of [['home', '?home=1'], ['transcript', '?open=Bo']]) {
    const options = `/tmp/ach244-shot-${when}-${view}.json`;
    fs.writeFileSync(options, JSON.stringify({ state, theme: 'dark', scale: 2, width: 1440, height: 900, path: `/${query}`, settleMs: 4000, distDir: dist, crops: {}, out, name: `${view}-${when}-dark` }));
    const result = execFileSync(process.execPath, [path.join(root, 'scripts/capture-kit/shot.ts'), options], { cwd: root, encoding: 'utf8', timeout: 180_000 });
    const file = JSON.parse(result.slice(result.indexOf('{'))).full;
    // Kept small for the repo: 1440 px wide, 128 colours.
    execFileSync('sips', ['-Z', '1440', file], { stdio: 'ignore' });
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', file, '-vf', 'split[a][b];[a]palettegen=max_colors=128:stats_mode=full[p];[b][p]paletteuse=dither=none', `${file}.small.png`]);
    fs.renameSync(`${file}.small.png`, file);
    console.log(when, view, 'ok');
  }
}

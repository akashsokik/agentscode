// ACH-240 app shots (ACH-D200): the real app, offscreen through the capture kit (ALL-D20), with the
// centre background behind a transcript, Issues, a split view and Home, dark and light, Orb and ASCII.
// From the repo root: node docs/demos/ACH-240/app/shots.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const dist = '/tmp/ach240-app-dist';
execFileSync(path.join(root, 'node_modules/.bin/vite'), ['build', '--outDir', dist, '--emptyOutDir', '--logLevel', 'warn'], { cwd: root, stdio: 'inherit', timeout: 300_000 });
const index = path.join(dist, 'index.html');
fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace('<head>', `<head>\n${fs.readFileSync(path.join(here, 'shim.html'), 'utf8')}`));

const state = {
  projects: ['web'],
  agents: [
    { name: 'Ada', state: 'working', prompt: 'Fix the flaky board test and tell me what caused it.', activity: 'Reading IssueBoard.tsx' },
    { name: 'Bo', state: 'done', prompt: 'Add the export button to the Issues board.', reply: 'Added the export button to the Issues board header.\n\n- It exports the visible columns as CSV, in board order.\n- Each row carries the key, title, status, priority, assignee and due date.\n- Filters apply: what you see is what you get.\n\nTests cover the column order, an empty board, and titles with commas and quotes. The typecheck and the full suite pass.' },
    { name: 'Cy' },
  ],
};
const views = { transcript: '?open=Bo', issues: '?issues=1&open=Issues', split: '?open=Ada,%2BBo', home: '?open=Close%20Cy' };
const out = path.join(here, 'png');
for (const bg of ['orb', 'ascii']) for (const theme of ['dark', 'light']) for (const [view, query] of Object.entries(views)) {
  const options = path.join('/tmp', `ach240-shot-${bg}-${theme}-${view}.json`);
  const sep = query ? '&' : '?';
  fs.writeFileSync(options, JSON.stringify({ state, theme, scale: 2, width: 1440, height: 900, path: `/${query}${sep}bg=${bg}`, settleMs: 4500, distDir: dist, crops: {}, out, name: `${view}-${bg}-${theme}` }));
  const result = execFileSync(process.execPath, [path.join(root, 'scripts/capture-kit/shot.ts'), options], { cwd: root, encoding: 'utf8', timeout: 180_000 });
  const parsed = JSON.parse(result.slice(result.indexOf('{')));
  // Kept small for the repo: 1440 px wide, 128 colours (the dots and text survive both).
  const file = parsed.full, small = `${file}.small.png`;
  execFileSync('sips', ['-Z', '1440', file], { stdio: 'ignore' });
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', file, '-vf', 'split[a][b];[a]palettegen=max_colors=128:stats_mode=full[p];[b][p]paletteuse=dither=none', small]);
  fs.renameSync(small, file);
  console.log(view, bg, theme, parsed.errors.length ? parsed.errors : 'ok');
}

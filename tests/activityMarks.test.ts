import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { ACTIVITY_MOTIONS, FRAME_MS, SPRITE_CACHE_MAX, activityMotion, phaseMotion, dotAlpha, fieldSize, frameAt, frameCount, markAnimation, markColour, markPlay, motionPeriod, stillLight, stillTransform } from '../web/activityMotion.ts';

// ACH-168 (ACH-167, ACH-D176): the transcript's working row shows the agent's activity as one of four
// dot motions in its colour, a frame every 50 ms in step, stopped under Reduce Motion, hidden or off screen.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('the motion comes from the running tool first, by the names every engine reports', () => {
  for (const tool of ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch']) assert.equal(activityMotion(tool, 'Thinking'), 'reading', tool);
  for (const tool of ['Edit', 'MultiEdit', 'Write', 'NotebookEdit']) assert.equal(activityMotion(tool, 'Thinking'), 'editing', tool);
  // Codex's Shell, Claude's Bash, MCP tools, subagents, the browser: running tools.
  for (const tool of ['Bash', 'Shell', 'mcp__podcode__claim_issue', 'Agent', 'Task', 'Plan']) assert.equal(activityMotion(tool, 'Reading x'), 'running', tool);
});

test('with no tool running, the engine\'s activity line decides; anything unknown is thinking', () => {
  assert.equal(activityMotion(undefined, 'Reading agentHome.ts'), 'reading');
  assert.equal(activityMotion(undefined, 'Searching "useEffect"'), 'reading');
  assert.equal(activityMotion(undefined, 'Looking for **/*.ts'), 'reading');
  assert.equal(activityMotion(undefined, 'Editing manager.ts'), 'editing');
  assert.equal(activityMotion(undefined, 'Writing'), 'editing', 'Antigravity writing its answer');
  assert.equal(activityMotion(undefined, 'Running npm test'), 'running');
  assert.equal(activityMotion(undefined, 'Using podcode send_message'), 'running');
  assert.equal(activityMotion(undefined, 'Delegating: review'), 'running');
  assert.equal(activityMotion(undefined, 'Helper: Reading x'), 'running');
  assert.equal(activityMotion(undefined, 'Thinking'), 'thinking');
  assert.equal(activityMotion(undefined, 'Run focused tests'), 'thinking', 'a free-text Bash description with no tool entry');
  assert.equal(activityMotion(undefined, ''), 'thinking');
  assert.equal(activityMotion(undefined, undefined), 'thinking');
});

test('four distinct still glyphs, one frame per 50 ms tick, and a capped sprite cache', () => {
  const masks = ACTIVITY_MOTIONS.map(m => {
    const { cols, rows } = fieldSize(m);
    let mask = '';
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) mask += stillLight(m, c, r) > .5 ? '#' : '.';
    return mask;
  });
  assert.equal(new Set(masks).size, 4);
  assert.equal(FRAME_MS, 50);
  for (const m of ACTIVITY_MOTIONS) {
    assert.ok(frameAt(m, 0) === 0 && frameAt(m, 1e9) < frameCount(m) && frameAt(m, -5) >= 0, m);
  }
  assert.ok(SPRITE_CACHE_MAX >= 4 * 8, 'four motions in every avatar colour fit');
});

test('light theme lifts the dots and deepens the colour, flat; dark keeps the demo as is', () => {
  assert.equal(dotAlpha(.06, false), .06);
  assert.ok(dotAlpha(.06, true) >= .3, 'resting dots are no longer specks on light');
  assert.equal(dotAlpha(1, true), 1);
  assert.equal(markColour('#02b5a2', false), '#02b5a2');
  assert.equal(markColour('#02b5a2', true), '#017f71');
  assert.match(markColour('#686efe', true), /^#[0-9a-f]{6}$/);
});

test('ACH-187: a mark steps its strip one frame per 50 ms on the compositor, showing the frame frameAt gives', () => {
  for (const m of ACTIVITY_MOTIONS) {
    for (const size of [12, 14, 20]) {
      const count = frameCount(m);
      const { keyframes, timing } = markAnimation(m, size);
      assert.deepEqual(keyframes, [{ transform: 'translateX(0px)' }, { transform: `translateX(${-count * size}px)` }], `${m} ${size}`);
      assert.deepEqual(timing, { duration: motionPeriod(m), iterations: Infinity, easing: `steps(${count})` });
      assert.equal(timing.duration / count, FRAME_MS, 'a step is a frame');
      // steps(n) (jump-end) holds frame floor(progress * n): on the document clock (startTime 0) that is frameAt.
      for (let t = 0; t < 2 * timing.duration; t += 7) {
        const progress = (t % timing.duration) / timing.duration;
        assert.equal(Math.floor(progress * count), frameAt(m, t), `${m} at ${t} ms`);
      }
      // Reduce Motion: the strip's last place, the still glyph.
      assert.equal(stillTransform(m, size), `translateX(${-count * size}px)`);
    }
  }
});

test('ACH-187: a mark plays on screen in a visible window, pauses off screen or hidden, and is still under Reduce Motion', () => {
  const play = (visible: boolean, hidden: boolean, reduced: boolean) => markPlay({ visible, hidden, reduced });
  assert.equal(play(true, false, false), 'play');
  assert.equal(play(false, false, false), 'pause', 'off screen');
  assert.equal(play(true, true, false), 'pause', 'window hidden');
  assert.equal(play(false, true, false), 'pause');
  for (const [visible, hidden] of [[true, false], [false, false], [true, true]] as const) assert.equal(play(visible, hidden, true), 'still');
});

test('a work group\'s motion follows its kind', () => {
  assert.deepEqual(['run', 'agent', 'other', 'edit', 'research', 'plan', 'note'].map(phaseMotion), ['running', 'running', 'running', 'editing', 'reading', 'thinking', 'thinking']);
});

test('no spinner is left for a working agent in the transcript or the sidebar agent marks; elsewhere the spinner stays', () => {
  const transcript = read('web/panes/Transcript.tsx');
  assert.equal((transcript.match(/state="pending"/g) ?? []).length, (transcript.match(/state="pending" activity=/g) ?? []).length, 'every pending mark in the transcript is an activity mark');
  assert.match(transcript, /<StatusMark state="pending" activity=\{\{ motion, colour, size: 20 \}\} label="Working" \/>/, 'the working row: the mark alone, named for a screen reader (ACH-D193)');
  assert.match(transcript, /<AgentMarkColour\.Provider value=\{AVATAR_FILL\[agentLook\(agent\)\.color\]\}>/, 'tool groups (their tiles) inside a turn');
  const tile = read('web/mono/ActivityTile.tsx');
  assert.match(tile, /const working = colour && motion \? <StatusMark state="pending" activity=\{\{ motion, colour, size: 14 \}\} \/> : <StatusMark state="pending" className="size-3" \/>;/, 'outside a transcript (Activity) the tile keeps the spinner');
  const sidebar = read('web/sidebar/Sidebar.tsx');
  assert.match(sidebar, /<StatusMark state="pending" activity=\{workingMark\(agent, 14\)\} \/>/, 'AgentStateMark');
  assert.match(sidebar, /<StatusMark state="pending" activity=\{workingMark\(agent, compact \? 12 : 14\)\} label=\{workingWords\(agent\)\} \/>/, 'the rail mark');
  // ACH-D179 widened it app-wide: Comms, tabs, the status bar and Quick mark agent work too; the
  // usage refresh is not agent work and keeps the spinner (checked app-wide in the ACH-171 test).
  for (const file of ['web/panes/CommsPane.tsx', 'web/quick/QuickComposer.tsx', 'web/App.tsx']) assert.match(read(file), /activity=\{/, file);
  assert.doesNotMatch(read('web/ui/UsageFooter.tsx'), /activity=\{/);
});

test('the canvas side is a compositor animation, flat, with no timer or animation frames, and no new exported component', () => {
  const dom = read('web/activityMarks.ts');
  assert.doesNotMatch(dom, /requestAnimationFrame|setInterval|setTimeout/, 'nothing repaints the marks on a timer (ACH-187)');
  assert.doesNotMatch(dom, /shadow(Blur|Color)|create(Linear|Radial|Conic)Gradient|getContext\('webgl|\.filter\s*=/);
  assert.match(dom, /getContext\('2d'\)/);
  assert.match(dom, /mark\.animation = mark\.canvas\.animate\(keyframes, timing\);/);
  assert.match(dom, /if \(mark\.animation\.startTime !== 0\) mark\.animation\.startTime = 0;/, 'every mark on the document clock, in step');
  assert.match(dom, /new IntersectionObserver/);
  assert.match(dom, /visibilitychange/);
  assert.match(dom, /prefers-reduced-motion: reduce/);
  assert.match(dom, /new MutationObserver\(changed\)/, 'a theme switch redraws');
  // No new exported component: the canvas is StatusMark's own, inside a window one frame wide.
  const mark = read('web/ui/StatusMark.tsx');
  assert.match(mark, /^function ActivityCanvas/m);
  assert.doesNotMatch(mark, /export function ActivityCanvas/);
  assert.match(mark, /className="block shrink-0 overflow-hidden"\n\s+style=\{\{ width: size, height: size, contain: 'strict' \}\}\n\s+>\n\s+<canvas ref=\{ref\} className="block" style=\{\{ height: size \}\} \/>/);
});

test('ACH-170, ACH-D179: AgentStatus (the pane header and the right panel) shows the activity mark while the agent works', () => {
  const status = read('web/ui/AgentStatus.tsx');
  assert.match(status, /const activity = state\.busy \? agentActivity\(agent, 14\) : undefined;/);
  assert.match(read('web/ui/common.tsx'), /\{busy \? <StatusMark state="pending" className="size-3\.5" activity=\{activity\} \/> : <span aria-hidden/);
});

test('ACH-171, ACH-D179: no plain spinner for agent work anywhere in the app; only loading and refresh keep it', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true })) {
      if (entry.isDirectory()) walk(`${dir}/${entry.name}`);
      else if (entry.name.endsWith('.tsx')) files.push(`${dir}/${entry.name}`);
    }
  };
  walk('web');
  const plain = files.flatMap(file => read(file).split('\n').map((line, n) => ({ file, n: n + 1, line }))
    .filter(({ line }) => /<StatusMark state="pending"/.test(line) && !/activity=/.test(line)));
  // Not agent work (ACH-D179): refresh and loading buttons, sending, and a Quick team member that is not
  // an agent on this Mac (no colour to draw it in).
  const allowed: [string, RegExp][] = [
    ['web/sidebar/SidebarUpdate.tsx', /busy \?/],
    ['web/ui/UsageFooter.tsx', /refreshing \?/],
    ['web/ui/common.tsx', /busy \? <StatusMark state="pending" className="size-3\.5" \/> : <Icon/],
    ['web/quick/QuickComposer.tsx', /busy \? <StatusMark state="pending" className="size-3\.5" \/> : <ArrowUp/],
    ['web/quick/QuickComposer.tsx', /if \(state === 'working'\) return <StatusMark/],
    ['web/panes/ImageViews.tsx', /StatusMark/],
    ['web/panes/StorageSettings.tsx', /label="(Measuring disk usage|Backing up selected items|Finding cleanup candidates|Emptying backups)"/],
    ['web/dialogs/AboutGroup.tsx', /phase === 'checking'/],
  ];
  for (const { file, n, line } of plain) {
    assert.ok(allowed.some(([f, re]) => f === file && re.test(line)), `${file}:${n} shows a plain spinner: ${line.trim()}`);
  }
  // The shared tile keeps its spinner only outside a transcript; inside, the agent's colour is set.
  assert.match(read('web/mono/ActivityTile.tsx'), /const working = colour && motion \?/);
  // AgentRailRow, the summaries (first working agent) and channels in the sidebar.
  const sidebar = read('web/sidebar/Sidebar.tsx');
  assert.match(sidebar, /activity=\{slot\.state === 'pending' \? workingMark\(agent, 14\) : undefined\}/);
  assert.match(sidebar, /activity=\{firstWorkingActivity\(agents, 14\)\}/);
});

test('ACH-171: small corner and badge marks draw a coarse field at 12 px or less, and stay at least 12 px', async () => {
  const { markGrid, stillLightAt, COARSE_MAX_PX } = await import('../web/activityMotion.ts');
  assert.equal(COARSE_MAX_PX, 12);
  for (const m of ACTIVITY_MOTIONS) {
    assert.equal(markGrid(m, 14).coarse, false);
    const grid = markGrid(m, 12);
    assert.equal(grid.coarse, true);
    assert.equal(grid.cols, 4);
  }
  const masks = ACTIVITY_MOTIONS.map(m => {
    const grid = markGrid(m, 12);
    let mask = '';
    for (let r = 0; r < grid.rows; r++) for (let c = 0; c < grid.cols; c++) mask += stillLightAt(m, c, r, grid) > .5 ? '#' : '.';
    return mask;
  });
  assert.equal(new Set(masks).size, 4, 'the four still glyphs stay distinct when coarse');
  // ACH-229, ACH-D192: none stills to nothing at 12 px. The coarse dots sample the glyphs' inner dots,
  // and thinking's cross, on the centre line a 4-wide field has no dot on, shows the centre dot.
  const rows = (mask: string, cols: number) => mask.match(new RegExp(`.{${cols}}`, 'g'))!.join('|');
  assert.deepEqual(Object.fromEntries(ACTIVITY_MOTIONS.map((m, i) => [m, rows(masks[i], 4)])), {
    thinking: '....|.##.|.##.|....', // the centre dot
    reading: '####|....|####', // two lines
    editing: '##..|###.|#...', // a ragged text block
    running: '#..#|.##.|.##.|#..#', // the diagonal cross
  });
  for (const [i, m] of ACTIVITY_MOTIONS.entries()) assert.ok(masks[i].includes('#'), `${m} is never blank`);
  // The fine field is as it was: every motion's still glyph is lit at 14 px and up.
  for (const m of ACTIVITY_MOTIONS) {
    const grid = markGrid(m, 14);
    let lit = 0;
    for (let r = 0; r < grid.rows; r++) for (let c = 0; c < grid.cols; c++) lit += stillLightAt(m, c, r, grid) > .5 ? 1 : 0;
    assert.ok(lit > 0, m);
  }
  // No mark below 12 px: the icon rail's corner and pinned tabs use 12.
  for (const file of ['web/sidebar/Sidebar.tsx', 'web/App.tsx', 'web/agentActivity.ts', 'web/panes/CommsPane.tsx', 'web/right/AgentOverview.tsx']) {
    for (const size of read(file).matchAll(/(?:agentActivity|firstWorkingActivity|workingMark)\([^)]*?(\d+)\)/g)) assert.ok(Number(size[1]) >= 12, `${file}: ${size[0]}`);
  }
  assert.match(read('web/App.tsx'), /!attention && busy && working \? 'bottom-0\.5 right-0\.5' : 'right-1 top-1 scale-90'/, 'a pinned tab\'s mark sits whole in the bottom corner, off the avatar\'s face');
});

test('ACH-171: a working mark in a rail icon\'s corner sits at the bottom, off the avatar\'s face', () => {
  const sidebar = read('web/sidebar/Sidebar.tsx');
  assert.match(sidebar, /cx\('absolute flex', dotBottom \? 'bottom-0\.5 right-0\.5' : 'right-1 top-1'\)/);
  for (const flag of [/dotBottom=\{status === 'working'\}/, /dotBottom=\{!waiting && working\}/, /dotBottom=\{summary\.working && !summary\.needsYou\}/]) assert.match(sidebar, flag);
});

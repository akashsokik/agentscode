import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { ACTIVITY_MOTIONS, ActivityScheduler, FRAME_MS, SPRITE_CACHE_MAX, activityMotion, phaseMotion, dotAlpha, fieldSize, frameAt, frameCount, markColour, stillLight, type SchedulerEnv } from '../web/activityMotion.ts';

// ACH-168 (ACH-167, ACH-D176): the transcript's working row shows the agent's activity as one of four
// dot motions in its colour, on one 50 ms scheduler that stops under Reduce Motion, hidden or off screen.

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

function fakeEnv() {
  const state = { hidden: false, reduced: false, timers: 0, started: 0 };
  let tick: (() => void) | null = null;
  const env: SchedulerEnv = {
    every: (ms, fn) => { assert.equal(ms, 50); state.timers++; state.started++; tick = fn; return () => { state.timers--; tick = null; }; },
    hidden: () => state.hidden,
    reduced: () => state.reduced,
  };
  return { env, state, tick: () => tick?.() };
}

test('the scheduler: one timer while a mark shows; it stops when hidden, under Reduce Motion, or with nothing on screen', () => {
  const { env, state, tick } = fakeEnv();
  const painted: [string, boolean][] = [];
  const s = new ActivityScheduler<string>(env, (t, still) => painted.push([t, still]));
  s.add('a', true);
  s.add('b', true);
  assert.equal(state.timers, 1, 'one shared timer for both');
  painted.length = 0;
  tick();
  assert.deepEqual(painted, [['a', false], ['b', false]]);

  // Off screen: not painted; with none on screen, the timer stops.
  s.setVisible('b', false);
  painted.length = 0;
  tick();
  assert.deepEqual(painted, [['a', false]]);
  s.setVisible('a', false);
  assert.equal(s.running, false);
  assert.equal(state.timers, 0);
  s.setVisible('a', true);
  assert.equal(state.timers, 1);

  // Hidden window: stopped, and nothing painted.
  state.hidden = true;
  painted.length = 0;
  s.sync();
  assert.equal(state.timers, 0);
  assert.deepEqual(painted, []);
  state.hidden = false;
  s.sync();
  assert.equal(state.timers, 1);

  // Reduce Motion: stopped, and each visible mark painted once as its still glyph.
  state.reduced = true;
  painted.length = 0;
  s.sync();
  assert.equal(state.timers, 0);
  assert.deepEqual(painted, [['a', true]]);
  state.reduced = false;
  s.sync();
  assert.equal(state.timers, 1);

  // A tick that finds the window hidden stops the timer itself.
  state.hidden = true;
  tick();
  assert.equal(state.timers, 0);
  state.hidden = false;

  s.remove('a');
  s.remove('b');
  assert.equal(s.running, false);
  assert.equal(s.size, 0);
});

test('a work group\'s motion follows its kind', () => {
  assert.deepEqual(['run', 'agent', 'other', 'edit', 'research', 'plan', 'note'].map(phaseMotion), ['running', 'running', 'running', 'editing', 'reading', 'thinking', 'thinking']);
});

test('no spinner is left for a working agent in the transcript or the sidebar agent marks; elsewhere the spinner stays', () => {
  const transcript = read('web/panes/Transcript.tsx');
  assert.equal((transcript.match(/state="pending"/g) ?? []).length, (transcript.match(/state="pending" activity=/g) ?? []).length, 'every pending mark in the transcript is an activity mark');
  assert.match(transcript, /<StatusMark state="pending" activity=\{\{ motion, colour, size: 20 \}\} \/>/, 'the working row');
  assert.match(transcript, /<AgentMarkColour\.Provider value=\{AVATAR_FILL\[agentLook\(agent\)\.color\]\}>/, 'tool groups (their tiles) inside a turn');
  const tile = read('web/mono/ActivityTile.tsx');
  assert.match(tile, /const working = colour && motion \? <StatusMark state="pending" activity=\{\{ motion, colour, size: 14 \}\} \/> : <StatusMark state="pending" className="size-3" \/>;/, 'outside a transcript (Activity) the tile keeps the spinner');
  const sidebar = read('web/sidebar/Sidebar.tsx');
  assert.match(sidebar, /<StatusMark state="pending" activity=\{workingMark\(agent, 14\)\} \/>/, 'AgentStateMark');
  assert.match(sidebar, /<StatusMark state="pending" activity=\{workingMark\(agent, compact \? 10 : 14\)\} label="Working" \/>/, 'the rail mark');
  // Comms, tabs, the status bar, Quick and Activity keep the spinner (ACH-D178).
  for (const file of ['web/panes/CommsPane.tsx', 'web/quick/QuickComposer.tsx', 'web/ui/UsageFooter.tsx', 'web/App.tsx']) assert.doesNotMatch(read(file), /activity=\{/, file);
});

test('the canvas side runs on a timer, flat, with no animation frames, and no new exported component', () => {
  const dom = read('web/activityMarks.ts');  assert.doesNotMatch(dom, /requestAnimationFrame/);
  assert.match(dom, /window\.setInterval\(tick, ms\)/);
  assert.match(dom, /new IntersectionObserver/);
  assert.match(dom, /visibilitychange/);
  assert.match(dom, /prefers-reduced-motion: reduce/);
  assert.doesNotMatch(dom, /shadow(Blur|Color)|create(Linear|Radial|Conic)Gradient|getContext\('webgl|\.filter\s*=/);
  assert.match(dom, /getContext\('2d'\)/);
  // No new exported component: the canvas is StatusMark's own.
  const mark = read('web/ui/StatusMark.tsx');
  assert.match(mark, /^function ActivityCanvas/m);
  assert.doesNotMatch(mark, /export function ActivityCanvas/);
});

test('ACH-170: the pane\'s agent header over the transcript shows the activity mark; the right panel and tab keep the spinner', () => {
  assert.match(read('web/panes/AgentPane.tsx'), /<AgentStatus agent=\{agent\} pending=\{approvals\.length > 0\} activityMark className=/);
  const status = read('web/ui/AgentStatus.tsx');
  assert.match(status, /const activity = activityMark && state\.busy \? \{ motion: activityMotion\(undefined, agent\.activity\), colour: AVATAR_FILL\[agentLook\(agent\)\.color\], size: 14 \} : undefined;/);
  assert.match(read('web/ui/common.tsx'), /\{busy \? <StatusMark state="pending" className="size-3\.5" activity=\{activity\} \/> : <span aria-hidden/);
  assert.doesNotMatch(read('web/right/RightPanel.tsx'), /activityMark/, 'the right panel keeps the spinner');
});

test('ACH-171: every sidebar mark for one working agent is its activity mark; only summary and channel rows keep the spinner', () => {
  const sidebar = read('web/sidebar/Sidebar.tsx');
  assert.match(sidebar, /<StatusMark state=\{slot\.state\} label=\{slot\.words\} className="size-3\.5" activity=\{slot\.state === 'pending' \? workingMark\(agent, 14\) : undefined\} \/>/, 'AgentRailRow');
  const spinners = sidebar.split('\n').filter(line => /<StatusMark state=("pending"|\{)/.test(line) && !/activity=/.test(line));
  // A folded section's or project's summary, and channels (several agents each, so no one colour).
  assert.equal(spinners.length, 5, spinners.join('\n'));
  for (const line of spinners) assert.match(line, /return working \?|channel|channelsWorking|summary\.working/, line);
});

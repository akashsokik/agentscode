// ACH-167/ACH-168 (ACH-D176): the transcript's working row shows what the agent is doing as one of
// four original dot motions, in the agent's own colour. This file is the pure part: which motion an
// activity is, the dot fields each motion draws, and how a mark plays (ACH-187). The canvas side is
// web/activityMarks.ts. Loading, with no agent at work, is the same engine's thinking motion in the
// neutral text colour (ACH-229, ACH-D192): the app has no other spinner.

export type ActivityMotion = 'thinking' | 'reading' | 'editing' | 'running';
export const ACTIVITY_MOTIONS: readonly ActivityMotion[] = ['thinking', 'reading', 'editing', 'running'];
export const MOTION_LABEL: Record<ActivityMotion, string> = { thinking: 'Thinking', reading: 'Reading files', editing: 'Editing files', running: 'Running tools' };

/** A frame every 50 ms, 20 a second: stepped by the compositor, never a requestAnimationFrame each frame (Rhea's L3). */
export const FRAME_MS = 50;
/** Baked sprite tracks kept at once (motion, size, colour, theme, scale), least recently used dropped first. */
export const SPRITE_CACHE_MAX = 32;

// Tool names as every engine reports them (each runner maps its own to these, server/agents/*.ts).
const READING_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'NotebookRead']);
const EDITING_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/**
 * The motion for what the agent is doing now: its running tool call when there is one (reading tools,
 * editing tools, anything else runs), else the activity line its engine last sent ("Reading x",
 * "Editing x", "Running x", "Using x"), else thinking. Unknown words are thinking, never an error.
 */
export function activityMotion(runningTool: string | undefined, activity: string | undefined): ActivityMotion {
  if (runningTool) {
    if (READING_TOOLS.has(runningTool)) return 'reading';
    if (EDITING_TOOLS.has(runningTool)) return 'editing';
    return 'running';
  }
  const text = (activity ?? '').trim();
  if (/^(Reading|Searching|Looking for)\b/i.test(text)) return 'reading';
  if (/^(Editing|Writing)\b/i.test(text)) return 'editing';
  if (/^(Running|Using|Delegating|Helper:)/i.test(text)) return 'running';
  return 'thinking';
}

/** A transcript work group's motion, from its kind (web/activity.ts WorkKind): commands and subagents run, edits edit, research reads. */
export function phaseMotion(kind: string): ActivityMotion {
  if (kind === 'edit') return 'editing';
  if (kind === 'research') return 'reading';
  if (kind === 'run' || kind === 'agent' || kind === 'other') return 'running';
  return 'thinking';
}

// ---- the dot fields (Pia's original motions, demo 2adda7d, docs/demos/ACH-167) -----------------

export function fieldSize(motion: ActivityMotion): { cols: number; rows: number } {
  return motion === 'reading' || motion === 'editing' ? { cols: 7, rows: 5 } : { cols: 7, rows: 7 };
}
/**
 * The app's loading mark (ACH-229, ACH-D192): StatusMark pending with no agent at work draws the thinking
 * motion in the neutral text colour, a CSS colour the engine resolves for the theme on the page.
 */
export const LOADING_MOTION: ActivityMotion = 'thinking';
export const LOADING_COLOUR = 'var(--color-content)';

/** At or below this size (px) a mark draws the coarse field: fewer, larger dots of the same motion (ACH-171). */
export const COARSE_MAX_PX = 12;

/**
 * The dot grid a mark of `size` px draws: the full field, or for corner and badge marks a coarse one,
 * 4 dots across, so a 12 px mark reads at 1x and 2x instead of blurring into mush. Same motion: the
 * coarse dots sample the same light at their places.
 */
export function markGrid(motion: ActivityMotion, size: number): { cols: number; rows: number; coarse: boolean } {
  const fine = fieldSize(motion);
  if (size > COARSE_MAX_PX) return { ...fine, coarse: false };
  return { cols: 4, rows: fine.rows === 7 ? 4 : 3, coarse: true };
}

/**
 * A coarse dot's still light (ACH-229, ACH-D192). The still glyphs keep to the field's inner dots, so
 * the coarse dots sample the inner ones: fine columns and rows 1 to n - 2, spread evenly. A glyph that
 * still comes out blank (thinking's cross sits on the centre line, which a 4-wide field has no dot on)
 * shows the field's centre dot instead: its middle dots, so a 12 px mark never stills to nothing.
 */
export function stillLightAt(motion: ActivityMotion, col: number, row: number, grid: { cols: number; rows: number; coarse: boolean }): number {
  if (!grid.coarse) return stillLight(motion, col, row);
  const fine = fieldSize(motion);
  const inner = (at: number, coarse: number, n: number) => Math.round(1 + at * (n - 3) / (coarse - 1));
  const sampled = (c: number, r: number) => stillLight(motion, inner(c, grid.cols, fine.cols), inner(r, grid.rows, fine.rows));
  let blank = true;
  for (let r = 0; r < grid.rows && blank; r++) for (let c = 0; c < grid.cols && blank; c++) blank = sampled(c, r) < .5;
  if (!blank) return sampled(col, row);
  const middle = (at: number, n: number) => Math.abs(at - (n - 1) / 2) < 1;
  return middle(col, grid.cols) && middle(row, grid.rows) ? .9 : .06;
}

/** One loop of the motion, in ms. */
export function motionPeriod(motion: ActivityMotion): number {
  return motion === 'thinking' ? 2600 : motion === 'editing' ? 2200 : 2000;
}
/** Frames baked per loop, one per paint tick. */
export function frameCount(motion: ActivityMotion): number {
  return Math.round(motionPeriod(motion) / FRAME_MS);
}

const wrap = (t: number) => ((t % 1) + 1) % 1;
const bell = (x: number, spread: number) => Math.exp(-(x * x) / spread);

/** How lit a dot at (x, y), each 0..1 across the field, is at loop time t (0..1). Sampled only when baking. */
export function dotLight(motion: ActivityMotion, x: number, y: number, t: number): number {
  if (motion === 'thinking') {
    // Two trails fold through the centre and separate.
    if (Math.hypot(x - .5, y - .5) > .51) return 0;
    let value = .11;
    for (let tail = 0; tail < 7; tail++) {
      const a = (t - tail * .019) * Math.PI * 2;
      for (const side of [-1, 1]) {
        const cx = .5 + side * .32 * Math.cos(a), cy = .5 + side * .23 * Math.sin(a * 2);
        value = Math.max(value, bell(Math.hypot(x - cx, y - cy), .023) * (1 - tail / 9));
      }
    }
    return value;
  }
  if (motion === 'reading') {
    // Rows resolve inward from both ends, at staggered times.
    const row = Math.round(y * 4), col = Math.round(x * 6);
    const progress = wrap(t - row * .115) * 1.25;
    const edgeDistance = Math.min(col, 6 - col) / 3;
    return .1 + .9 * bell(progress - edgeDistance, .055);
  }
  if (motion === 'editing') {
    // Uneven text rows reveal behind a cursor and settle away.
    const col = Math.round(x * 6), row = Math.round(y * 4);
    const lineLength = [6, 4, 7, 5, 3][row];
    if (col >= lineLength) return .04;
    const at = row * 7 + col, head = t * 43 - 3, behind = head - at;
    return .1 + .9 * (behind < 0 ? 0 : Math.exp(-behind / 10));
  }
  // Running: two signals traverse an interlocking square relay.
  const route = [[1 / 6, 1 / 6], [.5, 1 / 6], [.5, .5], [5 / 6, .5], [5 / 6, 5 / 6], [.5, 5 / 6], [.5, .5], [1 / 6, .5]];
  let value = .07;
  for (let tail = 0; tail < 7; tail++) {
    for (const offset of [0, .5]) {
      const step = wrap(t + offset - tail * .014) * route.length;
      const from = route[Math.floor(step)], to = route[(Math.floor(step) + 1) % route.length], blend = step % 1;
      const cx = from[0] + (to[0] - from[0]) * blend, cy = from[1] + (to[1] - from[1]) * blend;
      value = Math.max(value, bell(Math.hypot(x - cx, y - cy), .012) * (1 - tail / 8));
    }
  }
  return value;
}

/** The still glyph for Reduce Motion and stopped marks: four distinct shapes, one per motion. */
export function stillLight(motion: ActivityMotion, col: number, row: number): number {
  if (motion === 'thinking') return col === 3 || row === 3 ? .9 : .06; // central cross
  if (motion === 'reading') return (row === 1 || row === 3) && col > 0 && col < 6 ? .9 : .06; // two lines
  if (motion === 'editing') return row < 4 && col < [6, 3, 5, 2][row] ? .9 : .06; // ragged text block
  return (col === row || col + row === 6) && row > 0 && row < 6 ? .9 : .06; // diagonal cross
}

/**
 * A dot's opacity for its light. Light theme lifts it (ACH-D176, Rhea's L2): teal and blue agents
 * read as faint specks on light surfaces at the demo's 4-11% resting alpha. Flat: alpha only.
 */
export function dotAlpha(value: number, light: boolean): number {
  const v = Math.min(1, Math.max(0, value));
  return light ? Math.min(1, .3 + v * .9) : v;
}

/**
 * The agent's colour as drawn: as is on dark, a little deeper on light, where the brightest hues
 * (teal, amber) have too little contrast. A flat solid colour either way, no gradient.
 */
export function markColour(hex: string, light: boolean): string {
  if (!light || !/^#[0-9a-f]{6}$/i.test(hex)) return hex;
  const n = Number.parseInt(hex.slice(1), 16);
  const deepen = (c: number) => Math.round(c * .7);
  return `#${[n >> 16, (n >> 8) & 255, n & 255].map(c => deepen(c).toString(16).padStart(2, '0')).join('')}`;
}

/** The frame of a motion to show `elapsed` ms into its loop. */
export function frameAt(motion: ActivityMotion, elapsed: number): number {
  const period = motionPeriod(motion);
  return Math.floor((((elapsed % period) + period) % period) / period * frameCount(motion));
}

// ---- playing a mark (ACH-187) ---------------------------------------------------------------------

/**
 * How a mark plays: its canvas holds the strip (every frame side by side, the still glyph last) behind
 * a window one frame wide, and a transform animation steps the strip along one frame every 50 ms. The
 * compositor runs it, so a playing mark costs the page no script, style or paint. Every mark starts on
 * the document's clock (startTime 0), so all of them keep step, as on the one shared timer before
 * (ACH-D179); a mark at time t shows frameAt(motion, t).
 */
export function markAnimation(motion: ActivityMotion, size: number): { keyframes: { transform: string }[]; timing: { duration: number; iterations: number; easing: string } } {
  const count = frameCount(motion);
  return {
    keyframes: [{ transform: 'translateX(0px)' }, { transform: `translateX(${-count * size}px)` }],
    timing: { duration: motionPeriod(motion), iterations: Infinity, easing: `steps(${count})` },
  };
}

/** The still glyph's place in the strip, as a transform: for Reduce Motion. */
export function stillTransform(motion: ActivityMotion, size: number): string {
  return `translateX(${-frameCount(motion) * size}px)`;
}

/**
 * What a mark does now (ACH-D179): plays while on screen in a visible window; under Reduce Motion it
 * shows its still glyph; otherwise (off screen, window hidden) it is paused where it was.
 */
export function markPlay(state: { visible: boolean; hidden: boolean; reduced: boolean }): 'play' | 'pause' | 'still' {
  if (state.reduced) return 'still';
  return state.visible && !state.hidden ? 'play' : 'pause';
}

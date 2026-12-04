import { useRef, type ReactNode } from 'react';
import { useActivityMark } from '../activityMarks.ts';
import { LOADING_COLOUR, LOADING_MOTION, MOTION_LABEL, type ActivityMotion } from '../activityMotion.ts';
import { AlertCircle, CheckCircle, CircleDashed, CircleHelp, CircleX, Minus, type IconComponent } from '../mono/icons.tsx';
import { cx } from './common.tsx';
import { markPx, STATUS_MARKS, statusTone, statusWordsTone, type StatusGlyph, type StatusState } from './statusMarks.ts';

// One status mark for every pass, fail and pending result in the app (ACH-D45, replacing ACH-D44):
// CI checks, reviews, report outcomes, tool calls and toasts, in MonoCode's style (statusMarks.ts).
// Menu selection ticks, checkboxes and close buttons are not statuses and keep their own glyphs.

export { statusWord, type StatusState } from './statusMarks.ts';

const GLYPH: Record<Exclude<StatusGlyph, 'ActivityMark'>, IconComponent> = { CheckCircle, CircleX, Minus, CircleDashed, CircleHelp, AlertCircle };

/** What a working agent is doing (ACH-D176, ACH-D179): the motion, its colour, its size in px. */
export interface StatusActivity { motion: ActivityMotion; colour: string; size?: number }

/**
 * The mark alone. `quiet` keeps the glyph but drops the colour, for a result that needs nothing
 * from you (a handled conversation, a finished turn). With `label` it is an image with that name;
 * otherwise it is decoration beside words that say the same.
 *
 * Pending is the dots engine's mark, stilled under Reduce Motion, hidden or off screen. With `activity`
 * (an agent at work, ACH-D176, ACH-D179) it is that agent's motion in its colour. Without, it is the
 * app's one loading mark (ACH-229, ACH-D192): the thinking motion in the neutral text colour, at the
 * size `className` gives (`size-3.5` is 14 px), never below 12. `quiet` does not dim it: the engine
 * already rests most dots low, and dimmer it would barely show.
 */
export function StatusMark({ state, className = 'size-4', quiet = false, label, activity }: { state: StatusState; className?: string; quiet?: boolean; label?: string; activity?: StatusActivity }) {
  if (state === 'pending') return <ActivityCanvas activity={activity ?? { motion: LOADING_MOTION, colour: LOADING_COLOUR, size: markPx(className) }} label={label} named={Boolean(activity)} />;
  const Icon = GLYPH[STATUS_MARKS[state].glyph as Exclude<StatusGlyph, 'ActivityMark'>];
  return (
    <Icon
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      className={cx('shrink-0', className, statusTone(state, quiet))}
      strokeWidth={1.75}
    />
  );
}

/** The activity mark's canvas (not exported: it lives only in StatusMark's slot). `named`: an agent's motion, named on hover; loading is not. */
function ActivityCanvas({ activity, label, named }: { activity: StatusActivity; label?: string; named: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const size = activity.size ?? 16;
  useActivityMark(ref, activity.motion, activity.colour, size);
  return (
    // The mark's window (ACH-187): the canvas behind it holds every frame side by side, and the
    // compositor steps it along, so playing a mark costs the page no paint (web/activityMarks.ts).
    <span
      data-activity={activity.motion}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      title={named ? MOTION_LABEL[activity.motion] : undefined}
      className="block shrink-0 overflow-hidden"
      style={{ width: size, height: size, contain: 'strict' }}
    >
      <canvas ref={ref} className="block" style={{ height: size }} />
    </span>
  );
}

/** The mark, then words: a check summary, a review's verdict, an outcome. */
export function StatusText({ state, quiet = false, className = '', title, children }: { state: StatusState; quiet?: boolean; className?: string; title?: string; children: ReactNode }) {
  return (
    <span title={title} className={cx('inline-flex shrink-0 items-center gap-1.5 font-sans', statusWordsTone(state, quiet), className)}>
      <StatusMark state={state} quiet={quiet} className="size-3.5" />
      {children}
    </span>
  );
}

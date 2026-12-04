import { COARSE_MAX_PX } from '../activityMotion.ts';

// The shared status mark's states (ACH-D45), as data so tests can read them: each state's glyph,
// by its name in web/mono/icons, and its colour. From MonoCode's checkMark
// (src/features/inbox/ui/InboxPrChecks.tsx): circled glyphs, never a bare tick or cross.
// Pending is no glyph: it is the dots engine's activity mark (ACH-229, ACH-D192), the agent's motion
// in its colour while an agent works, else the loading mark (thinking, in the neutral text colour).

export type StatusState = 'pass' | 'fail' | 'pending' | 'cancel' | 'skip' | 'unknown' | 'warn';
export type StatusGlyph = 'CheckCircle' | 'CircleX' | 'ActivityMark' | 'Minus' | 'CircleDashed' | 'CircleHelp' | 'AlertCircle';

export const STATUS_MARKS: Record<StatusState, { glyph: StatusGlyph; tone: string; word: string }> = {
  pass: { glyph: 'CheckCircle', tone: 'text-success', word: 'Passed' },
  fail: { glyph: 'CircleX', tone: 'text-danger', word: 'Failed' },
  pending: { glyph: 'ActivityMark', tone: 'text-content', word: 'In progress' },
  cancel: { glyph: 'Minus', tone: 'text-content/45', word: 'Cancelled' },
  skip: { glyph: 'CircleDashed', tone: 'text-content/40', word: 'Skipped' },
  unknown: { glyph: 'CircleHelp', tone: 'text-content/45', word: 'Unknown' },
  warn: { glyph: 'AlertCircle', tone: 'text-warning', word: 'Needs attention' },
};

/** The colour a mark takes: its own, or (quiet) none, for a result that needs nothing from you. */
export function statusTone(state: StatusState, quiet = false): string {
  return quiet ? 'text-content/40' : STATUS_MARKS[state].tone;
}

/**
 * The loading mark's size in px, from the mark's size class (`size-3.5` is 14 px, Tailwind's 4 px
 * step), so every site keeps today's icon size (ACH-D45). Never below the coarse field's 12 px
 * (ACH-171); 16 px when there is no size class, as StatusMark's default `size-4`.
 */
export function markPx(className: string): number {
  const step = /(?:^|\s)size-(\d+(?:\.\d+)?)(?=\s|$)/.exec(className)?.[1];
  return step ? Math.max(COARSE_MAX_PX, Number(step) * 4) : 16;
}

/** Words only take the state's colour when it needs you, as StatusLabel does. */
export function statusWordsTone(state: StatusState, quiet = false): string {
  if (quiet) return 'text-content/40';
  return state === 'fail' ? 'text-danger' : state === 'warn' ? 'text-warning' : 'text-content/55';
}

/** The state in words, for headings and accessible names ("Failed", "In progress"). */
export function statusWord(state: StatusState): string {
  return STATUS_MARKS[state].word;
}

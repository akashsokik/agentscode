/**
 * The SuperAgent's pieces shared by the server, the page and the desktop app: quiet hours, when a turn
 * counts as stuck, and the desktop bridge (`window.podcodeDesktop.super`) for the menu bar, the system-wide shortcut and
 * bringing the window forward.
 */
import type { Settings } from './types.ts';

/**
 * A turn running this long counts as stuck: the SuperAgent hears of it, and the agent's claims stop
 * counting as worked on (the server's claimWorking; the Board's stalled count, web/issues/boardOverview.ts).
 */
export const STUCK_WORKING_MS = 45 * 60_000;

/**
 * A working turn this long without a sign of life (no output, no tool call, no activity line) is stuck
 * for its claims (ACH-198): they stop being kept or renewed. A long turn that keeps working keeps them.
 */
export const STUCK_QUIET_MS = 15 * 60_000;

/** The system-wide shortcut for the quick bar, in Electron's accelerator form, and as the page shows it. */
export const SUPER_GLOBAL_ACCELERATOR = 'CommandOrControl+Shift+Space';

/** "HH:MM" as minutes past midnight, or null when it is not a time. */
function minutes(text: unknown): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

export function validQuietTime(text: unknown): boolean {
  return typeof text === 'string' && minutes(text) !== null;
}

/**
 * Quiet hours and the hourly wake cap as on or off (ACH-246, ALL-D19). Off is stored as the server always
 * read it: equal quiet times mean none, and 0 wake-ups an hour means no cap. Settings shows them as Off.
 */
export const QUIET_HOURS_OFF = { superQuietFrom: '00:00', superQuietTo: '00:00' } as const;
/** Quiet hours turned back on: the default night. */
export const QUIET_HOURS_DEFAULT = { superQuietFrom: '22:00', superQuietTo: '08:00' } as const;
/** The wake cap turned back on. */
export const WAKE_CAP_DEFAULT = 6;
export function quietHoursOn(settings: Pick<Settings, 'superQuietFrom' | 'superQuietTo'>): boolean {
  return settings.superQuietFrom !== settings.superQuietTo;
}
export function wakeCapOn(settings: Pick<Settings, 'superMaxWakesPerHour'>): boolean {
  return settings.superMaxWakesPerHour > 0;
}

/** Whether `now` (local time) falls in quiet hours. From after To spans midnight; equal times mean none. */
export function inQuietHours(settings: Pick<Settings, 'superQuietFrom' | 'superQuietTo'>, now: Date): boolean {
  const from = minutes(settings.superQuietFrom);
  const to = minutes(settings.superQuietTo);
  if (from === null || to === null || from === to) return false;
  const at = now.getHours() * 60 + now.getMinutes();
  return from < to ? at >= from && at < to : at >= from || at < to;
}

/** What the menu bar shows: the questions waiting and a line on what the SuperAgent is doing. */
export interface SuperTrayState {
  label: string;
  asks: { id: string; question: string }[];
}

/** quick: the in-app quick bar; open: the SuperAgent's tab; openAgent, openChannel: that tab, in the main window. */
export type SuperCommand = { type: 'quick' } | { type: 'open' } | { type: 'openAgent'; agentId: string } | { type: 'openChannel'; channelId: string };

export interface DesktopSuper {
  /** Keep the menu bar up to date; an empty state with no SuperAgent hides it. */
  status(state: SuperTrayState | null): void;
  /** Bring the window forward, as a notification click does. */
  focus(): void;
  /** The system-wide shortcut or the menu bar wants the quick bar, or the SuperAgent's tab. */
  onCommand(callback: (command: SuperCommand) => void): () => void;
}

/** The width of the floating quick composer window, and the room around its card for the shadow. */
export const QUICK_WIDTH = 720;
export const QUICK_MARGIN = 40;

/** The floating quick composer's bridge (`window.podcodeDesktop.quick`), only in its own window. */
export interface DesktopQuick {
  /** Size the window to the card, in CSS pixels; the top edge stays put. */
  fit(height: number): void;
  /** Put the window away; it keeps its draft. */
  hide(): void;
  /** Open an agent's conversation in the main window. */
  openInMain(agentId: string): void;
  /** The window was just shown. */
  onShow(callback: () => void): () => void;
}

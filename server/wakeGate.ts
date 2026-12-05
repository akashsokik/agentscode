import { inQuietHours } from '../shared/superAgent.ts';
import type { Settings } from '../shared/types.ts';

// What holds a turn PodCode would start on its own (ACH-273, R11d): the SuperAgent watcher's limits
// (the pause, the wake-up switch, quiet hours, the hourly wake budget, the daily budget) and the manager's
// check before a claim prompt or a wake-up. Pure, so the Rust core can be held to it; the counts that
// cost a read are asked for only when the check gets that far, as before.

export type GateSettings = Pick<Settings, 'superWake' | 'superQuietFrom' | 'superQuietTo' | 'superMaxWakesPerHour' | 'superDailyBudgetUsd'> & { superPaused?: boolean };

/** The wake-up limits alone: the switch, quiet hours and the hourly budget (0: no cap, ACH-153, ALL-D19). */
export function wakeHeld(settings: GateSettings, now: Date, wakesLastHour: () => number): string | null {
  if (!settings.superWake) return 'wake-ups are off';
  if (inQuietHours(settings, now)) return 'quiet hours';
  if (settings.superMaxWakesPerHour > 0 && wakesLastHour() >= settings.superMaxWakesPerHour) return 'the hourly wake budget is used';
  return null;
}

/** The daily dollar budget (0: none): it holds what the SuperAgent starts on its own. */
export function dailyHeld(settings: GateSettings, spentToday: () => number): string | null {
  if (settings.superDailyBudgetUsd > 0 && spentToday() >= settings.superDailyBudgetUsd) return 'the daily budget is used';
  return null;
}

/** The watcher's held(): the pause first (ALL-D9), then the wake-up limits, then the daily budget. */
export function watcherHeld(settings: GateSettings, now: Date, wakesLastHour: () => number, spentToday: () => number): string | null {
  if (settings.superPaused) return 'you paused it';
  return wakeHeld(settings, now, wakesLastHour) ?? dailyHeld(settings, spentToday);
}

/** The watcher's blocked(): why an update cannot go now, or null. */
export function updateBlocked(hasSuper: boolean, settings: GateSettings, now: Date, wakesLastHour: () => number, spentToday: () => number, idle: () => boolean): string | null {
  if (!hasSuper) return 'there is no SuperAgent';
  const held = watcherHeld(settings, now, wakesLastHour, spentToday);
  if (held) return held;
  if (!idle()) return 'the SuperAgent is busy';
  return null;
}

/** An agent as the manager's turn check sees it. */
export interface TurnFacts {
  stoppedByUser: boolean;
  status: string;
  /** A runner busy, prompts queued, or mail waiting that may still start a turn. */
  somethingQueued: () => boolean;
  onPairedMail: boolean;
}

/**
 * The manager's podcodeTurnHeld: why PodCode would not start a turn of its own for this agent now (a
 * claim prompt, a wake-up), or null. A turn for the user's own work (`userWork`) skips the pause,
 * quiet hours and the daily budget (ALL-D2). `dailyBudgetUsed` is the watcher's dailyHeld.
 */
export function podcodeHeld(agent: TurnFacts, userWork: boolean, settings: GateSettings, now: Date, dailyBudgetUsed: () => boolean): string | null {
  if (agent.stoppedByUser) return 'stopped by the user';
  if (agent.status !== 'done' && agent.status !== 'idle') return 'not idle after a normal turn';
  if (agent.somethingQueued()) return 'something is queued';
  if (agent.onPairedMail) return 'on paired-machine mail';
  if (userWork) return null;
  if (settings.superPaused) return 'paused';
  if (inQuietHours(settings, now)) return 'quiet hours';
  return dailyBudgetUsed() ? 'the daily budget is used' : null;
}

import type { UsageWindow } from './types.ts';

// The usage limits' names and the rule for "at its limit" (ACH-183, ACH-203): one definition for
// the composer's placeholder (web/usageFormat.ts) and for agents (server/engineUsage.ts).

/** A window's short name: "5h", "wk". */
export function windowLabel(minutes: number): string {
  if (minutes === 300) return '5h';
  if (minutes === 1_440) return '1d';
  if (minutes === 10_080) return 'wk';
  if (minutes === 43_200) return 'mo';
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

/** A window's card title: "Weekly limit", or "Fable weekly limit" for a model's own. */
export function limitName(minutes: number, model?: string): string {
  const name = minutes === 1_440 ? 'Daily limit'
    : minutes === 10_080 ? 'Weekly limit'
    : minutes === 43_200 ? 'Monthly limit'
    : minutes === 300 ? '5-hour limit'
    : `${windowLabel(minutes)} limit`;
  return model ? `${model} ${name.charAt(0).toLowerCase()}${name.slice(1)}` : name;
}

/**
 * The window that keeps the agent from working (ACH-183): one at 100% that has not reset yet. One with
 * no reset time comes first (nothing says when it ends), else the one that resets last.
 */
export function fullWindow(windows: UsageWindow[], now: number): UsageWindow | undefined {
  const full = windows.filter(w => w.usedPercent >= 100 && (w.resetsAt === undefined || w.resetsAt > now));
  return full.find(w => w.resetsAt === undefined) ?? full.reduce<UsageWindow | undefined>((last, w) => (!last || w.resetsAt! > last.resetsAt! ? w : last), undefined);
}

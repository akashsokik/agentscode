import { useEffect, useState } from 'react';

// ACH-187: one clock per interval for the whole window, not one timer per component. Every label on
// the same interval moves on the same tick, so React renders them in one pass (it batches the
// updates of one task), and "working for 12s" in a transcript and the overview change together. The
// clocks stop while the window is hidden and, when it shows again, give everyone the time at once.

type Listener = (now: number) => void;
interface Clock { listeners: Set<Listener>; stop: (() => void) | null }

const clocks = new Map<number, Clock>();
let watching = false;

function tell(clock: Clock): void {
  const now = Date.now();
  for (const listener of clock.listeners) listener(now);
}

function run(interval: number, clock: Clock): void {
  if (clock.stop || !clock.listeners.size || document.hidden) return;
  const timer = window.setInterval(() => tell(clock), interval);
  clock.stop = () => window.clearInterval(timer);
}

function halt(clock: Clock): void {
  clock.stop?.();
  clock.stop = null;
}

function visibilityChanged(): void {
  for (const [interval, clock] of clocks) {
    if (document.hidden) halt(clock);
    else if (!clock.stop && clock.listeners.size) {
      tell(clock);
      run(interval, clock);
    }
  }
}

/** Hear the shared clock for `interval` (ms) until the returned function is called. */
export function subscribeNow(interval: number, listener: Listener): () => void {
  if (!watching) {
    document.addEventListener('visibilitychange', visibilityChanged);
    watching = true;
  }
  let clock = clocks.get(interval);
  if (!clock) clocks.set(interval, clock = { listeners: new Set(), stop: null });
  const own = clock;
  own.listeners.add(listener);
  run(interval, own);
  return () => {
    own.listeners.delete(listener);
    if (own.listeners.size) return;
    halt(own);
    clocks.delete(interval);
  };
}

/**
 * The current time for relative stamps ("3m"), refreshed every half minute by default: the time at
 * mount, then the shared clock's. `paused`: no updates until it is false again.
 */
export function useNow(interval = 30_000, paused = false): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => (paused ? undefined : subscribeNow(interval, setNow)), [interval, paused]);
  return now;
}

/** For tests and the benchmark: how many clocks run, and how many labels each one updates. */
export function nowClocks(): { interval: number; running: boolean; listeners: number }[] {
  return [...clocks].map(([interval, clock]) => ({ interval, running: clock.stop !== null, listeners: clock.listeners.size }));
}

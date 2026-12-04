import { useSyncExternalStore } from 'react';

// ACH-209: the command palette's "Add issue" (ALL-3) as a pending request, not a window event a
// setTimeout fires. The palette opens the Issues tab and sets the request; the Issues page that is the
// focused pane takes it, once, when it renders focused (newly mounted or already open), and opens its
// composer. Panes that are not focused leave it, so only one composer opens.

let pending = 0;
let seq = 0;
const listeners = new Set<() => void>();

/** Ask the focused Issues pane to open its composer. */
export function requestAddIssue(): void {
  pending = ++seq;
  for (const listener of [...listeners]) listener();
}

/** Take the request for a pane: true once, and only for the focused pane. */
export function takeAddIssue(focused: boolean): boolean {
  if (!pending || !focused) return false;
  pending = 0;
  for (const listener of [...listeners]) listener();
  return true;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The pending request's number (0 for none), for an effect to react to. */
export function useAddIssueRequest(): number {
  return useSyncExternalStore(subscribe, () => pending, () => 0);
}

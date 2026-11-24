import { useEffect, useSyncExternalStore } from 'react';
import { isDue, isOpen, pollInterval, type PrDetail, type PrPageData, type PullRequest } from '../../shared/prs.ts';
import { mergePrPages } from './prsMerge.ts';
import { api } from '../api.ts';
import { canDo } from '../remote/machines.ts';
import { getState, useApp } from '../store.ts';

// The Pull requests page's data (GET /api/github/prs, read only, ACH-D43). Loaded while the page or
// the sidebar's count is on screen: again every 5 minutes, and when the window comes back into view.
// The server keeps a minute-long cache, so the sidebar and the page together cost one gh read.

export interface PrsState {
  data: PrPageData | null;
  error: string | null;
  loading: boolean;
  /** PRs only a paired Mac sees (its projects' repos), by id: their detail is read from that Mac (ACH-97). */
  from: Record<string, string>;
}

let state: PrsState = { data: null, error: null, loading: false, from: {} };
const listeners = new Set<() => void>();
function set(next: Partial<PrsState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

export function usePrs<T>(select: (s: PrsState) => T): T {
  return useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, () => select(state));
}

let inFlight: Promise<void> | null = null;
export function loadPrs(fresh = false): Promise<void> {
  if (inFlight) return inFlight;
  set({ loading: true });
  // Each paired Mac that can read its Pull requests from here; one away or failing is left out.
  const machines = (getState().snapshot?.machines ?? []).filter(m => canDo(m, 'prs'));
  const there = Promise.all(machines.map(m => api.machinePrs(m.id, fresh).then(data => ({ machineId: m.id, data }), () => null)))
    .then(list => list.filter((t): t is { machineId: string; data: PrPageData } => t !== null));
  inFlight = Promise.all([api.prs(fresh).then(data => ({ data, error: null as string | null }), (e: Error) => ({ data: null, error: e.message })), there])
    .then(([{ data: here, error }, remote]) => {
      // This Mac's read failing shows its error only when no paired Mac filled the page instead.
      const merged = mergePrPages(here, remote);
      if (merged.data) set({ data: merged.data, from: merged.from, error: null });
      else set({ error });
    })
    .finally(() => { inFlight = null; set({ loading: false }); });
  return inFlight;
}

/** A PR's detail, from the Mac that sees it: this Mac's, or the paired Mac's for one only it sees. */
export function prDetail(pr: Pick<PullRequest, 'id' | 'repo' | 'number'>, fresh = false): Promise<PrDetail> {
  const machineId = state.from[pr.id];
  return machineId ? api.machinePrDetail(machineId, pr.repo, pr.number, fresh) : api.prDetail(pr.repo, pr.number, fresh);
}

/** Only read GitHub while someone can see it: the window is visible and has focus. */
const watching = () => document.visibilityState === 'visible' && document.hasFocus();

let pages = 0;
let counts = 0;
let timer: ReturnType<typeof setInterval> | null = null;
function check(): void {
  if (watching() && isDue(state.data?.fetchedAt, pollInterval(pages, counts))) void loadPrs();
}
function attach(): void {
  if (timer) return;
  // A minute's tick only checks whether a read is due; it reads at the interval above.
  timer = setInterval(check, 60_000);
  window.addEventListener('focus', check);
  document.addEventListener('visibilitychange', check);
}
function detach(): void {
  if (pages + counts > 0 || !timer) return;
  clearInterval(timer);
  timer = null;
  window.removeEventListener('focus', check);
  document.removeEventListener('visibilitychange', check);
}

/** Keep the data fresh while it is shown: `page` for the Pull requests page, otherwise the sidebar's count. */
export function usePrsData(page = false): void {
  // The paired Macs whose PRs join the list (ACH-97): when they change (the snapshot comes after the
  // first read at start, or a Mac connects), read again so theirs are not missing until the next poll.
  const sources = useApp(s => (s.snapshot?.machines ?? []).filter(m => canDo(m, 'prs')).map(m => m.id).join(','));
  useEffect(() => { if (sources) void loadPrs(); }, [sources]);
  useEffect(() => {
    if (page) pages++; else counts++;
    attach();
    // Opening the page reads now if the data is older than the page's interval.
    if (!state.data && !inFlight) void loadPrs();
    else check();
    return () => {
      if (page) pages--; else counts--;
      detach();
    };
  }, [page]);
}

/** Open PRs (drafts included) across the projects, or null before the first load. */
export function openCount(data: PrPageData | null): number | null {
  return data ? data.pullRequests.filter(isOpen).length : null;
}

/** The same, read now (outside React), for a tab's title. */
export function prsOpenCount(): number | null {
  return openCount(state.data);
}

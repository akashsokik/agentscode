import { useEffect, useSyncExternalStore } from 'react';
import { COUNT_POLL_MS, isOpen, pollInterval, type PrDetail, type PrPageData, type PullRequest } from '../../shared/prs.ts';
import { mergePrPages } from './prsMerge.ts';
import { api } from '../api.ts';
import { canDo } from '../remote/machines.ts';
import { getState, useApp } from '../store.ts';
import { createVisiblePoll, pollSignature, type VisiblePoll } from '../visiblePoll.ts';

// The Pull requests page's data (GET /api/github/prs, read only, ACH-D43). Loaded while the page or
// the sidebar's count is on screen, while visible and focused. The base deadlines are 5 minutes
// for the page and 30 for counts; unchanged reads back off only to 2x (10 / 60 minutes), not the
// helper's default 4x, to keep PRs fresher and avoid a two-hour sidebar count. The server keeps a
// minute-long cache, so the sidebar and the page together cost one gh read.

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

let inFlight: Promise<string | undefined> | null = null;
let readingFresh = false;
let forceNext = false;
function readPrs(fresh: boolean): Promise<string | undefined> {
  // Also share reads across poller lifetimes and explicit calls with no mounted watcher. A fresh
  // call during a cached read gets one forced follow-up, included in the returned promise.
  if (inFlight) {
    if (fresh && !readingFresh) forceNext = true;
    return inFlight;
  }
  readingFresh = fresh;
  forceNext = false;
  set({ loading: true });
  inFlight = (async () => {
    await Promise.resolve();
    for (;;) {
      // Each paired Mac that can read its Pull requests from here; one away or failing is left out.
      const machines = (getState().snapshot?.machines ?? []).filter(m => canDo(m, 'prs'));
      const there = Promise.all(machines.map(m => api.machinePrs(m.id, readingFresh).then(data => ({ machineId: m.id, data }), () => null)))
        .then(list => list.filter((t): t is { machineId: string; data: PrPageData } => t !== null));
      const [{ data: here, error }, remote] = await Promise.all([
        api.prs(readingFresh).then(data => ({ data, error: null as string | null }), (e: Error) => ({ data: null, error: e.message })), there,
      ]);
      // This Mac's read failing shows its error only when no paired Mac filled the page instead.
      const merged = mergePrPages(here, remote);
      if (merged.data) set({ data: merged.data, from: merged.from, error: null });
      else set({ error });
      if (forceNext) { forceNext = false; readingFresh = true; continue; }
      // Only the page DTO's read stamp is volatile. Errors, skips, detail routing and nested
      // updatedAt / mergedAt / review times are semantic changes, not polling metadata.
      return merged.data ? pollSignature({ data: pollSignature(merged.data, ['fetchedAt']), error: state.error, from: state.from }) : undefined;
    }
  })().finally(() => { inFlight = null; set({ loading: false }); });
  return inFlight;
}

/** Explicit reads (especially Refresh) bypass visibility and backoff, unlike automatic invalidation. */
export function loadPrs(fresh = false): Promise<void> {
  return poll ? poll.refresh(fresh) : readPrs(fresh).then(() => {});
}

/** A PR's detail, from the Mac that sees it: this Mac's, or the paired Mac's for one only it sees. */
export function prDetail(pr: Pick<PullRequest, 'id' | 'repo' | 'number'>, fresh = false): Promise<PrDetail> {
  const machineId = state.from[pr.id];
  return machineId ? api.machinePrDetail(machineId, pr.repo, pr.number, fresh) : api.prDetail(pr.repo, pr.number, fresh);
}

let pages = 0;
let counts = 0;
let poll: VisiblePoll | null = null;
let sourceKey: string | undefined;
const interval = () => pollInterval(pages, counts) ?? COUNT_POLL_MS;
function attach(): void {
  if (poll) return;
  poll = createVisiblePoll({ read: readPrs, interval, maxInterval: () => interval() * 2, requiresFocus: true });
}
function detach(): void {
  if (pages + counts > 0) return;
  poll?.stop();
  poll = null;
}

/** Keep the data fresh while it is shown: `page` for the Pull requests page, otherwise the sidebar's count. */
export function usePrsData(page = false): void {
  // The paired Macs whose PRs join the list (ACH-97): when they change (the snapshot comes after the
  // first read at start, or a Mac connects), read again so theirs are not missing until the next poll.
  const sources = useApp(s => (s.snapshot?.machines ?? []).filter(m => canDo(m, 'prs')).map(m => m.id).join(','));
  useEffect(() => {
    // Shared by page/count watchers; removing the last source (the empty string) matters too.
    if (sourceKey === sources) return;
    sourceKey = sources;
    poll?.invalidate();
  }, [sources]);
  useEffect(() => {
    const openingPage = page && pages === 0;
    if (page) pages++; else counts++;
    if (!poll) attach();
    // Opening a page promotes the count's slower deadline; never turn an automatic read into
    // an explicit refresh, which would read even in a hidden or unfocused window.
    else if (openingPage) poll.invalidate();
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

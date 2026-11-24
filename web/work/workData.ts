import { useEffect, useSyncExternalStore } from 'react';
import type { WorkProject, WorkTab, WorkTarget, WorkView } from '../../shared/work.ts';
import { api } from '../api.ts';

// The Work view's data (GET /api/work): loaded while a Work tab or pane is on screen, again every
// 20 seconds and when the window comes back into view, and right after a cleanup. The server keeps
// its own short cache, so several views at once cost one look at git.

export interface WorkState {
  view: WorkView | null;
  error: string | null;
  loading: boolean;
  /** Selection survives opening the full pane, independently for each project. */
  ui: Record<string, WorkUi>;
  /**
   * A paired Mac's projects, by namespaced id (ACH-93): GET /api/work lists this Mac's only, so the
   * one on show is read from its Mac (?project=) and kept here with when it was read.
   */
  machine: Record<string, { project?: WorkProject; at: number; error?: string }>;
}

export interface WorkUi { tab: WorkTab; selected: WorkTarget | null; otherOpen: boolean; pushedOpen: boolean; unknownOpen: boolean }
export const DEFAULT_WORK_UI: WorkUi = { tab: 'graph', selected: null, otherOpen: false, pushedOpen: false, unknownOpen: false };
let state: WorkState = { view: null, error: null, loading: false, ui: {}, machine: {} };
const listeners = new Set<() => void>();
function set(next: Partial<WorkState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

export function useWork<T>(select: (s: WorkState) => T): T {
  return useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, () => select(state));
}

let inFlight: Promise<void> | null = null;
export function loadWork(fresh = false): Promise<void> {
  if (inFlight) return inFlight;
  set({ loading: true });
  inFlight = Promise.all([
    api.work(fresh).then(view => set({ view, error: null })).catch((e: Error) => set({ error: e.message })),
    ...[...wanted.keys()].map(id => loadMachineWork(id, fresh)),
  ]).then(() => undefined).finally(() => { inFlight = null; set({ loading: false }); });
  return inFlight;
}

/** The paired Macs' projects on show, and how many views show each: read with every load of Work. */
const wanted = new Map<string, number>();
const machineLoads = new Map<string, Promise<void>>();
/**
 * One paired Mac's project, from that Mac. A failed read keeps the last one and says why (the Mac
 * may be away); with none yet, Work shows "Could not read this project" with Retry.
 */
export function loadMachineWork(projectId: string, fresh = false): Promise<void> {
  const running = machineLoads.get(projectId);
  if (running) return running;
  const load = api.work(fresh, projectId)
    .then(view => {
      const project = view.projects.find(p => p.projectId === projectId);
      set({ machine: { ...state.machine, [projectId]: project ? { project, at: view.at } : { ...state.machine[projectId], at: view.at, error: 'That machine no longer has this project.' } } });
    })
    .catch((e: Error) => set({ machine: { ...state.machine, [projectId]: { ...state.machine[projectId], at: state.machine[projectId]?.at ?? 0, error: e.message } } }))
    .finally(() => { machineLoads.delete(projectId); });
  machineLoads.set(projectId, load);
  return load;
}
/** A view shows a paired Mac's project: read it now and with each load until the returned release. */
export function wantMachineWork(projectId: string): () => void {
  wanted.set(projectId, (wanted.get(projectId) ?? 0) + 1);
  if (!state.machine[projectId]?.project) void loadMachineWork(projectId);
  return () => {
    const left = (wanted.get(projectId) ?? 1) - 1;
    if (left > 0) wanted.set(projectId, left); else wanted.delete(projectId);
  };
}

let watchers = 0;
let timer: ReturnType<typeof setInterval> | null = null;
/** How often a mounted Work view (or the right panel's Changes) reloads while the window is in view. */
export const WORK_POLL_MS = 20_000;
const onVisible = () => { if (document.visibilityState === 'visible') void loadWork(); };

/** A Work view (or Changes) came on screen: load now, and every WORK_POLL_MS while one is mounted. */
export function watchWork(): () => void {
  watchers++;
  void loadWork();
  if (watchers === 1) {
    timer = setInterval(() => { if (document.visibilityState === 'visible') void loadWork(); }, WORK_POLL_MS);
    document.addEventListener('visibilitychange', onVisible);
  }
  return () => {
    watchers--;
    if (watchers === 0) {
      if (timer) clearInterval(timer);
      timer = null;
      document.removeEventListener('visibilitychange', onVisible);
    }
  };
}

/** Data for something that is not a Work view (the right panel's Changes dot): one load if none yet, no polling (ACH-81). */
export function loadWorkOnce(): void {
  if (!state.view && !inFlight) void loadWork();
}

/**
 * Keep the data fresh while a Work view, or the right panel's Changes tab, is mounted. 'once' is for
 * callers that are always on screen (the panel itself): one load, and never a timer, so no tab but
 * Work and Changes keeps Work's git reading going (ACH-81).
 */
export function useWorkData(mode: 'poll' | 'once' = 'poll'): void {
  useEffect(() => (mode === 'poll' ? watchWork() : loadWorkOnce()), [mode]);
}

export function setWorkUi(projectId: string, update: Partial<WorkUi>): void {
  set({ ui: { ...state.ui, [projectId]: { ...(state.ui[projectId] ?? DEFAULT_WORK_UI), ...update } } });
}

/** "9 Nov", or the time for today. */
export function day(at: number, now = new Date()): string {
  const d = new Date(at);
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${d.getDate()} ${d.toLocaleString('en', { month: 'short' })}`;
}

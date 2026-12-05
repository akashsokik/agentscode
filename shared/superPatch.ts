import type { SuperState } from './types.ts';

// The SuperAgent's view goes to the app as patches (ACH-257): what changed since the last one sent,
// not the whole view (673 KB with today's backlog) on every issue change. Each list (asks, log,
// issues, routines) is patched by id: the items new or changed, and the new order of ids when it
// moved; an id missing from the order is gone. The view carries a version, and each patch the version
// it applies to (from) and the one it makes (to), so an app that missed one fetches the view again.

export const SUPER_LISTS = ['asks', 'log', 'issues', 'routines'] as const;
export type SuperList = typeof SUPER_LISTS[number];

/** One list's change: the items new or changed, and every id in the new order when the order or membership moved. */
export interface ListPatch<T> { upsert: T[]; order?: string[] }

/** What changed in the view; a field is present only when it changed. */
export interface SuperPatch {
  agentId?: string | null;
  held?: SuperState['held'] | null;
  issueActions?: SuperState['issueActions'];
  asks?: ListPatch<SuperState['asks'][number]>;
  log?: ListPatch<SuperState['log'][number]>;
  issues?: ListPatch<SuperState['issues'][number]>;
  routines?: ListPatch<SuperState['routines'][number]>;
}

const SCALARS = ['agentId', 'held', 'issueActions'] as const;

/**
 * What changed from `previous` to `next`, or null when nothing did. `json` gives an item's JSON; the
 * server passes one that remembers it per object, since the store hands out the same objects until
 * it writes.
 */
export function diffSuper(previous: SuperState, next: SuperState, json: (value: object) => string = value => JSON.stringify(value)): SuperPatch | null {
  const patch: SuperPatch = {};
  let changed = false;
  for (const key of SCALARS) {
    const value = key === 'held' ? next.held ?? null : next[key];
    const before = key === 'held' ? previous.held ?? null : previous[key];
    if (JSON.stringify(value) !== JSON.stringify(before)) {
      (patch as Record<string, unknown>)[key] = value;
      changed = true;
    }
  }
  for (const list of SUPER_LISTS) {
    const was = previous[list] as { id: string }[];
    const now = next[list] as { id: string }[];
    const before = new Map(was.map(item => [item.id, item]));
    const upsert = now.filter(item => {
      const old = before.get(item.id);
      return old !== item && (!old || json(old) !== json(item));
    });
    const moved = was.length !== now.length || now.some((item, i) => item.id !== was[i].id);
    if (!upsert.length && !moved) continue;
    (patch as Record<string, unknown>)[list] = moved ? { upsert, order: now.map(item => item.id) } : { upsert };
    changed = true;
  }
  return changed ? patch : null;
}

/**
 * The view with a patch applied, or null when the patch names an item this view does not have (it
 * missed a change): then fetch the whole view again.
 */
export function applySuperPatch(view: SuperState, patch: SuperPatch): SuperState | null {
  const next: SuperState = { ...view };
  for (const key of SCALARS) if (key in patch) (next as unknown as Record<string, unknown>)[key] = patch[key];
  for (const list of SUPER_LISTS) {
    const change = patch[list] as ListPatch<{ id: string }> | undefined;
    if (!change) continue;
    const items = new Map((view[list] as { id: string }[]).map(item => [item.id, item]));
    for (const item of change.upsert) items.set(item.id, item);
    const order = change.order ?? (view[list] as { id: string }[]).map(item => item.id);
    const listed: { id: string }[] = [];
    for (const id of order) {
      const item = items.get(id);
      if (!item) return null;
      listed.push(item);
    }
    if (!change.order && change.upsert.some(item => !order.includes(item.id))) return null;
    (next as unknown as Record<string, unknown>)[list] = listed;
  }
  return next;
}

/** A version's run and number ("a1b2c3d4:17"), to tell whether one is newer than another from the same server run. */
export function superVersionParts(version: string | undefined): { run: string; n: number } | null {
  const match = /^([^:]+):(\d+)$/.exec(version ?? '');
  return match ? { run: match[1], n: Number(match[2]) } : null;
}

/** Whether version `a` is newer than `b` from the same server run (from different runs they do not compare: no). */
export function newerSuperVersion(a: string | undefined, b: string | undefined): boolean {
  const x = superVersionParts(a), y = superVersionParts(b);
  return Boolean(x && y && x.run === y.run && x.n > y.n);
}

/**
 * What a window does with a superPatch: the view it then holds (with the patch's version), 'refetch' when
 * it cannot build on it (it missed one, or never had a version), or 'stale' when it already holds a newer view.
 */
export function receiveSuperPatch(view: SuperState, event: { from: string; to: string; patch: SuperPatch }): SuperState | 'refetch' | 'stale' {
  if (view.version === event.to || newerSuperVersion(view.version, event.to)) return 'stale';
  const next = view.version === event.from ? applySuperPatch(view, event.patch) : null;
  return next ? { ...next, version: event.to } : 'refetch';
}

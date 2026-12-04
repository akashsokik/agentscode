import type { Entry } from '../shared/types.ts';

// ACH-238: a window that reconnects no longer reloads every transcript it ever opened (12.9 MB in 5 s
// on 2026-12-04, ACH-231). Those on screen resume from an entry they have; the rest are forgotten and
// load again when they are opened. DOM-free, so tests run it directly.

/**
 * How far back a resume re-reads an open transcript: later lines may still update recent entries (a
 * tool's result, the end of a turn), and those made while the window was away come with them.
 */
export const RESUME_OVERLAP = 100;

/** What a reconnect does with each transcript the window holds: resume those on screen, forget the rest. */
export function reconnectPlan(known: string[], agents: readonly { id: string }[], shown: (agentId: string) => boolean): { resume: string[]; drop: string[] } {
  const live = new Set(agents.map(a => a.id));
  const plan = { resume: [] as string[], drop: [] as string[] };
  for (const id of known) if (live.has(id)) (shown(id) ? plan.resume : plan.drop).push(id);
  return plan;
}

/** The entry a resume asks from: RESUME_OVERLAP back from the newest, or the first; null for none. */
export function resumeAnchor(list: readonly Entry[]): string | null {
  return list.length ? list[Math.max(0, list.length - RESUME_OVERLAP)].id : null;
}

/** GET /api/agents/:id/entries?from=: the anchor and all after it; or, from an older server or a paired Mac's, the whole list. */
export type EntriesAnswer = Entry[] | { entries: Entry[]; complete: boolean };

/**
 * The transcript after a resume: what it had before the anchor, then the server's entries from the
 * anchor on, as they are now. An anchor the server no longer has in its window, or a plain list, is a
 * full load: it replaces everything.
 */
export function mergeResumed(have: readonly Entry[], anchor: string, answer: EntriesAnswer): Entry[] {
  if (Array.isArray(answer)) return answer;
  if (!answer.complete) return answer.entries;
  const at = have.findIndex(e => e.id === anchor);
  return at === -1 ? answer.entries : [...have.slice(0, at), ...answer.entries];
}

/** Transcripts on screen, counted by the views that show them (an agent pane, the quick composer's reply). */
export class ShownTranscripts {
  private counts = new Map<string, number>();

  /** A view shows this transcript until the returned function is called (once). */
  show(agentId: string): () => void {
    this.counts.set(agentId, (this.counts.get(agentId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.counts.get(agentId) ?? 1) - 1;
      if (left > 0) this.counts.set(agentId, left);
      else this.counts.delete(agentId);
    };
  }

  has(agentId: string): boolean {
    return this.counts.has(agentId);
  }
}

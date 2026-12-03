import type { Entry } from '../shared/types.ts';

/** Grouping a transcript into turns, for the transcript view. Pure, so it is tested directly. */

export interface Turn {
  id: string;
  /** The user message or teammate message this turn answers. */
  prompt?: Entry;
  items: Entry[];
  startedAt: number;
}

export type Section = { type: 'turn'; turn: Turn } | { type: 'note'; entry: Entry };

export interface Grouped {
  sections: Section[];
  /** Prompts sent while the agent was busy, not started yet. */
  queued: Entry[];
}

function markerPrompt(entry: Entry): string | undefined {
  if (entry.turn?.entryId) return entry.turn.entryId;
  if (entry.turn?.messageId) return `peer:${entry.turn.messageId}`;
  return undefined;
}

/**
 * Prompts are written when sent, so one queued behind a running turn lands inside it. Turn
 * markers say when each turn really started and which prompt it runs; the prompt moves there.
 * History written before markers existed falls back to splitting at user messages.
 */
export function groupTurns(entries: Entry[], selfId: string): Grouped {
  const byId = new Map(entries.map(e => [e.id, e]));
  const referenced = new Set(entries.filter(e => e.kind === 'turn').map(markerPrompt).filter((id): id is string => Boolean(id)));
  const firstMarker = entries.findIndex(e => e.kind === 'turn');
  const sections: Section[] = [];
  const queued: Entry[] = [];
  let current: Turn | null = null;

  entries.forEach((entry, index) => {
    const legacy = firstMarker === -1 || index < firstMarker;
    if (entry.kind === 'turn') {
      const ref = markerPrompt(entry);
      current = { id: entry.id, prompt: ref ? byId.get(ref) : undefined, items: [], startedAt: entry.ts };
      sections.push({ type: 'turn', turn: current });
      return;
    }
    if (referenced.has(entry.id)) return;
    if (entry.sessionStart) {
      current = null;
      sections.push({ type: 'note', entry });
      return;
    }
    if (legacy && entry.kind === 'user') {
      current = { id: entry.id, prompt: entry, items: [], startedAt: entry.ts };
      sections.push({ type: 'turn', turn: current });
      return;
    }
    if (!legacy && entry.kind === 'user') {
      queued.push(entry);
      return;
    }
    if (entry.kind === 'peer' && entry.peer?.toAgentId === selfId && entry.peer.status === 'queued') {
      queued.push(entry);
      return;
    }
    if (current) (current as Turn).items.push(entry);
    else sections.push({ type: 'note', entry });
  });
  return { sections, queued };
}

/**
 * What the transcript shows unless all is asked for: from the latest session start, and at most the
 * last `cap` sections. An engine switch (ACH-154) starts a session too, but the conversation goes on
 * across it (ACH-D172), so it does not hide what came before.
 */
export function visibleSections(sections: Section[], showAll: boolean, cap = 80): { visible: Section[]; hidden: number } {
  if (showAll) return { visible: sections, hidden: 0 };
  let start = 0;
  for (let i = sections.length - 1; i > 0; i--) {
    const section = sections[i];
    if (section.type === 'note' && section.entry.sessionStart && !section.entry.engineSwitch) { start = i; break; }
  }
  const capped = Math.max(start, sections.length - cap);
  return { visible: sections.slice(capped), hidden: capped };
}

/**
 * Per-transcript structural sharing. Grouping still runs in full (markers and late peer
 * updates can move old prompts); only turns whose ordered entry references stayed the
 * same are reused. Store entries are immutable, so a correction invalidates its turn.
 */
export function createTurnGrouper(): (entries: Entry[], selfId: string) => Grouped {
  let previous: Grouped | undefined;
  let owner: string | undefined;
  return (entries, selfId) => {
    const next = groupTurns(entries, selfId);
    const old = owner === selfId ? previous : undefined;
    const turns = new Map(old?.sections.flatMap(section => section.type === 'turn' ? [[section.turn.id, section.turn] as const] : []) ?? []);
    next.sections = next.sections.map(section => {
      if (section.type !== 'turn') return section;
      const before = turns.get(section.turn.id), turn = section.turn;
      if (!before || before.startedAt !== turn.startedAt || before.prompt !== turn.prompt || before.items.length !== turn.items.length || !before.items.every((entry, i) => entry === turn.items[i])) return section;
      return { type: 'turn', turn: before };
    });
    previous = next;
    owner = selfId;
    return next;
  };
}

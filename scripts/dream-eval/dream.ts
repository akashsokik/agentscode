// Neutral readers for archived dream evidence (ACH-518).
import fs from 'node:fs';
import path from 'node:path';
import type { DreamRecord, MemoryEntry } from '../../shared/types.ts';

export type { DreamRecord };

/** Who wrote a memory entry: the agent's own remember tool, or a dream. */
export type Writer = 'agent' | 'dream';

export interface Attributed {
  entry: MemoryEntry;
  by: Writer;
  /** The agent wrote it and the dream then updated or merged into it (it now carries the dream's id). */
  rewritten: boolean;
}

/**
 * Who wrote each entry. dreamId names the last writer, not the first: a dream that updates the agent's
 * entry keeps its id and stamps its own dreamId on it. So entries that already existed before the dream
 * (ids in beforeDream) stay the agent's, marked rewritten if a dream touched them; only entries that are
 * new since then and carry a dreamId are the dream's. Each eval agent dreams once, so this is exact.
 */
export function attribute(memory: MemoryEntry[], beforeDream: Set<string>): Attributed[] {
  return memory.map(entry => beforeDream.has(entry.id)
    ? { entry, by: 'agent' as const, rewritten: Boolean(entry.dreamId) }
    : { entry, by: entry.dreamId ? 'dream' as const : 'agent' as const, rewritten: false });
}

/** Every dream an agent had, oldest first, from home/dreams.jsonl (a later line with the same id wins). */
export function readDreams(home: string): DreamRecord[] {
  const file = path.join(home, 'dreams.jsonl');
  if (!fs.existsSync(file)) return [];
  const byId = new Map<string, DreamRecord>();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      const record = JSON.parse(line) as DreamRecord;
      byId.set(record.id, record);
    } catch {
      // a torn line; skip it
    }
  }
  return [...byId.values()];
}

/** Wait for a dream a session end started to finish (home/.dream.lock is gone). */
export async function settleDreams(home: string, timeoutMs: number): Promise<void> {
  const lock = path.join(home, '.dream.lock');
  const until = Date.now() + timeoutMs;
  while (fs.existsSync(lock)) {
    if (Date.now() > until) throw new Error(`A dream was still running after ${Math.round(timeoutMs / 1000)}s.`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

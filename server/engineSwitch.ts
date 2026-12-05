// Switching an existing agent's engine (ACH-154): the agent keeps who it is (id, name, avatar, role,
// memory, standing instructions, permissions, issues and claims, channels and mailbox, projects and
// worktree) and starts a fresh session on the new engine at its next turn. Sessions do not move between
// engines, so the new one opens with a short handoff: a summary of the old session, built here from
// PodCode's own transcript (no model call), bounded in size. Pure; AgentManager.update drives it.
import { ENGINE_LABELS, type EngineKind, type Entry } from '../shared/types.ts';
import { clip as clipText } from '../shared/clip.ts';

/** The handoff's whole size, in characters: about a page. */
export const HANDOFF_MAX = 3000;
/** Each message in it, clipped to this. */
const ASKED_MAX = 300;
const REPLIED_MAX = 400;
const PEER_MAX = 240;
/** At most this many issues it holds are named. */
const HELD_MAX = 5;

/** A handoff waiting for the new session's first prompt: which session it summarises, and where to. */
export interface PendingHandoff {
  /** The engine the summarised session ran on. */
  from: EngineKind;
  /** The engine the next session runs on. */
  to: EngineKind;
  /** The summary itself (handoffBody). */
  body: string;
}

/** One line, at most `max` units, '…' when cut; never half an emoji (shared/clip.ts, ACH-332). */
const clip = (text: string, max: number) => clipText(String(text ?? ''), max, '…');

/** The entries of the session that just ended: everything since its last fresh start, oldest first. */
export function lastSession(entries: readonly Entry[]): Entry[] {
  let start = 0;
  entries.forEach((e, i) => { if (e.sessionStart) start = i; });
  return entries.slice(start);
}

/**
 * The summary of the old session: where it had got to, the issues it holds, its branch, and its last
 * messages (asked, replied, teammates' messages), newest kept first within HANDOFF_MAX, shown oldest first.
 */
export function handoffBody(input: {
  entries: readonly Entry[];
  lastSummary?: string;
  held?: readonly { key: string; title: string; status: string }[];
  branch?: string | null;
}): string {
  const head: string[] = [];
  if (input.lastSummary?.trim()) head.push(`Where it had got to: ${clip(input.lastSummary, 300)}`);
  const held = (input.held ?? []).slice(0, HELD_MAX);
  if (held.length) head.push(`Issues you hold: ${held.map(g => `${g.key} (${g.status.replace('_', ' ')}) ${clip(g.title, 80)}`).join('; ')}${(input.held?.length ?? 0) > HELD_MAX ? `; and ${(input.held?.length ?? 0) - HELD_MAX} more` : ''}.`);
  if (input.branch) head.push(`Your branch: ${input.branch}.`);
  const lines: string[] = [];
  for (const e of lastSession(input.entries)) {
    if (e.kind === 'user' && e.text.trim()) lines.push(`- You were asked: ${clip(e.text, ASKED_MAX)}`);
    else if (e.kind === 'agent' && e.text.trim()) lines.push(`- You replied: ${clip(e.text, REPLIED_MAX)}`);
    else if (e.kind === 'peer' && e.peer) lines.push(`- ${e.peer.fromName} wrote: ${clip(e.peer.text, PEER_MAX)}`);
  }
  const intro = lines.length ? 'Its last messages, oldest first:' : 'It had no messages.';
  const fixed = [...head, intro].join('\n');
  // The newest messages matter most: keep them from the end back until the budget is spent.
  const kept: string[] = [];
  let used = fixed.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (used + lines[i].length + 1 > HANDOFF_MAX - 200) break;
    kept.unshift(lines[i]);
    used += lines[i].length + 1;
  }
  const dropped = lines.length - kept.length;
  return [fixed, ...(dropped ? [`- (${dropped} earlier ${dropped === 1 ? 'message' : 'messages'} left out)`] : []), ...kept].join('\n');
}

/** The note the new session's first prompt opens with: a PodCode note, never an instruction. */
export function handoffNote(handoff: PendingHandoff): string {
  const from = ENGINE_LABELS[handoff.from];
  const to = ENGINE_LABELS[handoff.to];
  return clip(`PodCode note, not a new instruction from the user: your engine was switched, so this is a fresh session on ${to}. Your last session ran on ${from}, and its history is not available here; you are the same agent, with the same memory, standing instructions, projects, worktree, issues and channels. A summary of that session, from PodCode's transcript:`, 600)
    + `\n${handoff.body}\nread_transcript with your own id shows more of it if you need it.\n\n---\n`;
}

/** The transcript's one line for a switch: the web shows it as a quiet inline row. */
export function switchedText(to: EngineKind): string {
  return `Switched to ${ENGINE_LABELS[to]}, new session.`;
}

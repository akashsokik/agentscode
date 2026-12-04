import type { Agent, Approval, Entry, PeerMessage } from '../shared/types.ts';
import { agentLook } from '../shared/avatar.ts';
import { commsIndex, type CommsIndex } from './peerText.ts';
import type { Turn } from './turns.ts';

/**
 * Where an agent's transcript stood when its tab went to the back. MonoCode keeps a tab's
 * transcript mounted while another tab is in front; here a tab switch remounts it, so this carries
 * the same state across: the latest turn keeps filling the view, the scroll position comes back,
 * and folds stay as you left them. A page reload starts fresh, as a cold mount does in MonoCode.
 */
export interface TranscriptView {
  /** The latest prompt you had sent here when the transcript was last on screen. */
  promptId?: string;
  /** The latest turn fills the view, its prompt at the top. Once on, it stays on. */
  anchored: boolean;
  /** Following the end. */
  pinned: boolean;
  /** How far above the end you were, in px. Only read when not pinned. */
  fromBottom: number;
  showAll: boolean;
  /** Folds you opened or closed, by turn id. */
  toggled: Map<string, boolean>;
}

const views = new Map<string, TranscriptView>();

export function rememberedView(agentId: string): TranscriptView | undefined {
  return views.get(agentId);
}

export function rememberView(agentId: string, patch: Partial<TranscriptView>): void {
  const previous = views.get(agentId) ?? { anchored: false, pinned: true, fromBottom: 0, showAll: false, toggled: new Map() };
  views.set(agentId, { ...previous, ...patch });
}

export function forgetViews(): void {
  views.clear();
}

/** What the transcript measures your latest prompt against, from when it first had entries. */
export interface Opening {
  id?: string;
  anchored: boolean;
}

/**
 * A transcript opened mid-turn anchors that turn. One you come back to keeps the anchoring it had,
 * and anchors if you sent a prompt while it was away; a first open of a settled one does not.
 */
export function openingAnchor(remembered: Pick<TranscriptView, 'promptId' | 'anchored'> | undefined, ownLatest: string | undefined, busy: boolean): Opening {
  if (!remembered) return { id: ownLatest, anchored: busy };
  return { id: remembered.promptId, anchored: busy || remembered.anchored };
}

/** Whether the latest turn fills the view: once a prompt is sent after opening, it does from then on. */
export function isAnchoring(opening: Opening, ownLatest: string | undefined): boolean {
  return opening.anchored || ownLatest !== opening.id;
}

const transcriptClock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

/** Reuse locale-aware formatting instead of constructing a formatter for every historic row. */
export function formatTranscriptClock(epochMs: number): string {
  return transcriptClock.format(epochMs);
}

/** Props whose equality lets an unchanged, non-live turn skip parent stream renders. */
export interface TurnRenderProps {
  turn: Turn;
  agent: Agent;
  live: boolean;
  waiting: boolean;
  approvals: Approval[];
  workOpen: boolean;
  onToggleWork: (id: string) => void;
  caption?: unknown;
  repeatOf?: number;
  enter: boolean;
}

/** Never suppress live changes, late entry corrections, approvals or fold interactions. */
export function sameInactiveTurn(a: Readonly<TurnRenderProps>, b: Readonly<TurnRenderProps>): boolean {
  if (a.live || b.live || a.turn !== b.turn || a.waiting !== b.waiting || a.approvals !== b.approvals || a.workOpen !== b.workOpen || a.onToggleWork !== b.onToggleWork || a.caption !== b.caption || a.repeatOf !== b.repeatOf || a.enter !== b.enter) return false;
  const x = a.agent, y = b.agent;
  // Completed rows use identity, qualified names, avatars and footer moods, not live
  // activity, tokens, cost or turnStartedAt. Name/theme/store context updates still flow.
  if (x.id !== y.id || x.name !== y.name || x.role !== y.role || x.status !== y.status || x.machine?.id !== y.machine?.id || x.machine?.name !== y.machine?.name) return false;
  const lookX = agentLook(x), lookY = agentLook(y);
  return lookX.shape === lookY.shape && lookX.color === lookY.color && lookX.eyes === lookY.eyes;
}

/** A prose chunk must not replace Comms context and wake every historic peer row. */
export function createCommsSelector(): (entries: readonly Entry[]) => CommsIndex {
  let previous: PeerMessage[] | undefined;
  let index: CommsIndex;
  return entries => {
    const messages = entries.flatMap(entry => entry.kind === 'peer' && entry.peer ? [entry.peer] : []);
    if (!previous || previous.length !== messages.length || messages.some((message, i) => previous![i] !== message)) {
      previous = messages;
      index = commsIndex(entries);
    }
    return index;
  };
}

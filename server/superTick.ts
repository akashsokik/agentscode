import { STUCK_WORKING_MS } from '../shared/superAgent.ts';
import { STUCK_WAITING_MS, type SuperEvent } from './superAgent.ts';

// The minute tick (ACH-273, R11d): what the manager does every 60 s, in its order, over a host that
// does each step. Pure orchestration, so the Rust core's tick can be held to the same order and notes.

/** New PodCode turns per tick: wake-ups first, then a claim prompt (the burst cap, ACH-131). */
export const CLAIM_PROMPTS_PER_TICK = 1;

export interface TickAgent { id: string; name: string; role: string; status: string; turnStartedAt: number | null; activity: string }
export interface TickApproval { id: string; agentId: string; createdAt: number; title: string }

export interface TickHost {
  /** Work's PR links refreshed from its cache, in the background (no GitHub polling). */
  refreshIssueLinks(): void;
  /** Claims past their lease go back to the queue. */
  expireClaims(): void;
  /** Holders whose lease is about to lapse are warned. */
  warnLapsing(): void;
  /** Due wake-ups go out; how many turns they started (at most `max`). */
  deliverWakes(max: number): number;
  /** Idle agents hear of ready issues: at most `max` claim prompts. */
  promptIdleToClaim(max: number): void;
  superId(): string | null;
  /** The once-a-day brief, when wake-ups may go. */
  morning(): void;
  /** Routines due now, with the project's name when they have one. */
  dueRoutines(): { id: string; name: string; instruction: string; project?: string; dueAt: number }[];
  agents(): TickAgent[];
  approvals(): TickApproval[];
  /** An update for the SuperAgent (the watcher's note). */
  note(event: Omit<SuperEvent, 'at'>): void;
  /** Send the waiting updates if they may go now; true when they went. */
  flush(): boolean;
  /** Held mail to the SuperAgent, when no update took the slot. */
  drainMail(superId: string): void;
  publishSuper(): void;
  /** Real time (Date.now): stuck turns and waits are measured on it, not the contract clock. */
  now(): number;
}

/**
 * The tick's own work, with or without a SuperAgent: claims past their lease freed, then at most
 * CLAIM_PROMPTS_PER_TICK new PodCode turns (the burst cap), wake-ups first, then a claim prompt.
 */
export function runIdleTick(host: Pick<TickHost, 'expireClaims' | 'warnLapsing' | 'deliverWakes' | 'promptIdleToClaim'>): void {
  host.expireClaims();
  host.warnLapsing();
  const woke = host.deliverWakes(CLAIM_PROMPTS_PER_TICK);
  host.promptIdleToClaim(CLAIM_PROMPTS_PER_TICK - woke);
}

/** One minute's tick. `stuckNoted` keeps the stuck notes already sent, across ticks. */
export function runTick(host: TickHost, stuckNoted: Set<string>): void {
  host.refreshIssueLinks();
  // Claims whose lease ran out go back to the queue, with or without a SuperAgent; wake-ups that are
  // due go out, and idle agents hear of issues that became ready for them (ACH-131, ACH-136).
  runIdleTick(host);
  const superId = host.superId();
  if (!superId) return;
  host.morning();
  // Routines that are due become updates, so every wake limit and the daily budget apply.
  for (const routine of host.dueRoutines()) {
    host.note({ agentId: 'routine', key: `routine:${routine.id}:${routine.dueAt}`, text: `Routine "${routine.name}"${routine.project ? ` for ${routine.project}` : ''}, as the user set it up: ${routine.instruction}` });
  }
  const now = host.now();
  const agents = host.agents();
  for (const agent of agents) {
    if (agent.role === 'super') continue;
    if (agent.status === 'working' && agent.turnStartedAt && now - agent.turnStartedAt > STUCK_WORKING_MS) {
      const key = `stuck:${agent.id}:${agent.turnStartedAt}`;
      if (!stuckNoted.has(key)) {
        stuckNoted.add(key);
        host.note({ agentId: agent.id, key, text: `${agent.name} has been working on one turn for ${Math.round((now - agent.turnStartedAt) / 60_000)} minutes (${agent.activity || 'no activity'})` });
      }
    }
  }
  for (const approval of host.approvals()) {
    const key = `waiting:${approval.id}`;
    if (now - approval.createdAt > STUCK_WAITING_MS && !stuckNoted.has(key)) {
      stuckNoted.add(key);
      const agent = agents.find(a => a.id === approval.agentId);
      if (agent) host.note({ agentId: agent.id, key, text: `${agent.name} has waited ${Math.round((now - approval.createdAt) / 60_000)} minutes for the user to answer`, untrusted: approval.title });
    }
  }
  // An update takes the wake slot first; held mail follows once that turn ends (its ready()
  // drain), or here on a later minute, so a mail backlog never crowds out the update about it.
  if (!host.flush()) host.drainMail(superId);
  host.publishSuper();
}

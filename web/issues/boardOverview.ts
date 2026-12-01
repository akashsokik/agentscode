// The board overview (ACH-134, ACH-D168): one quiet line at the top of the Issues page and the right
// panel's Issues tab, the SuperAgent's and your glance view (ALL-D17). Its rules, as words and pure
// functions; web/issues/BoardOverview.tsx draws them. Five counts, each a filter: done (today), running,
// stalled, failed, blocked. "Running" and "stalled" do not overlap, so the counts add up; "done" includes
// the last hour, a filter in its hover card, which the keyboard enters from "done" (six counts do not fit
// one line in the narrowest column).
import { isOpenIssue, openBlockers } from '../../shared/issues.ts';
import { STUCK_WORKING_MS } from '../../shared/superAgent.ts';
import type { Agent, IssueEvent, SuperIssue, SuperState } from '../../shared/types.ts';

/**
 * What ACH-133 (Lux; feat/ACH-133-claim-hardening) adds to the data, read where it is there and only
 * then: a feature check on the data, not a flag.
 * - `issue.failed: { at: number; agentId: string; reason: string }`: its claimant failed it. Not a
 *   status: the issue is needs_you while it is set. A retry clears it. Without it, "failed" counts
 *   zero (hidden) and no row offers Retry.
 * - Progress posts (post_progress): comments in the issue's activity with a `ref` of "progress:…"
 *   (isProgressPost). The latest one is the issue's last progress (lastProgress).
 * - `issue.batch: { id: string; leadId: string }`: a lead's batch; the line does not use it.
 */
export interface Ach133Issue { failed?: { at: number; agentId: string; reason: string } }

/**
 * The row actions (ACH-134), for the user in the app, never agents. Each is a route of its own, a thin
 * one over the same store operation as ACH-133's tools, never a raw status change (the SuperAgent's
 * decision): `POST /api/super/issues/:id/retry`, `…/release` and `…/cancel` (web/api.ts issueAction;
 * ACH-133's routes). The snapshot lists the ones the server serves in
 * `superState.issueActions: ('retry' | 'release' | 'cancel')[]`; a server without it offers none.
 * What each row offers (rowOffers):
 * - Retry, on a failed issue: back to todo, `failed` cleared.
 * - Release, on a stalled claim: the claim let go, back to todo with nobody on it, ready for any agent.
 * - Cancel, on a running issue: canceled, its claim ended.
 */
export type IssueAction = 'retry' | 'release' | 'cancel';
export const ISSUE_ACTIONS: readonly IssueAction[] = ['retry', 'release', 'cancel'];

export type OverviewKind = 'doneToday' | 'lastHour' | 'running' | 'stalled' | 'failed' | 'blocked';
/** The line's counts, in order, with the heading the list takes when one is picked. */
export const OVERVIEW: { kind: OverviewKind; label: string; heading: string }[] = [
  { kind: 'doneToday', label: 'done', heading: 'Done today' },
  { kind: 'running', label: 'running', heading: 'Running' },
  { kind: 'stalled', label: 'stalled', heading: 'Stalled' },
  { kind: 'failed', label: 'failed', heading: 'Failed' },
  { kind: 'blocked', label: 'blocked', heading: 'Blocked' },
];
/** Not a count on the line: a filter in the done count's card (hovered, or entered from "done" by keyboard). */
export const LAST_HOUR = { kind: 'lastHour' as const, label: 'in the last hour', heading: 'Done in the last hour' };

/**
 * Stalled: a claim whose owner is not at work, and whose lease ends within 5 minutes or that has made
 * no progress for 20 (both edges included). An owner at work is never stalled; one stuck in a turn is.
 */
export const STALL_LEASE_MS = 5 * 60_000;
export const STALL_IDLE_MS = 20 * 60_000;
const HOUR_MS = 60 * 60_000;
const NONE: ReadonlySet<string> = new Set();

/**
 * At work, for a claim's sake, as the server's claimWorking: mid-turn (working, or waiting on the
 * user), in a turn not yet stuck (STUCK_WORKING_MS, shared with the server in shared/superAgent.ts;
 * edge included; no start time counts as fresh).
 */
export function ownerAtWork(agent: Pick<Agent, 'status' | 'turnStartedAt'> | undefined, now: number): boolean {
  if (!agent || !(agent.status === 'working' || agent.status === 'waiting')) return false;
  return !agent.turnStartedAt || now - agent.turnStartedAt <= STUCK_WORKING_MS;
}

/** The agents at work (ownerAtWork), from the snapshot. */
export function workingAgents(agents: readonly (Pick<Agent, 'id' | 'status'> & Partial<Pick<Agent, 'turnStartedAt'>>)[] | undefined, now: number): ReadonlySet<string> {
  return new Set((agents ?? []).filter(a => ownerAtWork({ status: a.status, turnStartedAt: a.turnStartedAt ?? null }, now)).map(a => a.id));
}

/** Failed, with who and why (ACH-133's `failed`); undefined before ACH-133. */
export function failedOf(g: SuperIssue): { at: number; agentId: string; reason: string } | undefined {
  const failed = (g as SuperIssue & Ach133Issue).failed;
  return failed && typeof failed.at === 'number' ? failed : undefined;
}

/** An ACH-133 progress post: a comment in the activity whose ref is "progress:…". */
export const isProgressPost = (e: IssueEvent): boolean => e.kind === 'comment' && Boolean(e.ref?.startsWith('progress:'));

/**
 * When the issue last moved. With ACH-133's progress posts, the latest one, though never before the
 * claim: a new claim starts the clock afresh. With none (before ACH-133, or before the first post), the
 * issue's last activity (a comment, a status change, the claim itself), else its last update. A lease
 * renewal is not activity and does not count.
 */
export function lastProgress(g: SuperIssue): number {
  const posts = (g.activity ?? []).filter(isProgressPost);
  if (posts.length) return Math.max(...posts.map(e => e.at), g.claim?.claimedAt ?? 0);
  return g.activity?.at(-1)?.at ?? g.updatedAt;
}

/** A claim in progress that needs a look: its owner not at work, and its lease ending within 5 minutes or no progress for 20. */
export function isStalled(g: SuperIssue, now: number, working: ReadonlySet<string> = NONE): boolean {
  if (g.status !== 'in_progress' || !g.claim || working.has(g.claim.agentId)) return false;
  return g.claim.leaseUntil - now <= STALL_LEASE_MS || now - lastProgress(g) >= STALL_IDLE_MS;
}

export function overviewMatch(kind: OverviewKind, g: SuperIssue, issues: readonly SuperIssue[], now: number, working: ReadonlySet<string> = NONE): boolean {
  switch (kind) {
    case 'doneToday': return g.status === 'done' && typeof g.doneAt === 'number' && new Date(g.doneAt).toDateString() === new Date(now).toDateString();
    case 'lastHour': return g.status === 'done' && typeof g.doneAt === 'number' && now - g.doneAt <= HOUR_MS;
    case 'running': return g.status === 'in_progress' && !isStalled(g, now, working) && !failedOf(g);
    case 'stalled': return isStalled(g, now, working) && !failedOf(g);
    case 'failed': return Boolean(failedOf(g)) && isOpenIssue(g);
    case 'blocked': return isOpenIssue(g) && !failedOf(g) && openBlockers(issues, g).length > 0;
  }
}

/** Each count with its issues. Zero counts are left out, so the line holds only what is there. */
export function overviewCounts(issues: readonly SuperIssue[], now: number, working: ReadonlySet<string> = NONE): { kind: OverviewKind; label: string; heading: string; items: SuperIssue[] }[] {
  return OVERVIEW.map(o => ({ ...o, items: issues.filter(g => overviewMatch(o.kind, g, issues, now, working)) })).filter(o => o.items.length);
}

/** The picked count's heading and issues, the last hour included; undefined when it has none now. */
export function overviewPicked(kind: OverviewKind | null, issues: readonly SuperIssue[], now: number, working: ReadonlySet<string> = NONE): { kind: OverviewKind; heading: string; items: SuperIssue[] } | undefined {
  const entry = kind === LAST_HOUR.kind ? LAST_HOUR : OVERVIEW.find(o => o.kind === kind);
  if (!entry) return undefined;
  const items = issues.filter(g => overviewMatch(entry.kind, g, issues, now, working));
  return items.length ? { kind: entry.kind, heading: entry.heading, items } : undefined;
}

/** Who holds each running issue, for the running count's hover: its claimer, else its assignee, and since when. */
export function runningHolders(items: readonly SuperIssue[], agents: readonly Pick<Agent, 'id' | 'name'>[]): { issue: SuperIssue; agentId?: string; name: string; claimedAt?: number }[] {
  return items.map(issue => {
    const agentId = issue.claim?.agentId ?? issue.agentId;
    const agent = agentId ? agents.find(a => a.id === agentId) : undefined;
    return { issue, agentId: agent?.id, name: agent?.name ?? (issue.forUser ? 'You' : 'Nobody'), claimedAt: issue.claim?.claimedAt };
  });
}

/** The row actions the server serves (the snapshot's `issueActions`); none until it lists them. */
export function servedActions(served: unknown): IssueAction[] {
  return Array.isArray(served) ? ISSUE_ACTIONS.filter(a => served.includes(a)) : [];
}
/** The snapshot's field, read as is, so a selector keeps a stable reference. */
export const issueActionsOf = (state: SuperState | undefined): unknown => (state as (SuperState & { issueActions?: unknown }) | undefined)?.issueActions;

/**
 * What a row offers, of what the server serves: Retry on a failed issue, Release on a stalled claim,
 * Cancel on a running issue. One way back each: a failed issue holds no claim to release (failing frees
 * it), and on a stalled claim a retry would be the same move as a release.
 */
export function rowOffers(g: SuperIssue, now: number, served: unknown, working: ReadonlySet<string> = NONE): IssueAction[] {
  const wanted: IssueAction = failedOf(g) ? 'retry' : isStalled(g, now, working) ? 'release' : 'cancel';
  const fits = failedOf(g) ? isOpenIssue(g) : g.status === 'in_progress';
  return fits && servedActions(served).includes(wanted) ? [wanted] : [];
}

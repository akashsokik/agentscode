// The board overview (ACH-134, ACH-D168): one quiet line at the top of the Issues page and the right
// panel's Issues tab, the SuperAgent's and your glance view (ALL-D17). Its rules, as words and pure
// functions; web/issues/BoardOverview.tsx draws them. Five counts, each a filter: done (today), running,
// stalled, failed, blocked. "Running" and "stalled" do not overlap, so the counts add up; "done" includes
// the last hour, which is a filter in its hover (six counts do not fit one line in the narrowest column).
import { isOpenIssue, openBlockers } from '../../shared/issues.ts';
import type { Agent, SuperIssue, SuperState } from '../../shared/types.ts';

/**
 * What ACH-133 (fail, retry, cancel and progress posts; Lux) adds to the data. The line and the rows
 * read each field when it is there, and only then: a feature check on the data, not a flag.
 * - `issue.failure: { reason: string; at: number }`: the owner failed the issue, and why. It is set
 *   while the issue counts as failed, and cleared by a retry.
 * - `issue.lastProgressAt: number`: the time of its last progress post.
 * - `superState.issueActions: ('retry' | 'release' | 'cancel')[]`: the row actions the server serves, at
 *   `POST /api/super/issues/:id/retry`, `…/release` and `…/cancel` (web/api.ts issueAction).
 * Before ACH-133 none is there: "failed" counts zero, so it is hidden, and rows offer no action.
 */
export interface Ach133Issue { failure?: { reason: string; at: number }; lastProgressAt?: number }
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
/** Not on the line: a filter in the done count's hover. */
export const LAST_HOUR = { kind: 'lastHour' as const, label: 'in the last hour', heading: 'Done in the last hour' };

/** Stalled: a claim whose lease ends within 5 minutes, or with no progress for 20 (both edges included). */
export const STALL_LEASE_MS = 5 * 60_000;
export const STALL_IDLE_MS = 20 * 60_000;
const HOUR_MS = 60 * 60_000;

/** Failed, with why (ACH-133's `failure`); undefined before ACH-133. */
export function failureOf(g: SuperIssue): { reason: string; at: number } | undefined {
  const failure = (g as SuperIssue & Ach133Issue).failure;
  return failure && typeof failure.at === 'number' ? failure : undefined;
}

/**
 * When the issue last moved. From ACH-133 that is its last progress post (`lastProgressAt`). Until
 * then it is the issue's last activity (its newest activity event: a comment, a status change, the
 * claim itself), else its last update. A lease renewal is not activity and does not count.
 */
export function lastProgress(g: SuperIssue): number {
  const posted = (g as SuperIssue & Ach133Issue).lastProgressAt;
  if (typeof posted === 'number') return posted;
  return g.activity?.at(-1)?.at ?? g.updatedAt;
}

/** A claim in progress that needs a look: its lease ends within 5 minutes, or it has made no progress for 20. */
export function isStalled(g: SuperIssue, now: number): boolean {
  if (g.status !== 'in_progress' || !g.claim) return false;
  return g.claim.leaseUntil - now <= STALL_LEASE_MS || now - lastProgress(g) >= STALL_IDLE_MS;
}

export function overviewMatch(kind: OverviewKind, g: SuperIssue, issues: readonly SuperIssue[], now: number): boolean {
  switch (kind) {
    case 'doneToday': return g.status === 'done' && typeof g.doneAt === 'number' && new Date(g.doneAt).toDateString() === new Date(now).toDateString();
    case 'lastHour': return g.status === 'done' && typeof g.doneAt === 'number' && now - g.doneAt <= HOUR_MS;
    case 'running': return g.status === 'in_progress' && !isStalled(g, now) && !failureOf(g);
    case 'stalled': return isStalled(g, now) && !failureOf(g);
    case 'failed': return Boolean(failureOf(g)) && isOpenIssue(g);
    case 'blocked': return isOpenIssue(g) && !failureOf(g) && openBlockers(issues, g).length > 0;
  }
}

/** Each count with its issues. Zero counts are left out, so the line holds only what is there. */
export function overviewCounts(issues: readonly SuperIssue[], now: number): { kind: OverviewKind; label: string; heading: string; items: SuperIssue[] }[] {
  return OVERVIEW.map(o => ({ ...o, items: issues.filter(g => overviewMatch(o.kind, g, issues, now)) })).filter(o => o.items.length);
}

/** The picked count's heading and issues, the last hour included; undefined when it has none now. */
export function overviewPicked(kind: OverviewKind | null, issues: readonly SuperIssue[], now: number): { kind: OverviewKind; heading: string; items: SuperIssue[] } | undefined {
  const entry = kind === LAST_HOUR.kind ? LAST_HOUR : OVERVIEW.find(o => o.kind === kind);
  if (!entry) return undefined;
  const items = issues.filter(g => overviewMatch(entry.kind, g, issues, now));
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

/** The row actions the server serves (ACH-133's `issueActions`); none before it. */
export function servedActions(served: unknown): IssueAction[] {
  return Array.isArray(served) ? ISSUE_ACTIONS.filter(a => served.includes(a)) : [];
}
/** The snapshot's field, read as is, so a selector keeps a stable reference. */
export const issueActionsOf = (state: SuperState | undefined): unknown => (state as (SuperState & { issueActions?: unknown }) | undefined)?.issueActions;

/** What a row offers: Retry and Release when stalled or failed, Cancel while it runs; only actions the server serves. */
export function rowOffers(g: SuperIssue, now: number, served: unknown): IssueAction[] {
  const wanted: IssueAction[] = failureOf(g) || isStalled(g, now) ? ['retry', 'release'] : g.status === 'in_progress' ? ['cancel'] : [];
  const supported = servedActions(served);
  return wanted.filter(a => supported.includes(a));
}

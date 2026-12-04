// The claim and Blocked marks on the issue rows (ACH-131, ACH-D167), as words: who holds the issue and
// since when, what its hover says, and which open issues block it. IssueCard (IssueInbox.tsx) and the
// right panel's IssueItem (SuperPanel.tsx) draw them from these, so both say the same. Pure, tested.
import { openBlockers } from '../../shared/issues.ts';
import type { SuperIssue } from '../../shared/types.ts';
import { relativeTime } from '../format.ts';
import { compactAgo } from '../panelList.ts';

export { openBlockers };

/**
 * The claim mark's time: how long ago the agent claimed it, in one unit ("12m", "2h") for the row's
 * fixed time slot (ACH-D193), or null without a claim. A direct assignment has none.
 */
export function claimSince(issue: Pick<SuperIssue, 'claim'>, now: number): string | null {
  return issue.claim ? compactAgo(issue.claim.claimedAt, now) : null;
}

/** The claim hover's two lines: who claimed it and when; then the lease, or that it holds through review. */
export function claimHover(issue: Pick<SuperIssue, 'claim' | 'status' | 'review' | 'activity'>, name: string, now: number, reviewerName?: string): { who: string; note: string } | null {
  if (!issue.claim) return null;
  const until = new Date(issue.claim.leaseUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  let note: string;
  if (issue.status === 'in_review') {
    if (!issue.review) note = 'Waiting for a reviewer.';
    else if (!issue.review.verdict) note = `${reviewerName ?? 'A reviewer'} is reviewing, since ${relativeTime(issue.review.claimedAt, now)} ago.`;
    else {
      const passedAt = issue.activity?.findLast(e => e.by.kind === 'agent' && e.by.id === issue.review!.agentId && e.kind === 'comment' && e.text?.startsWith('Review passed'))?.at;
      const when = passedAt === undefined ? '' : ` at ${new Date(passedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      note = `Passed by ${reviewerName ?? 'the reviewer'}${when}; waiting to merge.`;
    }
  } else {
    // Past its lease the owner is mid-turn (PodCode frees a claim only between turns): no time gone by.
    note = issue.claim.leaseUntil > now ? `The claim lasts until ${until} and renews while ${name} works on it.` : `The claim renews while ${name} works on it.`;
  }
  return { who: `${name} claimed it ${relativeTime(issue.claim.claimedAt, now)} ago`, note };
}

/** A row label's words for the claim (its aria-label and tooltip): "claimed by Lux 12m ago", or null. */
export function claimWords(issue: Pick<SuperIssue, 'claim'>, name: string, now: number): string | null {
  return issue.claim ? `claimed by ${name} ${relativeTime(issue.claim.claimedAt, now)} ago` : null;
}

/** A row label's words for what blocks it: "blocked by ACH-140, ACH-141", or null. */
export function blockedWords(blockers: readonly Pick<SuperIssue, 'key'>[]): string | null {
  return blockers.length ? `blocked by ${blockers.map(b => b.key).join(', ')}` : null;
}

/** The Blocked hover's last line, after the open blockers. */
export const blockedNote = (count: number) => `Ready once ${count > 1 ? 'these are' : 'it is'} done or canceled.`;

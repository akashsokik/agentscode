import type { SuperIssue } from '../../shared/types.ts';
import { commitsIn, sameCommit } from './staleMail.ts';

// ACH-436: review verdicts that went stale before they took effect.
//
// A failed review sends the issue back to its developer with a prompt (manager.ts promptSentBack).
// When the developer is in a turn, that prompt waits behind it (ScopedRunner's queue). Meanwhile the
// developer hears of the fail mid-turn (heldNotes, ACH-149), fixes it, resubmits, and it passes and is
// merged, all in that same turn. When the turn ends, the waiting prompt ran and said "it is in progress
// with you again" about a done issue, and the developer went back to work on it. So a sent-back prompt
// is checked again when it is about to run (preparePrompt), against the issue as it is then.
//
// The same lag hits reviewers: a review handed out for one commit can run after the developer
// resubmitted a newer one. A fail that names only an earlier submission's commit is refused, so it
// never sends the newer one back.

const NOTICE = /^PodCode \(ACH-131\): .+? reviewed ([A-Z][A-Z0-9]{1,5}-\d{1,6}) ".*?" and it failed\. Their findings:\n([\s\S]*)\n\nIt is in progress with you again\./;

/** A sent-back prompt (manager.ts promptSentBack): its issue key and the findings it quoted; null for any other text. */
export function sentBackNotice(text: string): { key: string; findings: string } | null {
  const match = NOTICE.exec(text);
  return match ? { key: match[1], findings: match[2] } : null;
}

const words = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 200);

/** Every SHA the issue was submitted at, oldest first (submit_issue's record, ACH-213). */
export function submittedShas(issue: Pick<SuperIssue, 'activity'>): string[] {
  const shas: string[] = [];
  for (const e of issue.activity) {
    if (e.kind !== 'status' || e.to !== 'in_review' || e.by.kind !== 'agent') continue;
    const match = /Submitted \S+ at ([0-9a-f]{40})\./.exec(e.text ?? '');
    if (match) shas.push(match[1]);
  }
  return shas;
}

/**
 * Why a sent-back prompt for `agentId` is out of date, or null while it still holds: the issue is in
 * progress with that developer, its latest review is the failed one the prompt quotes, and it was not
 * submitted again since.
 */
export function sentBackStale(issue: Pick<SuperIssue, 'key' | 'status' | 'claim' | 'activity'>, agentId: string, findings: string): string | null {
  if (issue.status !== 'in_progress') return `${issue.key} is ${issue.status.replace('_', ' ')} now`;
  if (issue.claim?.agentId !== agentId) return `${issue.key} is not yours now`;
  let failedAt = -1;
  let submittedAt = -1;
  let verdict: string | null = null;
  issue.activity.forEach((e, n) => {
    if (e.kind === 'comment' && /^Review (passed|failed)\b/.test(e.text ?? '')) verdict = e.text ?? '';
    if (e.kind === 'status' && e.to === 'in_progress' && e.text === 'review failed') failedAt = n;
    if (e.kind === 'status' && e.to === 'in_review') submittedAt = n;
  });
  if (failedAt < 0 || submittedAt > failedAt) return `${issue.key} was submitted again since that review`;
  const latest = (verdict ?? '').replace(/^Review failed(: |\.)?/, '');
  if (!(verdict ?? '').startsWith('Review failed') || words(latest) !== words(findings)) return `a later review of ${issue.key} replaced it`;
  return null;
}

/**
 * Why a failed verdict is about an earlier submission than the issue's latest, or null: the findings
 * name an earlier submitted commit and not the latest one. Findings that name no submitted commit are
 * taken as they are.
 */
export function staleFail(issue: Pick<SuperIssue, 'key' | 'activity'>, findings: string): string | null {
  const shas = submittedShas(issue);
  const latest = shas.at(-1);
  if (!latest) return null;
  const named = commitsIn(findings);
  if (named.some(c => sameCommit(c, latest))) return null;
  const earlier = named.find(c => shas.slice(0, -1).some(s => sameCommit(c, s)));
  if (!earlier) return null;
  return `${issue.key} was resubmitted at ${latest} after the commit this review names (${earlier}). Review the new submission; this fail was not applied.`;
}

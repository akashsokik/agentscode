import type { PeerMessage, SuperIssue } from '../../shared/types.ts';
import { issueKeysIn } from '../../shared/issueKeys.ts';
import { DECISION_HINT_PREFIX } from '../projectRefs.ts';

// ACH-175: mail that repeats or went stale before delivery. Identical mail within REPEAT_WINDOW_MS goes
// once, a newer message about the same issues replaces one still queued, and mail about an issue that
// moved after it was written gets one line saying so (issueNewsLine).

/** Identical mail from one sender to one recipient within this window goes once. */
export const REPEAT_WINDOW_MS = 60_000;
/** How long a review the SuperAgent or a lead named a reviewer for is kept from other reviewers. */
export const REVIEW_RESERVE_MS = 15 * 60_000;

/** Plain mail: not a handoff, report, stop, side answer or channel mention, which each have their own flow. */
export function plainMail(m: Pick<PeerMessage, 'delegation' | 'report' | 'stop' | 'side' | 'channelId'>): boolean {
  return !m.delegation && !m.report && !m.stop && !m.side && !m.channelId;
}

/**
 * The message as its sender wrote it: without the decision hint PodCode adds at its end, whose
 * decision titles may name issues ("ACH-D173 ACH-157 look approved") the message is not about.
 */
export function withoutDecisionHint(text: string): string {
  const at = text.lastIndexOf(`\n\n${DECISION_HINT_PREFIX}`);
  return at < 0 ? text : text.slice(0, at);
}

/** The issues a message is about: keys its sender wrote with a known code, and its handoff's issue. */
export function mailIssueKeys(m: Pick<PeerMessage, 'text' | 'delegation'>, codes: Iterable<string>): string[] {
  const keys = issueKeysIn(withoutDecisionHint(m.text), codes);
  const handed = m.delegation?.issue?.key;
  return handed && !keys.includes(handed) ? [...keys, handed] : keys;
}

// A commit as agents write it: 7 to 40 hex characters with a digit and a letter, so neither a word
// like "defaced" nor a timestamp counts, and not part of a UUID (a message or thread id).
const COMMIT = /(?<![0-9a-z_-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![0-9a-z_-])/gi;

/** The commits a text names, lower case, in order. */
export function commitsIn(text: string | undefined): string[] {
  return [...String(text ?? '').matchAll(COMMIT)].map(m => m[0].toLowerCase());
}

/** The same commit, one of them maybe abbreviated. */
export function sameCommit(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

const isVerdict = (text: string | undefined) => /^Review (passed|failed)\b/.exec(text ?? '')?.[1] as 'passed' | 'failed' | undefined;

/**
 * What changed on the issue after `ts`, as a clause ("ACH-5 was passed at abc1234"), or null: its
 * last status change or review verdict. The commit is the one the event names, else its submission's.
 */
export function movedSince(issue: SuperIssue, ts: number): string | null {
  let clause: string | null = null;
  let submitted: string | undefined;
  for (const e of issue.activity) {
    if (e.kind === 'status' && e.to === 'in_review') submitted = commitsIn(e.text).at(-1) ?? submitted;
    if (e.at <= ts) continue;
    const verdict = e.kind === 'comment' ? isVerdict(e.text) : undefined;
    const sha = commitsIn(e.text).at(-1);
    if (verdict) {
      const at = sha ?? submitted;
      clause = verdict === 'passed' ? `${issue.key} was passed${at ? ` at ${at}` : ''}` : `${issue.key} failed review${at ? ` at ${at}` : ''}`;
    } else if (e.kind === 'status') {
      // A failed review's own status change: its verdict comment, at the same moment, says it.
      if (e.text === 'review failed') continue;
      if (e.to === 'in_review') clause = `${issue.key} was ${e.from === 'in_review' ? 'resubmitted' : 'submitted for review'}${sha ? ` at ${sha}` : ''}`;
      else if (e.from === e.to) continue;
      else if (e.to === 'done') { const merged = sha ?? commitsIn(e.ref).at(-1); clause = `${issue.key} is done${merged ? ` (${merged})` : ''}`; }
      else clause = `${issue.key} moved to ${String(e.to).replace('_', ' ')}`;
    }
  }
  return clause;
}

/** One line for mail about issues that moved after it was written, or null (ACH-175). */
export function issueNewsLine(keys: readonly string[], ts: number, issues: readonly SuperIssue[]): string | null {
  const clauses: string[] = [];
  for (const key of keys) {
    const issue = issues.find(i => i.key === key);
    const clause = issue ? movedSince(issue, ts) : null;
    if (clause) clauses.push(clause);
    if (clauses.length === 4) break;
  }
  if (!clauses.length) return null;
  return `PodCode: after this message was written, ${clauses.join('; ')}. Check the issue before acting on what the message says about it.`;
}

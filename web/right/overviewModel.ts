import type { Agent, AgentProduced, PeerMessage, Report, SuperIssue } from '../../shared/types.ts';

// The terse Overview's data (ACH-79, ACH-D110, ACH-D111): what was produced, counted by kind, with the
// latest few of each to unfold. Pure, so it is tested directly.

export type OverviewTarget = { kind: 'diff'; agentId: string } | { kind: 'commit'; projectId: string | undefined; hash: string } | { kind: 'walkthrough'; agentId: string; id: string; title: string } | { kind: 'report'; conversationId: string };
export type ProducedSnapshot = AgentProduced;
export type ProducedKind = 'report' | 'commit' | 'walkthrough' | 'diff';

/** One thing an agent produced: a line under its kind. */
export interface ProducedItem {
  id: string;
  kind: ProducedKind;
  /** Whose it is: the avatar on a team row. */
  agentId: string;
  agentName: string;
  at: number;
  /** A commit's subject, a walkthrough's title; empty for a report or uncommitted work, which are named by their state. */
  title: string;
  /** A commit: its short hash and whose branch it is on, in words. Uncommitted work: where. */
  detail: string;
  /** A report: how it ended, who it went to, the issue of the handoff it answers, and its text (shown only when opened). */
  outcome?: Report['outcome'];
  toName?: string;
  issueKey?: string;
  summary?: string;
  /** Uncommitted work: how many files, and the lines added and removed. */
  files?: number;
  added?: number;
  removed?: number;
  target: OverviewTarget;
}

/** One kind of output: how many, and the latest few to show when it unfolds. */
export interface ProducedGroup {
  kind: ProducedKind;
  count: number;
  items: ProducedItem[];
  /** Reports: how many ended each way. */
  outcomes?: Record<Report['outcome'], number>;
  /** Uncommitted work: the totals over every folder. */
  files?: number;
  added?: number;
  removed?: number;
}

/** How many of a kind unfold under its line; the rest are one click away in Work. */
export const PRODUCED_SHOWN = 5;
const ORDER: ProducedKind[] = ['report', 'commit', 'walkthrough', 'diff'];

/** Everything one agent produced, as items. */
export function producedItems(agent: Agent, source: ProducedSnapshot): ProducedItem[] {
  const projectId = agent.workingIn?.projectId || agent.projectIds?.[0];
  const who = { agentId: agent.id, agentName: agent.name };
  const items: ProducedItem[] = [];
  if (source.uncommitted?.files) items.push({
    ...who, id: `diff:${source.where?.folder || agent.id}`, kind: 'diff', at: source.at, title: '',
    // A shared checkout's changes are not attributed to anyone.
    detail: `on ${source.where?.branch || 'an unknown branch'}${source.where?.own === false ? ' · shared checkout' : ''}`,
    files: source.uncommitted.files, added: source.uncommitted.added, removed: source.uncommitted.removed, target: { kind: 'diff', agentId: agent.id },
  });
  for (const c of source.commits ?? []) items.push({ ...who, id: `commit:${source.where?.folder}:${c.hash}`, kind: 'commit', at: c.at, title: c.subject, detail: `Commit ${c.hash.slice(0, 7)}`, target: { kind: 'commit', projectId, hash: c.hash } });
  for (const w of source.walkthroughs ?? []) items.push({ ...who, id: `walkthrough:${agent.id}:${w.id}`, kind: 'walkthrough', at: w.createdAt, title: w.title, detail: '', target: { kind: 'walkthrough', agentId: agent.id, id: w.id, title: w.title } });
  for (const r of source.reports ?? []) items.push({
    ...who, id: `report:${r.messageId}`, kind: 'report', at: r.at, title: '', detail: '', outcome: r.outcome, toName: r.toName, summary: r.summary,
    ...(r.issueKey ? { issueKey: r.issueKey } : {}), target: { kind: 'report', conversationId: r.conversationId },
  });
  return items;
}

/**
 * What was produced, one group per kind that has something, in a fixed order: reports, commits,
 * walkthroughs, uncommitted work. `since` keeps only what is at or after it (the team's "today");
 * uncommitted work is the state now, so it always counts.
 *
 * A team shares commit objects across worktrees: a hash counts once, and its line names the
 * branches it is known to be on, never an author (the API does not give one).
 */
export function producedGroups(agents: readonly Agent[], snapshots: Readonly<Record<string, ProducedSnapshot>>, team: boolean, since = 0): ProducedGroup[] {
  const found = new Map<string, ProducedItem>();
  const branches = new Map<string, Map<string, string>>();
  for (const agent of agents) {
    const source = snapshots[agent.id];
    if (!source) continue;
    for (const item of producedItems(agent, source)) {
      if (item.kind !== 'diff' && item.at < since) continue;
      const target = item.target;
      const key = team && target.kind === 'commit' ? `commit:${target.hash}` : team && target.kind === 'walkthrough' ? `walkthrough:${target.id}` : item.id;
      if (!found.has(key)) found.set(key, { ...item, id: key });
      if (target.kind === 'commit' && source.where?.own) {
        if (!branches.has(key)) branches.set(key, new Map());
        branches.get(key)!.set(agent.id, agent.name);
      }
    }
  }
  for (const [key, names] of branches) {
    const item = found.get(key)!;
    const list = [...names.values()];
    item.detail = `${item.detail} · ${list.length === 1 ? `${list[0]}’s branch` : `Branches: ${list.join(', ')}`}`;
  }
  const all = [...found.values()].sort((a, b) => b.at - a.at);
  return ORDER.flatMap(kind => {
    const items = all.filter(i => i.kind === kind);
    if (!items.length) return [];
    const group: ProducedGroup = { kind, count: items.length, items: items.slice(0, PRODUCED_SHOWN) };
    if (kind === 'report') {
      group.outcomes = { passed: 0, failed: 0, blocked: 0, done: 0 };
      for (const i of items) group.outcomes[i.outcome ?? 'done']++;
    }
    if (kind === 'diff') {
      const sum = (pick: (i: ProducedItem) => number | undefined) => items.reduce((n, i) => n + (pick(i) ?? 0), 0);
      group.files = sum(i => i.files); group.added = sum(i => i.added); group.removed = sum(i => i.removed);
    }
    return [group];
  });
}

/** How a kind's reports ended, as the count on its line: "8 passed", "1 failed". What is zero is left out. */
export function reportCounts(outcomes: Readonly<Record<Report['outcome'], number>>): { text: string; tone: 'quiet' | 'fail' | 'warn' }[] {
  return [
    outcomes.passed ? { text: `${outcomes.passed} passed`, tone: 'quiet' as const } : null,
    outcomes.done ? { text: `${outcomes.done} done`, tone: 'quiet' as const } : null,
    outcomes.failed ? { text: `${outcomes.failed} failed`, tone: 'fail' as const } : null,
    outcomes.blocked ? { text: `${outcomes.blocked} blocked`, tone: 'warn' as const } : null,
  ].filter(part => part !== null);
}

/** The first moment of the local day `now` is in: the start of the team's "today". */
export function startOfDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * The team, split the way the Overview draws it (ACH-D111): who waits on you (named under "Needs
 * you", so not again in the list), who is at work or stopped with an error (one line each, longest
 * at it first), and the idle rest (folded into one line, most recently active first).
 */
export function teamSplit(members: readonly Agent[], waiting: ReadonlySet<string>): { needs: Agent[]; shown: Agent[]; idle: Agent[] } {
  const needs = members.filter(a => a.status === 'waiting' || waiting.has(a.id));
  const rest = members.filter(a => !needs.includes(a));
  const shown = rest.filter(a => a.status === 'working' || a.status === 'error').sort((a, b) => Number(b.status === 'working') - Number(a.status === 'working') || (a.turnStartedAt ?? Infinity) - (b.turnStartedAt ?? Infinity));
  const idle = rest.filter(a => !shown.includes(a)).sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  return { needs, shown, idle };
}

/**
 * The issue an agent is working on: the one its current handoff names (Delegation.issue), else an
 * issue in progress that is assigned to it. Undefined when neither says.
 */
export function agentIssue(agent: Pick<Agent, 'id' | 'currentTask'>, messages: readonly Pick<PeerMessage, 'id' | 'delegation'>[], issues: readonly Pick<SuperIssue, 'key' | 'title' | 'agentId' | 'status'>[]): { key: string; title: string } | undefined {
  const handoff = agent.currentTask?.messageId ? messages.find(m => m.id === agent.currentTask!.messageId)?.delegation?.issue : undefined;
  if (handoff) return { key: handoff.key, title: handoff.title };
  const mine = issues.find(i => i.agentId === agent.id && i.status === 'in_progress');
  return mine ? { key: mine.key, title: mine.title } : undefined;
}

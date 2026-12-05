import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.ts';
import { cancelCheckbackInput, scheduleCheckbackInput, unwatchIssueInput, watchIssueInput, type WakeTool } from './comms/tools.ts';
import { CHECKBACKS_MAX, WATCHES_MAX, checkbackDelay } from './wakeups.ts';
import { isAllProjects, worksOn } from '../shared/agentProjects.ts';
import { isOpenIssue } from '../shared/issues.ts';
import { WATCH_ON, type Agent, type Checkback, type IssueWatch, type SuperIssue } from '../shared/types.ts';

// An agent's own wake-ups as tools (ACH-136; pure since ACH-325, R11d): schedule_checkback,
// cancel_checkback, watch_issue and unwatch_issue, over a host for what the manager knows. The Rust
// core (rust/podcode-core/src/wakeups/tool.rs) is held to it by tests/wakeToolGolden.test.ts.

/** What the tools read and change on an agent. */
export type WakeToolAgent = Pick<Agent, 'role' | 'projectIds' | 'checkbacks' | 'watches'>;

export interface WakeToolHost {
  /** The agent is in a turn on paired-machine mail (ACH-D145). */
  pairedTurn: boolean;
  /** The claim clock (contract mode may move it). */
  now: number;
  /** The agent is on the user's own work: its wake-ups skip quiet hours, the pause and the budget. */
  forUser: () => boolean;
  /** A new check-back id. */
  newId: () => string;
  /** The issue an id or key names, or an HttpError (SuperStore issueByRef). */
  issueByRef: (ref: string) => SuperIssue;
  /** The issue with this id, if there is one. */
  issueById: (id: string) => SuperIssue | undefined;
  /** A time of day, local, as HH:MM. */
  clockTime: (at: number) => string;
}

/** A check-back id, as the manager makes it. */
export const newCheckbackId = (): string => `cb-${randomUUID().slice(0, 8)}`;

/**
 * One wake tool call: the reply, with the agent's check-backs or watches changed in place (save it
 * then), or an HttpError, before anything changed. Never set from paired-machine mail (ACH-D145).
 */
export function wakeTool(agent: WakeToolAgent, tool: WakeTool, args: Record<string, unknown>, host: WakeToolHost): Record<string, unknown> {
  if (host.pairedTurn && (tool === 'schedule_checkback' || tool === 'watch_issue')) {
    throw new HttpError(403, 'A message from a paired machine cannot set wake-ups on this one (ACH-D145). Set them in a turn of your own.');
  }
  const now = host.now;
  const pending = () => (agent.checkbacks ?? []).map(c => ({ id: c.id, due: new Date(c.dueAt).toISOString(), note: c.note }));
  if (tool === 'schedule_checkback') {
    const parsed = scheduleCheckbackInput.safeParse(args);
    if (!parsed.success) throw new HttpError(400, 'Give in (from 1 minute to 24 hours: minutes, or like 10m, 2h or 1h30m) and a note to yourself.');
    const delay = checkbackDelay(parsed.data.in);
    const list = agent.checkbacks ?? [];
    if (list.length >= CHECKBACKS_MAX) throw new HttpError(409, `You have ${CHECKBACKS_MAX} check-backs pending, the most there can be. cancel_checkback one first.`);
    const forUser = host.forUser();
    const checkback: Checkback = { id: host.newId(), at: now, dueAt: now + delay, note: parsed.data.note, ...(forUser ? { forUser: true as const } : {}) };
    agent.checkbacks = [...list, checkback];
    return {
      scheduled: { id: checkback.id, due: new Date(checkback.dueAt).toISOString(), note: checkback.note },
      pending: pending(),
      note: forUser
        ? `PodCode wakes you around ${host.clockTime(checkback.dueAt)} with your note, once you are idle. It is part of the user's work, so quiet hours, the pause and the daily budget do not hold it.`
        : `PodCode wakes you around ${host.clockTime(checkback.dueAt)} with your note, once you are idle and quiet hours, the pause and the daily budget allow.`,
    };
  }
  if (tool === 'cancel_checkback') {
    const parsed = cancelCheckbackInput.safeParse(args);
    if (!parsed.success) throw new HttpError(400, 'Give the id of a pending check-back (schedule_checkback returned it).');
    const list = agent.checkbacks ?? [];
    if (!list.some(c => c.id === parsed.data.id)) throw new HttpError(404, `No pending check-back ${parsed.data.id}. Yours: ${list.map(c => c.id).join(', ') || 'none'}.`);
    agent.checkbacks = list.filter(c => c.id !== parsed.data.id);
    if (!agent.checkbacks.length) delete agent.checkbacks;
    return { canceled: parsed.data.id, pending: pending() };
  }
  if (tool === 'watch_issue') {
    const parsed = watchIssueInput.safeParse(args);
    if (!parsed.success) throw new HttpError(400, 'Give issue_id, and optionally on (any of status, labels, reply, blocker) and a note.');
    const issue = host.issueByRef(parsed.data.issue_id);
    const inScope = agent.role === 'super' || (issue.projectId ? worksOn(agent, issue.projectId) : isAllProjects(agent));
    if (!inScope) throw new HttpError(403, `${issue.key} is in a project you do not work on, so you cannot watch it.`);
    if (!isOpenIssue(issue)) throw new HttpError(409, `${issue.key} is ${issue.status.replace('_', ' ')} already; there is nothing left to watch.`);
    const list = agent.watches ?? [];
    const old = list.find(w => w.issueId === issue.id);
    if (!old && list.length >= WATCHES_MAX) throw new HttpError(409, `You watch ${WATCHES_MAX} issues, the most there can be. unwatch_issue one first.`);
    // Watching again replaces how it watches; what it caught so far, and its cooldown, carry over.
    const watch: IssueWatch = {
      issueId: issue.id, on: WATCH_ON.filter(on => (parsed.data.on ?? WATCH_ON).includes(on)), at: now,
      ...(parsed.data.note ? { note: parsed.data.note } : {}),
      ...(old?.hits?.length ? { hits: old.hits } : {}),
      ...(old?.wokeAt !== undefined ? { wokeAt: old.wokeAt } : {}),
      ...(host.forUser() ? { forUser: true as const } : {}),
    };
    agent.watches = [...list.filter(w => w.issueId !== issue.id), watch];
    return { watching: { issue: issue.key, on: watch.on, ...(watch.note ? { note: watch.note } : {}) }, watches: agent.watches.length, note: 'Events by others wake you once, on the minute, when you are idle (at most once every 5 minutes for this watch).' };
  }
  const parsed = unwatchIssueInput.safeParse(args);
  if (!parsed.success) throw new HttpError(400, 'Give the issue_id you watch.');
  const list = agent.watches ?? [];
  const issueId = host.issueById(parsed.data.issue_id)?.id ?? (() => { try { return host.issueByRef(parsed.data.issue_id).id; } catch { return parsed.data.issue_id; } })();
  if (!list.some(w => w.issueId === issueId)) throw new HttpError(404, `You do not watch ${parsed.data.issue_id}.`);
  agent.watches = list.filter(w => w.issueId !== issueId);
  if (!agent.watches.length) delete agent.watches;
  return { unwatched: parsed.data.issue_id, watches: agent.watches?.length ?? 0 };
}

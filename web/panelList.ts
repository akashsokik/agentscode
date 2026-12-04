// The shared list of the SuperAgent's right-panel tabs (ACH-D37): Decisions, Issues, Routines and
// Notes read the same way, one line per item, grouped under sentence-case headers. The rules are
// pure, so they are tested without a DOM; web/ui/PanelList.tsx draws them.
import type { IssueStatus, SuperAction, SuperAsk, SuperIssue, SuperRoutine } from '../shared/types.ts';
import { CLOSED_STATUSES, ISSUE_STATUS_LABEL, ISSUE_STATUSES, isOpenIssue } from '../shared/issues.ts';
import { byYou, openAsks, scheduleLabel } from './superText.ts';

export interface Group<T> { key: string; label: string; items: T[] }

/** A time as a row shows it: "15:38" today, "12 Nov" before (the full date goes in the title). */
export function shortWhen(at: number, now: number): string {
  const d = new Date(at);
  if (d.toDateString() === new Date(now).toDateString()) return d.toTimeString().slice(0, 5);
  return `${d.getDate()} ${d.toLocaleString('en', { month: 'short' })}`;
}

/**
 * The right-hand slot that holds a row's working mark or its time, never both (ACH-D193): a fixed
 * width, right-aligned, so a mark coming and going or a time's digits changing never shift the row.
 * The time in it is compactAgo, in tabular numerals.
 */
export const TIME_SLOT = 'flex w-6 shrink-0 items-center justify-end leading-none';

/**
 * How long ago, in one unit only: "now", "5m", "2h", "1d" (ACH-49). For a narrow column of times
 * that must line up; format.ts's relativeTime adds the minutes ("2h 6m") where there is room.
 */
export function compactAgo(ts: number, now = Date.now()): string {
  const minutes = Math.round(Math.max(0, now - ts) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** A day's header: Today, Yesterday, then "11 Nov". */
export function dayLabel(at: number, now: number): string {
  const d = new Date(at);
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return `${d.getDate()} ${d.toLocaleString('en', { month: 'short' })}`;
}

/** Newest first, in one group per day. */
export function groupByDay<T>(items: readonly T[], at: (item: T) => number, now: number): Group<T>[] {
  const groups: Group<T>[] = [];
  for (const item of [...items].sort((a, b) => at(b) - at(a))) {
    const d = new Date(at(item));
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const last = groups[groups.length - 1];
    if (last?.key === key) last.items.push(item);
    else groups.push({ key, label: dayLabel(at(item), now), items: [item] });
  }
  return groups;
}

/** Every word of the query, in any order and case, somewhere in the item's text (MonoCode's filter). */
export function matches(query: string, ...texts: (string | undefined | null)[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = texts.filter(Boolean).join(' ').toLowerCase();
  return words.every(w => text.includes(w));
}

/** A summary the server cut short ends in "..."; the row shows it without the dots. */
export function cleanSummary(summary: string): string {
  return summary.replace(/(\.\.\.|…)\s*$/, '').trimEnd();
}

/** Who wrote a note, when it is worth saying: never "You" (most are yours), never blank. */
export function authorLabel(by: string | undefined | null): string | null {
  const name = (by ?? '').trim();
  return !name || /^you$/i.test(name) ? null : name;
}

/** The key that opens a row's menu from the keyboard: the context-menu key, or ⇧F10. */
export function isMenuKey(e: { key: string; shiftKey: boolean }): boolean {
  return e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10');
}

// ---- Decisions ---------------------------------------------------------------------------------

export type DecisionKind = 'delegate' | 'message' | 'issue' | 'agent' | 'channel' | 'action' | 'other';
export function decisionKind(tool: string): DecisionKind {
  if (tool === 'take_action') return 'action';
  if (/^delegate/.test(tool)) return 'delegate';
  if (/message|nudge/.test(tool)) return 'message';
  if (/issue|goal/.test(tool)) return 'issue';
  if (/agent/.test(tool)) return 'agent';
  if (/channel/.test(tool)) return 'channel';
  return 'other';
}

export type DecisionsFilter = 'actions' | 'answers';

/** What the SuperAgent did (or what you answered), searched and grouped by day. */
export function decisionGroups(log: readonly SuperAction[] | undefined, asks: readonly SuperAsk[] | undefined, filter: DecisionsFilter, query: string, now: number) {
  const answered = (asks ?? []).filter(a => a.answeredAt !== undefined);
  return {
    counts: { actions: log?.length ?? 0, answers: answered.length },
    actions: filter === 'actions' ? groupByDay((log ?? []).filter(a => matches(query, a.summary, a.why)), a => a.at, now) : [],
    answers: filter === 'answers' ? groupByDay(answered.filter(a => matches(query, a.question, a.detail, a.answer)), a => a.answeredAt!, now) : [],
  };
}

/** The Decisions tab as one timeline (ACH-77, ACH-D107): everything, what it did on its own, or what it asked you. */
export type TimelineFilter = 'all' | 'own' | 'asked';
export type TimelineItem =
  | { kind: 'action'; id: string; at: number; action: SuperAction }
  | { kind: 'answer'; id: string; at: number; ask: SuperAsk };

/** A step it took without being asked: not for a request of yours, and not something you did yourself. */
export function onItsOwn(action: Pick<SuperAction, 'tool' | 'forUser'>): boolean {
  return !action.forUser && !byYou(action);
}

/**
 * What it did and what it asked you, in the order it happened, grouped by day. Questions still
 * waiting for an answer come apart, first, and only while they belong in the view: not under
 * "On its own", and not in a search, which is over what happened.
 */
export function decisionTimeline(log: readonly SuperAction[] | undefined, asks: readonly SuperAsk[] | undefined, filter: TimelineFilter, query: string, now: number): { counts: Record<TimelineFilter, number>; waiting: SuperAsk[]; groups: Group<TimelineItem>[] } {
  const actions = log ?? [];
  const answered = (asks ?? []).filter(a => a.answeredAt !== undefined);
  const steps: TimelineItem[] = actions
    .filter(a => filter === 'all' || (filter === 'own' && onItsOwn(a)))
    .filter(a => matches(query, a.summary, a.why))
    .map(action => ({ kind: 'action', id: action.id, at: action.at, action }));
  const answers: TimelineItem[] = filter === 'own' ? [] : answered
    .filter(a => matches(query, a.question, a.detail, a.answer))
    .map(ask => ({ kind: 'answer', id: ask.id, at: ask.answeredAt!, ask }));
  return {
    counts: { all: actions.length + answered.length, own: actions.filter(onItsOwn).length, asked: answered.length },
    waiting: filter === 'own' || query.trim() ? [] : openAsks(asks),
    groups: groupByDay([...steps, ...answers], item => item.at, now),
  };
}

/** How a step came about, when that is worth saying, in the words of the second line: nothing for an ordinary step of its own. */
export function decisionOrigin(action: Pick<SuperAction, 'tool' | 'forUser' | 'autonomy'>): string[] {
  return [
    byYou(action) ? 'you did this' : action.forUser ? 'for your request' : '',
    action.autonomy === 'full' ? 'Full autonomy' : '',
  ].filter(Boolean);
}

// ---- Issues -------------------------------------------------------------------------------------

export type IssuesFilter = 'open' | 'done';
/** Open issues in sections, in the order the Issues views group them (ACH-D41); done and canceled last. */
const OPEN_SECTIONS: { status: IssueStatus; label: string }[] = ISSUE_STATUSES.filter(s => !CLOSED_STATUSES.includes(s)).map(status => ({ status, label: ISSUE_STATUS_LABEL[status] }));

export function issueGroups(issues: readonly SuperIssue[] | undefined, filter: IssuesFilter, query: string): { counts: { open: number; done: number }; open: Group<SuperIssue>[]; done: SuperIssue[] } {
  const all = issues ?? [];
  const found = all.filter(g => matches(query, g.key, g.title, g.text, g.notes, ...(g.labels ?? [])));
  const closedAt = (g: SuperIssue) => g.doneAt ?? g.canceledAt ?? g.updatedAt;
  const open = found.filter(isOpenIssue).sort((a, b) => a.order - b.order);
  // Done and canceled together, newest first.
  const done = found.filter(g => !isOpenIssue(g)).sort((a, b) => closedAt(b) - closedAt(a));
  return {
    counts: { open: all.filter(isOpenIssue).length, done: all.filter(g => !isOpenIssue(g)).length },
    open: filter === 'open' ? OPEN_SECTIONS.map(s => ({ key: s.status, label: s.label, items: open.filter(g => g.status === s.status) })).filter(s => s.items.length) : [],
    done,
  };
}

// ---- Routines ----------------------------------------------------------------------------------

/** Proposals waiting for you first, then your routines; paused ones stay in place, dimmed. */
export function routineGroups(routines: readonly SuperRoutine[] | undefined, query: string): Group<SuperRoutine>[] {
  const found = (routines ?? []).filter(r => matches(query, r.name, r.instruction, r.why));
  return [
    { key: 'proposed', label: 'Waiting for you', items: found.filter(r => r.proposed) },
    { key: 'own', label: 'Routines', items: found.filter(r => !r.proposed) },
  ].filter(g => g.items.length);
}

/** A schedule in a row's meta: "Daily 09:00", "Every 6 h". */
export function shortSchedule(schedule: SuperRoutine['schedule']): string {
  return schedule.kind === 'daily' ? `Daily ${schedule.at}` : `Every ${schedule.hours} h`;
}

/** "30m", "2h", "3d": a span of time in one unit, for "ran 2h ago" and "next in 10h". */
function span(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/**
 * A routine's second line (ACH-77): its schedule in words, when it last ran, and, for one that runs
 * every few hours, when it runs next (a daily one's schedule already says). An off routine says
 * "Off" and when it last ran. Next is worked out as the server does (routineDue): the last run,
 * or its creation, plus the interval.
 */
export function routineWhen(routine: Pick<SuperRoutine, 'schedule' | 'enabled' | 'proposed' | 'lastRunAt' | 'createdAt'>, now: number): { schedule: string; last: string; next: string } {
  const on = routine.enabled && !routine.proposed;
  const ago = routine.lastRunAt === undefined ? '' : now - routine.lastRunAt < 24 * 3_600_000
    ? (now - routine.lastRunAt < 60_000 ? 'just now' : `${span(now - routine.lastRunAt)} ago`)
    : shortWhen(routine.lastRunAt, now);
  const last = routine.lastRunAt === undefined ? 'not run yet' : `${on ? 'ran' : 'last ran'} ${ago}`;
  let next = '';
  if (on && routine.schedule.kind === 'every') {
    const due = (routine.lastRunAt ?? routine.createdAt) + routine.schedule.hours * 3_600_000;
    next = due <= now ? 'due now' : `next in ${span(due - now)}`;
  }
  return { schedule: on ? scheduleLabel(routine.schedule) : 'Off', last, next };
}

// ---- Notes -------------------------------------------------------------------------------------

/** The sorts of note agents mark at the start of a title ("Lesson: …"). Not a stored field: read from the title. */
const NOTE_SORTS: [string, RegExp][] = [['Lesson', /^lesson:\s*/i], ['Known problem', /^known problem:\s*/i]];

/** A note's title without its sort, and the sort in words, to show under it (ACH-77). */
export function noteSort(title: string): { sort: string | null; title: string } {
  for (const [sort, start] of NOTE_SORTS) {
    const rest = title.replace(start, '');
    if (rest !== title && rest) return { sort, title: rest[0].toUpperCase() + rest.slice(1) };
  }
  return { sort: null, title };
}

/** "cited 3×": how often an entry is mentioned, or nothing when it never was. */
export function citedLabel(mentions: number | undefined): string {
  return mentions ? `cited ${mentions}×` : '';
}


/** A project's notes list: in-force decisions, then notes, then replaced ones (folded), newest first. */
export function notesSections<T extends { kind: 'D' | 'N'; state: string; num?: number }>(entries: readonly T[], filter: 'all' | 'D' | 'N') {
  const shown = (e: T) => filter === 'all' || e.kind === filter;
  return {
    counts: { all: entries.length, D: entries.filter(e => e.kind === 'D').length, N: entries.filter(e => e.kind === 'N').length },
    decisions: entries.filter(e => e.state === 'active' && shown(e)),
    notes: entries.filter(e => e.state === 'note' && shown(e)),
    replaced: entries.filter(e => e.state === 'replaced' && shown(e)),
  };
}

/**
 * Where Up and Down move an open issue: to its neighbour's place within the same section (the
 * server's move takes a position in the whole open backlog). null at a section's end, so the
 * button is off rather than doing nothing visible.
 */
export function issueMoves(sections: readonly Group<SuperIssue>[], backlog: readonly SuperIssue[]): Map<string, { up: number | null; down: number | null }> {
  const at = new Map(backlog.map((g, i) => [g.id, i]));
  const moves = new Map<string, { up: number | null; down: number | null }>();
  for (const s of sections) {
    s.items.forEach((g, i) => {
      const above = s.items[i - 1];
      const below = s.items[i + 1];
      moves.set(g.id, { up: above ? at.get(above.id) ?? null : null, down: below ? at.get(below.id) ?? null : null });
    });
  }
  return moves;
}

/** The row to focus once a row is removed: the next one, else the one before, else none. */
export function focusAfterRemoval(ids: readonly string[], removed: string): string | null {
  const i = ids.indexOf(removed);
  if (i < 0) return null;
  return ids[i + 1] ?? ids[i - 1] ?? null;
}

/**
 * Whether a row's focus should show its actions and tint: only keyboard focus (:focus-visible).
 * A mouse click also focuses the row, but the pointer already shows hover, and a row a click
 * just closed should look closed. An engine without :focus-visible counts as keyboard.
 */
export function isKeyboardFocus(el: { matches(selector: string): boolean } | null | undefined): boolean {
  if (!el) return false;
  try { return el.matches(':focus-visible'); } catch { return true; }
}

/**
 * A row's armed "Remove?" (the second press confirms) disarms after a few seconds, but never while
 * it has focus (someone is about to press it).
 */
export function keepArmed(confirmHasFocus: boolean): boolean {
  return confirmHasFocus;
}

/**
 * A button while its request is in flight: it keeps focus (Chromium blurs a disabled control, so
 * focus fell to the page), says it is busy, and ignores presses until the request is done.
 */
export function whileBusy(busy: boolean | undefined, onClick: () => void): { 'aria-disabled'?: true; 'aria-busy'?: true; onClick: () => void } {
  return { ...(busy ? { 'aria-disabled': true as const, 'aria-busy': true as const } : {}), onClick: () => { if (!busy) onClick(); } };
}

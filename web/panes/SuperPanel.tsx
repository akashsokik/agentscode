/**
 * The SuperAgent's own parts of the app: in its pane, the questions it waits on you for, as cards
 * with the choices to click; in the right panel, its Decisions (anything it did on its own, which you
 * can undo), Issues and Routines tabs, drawn with the shared panel list (web/ui/PanelList.tsx, ACH-D37).
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { SuperAutonomy } from '../../shared/autonomy.ts';
import type { RoutineSchedule, SuperAction, SuperAsk, SuperIssue, SuperRoutine } from '../../shared/types.ts';
import { api } from '../api.ts';
import { openAsks } from '../super.ts';
import { ISSUE_STATUS_LABEL, heldText, migrateSeen, scheduleLabel, SUPER_TABS, superTabCounts, superTabDots, superTabLatest, type SuperTab } from '../superText.ts';
import { ISSUE_PRIORITY_LABEL, ISSUE_TITLE_MAX, isOpenIssue } from '../../shared/issues.ts';
import { cleanSummary, compactAgo, decisionKind, decisionOrigin, decisionTimeline, focusAfterRemoval, issueGroups, issueMoves, keepArmed, routineGroups, routineWhen, shortWhen, type DecisionKind, type IssuesFilter, type TimelineFilter } from '../panelList.ts';
import { attempt, toast, useApp } from '../store.ts';
import { copyText } from '../clipboard.ts';
import { useLayout } from '../layout.ts';
import { ChipButton, INPUT, MenuDivider, MenuRow, PRIMARY, TextButton } from '../ui/common.tsx';
import { Kbd } from '../ui/Kbd.tsx';
import { useNow } from '../ui/useNow.ts';
import { AgentAvatar } from '../ui/Avatar.tsx';
import { DetailButton, focusAdd, focusRow, PanelEmpty, PanelList, PanelRow, PanelSection, PanelToolbar, RowAction, RowIcon } from '../ui/PanelList.tsx';
import { Route, Zap, Maximize2, Bot, Chatting, CheckCircle, ChevronDown, ChevronUp, CircleDot, Clock, Copy, CornerDownRight, ListBullet, ListFilter, MessageMultiple, MessageSquare, Pause, Pencil, Play, Search as SearchIcon, Trash2, Undo2 } from '../mono/icons.tsx';
import { SecondaryButton } from '../mono/SecondaryButton.tsx';
import { Toggle } from '../mono/settings.tsx';
import { DueDate, PriorityMark, restoreFocus, StatusIcon, StatusPriorityRows } from '../issues/issueParts.tsx';
import { showIssueInList, shownIssueId } from '../issues/openIssue.ts';
import { isPageKey } from '../issues/pageKeys.ts';
import { FilterChips, FilterMenu } from '../issues/IssueFilters.tsx';
import { activeFilters, localDay, matchesFilters, type IssueFilters, type IssueNames, type IssueProperty } from '../issues/issuesView.ts';
import { WhoAvatar } from '../notes/parts.tsx';
import { blockedWords, claimWords, openBlockers } from '../issues/issueClaims.ts';
import { BoardOverview, useOverviewPick } from '../issues/BoardOverview.tsx';
import { issueActionsOf, ownerAtWork, rowOffers, type IssueAction } from '../issues/boardOverview.ts';

/** Open questions above the composer; empty, it takes no room. */
export function SuperInbox() {
  const asks = useApp(s => s.snapshot?.super.asks);
  const held = useApp(s => s.snapshot?.super.held);
  const waiting = openAsks(asks);
  if (!waiting.length && !held) return null;
  return (
    <div data-super-inbox className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-3 pb-2">
      {/* Mail it may not take a turn for yet: never silent, so work you asked for never stalls unseen. */}
      {held ? (
        <p role="status" data-super-held className="rounded-lg border border-content/10 bg-content/3 px-3 py-2 font-sans text-[12px] text-content/65">
          {heldText(held)}
        </p>
      ) : null}
      {waiting.map(ask => <AskCard key={ask.id} ask={ask} />)}
    </div>
  );
}

function AskCard({ ask }: { ask: SuperAsk }) {
  const [busy, setBusy] = useState(false);
  const send = async (body: { answer: string } | { dismiss: true }) => {
    setBusy(true);
    await attempt(() => api.answerSuper(ask.id, body));
    setBusy(false);
  };
  return (
    <div data-super-ask={ask.id} className="rounded-lg border border-content/10 bg-content/3 px-3 py-2.5 font-sans">
      <div className="flex items-start gap-3">
        <p className="min-w-0 flex-1 text-[13px] font-medium leading-5 text-content">{ask.question}</p>
        <TextButton disabled={busy} onClick={() => void send({ dismiss: true })} className="shrink-0 text-[12px]">Not now</TextButton>
      </div>
      {ask.detail ? <p className="mt-1 whitespace-pre-wrap text-[12px] leading-relaxed text-content/55">{ask.detail}</p> : null}
      <div className="mt-2 flex flex-wrap gap-2">
        {ask.options.map((option, i) => (
          i === 0
            ? <button key={option} type="button" className={PRIMARY} disabled={busy} onClick={() => void send({ answer: option })}>{option}</button>
            : <SecondaryButton key={option} disabled={busy} onClick={() => void send({ answer: option })}>{option}</SecondaryButton>
        ))}
      </div>
    </div>
  );
}

const SEEN_KEY = 'podcode:super-tabs-seen';
function readSeen(): Partial<Record<SuperTab, number>> {
  try {
    const saved = migrateSeen(JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as Record<string, unknown>);
    return Object.fromEntries(SUPER_TABS.filter(t => typeof saved[t] === 'number').map(t => [t, saved[t] as number]));
  } catch { return {}; }
}

/**
 * The SuperAgent's tabs in the right panel: the count on each, and a dot on a tab that has something
 * new you have not seen. Opening a tab marks what is on it as seen, remembered across restarts.
 */
export function useSuperTabs(selected: string): { counts: Record<SuperTab, number>; dots: Record<SuperTab, boolean> } {
  const log = useApp(s => s.snapshot?.super.log);
  const issues = useApp(s => s.snapshot?.super.issues);
  const routines = useApp(s => s.snapshot?.super.routines);
  const now = useNow();
  const [seen, setSeen] = useState(readSeen);
  const lists = { log, issues, routines };
  const latest = superTabLatest(lists);
  const shown = (SUPER_TABS as readonly string[]).includes(selected) ? selected as SuperTab : null;
  const shownLatest = shown ? latest[shown] : 0;
  useEffect(() => {
    if (!shown || shownLatest <= (seen[shown] ?? 0)) return;
    const next = { ...seen, [shown]: shownLatest };
    setSeen(next);
    try { localStorage.setItem(SEEN_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  }, [shown, shownLatest, seen]);
  return { counts: superTabCounts(lists, now), dots: superTabDots(latest, seen, selected) };
}

const fullTime = (ts: number) => new Date(ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

const KIND_ICON: Record<DecisionKind, typeof ListBullet> = { action: Zap, delegate: CornerDownRight, message: MessageSquare, issue: CircleDot, agent: Bot, channel: MessageMultiple, other: ListBullet };

/**
 * The Decisions tab (ACH-77, ACH-D107, on ACH-D37's list): one timeline of what the SuperAgent did
 * and what it asked you, grouped by day, on two-line rows. A question still waiting for you is at
 * the top with its buttons; Undo is on the row of every step that can still be undone; the reason
 * is under each step. All, On its own and Asked you filter it; search covers summaries, reasons,
 * questions and answers. Kept live by `super` events.
 */
export function DecisionsView() {
  const log = useApp(s => s.snapshot?.super.log);
  const asks = useApp(s => s.snapshot?.super.asks);
  const now = useNow();
  const [filter, setFilter] = useState<TimelineFilter>('all');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const { waiting, groups } = decisionTimeline(log, asks, filter, query, now);
  const toggle = (id: string) => setOpen(o => (o === id ? null : id));
  return (
    <div className="flex min-h-0 flex-1 flex-col font-sans">
      <AutonomyLine undoable={superTabCounts({ log }, now).decisions} />
      <PanelToolbar
        wrap
        query={query}
        onQuery={setQuery}
        searchLabel="Search what the SuperAgent did and asked"
        filter={{ label: 'Show', value: filter, onChange: setFilter, options: [{ value: 'all', label: 'All' }, { value: 'own', label: 'On its own' }, { value: 'asked', label: 'Asked you' }] }}
      />
      <PanelList label="What the SuperAgent did and asked">
        {waiting.length ? (
          <section aria-label="Waiting for your answer" data-decisions-waiting>
            <PanelSection label="Waiting for your answer" count={waiting.length} />
            {waiting.map(ask => <WaitingAsk key={ask.id} ask={ask} />)}
          </section>
        ) : null}
        {groups.map(g => (
          <section key={g.key} aria-label={g.label}>
            <PanelSection label={g.label} count={g.items.length} />
            {g.items.map(item => item.kind === 'action'
              ? <DecisionItem key={item.id} action={item.action} now={now} expanded={open === item.id} onToggle={() => toggle(item.id)} />
              : <AnswerItem key={item.id} ask={item.ask} now={now} expanded={open === item.id} onToggle={() => toggle(item.id)} />)}
          </section>
        ))}
        {!groups.length && !waiting.length ? (
          query.trim() ? <PanelEmpty icon={<SearchIcon strokeWidth={1.5} />} title={`Nothing about "${query.trim()}"`} />
            : filter === 'asked' ? <PanelEmpty icon={<Chatting strokeWidth={1.5} />} title="No questions yet">Questions the SuperAgent asks you show here, waiting ones first.</PanelEmpty>
              : <PanelEmpty icon={<ListBullet strokeWidth={1.5} />} title="No decisions yet">When the SuperAgent creates agents or channels, delegates or nudges on its own, it shows here with why, and you can undo it.</PanelEmpty>
        ) : null}
      </PanelList>
    </div>
  );
}

const AUTONOMY_NAME: Record<SuperAutonomy, string> = { full: 'Full autonomy', standard: 'Standard', ask: 'Ask first' };
const AUTONOMY_DOES: Record<SuperAutonomy, string> = {
  full: 'It merges, restarts and pushes on its own.',
  standard: 'It merges and restarts on its own, and asks before pushing.',
  ask: 'It asks you before every merge, restart and push.',
};

/**
 * Where the SuperAgent stands (ALL-D9), with Pause and Resume always at hand: two plain lines, no
 * box, never cut (ACH-77). The second line also says how many of today's steps can still be undone,
 * the number on the tab.
 */
function AutonomyLine({ undoable }: { undoable: number }) {
  const settings = useApp(s => s.snapshot?.settings);
  const [busy, setBusy] = useState(false);
  if (!settings) return null;
  const paused = settings.superPaused;
  const toggle = async () => { if (busy) return; setBusy(true); await attempt(() => api.updateSettings({ superPaused: !paused })); setBusy(false); };
  return (
    <div data-autonomy-banner className="px-3 pb-1 pt-2.5 text-[12px]">
      <div className="flex items-center gap-2">
        <span aria-hidden className={`size-[7px] shrink-0 rounded-full ${paused ? 'bg-warning' : 'bg-success'}`} />
        <span className="min-w-0 flex-1 font-medium text-content">{paused ? 'Paused' : AUTONOMY_NAME[settings.superAutonomy]}</span>
        <DetailButton busy={busy} onClick={() => void toggle()} label={paused ? 'Resume the SuperAgent' : 'Pause the SuperAgent'}>{paused ? 'Resume' : 'Pause'}</DetailButton>
      </div>
      <p className="ml-[15px] mt-0.5 text-[11.5px] leading-relaxed text-content/50">
        {paused ? 'It starts nothing on its own until you resume.' : AUTONOMY_DOES[settings.superAutonomy]}
        {undoable ? ` ${undoable} of today’s steps can still be undone.` : ''}
      </p>
    </div>
  );
}

/** A question the SuperAgent waits on you for, with its choices to click and "Not now" (as its card above the composer). */
function WaitingAsk({ ask }: { ask: SuperAsk }) {
  const [busy, setBusy] = useState(false);
  const send = async (body: { answer: string } | { dismiss: true }) => {
    if (busy) return;
    setBusy(true);
    await attempt(() => api.answerSuper(ask.id, body));
    setBusy(false);
  };
  return (
    <div data-waiting-ask={ask.id} className="flex items-start gap-2 px-1.5 pb-2 pt-1.5">
      <span aria-hidden className="mt-0.5 grid w-4 shrink-0 place-items-center text-warning"><Chatting className="size-3.5" strokeWidth={1.6} /></span>
      <div className="min-w-0 flex-1">
        <p className="break-words text-[12.5px] leading-normal text-content/90">{ask.question}</p>
        {ask.detail ? <p className="mt-[3px] whitespace-pre-wrap break-words text-[12px] leading-normal text-content/55">{ask.detail}</p> : null}
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {ask.options.map(option => <ChipButton key={option} disabled={busy} onClick={() => void send({ answer: option })}>{option}</ChipButton>)}
          <TextButton disabled={busy} onClick={() => void send({ dismiss: true })}>Not now</TextButton>
        </div>
      </div>
    </div>
  );
}

function DecisionItem({ action, now, expanded, onToggle }: { action: SuperAction; now: number; expanded: boolean; onToggle: () => void }) {
  const [busy, setBusy] = useState(false);
  const undone = action.undoneAt !== undefined;
  const undoable = Boolean(action.undo) && !undone;
  const summary = cleanSummary(action.summary);
  // Undo takes its own button away (an undone action has none): focus goes back to the row.
  const undo = async () => { if (busy) return; setBusy(true); await attempt(() => api.undoSuper(action.id)); setBusy(false); focusRow(document, action.id); };
  const KindIcon = KIND_ICON[decisionKind(action.tool)];
  // Under the step: when, how it came about when that is worth saying, then why. The why truncates; the rest never does.
  const origin = [...decisionOrigin(action), ...(undone ? [`undone ${shortWhen(action.undoneAt!, now)}`] : [])];
  return (
    <PanelRow
      id={action.id}
      lead={<KindIcon className="size-3.5" strokeWidth={1.6} />}
      title={<span className="line-clamp-2">{summary}</span>}
      label={`${summary}${undone ? ', undone' : ''}, ${fullTime(action.at)}`}
      dim={undone}
      sub={<>
        <time className="shrink-0" dateTime={new Date(action.at).toISOString()}>{shortWhen(action.at, now)}</time>
        {origin.map(word => <span key={word} className="shrink-0">· {word}</span>)}
        {action.why ? <span className="min-w-0 truncate">· {action.why}</span> : null}
      </>}
      actions={undoable ? <RowAction label={`Undo: ${summary}`} busy={busy} onClick={() => void undo()}>{busy ? 'Undoing…' : 'Undo'}</RowAction> : undefined}
      expanded={expanded}
      onOpen={onToggle}
      menuLabel={`Decision: ${summary}`}
      menu={close => (
        <>
          <MenuRow icon={expanded ? ChevronUp : ChevronDown} title={expanded ? 'Close' : 'Open'} shortcut="Enter" onSelect={() => { close(); onToggle(); }} />
          <MenuRow icon={Undo2} title="Undo" disabled={!undoable || busy} onSelect={() => { close(); void undo(); }} />
          <MenuDivider />
          <MenuRow icon={Copy} title="Copy summary" onSelect={() => { close(); void copyText(action.summary, 'the summary'); }} />
        </>
      )}
    >
      <p className="whitespace-pre-wrap break-words">{action.summary}</p>
      {action.why ? <p className="mt-1 text-content/50">Why: {action.why}</p> : null}
      {action.undo?.kind === 'reverse' ? <p className="mt-1 text-content/50">Undo hands this back to an agent: {action.undo.how}</p> : null}
      {action.noUndo ? <p className="mt-1 text-content/50">No undo: {action.noUndo}</p> : null}
      {action.gated?.length ? <p className="mt-1 text-content/50">It mentions {action.gated.join(', ')}, handed on as a task: the usual checks before such a step did not run, only the shared-history rule.</p> : null}
      <p className="mt-1 text-[11px] text-content/40">{fullTime(action.at)}{undone ? ` · undone ${fullTime(action.undoneAt!)}` : ''}</p>
      {undoable ? <div className="mt-2 flex gap-1.5"><DetailButton busy={busy} onClick={() => void undo()}>{busy ? 'Undoing…' : 'Undo'}</DetailButton></div> : null}
    </PanelRow>
  );
}

function AnswerItem({ ask, now, expanded, onToggle }: { ask: SuperAsk; now: number; expanded: boolean; onToggle: () => void }) {
  const answer = ask.dismissed ? 'Put aside' : ask.answer ?? '';
  return (
    <PanelRow
      id={ask.id}
      lead={<Chatting className="size-3.5" strokeWidth={1.6} />}
      title={<span className="line-clamp-2">{ask.question}</span>}
      label={`It asked: ${ask.question}. You answered: ${answer}, ${fullTime(ask.answeredAt!)}`}
      sub={<><time className="shrink-0" dateTime={new Date(ask.answeredAt!).toISOString()}>{shortWhen(ask.answeredAt!, now)}</time><span className="min-w-0 truncate">· you answered: {answer}</span></>}
      expanded={expanded}
      onOpen={onToggle}
      menuLabel={`Answer: ${ask.question}`}
      menu={close => (
        <>
          <MenuRow icon={expanded ? ChevronUp : ChevronDown} title={expanded ? 'Close' : 'Open'} shortcut="Enter" onSelect={() => { close(); onToggle(); }} />
          <MenuRow icon={Copy} title="Copy question and answer" onSelect={() => { close(); void copyText(`${ask.question}\n${answer}`, 'the question and answer'); }} />
        </>
      )}
    >
      <p className="whitespace-pre-wrap break-words">{ask.question}</p>
      {ask.detail ? <p className="mt-1 text-content/50">{ask.detail}</p> : null}
      <p className="mt-1">Your answer: <span className="text-content">{answer}</span></p>
      <p className="mt-1 text-[11px] text-content/40">{fullTime(ask.answeredAt!)}</p>
    </PanelRow>
  );
}

/** Issues are one line; line breaks typed or pasted become spaces. */
const oneLine = (value: string) => value.replace(/[\r\n]+/g, ' ');


/** A one-line composer: Enter adds, Escape closes. Opened by +. */
export function Composer({ placeholder, label, onAdd, onClose, children }: { placeholder: string; label: string; onAdd: (text: string) => Promise<boolean>; onClose: () => void; children?: ReactNode }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const add = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    const ok = await onAdd(text.trim());
    setBusy(false);
    if (ok) setText('');
  };
  return (
    <div className="mx-2.5 mb-1.5 rounded-lg border border-content/12 px-2 py-1.5 font-sans" onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); } }}>
      <input
        autoFocus
        aria-label={label}
        value={text}
        maxLength={500}
        // Never disabled while adding: Chromium blurs a disabled field, and focus must stay for the next one.
        aria-busy={busy || undefined}
        readOnly={busy}
        onChange={e => setText(oneLine(e.target.value))}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void add(); } }}
        placeholder={placeholder}
        className="h-6 w-full bg-transparent text-[12.5px] text-content outline-none placeholder:text-content/40"
      />
      <div className="mt-1 flex items-center gap-1.5 text-[11px] text-content/45">
        {children}
        <span className="ml-auto inline-flex items-center gap-1"><Kbd spec="Enter" quiet /> add <Kbd spec="Escape" quiet /> close</span>
      </div>
    </div>
  );
}

/**
 * The issues backlog (ACH-D37): what you want done, in order. Open issues by status (needs you, in
 * progress, queued), then Done folded at the end; + opens a one-line composer. An issue opens on the
 * Issues page, selected (showIssueInList, ACH-D52); renaming, moving, status, priority and remove
 * are in its menu and, on hover, its icons.
 */
export function IssuesView() {
  const issues = useApp(s => s.snapshot?.super.issues);
  const projects = useApp(s => s.snapshot?.projects) ?? [];
  const [filter, setFilter] = useState<IssuesFilter>('open');
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [projectId, setProjectId] = useState('');
  const [showDone, setShowDone] = useState(false);
  const [filters, setFilters] = useState<IssueFilters>({});
  const [filterMenu, setFilterMenu] = useState<{ anchor: HTMLElement | null; start?: IssueProperty; opener: Element | null } | null>(null);
  const agents = useApp(s => s.snapshot?.agents);
  const now = useNow();
  const today = localDay(now);
  const names: IssueNames = { agent: id => agents?.find(a => a.id === id)?.name, project: id => projects.find(p => p.id === id)?.name };
  // The Filter menu's properties narrow the list first; search and the Open and Done views then apply.
  const kept = (issues ?? []).filter(g => matchesFilters(g, filters, today));
  const { counts, open: sections, done } = issueGroups(kept, filter, query);
  const ordered = sections.flatMap(s => s.items);
  // The board overview (ACH-134, ACH-D168): a picked count lists exactly its issues, in place of the sections.
  const overview = useOverviewPick(issues, agents, now);
  const picked = overview.picked;
  // The backlog's own order, for moving: positions are among all open issues, not a search's.
  // A picked count is not the backlog's order, so its rows do not move.
  const backlog = (issues ?? []).filter(isOpenIssue).sort((a, b) => a.order - b.order);
  const moves = picked ? new Map<string, { up: number | null; down: number | null }>() : issueMoves(sections, backlog);
  const root = useRef<HTMLDivElement>(null);
  const doneShown = filter === 'done' || showDone || Boolean(query.trim());
  // The rows on screen, in order: where focus goes when one is removed.
  const shownIds = (picked ? picked.items : [...ordered, ...(doneShown ? done : [])]).map(g => g.id);
  // The issue on the Issues page (or in its own tab), in front: its row shows as selected.
  const shown = shownIssueId(useLayout());
  const item = (issue: SuperIssue) => (
    <IssueItem key={issue.id} issue={issue} today={today} selected={issue.id === shown} moves={moves.get(issue.id) ?? { up: null, down: null }} onRemoved={() => focusRow(root.current, focusAfterRemoval(shownIds, issue.id))} onSettled={() => focusRow(root.current, issue.id)} />
  );
  const closeAdd = () => { setAdding(false); focusAdd(root.current); };
  const filterButton = () => root.current?.querySelector<HTMLElement>('[data-issues-filter]') ?? null;
  // Closing the Filter menu gives focus back to what had it (else the button), so F still works.
  const closeFilter = () => { restoreFocus(filterMenu?.opener ?? null, filterButton()); setFilterMenu(null); };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (isPageKey(e) && e.key === 'f' && !e.shiftKey) { e.preventDefault(); setFilterMenu({ anchor: filterButton(), opener: document.activeElement }); }
  };
  return (
    <div ref={root} onKeyDown={onKeyDown} className="flex min-h-0 flex-1 flex-col font-sans">
      <PanelToolbar
        query={query}
        onQuery={setQuery}
        searchLabel="Search issues"
        filter={{ label: 'Show', value: filter, onChange: setFilter, options: [{ value: 'open', label: 'Open', count: counts.open }, { value: 'done', label: 'Done', count: counts.done }] }}
        onAdd={() => setAdding(a => !a)}
        addLabel="Add an issue"
      >
        <button type="button" data-issues-filter aria-label="Filter" title="Filter (F)" aria-haspopup="dialog" aria-expanded={Boolean(filterMenu)} onClick={e => (filterMenu ? closeFilter() : setFilterMenu({ anchor: e.currentTarget, opener: document.activeElement }))} className={`relative grid size-[26px] shrink-0 place-items-center rounded-[7px] transition-colors hover:bg-content/5 hover:text-content ${activeFilters(filters).length ? 'text-content' : 'text-content/50'}`}>
          <ListFilter className="size-3.5" strokeWidth={1.75} />
        </button>
      </PanelToolbar>
      <BoardOverview issues={issues ?? []} agents={agents ?? []} now={now} value={overview.kind} onChange={overview.pick} />
      <FilterChips filters={filters} names={names} onChange={setFilters} onEdit={(property, el) => setFilterMenu({ anchor: el, start: property, opener: document.activeElement })} />
      {filterMenu ? (
        <FilterMenu key={filterMenu.start ?? 'all'} anchor={filterMenu.anchor} start={filterMenu.start} issues={issues ?? []} filters={filters} onChange={setFilters} names={names} today={today} onClose={closeFilter} />
      ) : null}
      {adding ? (
        <Composer placeholder="Add an issue for the SuperAgent" label="New issue" onClose={closeAdd} onAdd={async text => Boolean(await attempt(() => api.addIssue({ text, projectId: projectId || null })))}>
          <select aria-label="Project" value={projectId} onChange={e => setProjectId(e.target.value)} className="h-5 max-w-40 truncate rounded bg-content/5 px-1 text-[11px] text-content/65 outline-none">
            <option value="">Any project</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </Composer>
      ) : null}
      <PanelList label="Issues">
        {picked ? (
          <section aria-label={picked.heading}>
            <PanelSection label={picked.heading} count={picked.items.length} />
            {picked.items.map(item)}
          </section>
        ) : <>
          {filter === 'open' && !ordered.length && !query.trim() ? (
            <PanelEmpty icon={<CircleDot strokeWidth={1.5} />} title="No open issues" action={<DetailButton onClick={() => setAdding(true)}>Add issue</DetailButton>}>The SuperAgent works through issues top down, giving each to a free agent.</PanelEmpty>
          ) : null}
          {sections.map(s => (
            <section key={s.key} aria-label={s.label}>
              <PanelSection label={s.label} count={s.items.length} />
              {s.items.map(item)}
            </section>
          ))}
          {done.length ? (
            <section aria-label="Done">
              {filter === 'done' ? <PanelSection label="Done" count={done.length} /> : <PanelSection label="Done" count={done.length} folded={!doneShown} onToggle={() => setShowDone(v => !v)} />}
              {doneShown ? done.map(item) : null}
            </section>
          ) : null}
          {query.trim() && !ordered.length && !done.length ? <PanelEmpty icon={<SearchIcon strokeWidth={1.5} />} title={`No issues about "${query.trim()}"`} /> : null}
        </>}
        {!picked && filter === 'done' && !done.length && !query.trim() ? <PanelEmpty icon={<CheckCircle strokeWidth={1.5} />} title="No done issues yet">Issues the SuperAgent or you mark done show here, newest first.</PanelEmpty> : null}
      </PanelList>
    </div>
  );
}

function IssueItem({ issue, today, selected, moves, onRemoved, onSettled }: { issue: SuperIssue; today: string; /** On the Issues page, in front. */ selected: boolean; moves: { up: number | null; down: number | null }; onRemoved: () => void; /** After a change that can move the row: focus it again. */ onSettled: () => void }) {
  const project = useApp(s => s.snapshot?.projects.find(p => p.id === issue.projectId));
  const agent = useApp(s => (issue.agentId ? s.snapshot?.agents.find(a => a.id === issue.agentId) : undefined));
  // ACH-131 (ACH-D167): the claim and the open issues that block this one, as on the Issues page.
  const claim = issue.claim;
  const claimer = useApp(s => (claim ? s.snapshot?.agents.find(a => a.id === claim.agentId) : undefined));
  const all = useApp(s => s.snapshot?.super.issues);
  const blockers = openBlockers(all ?? [], issue);
  const now = useNow();
  // The marks sit inside the row's button, and the row's actions take their place on hover and focus,
  // so here they are words in the row's label (its aria-label and tooltip), not hover cards.
  const claimText = claimer ? claimWords(issue, claimer.name, now) : null;
  const blockText = blockedWords(blockers);
  // ACH-134 (ACH-D168): Retry on a failed issue, Release on a stalled claim, Cancel on a running one,
  // each only once the server serves its route (the snapshot's `issueActions`; none before it).
  const served = useApp(s => issueActionsOf(s.snapshot?.super));
  // An owner at work (a turn running, not stuck) is never stalled: its row offers Cancel, not Release.
  const ownerWorking = useApp(s => Boolean(claim && ownerAtWork(s.snapshot?.agents.find(a => a.id === claim.agentId), now)));
  const offers = rowOffers(issue, now, served, new Set(ownerWorking && claim ? [claim.agentId] : []));
  const [editing, setEditing] = useState(false);
  // Edit renames: the title, one line. The description (Markdown, many lines) is edited in the issue view.
  const [title, setTitle] = useState(issue.title);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // Remove armed from the menu shows its confirm under the row (the row's hover actions are not in view then).
  const [confirmInline, setConfirmInline] = useState(false);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const [focusConfirm, setFocusConfirm] = useState(false);
  // The confirm disarms after a few seconds, unless it has focus (someone is about to press it).
  useEffect(() => {
    if (!confirming) return;
    const timer = setInterval(() => { if (!keepArmed(document.activeElement === confirmButton.current)) { setConfirming(false); setConfirmInline(false); } }, 4000);
    return () => clearInterval(timer);
  }, [confirming]);
  // Armed from the menu: once the row is open and the menu has gone, focus the confirm.
  useEffect(() => {
    if (!focusConfirm || !confirming) return;
    // After the menu's own focus restore (a frame), so that one finds focus already placed and keeps it.
    const timer = setTimeout(() => { confirmButton.current?.focus(); setFocusConfirm(false); }, 50);
    return () => clearTimeout(timer);
  }, [focusConfirm, confirming]);
  const armFromMenu = () => {
    setConfirming(true);
    setConfirmInline(true);
    setFocusConfirm(true);
  };
  const named = `${issue.key} "${issue.title.length > 60 ? `${issue.title.slice(0, 59)}…` : issue.title}"`;
  const run = async (action: () => Promise<unknown>) => { setBusy(true); const ok = await attempt(action); setBusy(false); return ok; };
  const save = async () => { if (!busy && title.trim() && await run(() => api.updateIssue(issue.id, { title: title.trim() }))) { setEditing(false); onSettled(); } };
  const done = !isOpenIssue(issue);
  const edit = () => { setTitle(issue.title); setEditing(true); };
  // The row unfolds only to rename it or to confirm a removal from the menu, never to show details:
  // a click, Enter or Open shows the issue on the Issues page, selected (showIssueInList, ACH-D52).
  const inline = editing || (confirming && confirmInline);
  const moveTo = (to: number | null) => { if (to !== null && !busy) void run(() => api.moveIssue(issue.id, to)).then(onSettled); };
  // Removed: say so, and where the undo is (the removal is in Decisions with Undo, ACH-D50).
  const removeNow = async () => { if (await run(() => api.removeIssue(issue.id))) { onRemoved(); toast(`Removed ${issue.key}. Undo it in Decisions.`, 'info'); } };
  const remove = <RowAction label={`Confirm removing ${named}`} busy={busy} onClick={() => void removeNow()}><span className="text-danger">Remove?</span></RowAction>;
  const act = (action: IssueAction) => { if (!busy) void run(() => api.issueAction(issue.id, action)).then(ok => { if (ok) onSettled(); }); };
  return (
    <PanelRow
      id={issue.id}
      selected={selected}
      lead={<StatusIcon status={issue.status} />}
      title={issue.title}
      label={`${issue.key} ${ISSUE_STATUS_LABEL[issue.status]}: ${issue.title}${issue.priority !== 'none' ? `, ${ISSUE_PRIORITY_LABEL[issue.priority]} priority` : ''}${issue.dueDate ? `, due ${issue.dueDate}` : ''}${claimText ? `, ${claimText}` : agent ? `, with ${agent.name}` : issue.forUser ? ', with you' : ''}${blockText ? `, ${blockText}` : ''}${project ? `, ${project.name}` : ''}`}
      dim={done}
      meta={(
        <>
          {issue.priority !== 'none' ? <PriorityMark priority={issue.priority} /> : null}
          {issue.dueDate ? <DueDate dueDate={issue.dueDate} today={today} /> : null}
          {blockText ? <span data-mark="blocked" className="flex"><Route className="size-3" strokeWidth={1.75} /></span> : null}
          {claimText && claimer ? <span data-mark="claim" className="flex"><AgentAvatar agent={claimer} animate={false} className="size-3.5" /></span>
            : agent ? <AgentAvatar agent={agent} animate={false} className="size-3.5" /> : issue.forUser ? <WhoAvatar name="You" className="size-3.5" /> : null}
          {project ? <span className="font-mono text-[10.5px]">{project.code ?? project.name}</span> : null}
        </>
      )}
      actions={confirming ? remove : (
        <>
          {offers.includes('retry') ? <RowAction label={`Retry ${named}: back to Todo`} busy={busy} onClick={() => act('retry')}>Retry</RowAction> : null}
          {offers.includes('release') ? <RowAction label={`Release ${named}: back to Todo, for any agent`} busy={busy} onClick={() => act('release')}>Release</RowAction> : null}
          {offers.includes('cancel') ? <RowAction label={`Cancel ${named}`} busy={busy} onClick={() => act('cancel')}>Cancel</RowAction> : null}
          {!done ? <RowIcon icon={ChevronUp} label={`Move ${named} up`} disabled={moves.up === null} busy={busy} onClick={() => moveTo(moves.up)} /> : null}
          {!done ? <RowIcon icon={ChevronDown} label={`Move ${named} down`} disabled={moves.down === null} busy={busy} onClick={() => moveTo(moves.down)} /> : null}
          <RowIcon icon={Pencil} label={`Edit the title of ${named}`} busy={busy} onClick={edit} />
          <RowIcon icon={Trash2} label={`Remove ${named}`} busy={busy} onClick={() => setConfirming(true)} />
        </>
      )}
      expanded={inline ? true : undefined}
      onOpen={() => showIssueInList(issue.id)}
      menuLabel={`Issue ${named}`}
      menu={close => (
        <>
          <MenuRow icon={Maximize2} title="Open" shortcut="Enter" onSelect={() => { close(); showIssueInList(issue.id); }} />
          <MenuRow icon={Pencil} title="Edit title" onSelect={() => { close(); edit(); }} />
          {!done ? (
            <>
              <MenuRow icon={ChevronUp} title="Move up" disabled={busy || moves.up === null} onSelect={() => { close(); moveTo(moves.up); }} />
              <MenuRow icon={ChevronDown} title="Move down" disabled={busy || moves.down === null} onSelect={() => { close(); moveTo(moves.down); }} />
            </>
          ) : null}
          <MenuDivider />
          <StatusPriorityRows issue={issue} close={close} onChanged={onSettled} />
          <MenuRow icon={Copy} title={`Copy ${issue.key}`} onSelect={() => { close(); void copyText(issue.key, issue.key); }} />
          <MenuDivider />
          <MenuRow icon={Trash2} title="Remove…" danger disabled={busy} onSelect={() => { close(); armFromMenu(); }} />
        </>
      )}
    >
      {editing ? (
        <div className="flex flex-col gap-1.5" onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(false); } }}>
          <input
            autoFocus
            aria-label={`Title of ${named}`}
            value={title}
            maxLength={ISSUE_TITLE_MAX}
            onChange={e => setTitle(oneLine(e.target.value))}
            onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void save(); } }}
            className={`${INPUT} text-[12.5px]`}
          />
          <div className="flex justify-end gap-1.5">
            <TextButton onClick={() => setEditing(false)}>Cancel</TextButton>
            <button type="button" className={PRIMARY} disabled={!title.trim()} aria-busy={busy || undefined} onClick={() => void save()}>Save</button>
          </div>
        </div>
      ) : null}
      {confirming && confirmInline ? (
        <div className="flex items-center justify-end gap-1.5">
          <TextButton onClick={() => { setConfirming(false); setConfirmInline(false); }}>Cancel</TextButton>
          <DetailButton ref={confirmButton} danger label={`Confirm removing ${named}`} busy={busy} onClick={() => void removeNow()}>Remove?</DetailButton>
        </div>
      ) : null}
    </PanelRow>
  );
}

/**
 * Scheduled routines (ACH-77, ACH-D107, on ACH-D37's list): what the SuperAgent does on its own at
 * set times. A proposal waits for you first, shown open with what it would do and why; each routine
 * says its schedule in words and when it last ran, and has a switch. + opens the form, which Edit
 * uses too. Each run becomes an update at its time, within the wake limits and the daily budget.
 */
export function RoutinesView() {
  const routines = useApp(s => s.snapshot?.super.routines);
  const now = useNow();
  const [query, setQuery] = useState('');
  // The form under the toolbar: adding ('new'), or editing the routine with this id.
  const [form, setForm] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const groups = routineGroups(routines, query);
  const proposals = groups.find(g => g.key === 'proposed')?.items ?? [];
  const own = groups.find(g => g.key === 'own')?.items ?? [];
  const root = useRef<HTMLDivElement>(null);
  const shownIds = own.map(r => r.id);
  const editing = form && form !== 'new' ? routines?.find(r => r.id === form) : undefined;
  const closeForm = () => { const id = form; setForm(null); if (id && id !== 'new') focusRow(root.current, id); else focusAdd(root.current); };
  return (
    <div ref={root} className="flex min-h-0 flex-1 flex-col font-sans">
      <PanelToolbar query={query} onQuery={setQuery} searchLabel="Search routines" onAdd={() => setForm(f => (f === 'new' ? null : 'new'))} addLabel="Add a routine" />
      {form === 'new' || editing ? <RoutineForm key={form} routine={editing} onClose={closeForm} /> : null}
      <PanelList label="Routines">
        {proposals.length ? (
          <section aria-label="Waiting for you" data-routine-proposals>
            <PanelSection label="Waiting for you" count={proposals.length} />
            {proposals.map(r => <RoutineProposal key={r.id} routine={r} now={now} onConfirmed={() => focusRow(root.current, r.id)} onRejected={() => focusRow(root.current, shownIds[0] ?? null)} />)}
          </section>
        ) : null}
        {own.length ? (
          <section aria-label="Routines">
            <PanelSection label="Routines" count={own.length} />
            {own.map(r => <RoutineItem key={r.id} routine={r} now={now} expanded={open === r.id} onToggle={() => setOpen(o => (o === r.id ? null : r.id))} onEdit={() => setForm(r.id)} onRemoved={() => focusRow(root.current, focusAfterRemoval(shownIds, r.id))} onSettled={() => focusRow(root.current, r.id)} />)}
          </section>
        ) : null}
        {!groups.length ? (
          query.trim() ? <PanelEmpty icon={<SearchIcon strokeWidth={1.5} />} title={`No routines about "${query.trim()}"`} />
            : form !== 'new' ? <PanelEmpty icon={<Clock strokeWidth={1.5} />} title="No routines yet" action={<DetailButton onClick={() => setForm('new')}>Add routine</DetailButton>}>Things the SuperAgent does on a schedule, such as a morning CI check.</PanelEmpty> : null
        ) : null}
        <p data-routines-note className="px-1.5 pt-3 text-[11.5px] leading-relaxed text-content/40">Routines run within your wake limits and daily budget.</p>
      </PanelList>
    </div>
  );
}

/** Add a routine, or change one (ACH-77: Edit uses the same form). Flat fields, no box. */
function RoutineForm({ routine, onClose }: { routine?: SuperRoutine; onClose: () => void }) {
  const projects = useApp(s => s.snapshot?.projects) ?? [];
  const [name, setName] = useState(routine?.name ?? '');
  const [instruction, setInstruction] = useState(routine?.instruction ?? '');
  const [projectId, setProjectId] = useState(routine?.projectId ?? '');
  const [kind, setKind] = useState<RoutineSchedule['kind']>(routine?.schedule.kind ?? 'daily');
  const [at, setAt] = useState(routine?.schedule.kind === 'daily' ? routine.schedule.at : '09:00');
  const [hours, setHours] = useState(routine?.schedule.kind === 'every' ? String(routine.schedule.hours) : '6');
  const [busy, setBusy] = useState(false);
  const ready = Boolean(name.trim() && instruction.trim()) && (kind === 'daily' ? /^\d{1,2}:\d{2}$/.test(at) : Number(hours) >= 1 && Number(hours) <= 168);
  const save = async () => {
    if (!ready || busy) return;
    setBusy(true);
    const schedule: RoutineSchedule = kind === 'daily' ? { kind, at } : { kind, hours: Math.trunc(Number(hours)) };
    const body = { name: name.trim(), instruction: instruction.trim(), projectId: projectId || null, schedule };
    const ok = await attempt(() => (routine ? api.updateRoutine(routine.id, body) : api.addRoutine(body)));
    setBusy(false);
    if (ok) { if (!routine) { setName(''); setInstruction(''); } onClose(); }
  };
  const field = 'h-6 rounded-md border border-content/12 bg-transparent px-1.5 text-[12px] text-content/75 outline-none';
  const text = 'w-full rounded-[7px] bg-content/5 px-2 text-[12.5px] text-content outline-none placeholder:text-content/40';
  return (
    <div data-routine-form={routine?.id ?? 'new'} className="flex flex-col gap-1.5 px-3 pb-2.5 pt-1 font-sans" onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); } }}>
      <input autoFocus aria-label="Routine name" value={name} maxLength={80} onChange={e => setName(e.target.value)} placeholder="Name, for example Morning CI check" className={`${text} h-7`} />
      <textarea aria-label="What the SuperAgent should do" value={instruction} rows={routine ? 3 : 2} maxLength={1000} onChange={e => setInstruction(e.target.value)} placeholder="What the SuperAgent should do each time" className={`${text} resize-y py-1.5 leading-5`} />
      <div className="flex flex-wrap items-center gap-1.5">
        <select aria-label="How often" value={kind} onChange={e => setKind(e.target.value as RoutineSchedule['kind'])} className={field}>
          <option value="daily">Daily at</option>
          <option value="every">Every</option>
        </select>
        {kind === 'daily'
          ? <input type="time" aria-label="Time" value={at} onChange={e => setAt(e.target.value)} className={`${field} w-24`} />
          : <><input type="number" aria-label="Hours" min={1} max={168} value={hours} onChange={e => setHours(e.target.value)} className={`${field} w-14`} /><span className="text-[12px] text-content/45">hours</span></>}
        <select aria-label="Project" value={projectId} onChange={e => setProjectId(e.target.value)} className={`${field} min-w-24 flex-1 truncate`}>
          <option value="">Any project</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </div>
      <div className="flex items-center justify-end gap-1.5">
        <TextButton onClick={onClose}>Cancel</TextButton>
        <button type="button" className={PRIMARY} disabled={!ready || busy} onClick={() => void save()}>{routine ? (busy ? 'Saving…' : 'Save') : busy ? 'Adding…' : 'Add'}</button>
      </div>
    </div>
  );
}

/** A routine the SuperAgent proposed, shown open: what it would do, why, when, and Confirm and Reject always there (ACH-77). */
function RoutineProposal({ routine, now, onConfirmed, onRejected }: { routine: SuperRoutine; now: number; onConfirmed: () => void; onRejected: () => void }) {
  const project = useApp(s => s.snapshot?.projects.find(p => p.id === routine.projectId));
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>) => { if (busy) return false; setBusy(true); const ok = await attempt(action); setBusy(false); return ok; };
  const named = `"${routine.name}"`;
  const ago = compactAgo(routine.createdAt, now);
  return (
    <div data-routine-proposal={routine.id} className="px-1.5 pb-2.5 pt-1.5">
      <div className="flex items-start gap-2">
        <span aria-hidden className="mt-0.5 grid w-4 shrink-0 place-items-center text-warning"><Clock className="size-3.5" strokeWidth={1.6} /></span>
        <span className="min-w-0 flex-1">
          <span className="block break-words text-[12.5px] font-medium text-content">{routine.name}</span>
          <span className="mt-px block text-[11px] leading-normal text-content/45">The SuperAgent proposed this {ago === 'now' ? 'just now' : `${ago} ago`}. It does not run until you confirm.</span>
        </span>
      </div>
      <div className="pl-6 text-[12px] leading-relaxed">
        <p className="mt-1.5 whitespace-pre-wrap break-words text-content/75">{routine.instruction}</p>
        {routine.why ? <p className="mt-1.5 break-words text-content/50">Why: {routine.why}</p> : null}
        <p className="mt-1.5 text-content/50">{scheduleLabel(routine.schedule)} · {project ? project.name : 'Any project'}</p>
        <div className="mt-2.5 flex gap-1.5">
          <DetailButton busy={busy} label={`Confirm ${named}`} onClick={() => void run(() => api.updateRoutine(routine.id, { confirm: true })).then(ok => { if (ok) onConfirmed(); })}>Confirm</DetailButton>
          <DetailButton danger busy={busy} label={`Reject ${named}`} onClick={() => void run(() => api.removeRoutine(routine.id)).then(ok => { if (ok) onRejected(); })}>Reject</DetailButton>
        </div>
      </div>
    </div>
  );
}

function RoutineItem({ routine, now, expanded, onToggle, onEdit, onRemoved, onSettled }: { routine: SuperRoutine; now: number; expanded: boolean; onToggle: () => void; onEdit: () => void; onRemoved: () => void; onSettled: () => void }) {
  const project = useApp(s => s.snapshot?.projects.find(p => p.id === routine.projectId));
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>) => { setBusy(true); const ok = await attempt(action); setBusy(false); return ok; };
  const named = `"${routine.name}"`;
  const on = routine.enabled;
  const when = routineWhen(routine, now);
  const remove = () => busy ? undefined : void run(() => api.removeRoutine(routine.id)).then(ok => { if (ok) onRemoved(); });
  const flip = () => { if (!busy) void run(() => api.updateRoutine(routine.id, { enabled: !on })).then(onSettled); };
  return (
    <PanelRow
      id={routine.id}
      lead={on ? <Clock className="size-3.5" strokeWidth={1.6} /> : <Pause className="size-3.5 text-content/35" strokeWidth={1.6} />}
      title={routine.name}
      label={`${routine.name}, ${scheduleLabel(routine.schedule)}${project ? `, ${project.name}` : ''}, ${on ? when.last : `off, ${when.last}`}`}
      dim={!on}
      sub={<><span className="shrink-0">{when.schedule}</span><span className="min-w-0 truncate">· {[when.last, when.next].filter(Boolean).join(' · ')}</span></>}
      actions={<Toggle label={`${on ? 'Turn off' : 'Turn on'} ${named}`} on={on} disabled={busy} onChange={flip} />}
      expanded={expanded}
      onOpen={onToggle}
      menuLabel={`Routine ${named}`}
      menu={close => (
        <>
          <MenuRow icon={expanded ? ChevronUp : ChevronDown} title={expanded ? 'Close' : 'Open'} shortcut="Enter" onSelect={() => { close(); onToggle(); }} />
          <MenuRow icon={on ? Pause : Play} title={on ? 'Turn off' : 'Turn on'} disabled={busy} onSelect={() => { close(); flip(); }} />
          <MenuRow icon={Pencil} title="Edit" disabled={busy} onSelect={() => { close(); onEdit(); }} />
          <MenuDivider />
          <MenuRow icon={Trash2} title="Remove" danger disabled={busy} onSelect={() => { close(); remove(); }} />
        </>
      )}
    >
      <p className="whitespace-pre-wrap break-words">{routine.instruction}</p>
      <p className="mt-1 text-[11px] text-content/40">{scheduleLabel(routine.schedule)} · {project ? project.name : 'Any project'} · {on ? [when.last, when.next].filter(Boolean).join(' · ') : 'off'}</p>
      <div className="mt-2 flex gap-1.5">
        <DetailButton busy={busy} onClick={onEdit}>Edit</DetailButton>
        <DetailButton danger busy={busy} onClick={remove}>Remove</DetailButton>
      </div>
    </PanelRow>
  );
}

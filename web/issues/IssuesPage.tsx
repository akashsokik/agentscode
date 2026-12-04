import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { isOpenIssue, ISSUE_STATUS_LABEL } from '../../shared/issues.ts';
import type { IssueStatus } from '../../shared/types.ts';
import { api } from '../api.ts';
import { CircleDashed, ListFilter, Plus, SlidersHorizontal } from '../mono/icons.tsx';
import type { PopoverAnchor } from '../mono/Popover.tsx';
import { Segmented } from '../mono/settings.tsx';
import { PaneFrame, type PaneChrome } from '../panes/PaneFrame.tsx';
import { Composer } from '../panes/SuperPanel.tsx';
import { attempt, useApp } from '../store.ts';
import { Empty, HeaderButton, Loading } from '../ui/common.tsx';
import { InboxFilterTabs, InboxGroup, InboxLayout, InboxList, InboxSearch } from '../ui/Inbox.tsx';
import { DetailButton } from '../ui/PanelList.tsx';
import { useNow } from '../ui/useNow.ts';
import { DisplayMenu, FilterChips, FilterMenu } from './IssueFilters.tsx';
import { IssueCard, IssueInboxDetail } from './IssueInbox.tsx';
import { BoardOverview, useOverviewPick } from './BoardOverview.tsx';
import { IssueBoard } from './IssueBoard.tsx';
import { restoreFocus } from './issueParts.tsx';
import { propertyKey } from './view/issueViewModel.ts';
import type { PropertySidebarHandle } from './view/PropertySidebar.tsx';
import { showIssueInList } from './openIssue.ts';
import { isPageKey } from './pageKeys.ts';
import { agentDisplayName } from '../agentName.ts';
import { takeAddIssue, useAddIssueRequest } from './addIssueRequest.ts';
import {
  activeFilters, boardColumns, displayedIssues, inView, ISSUE_VIEWS, issuesPage, localDay, neighbourAfterLeaving, readDisplay, revealIssue, saveDisplay, issueToShow,
  type IssueFilters, type IssueNames, type IssueProperty, type IssuesDisplay, type IssuesLayout, type IssuesViewName,
} from './issuesView.ts';

// The Issues page (ACH-D42, ACH-D43): every issue across the projects, in the views All, Active,
// Backlog and Mine, with Filter (F) and its chips and Display (Shift+V). Laid out like Comms on the
// shared web/ui/Inbox.tsx (ACH-D54): the list rail on the left, grouped by status, and the selected
// issue's detail on the right (IssueInbox.tsx, Ada's issue view pieces). A click, Enter or the arrow
// keys (and J/K) select an issue; nothing unfolds in place and nothing jumps to another tab.

const EMPTY_VIEW: Record<IssuesViewName, string> = {
  all: 'No issues yet.',
  active: 'Nothing is active. Issues past the backlog, from Todo to Needs you, show here.',
  backlog: 'The backlog is empty.',
  mine: 'Nothing is waiting on you. Issues assigned to you or needing you show here.',
};

export function IssuesPage({ chrome, issueId }: { chrome: PaneChrome; /** The selected issue (ACH-D54): picked in the list, or opened from the right panel. */ issueId?: string }) {
  const issues = useApp(s => s.snapshot?.super.issues);
  const agents = useApp(s => s.snapshot?.agents);
  const projects = useApp(s => s.snapshot?.projects);
  const now = useNow();
  const today = localDay(now);
  const [view, setView] = useState<IssuesViewName>('active');
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<IssueFilters>({});
  const [display, setDisplayState] = useState<IssuesDisplay>(() => readDisplay());
  const [adding, setAdding] = useState(false);
  /** A board column's add button: the status the new issue takes. */
  const [addTo, setAddTo] = useState<IssueStatus | null>(null);
  const [projectId, setProjectId] = useState('');
  // Each menu remembers what had focus when it opened, to give it back on close.
  const [filterMenu, setFilterMenu] = useState<{ anchor: PopoverAnchor; start?: IssueProperty; opener: Element | null } | null>(null);
  const [displayMenu, setDisplayMenu] = useState<{ anchor: PopoverAnchor; opener: Element | null } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // The palette's Add issue (ALL-3, ACH-209): the focused Issues pane takes the request, once.
  const addRequest = useAddIssueRequest();
  useEffect(() => {
    if (takeAddIssue(chrome.focused)) setAdding(true);
  }, [addRequest, chrome.focused]);
  // The header's buttons, found in the pane when a key or a closed menu needs them (they take no ref).
  const trigger = (name: 'filter' | 'display' | 'add') => root.current?.closest('section')?.querySelector<HTMLElement>(`[data-issues-${name}]`) ?? null;

  const names = useMemo<IssueNames>(() => ({
    agent: id => (agent => (agent ? agentDisplayName(agent, agents ?? []) : undefined))(agents?.find(a => a.id === id)),
    project: id => projects?.find(p => p.id === id)?.name,
  }), [agents, projects]);
  const page = issuesPage(issues, { view, filters, query, display }, names, today);
  // The board overview (ACH-134, ACH-D168): a picked count lists exactly its issues, under its heading.
  const overview = useOverviewPick(issues, agents, now);
  const groups = overview.picked ? [{ key: `overview-${overview.picked.kind}`, label: overview.picked.heading, items: overview.picked.items, closed: false }] : page.groups;
  // The list in order, for the keyboard and for the first-issue fallback, as Comms does.
  const listed = groups.flatMap(g => g.items);
  const listedIds = listed.map(g => g.id);
  const asked = issueId ? issues?.find(g => g.id === issueId) : undefined;
  // The issue the detail shows stays put while it is listed (ACH-23): a live update that reorders
  // the list never swaps it by itself (issuesView.ts issueToShow).
  const lastShown = useRef<string | undefined>(undefined);
  const shownId = issueToShow(listedIds, issueId, Boolean(asked), lastShown.current);
  const selected = shownId ? issues?.find(g => g.id === shownId) : undefined;
  const sidebar = useRef<PropertySidebarHandle>(null);
  // In a narrow pane, moving with the keyboard only highlights (the list stays); a click, Enter, or
  // an issue asked for from elsewhere opens the detail, as picking on purpose does in Comms.
  const [peek, setPeek] = useState(false);
  const movedTo = useRef<string | undefined>(undefined);
  const detailOpen = Boolean(asked) && !peek;
  const lastFocusedCard = useRef<string | undefined>(undefined);
  const focusCard = (id: string) => requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-inbox-id="${CSS.escape(id)}"], [data-board-card="${CSS.escape(id)}"] [data-card-face]`)?.focus({ preventScroll: false }));
  /**
   * Focus where the selection is: its card, or the detail when the card is hidden (a narrow pane
   * showing the detail), never a hidden element (Hal's audit, ACH-23).
   */
  const focusSelection = (id: string) => requestAnimationFrame(() => {
    const card = root.current?.querySelector<HTMLElement>(`[data-inbox-id="${CSS.escape(id)}"]`);
    if (card && card.offsetParent !== null) card.focus({ preventScroll: false });
    else root.current?.querySelector<HTMLElement>('[data-issue-detail]')?.focus({ preventScroll: true });
  });
  /** Select an issue on purpose (a click, Enter): the detail opens, in a narrow pane too. */
  const select = (id: string) => { movedTo.current = undefined; setPeek(false); showIssueInList(id); };
  /** Select without opening a narrow pane's detail (the arrows, J/K, a neighbour after a removal). */
  const highlight = (id: string) => { movedTo.current = id; showIssueInList(id); };
  /** Esc in the detail, or its Back: to the list, on the issue it showed. */
  // The issue stays selected (the right panel keeps marking it); only a narrow pane swaps back.
  const back = () => {
    setPeek(true);
    if (selected) focusCard(selected.id);
  };
  useEffect(() => { if (issueId && issueId !== movedTo.current) setPeek(false); }, [issueId]);
  // When the shown issue leaves the list on its own (removed, canceled out of the view), select its
  // neighbour; when the card that had focus left, focus its neighbour. Not when the view, filters,
  // search or overview count changed: that is the user narrowing the list.
  const listKey = JSON.stringify([view, filters, query, display, overview.kind]);
  const before = useRef<{ ids: string[]; key: string } | null>(null);
  useLayoutEffect(() => {
    const prev = before.current;
    before.current = { ids: listedIds, key: listKey };
    if (!prev || prev.key !== listKey) return;
    const was = lastShown.current;
    const next = was ? neighbourAfterLeaving(prev.ids, listedIds, was) : null;
    if (next) highlight(next);
    const focused = lastFocusedCard.current;
    const lost = !document.activeElement || document.activeElement === document.body;
    const nextFocus = focused && lost ? neighbourAfterLeaving(prev.ids, listedIds, focused) : null;
    if (nextFocus) focusCard(nextFocus);
    // Only when the list itself changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listedIds.join(' '), listKey]);
  useLayoutEffect(() => { lastShown.current = selected?.id; });
  // A new view, filter, search or overview count starts the list at its top, as MonoCode's inbox does.
  useEffect(() => {
    const scroller = root.current?.querySelector('ul[aria-label="Issues"]')?.parentElement;
    if (scroller) scroller.scrollTop = 0;
  }, [view, filters, query, overview.kind]);
  // An issue asked for (from the right panel, say): make sure its card shows, then focus it.
  useEffect(() => {
    if (!asked) return;
    // A picked overview count that leaves the issue out lets go, so its card shows.
    if (overview.picked && !overview.picked.items.some(g => g.id === asked.id)) overview.pick(null);
    const change = revealIssue(asked, { view, filters, query, display }, today);
    if (change?.view) setView(change.view);
    if (change?.filters) setFilters(change.filters);
    if (change?.query !== undefined) setQuery(change.query);
    focusSelection(asked.id);
    // Only when a different issue is asked for, not on every list change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issueId, Boolean(asked)]);
  const openCount = (issues ?? []).filter(isOpenIssue).length;
  const filtering = Boolean(query.trim() || activeFilters(filters).length);

  const setDisplay = (next: IssuesDisplay) => { setDisplayState(next); saveDisplay(next); };
  // List or Board (ACH-207, ACH-D186): kept with the Display options, so it lasts across restarts. The
  // board opens on its columns, not on the issue the list last showed.
  const setLayout = (layout: IssuesLayout) => { if (layout === 'board') setPeek(true); setDisplay({ ...display, layout }); };
  const board = display.layout === 'board';
  const picked = overview.picked ? new Set(overview.picked.items.map(g => g.id)) : null;
  const columns = board ? boardColumns(issues, { filters, display }, today).map(c => (picked ? { ...c, items: c.items.filter(g => picked.has(g.id)) } : c)) : [];
  const openFilter = (start?: IssueProperty, anchor: PopoverAnchor = trigger('filter')) => setFilterMenu({ anchor, start, opener: document.activeElement });
  const openDisplay = (anchor: PopoverAnchor) => setDisplayMenu({ anchor, opener: document.activeElement });
  const closeFilter = () => { restoreFocus(filterMenu?.opener ?? null, trigger('filter')); setFilterMenu(null); };
  const closeDisplay = () => { restoreFocus(displayMenu?.opener ?? null, trigger('display')); setDisplayMenu(null); };
  const closeAdd = () => { setAdding(false); setAddTo(null); trigger('add')?.focus(); };
  /** Add an issue; from a board column's add button, it then takes that column's status. */
  const addIssue = async (text: string) => {
    const before = new Set((issues ?? []).map(g => g.id));
    const state = await attempt(() => api.addIssue({ text, projectId: projectId || null }));
    if (!state) return false;
    const made = addTo ? state.issues.find(g => !before.has(g.id)) : undefined;
    if (made && addTo && made.status !== addTo) await attempt(() => api.updateIssue(made.id, { status: addTo }));
    return true;
  };
  /** The next issue up or down from the selected one, selected; its id, for the list to focus. */
  const move = (step: -1 | 1) => {
    const at = listed.findIndex(g => g.id === selected?.id);
    const next = listed[Math.max(0, Math.min(listed.length - 1, at + step))];
    if (next) { setPeek(true); highlight(next.id); }
    return next?.id;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!isPageKey(e)) return;
    if (e.key === 'f' && !e.shiftKey) { e.preventDefault(); openFilter(); return; }
    if (e.key === 'V' && e.shiftKey) { e.preventDefault(); openDisplay(trigger('display')); return; }
  };
  // J and K move the selection in the rail, as the arrow keys do (InboxLayout's onRailKeyDown).
  const onRailKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!isPageKey(e) || e.shiftKey) return;
    if (e.key === 'j' || e.key === 'k') {
      const id = move(e.key === 'j' ? 1 : -1);
      if (id) { e.preventDefault(); focusCard(id); }
      return;
    }
    // S, P, D and L work on the selected issue from the list too, as in its detail (ACH-23).
    const property = propertyKey(e, e.target);
    if (!property || !selected) return;
    e.preventDefault();
    // A narrow pane shows the detail first, so the picker opens on its row.
    if (!detailOpen) {
      select(selected.id);
      requestAnimationFrame(() => requestAnimationFrame(() => sidebar.current?.open(property)));
    } else sidebar.current?.open(property);
  };

  const title = (
    <span className="flex items-center gap-2">
      <CircleDashed className="size-3.5 text-content/55" strokeWidth={1.75} />
      <span className="text-content">Issues</span>
      {issues ? <span className="font-normal text-content/45">{openCount} open</span> : null}
    </span>
  );
  const actions = (
    <>
      <span className="flex shrink-0">
        <Segmented<IssuesLayout> label="Issues view" value={display.layout} onChange={setLayout} options={[{ value: 'list', label: 'List' }, { value: 'board', label: 'Board' }]} />
      </span>
      <HeaderButton data-issues-filter icon={ListFilter} label="Filter" title="Filter (F)" active={Boolean(filterMenu) || activeFilters(filters).length > 0} onClick={e => (filterMenu ? closeFilter() : openFilter(undefined, e.currentTarget))} />
      <HeaderButton data-issues-display icon={SlidersHorizontal} label="Display options" title="Display options (⇧V)" active={Boolean(displayMenu)} onClick={e => (displayMenu ? closeDisplay() : openDisplay(e.currentTarget))} />
      <HeaderButton data-issues-add icon={Plus} label="Add an issue" title="Add an issue" active={adding} onClick={() => (adding ? closeAdd() : (setAddTo(null), setAdding(true)))} />
    </>
  );

  const composer = adding ? (
    <Composer placeholder={addTo ? `Add an issue to ${ISSUE_STATUS_LABEL[addTo]}` : 'Add an issue'} label="New issue" onClose={closeAdd} onAdd={addIssue}>
      <select aria-label="Project" value={projectId} onChange={e => setProjectId(e.target.value)} className="h-5 max-w-40 truncate rounded bg-content/5 px-1 text-[11px] text-content/65 outline-none">
        <option value="">Any project</option>
        {(projects ?? []).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    </Composer>
  ) : null;

  const empty = overview.picked ? undefined : !page.shown
    ? (filtering && page.inView ? 'No issues match. Clear the search or the filters to see more.' : EMPTY_VIEW[view])
    : undefined;

  return (
    <PaneFrame chrome={chrome} title={title} actions={actions}>
      <div
        ref={root}
        onKeyDown={onKeyDown}
        onFocus={e => { const id = (e.target as HTMLElement).dataset?.inboxId; if (id) lastFocusedCard.current = id; }}
        className="flex min-h-0 flex-1 flex-col font-sans"
      >
        {!issues ? <Loading /> : !issues.length && !adding ? (
          <Empty icon={CircleDashed} title="No issues yet" action={<DetailButton onClick={() => setAdding(true)}>Add issue</DetailButton>}>
            Issues are what you want done. The SuperAgent works through them top down, giving each to a free agent.
          </Empty>
        ) : board ? (
          // The board (ACH-207): the overview line, filter chips and add row above the columns; a card
          // opens its issue's detail across the pane, and Back (or Esc) returns to the board.
          detailOpen && selected ? (
            <div className="flex min-h-0 flex-1"><IssueInboxDetail key={selected.id} issue={selected} issues={issues} now={now} sidebar={sidebar} onBack={back} /></div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="shrink-0 border-b border-stroke pt-1.5">
                <BoardOverview issues={issues} agents={agents ?? []} now={now} value={overview.kind} onChange={overview.pick} />
                <FilterChips filters={filters} names={names} onChange={setFilters} onEdit={(property, el) => openFilter(property, el)} />
                {composer}
              </div>
              <IssueBoard columns={columns} all={issues} display={display} now={now} onOpen={select} onAdd={status => { setAddTo(status); setAdding(true); }} />
            </div>
          )
        ) : (
          <InboxLayout
            detailOpen={detailOpen}
            onRailKeyDown={onRailKeyDown}
            toolbar={<>
              {/* Counts only where they need you (Mine), as the Pull requests rail: four labels fit the rail's width then. */}
              <InboxFilterTabs label="View" options={ISSUE_VIEWS.map(v => ({ value: v.view, label: v.label, count: v.view === 'mine' ? page.counts.mine : undefined, attention: v.view === 'mine' }))} value={view} onChange={setView} fit />
              <InboxSearch value={query} onChange={setQuery} placeholder="Filter issues" />
              <BoardOverview issues={issues} agents={agents ?? []} now={now} value={overview.kind} onChange={overview.pick} />
              <FilterChips filters={filters} names={names} onChange={setFilters} onEdit={(property, el) => openFilter(property, el)} />
              {composer}
            </>}
            list={(
              <InboxList label="Issues" onMove={move} empty={empty}>
                {groups.map(g => (
                  <Fragment key={g.key}>
                    {display.groupBy !== 'none' || overview.picked ? <InboxGroup label={g.label} count={g.items.length} /> : null}
                    {g.items.map(issue => <IssueCard key={issue.id} issue={issue} active={selected?.id === issue.id} onSelect={() => select(issue.id)} properties={display.properties} today={today} now={now} />)}
                  </Fragment>
                ))}
              </InboxList>
            )}
            detail={selected && issues ? <IssueInboxDetail key={selected.id} issue={selected} issues={issues} now={now} sidebar={sidebar} onBack={back} /> : null}
          />
        )}
      </div>
      {filterMenu ? (
        <FilterMenu
          key={filterMenu.start ?? 'all'}
          anchor={filterMenu.anchor}
          start={filterMenu.start}
          issues={displayedIssues(issues, display).filter(g => inView(g, view))}
          filters={filters}
          onChange={setFilters}
          names={names}
          today={today}
          onClose={closeFilter}
        />
      ) : null}
      {displayMenu ? <DisplayMenu anchor={displayMenu.anchor} display={display} onChange={setDisplay} onClose={closeDisplay} /> : null}
    </PaneFrame>
  );
}

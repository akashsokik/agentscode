import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { kindWords, messagePreview, outcomeWords, reportKind, taskTitle } from '../peerText.ts';
import type { Agent, GitStatus } from '../../shared/types.ts';
import { AgentOverview } from './AgentOverview.tsx';
import { ChangesView, changesRoot, PanelChanges, useChangesAgent } from './ChangesView.tsx';
import { rolePreset } from '../../shared/roles.ts';
import { cost } from '../format.ts';
import { useGitStatus } from '../git.ts';
import { focusedAgentId, focusedChannelId, open, openToSide, setHiddenPanelTabs, setRightPanel, setRightView, useLayout, type Layout } from '../layout.ts';
import { useApp } from '../store.ts';
import { AgentStatus } from '../ui/AgentStatus.tsx';
import { ResizeHandle, useColumnWidth } from '../ui/ResizeHandle.tsx';
import { Empty, HeaderButton, IconTab, MenuRow, TextButton } from '../ui/common.tsx';
import { ContextMenu, openContextMenu, type MenuAnchor } from '../ui/ContextMenu.tsx';
import { canHidePanelTab, enabledPanelTabs, resetPanelTabs, shownPanelView, visiblePanelTabs, togglePanelTab } from './panelTabVisibility.ts';
import { fitPanelTabs, stripKeyTarget } from './panelTabsFit.ts';
import { useElementWidth } from '../ui/useElementWidth.ts';
import { Bot, CircleDot, Clock, DashboardSquare, FileDiff, GitBranch, ListBullet, MessageMultiple, MoreHorizontal, PanelRight, StickyNote, type IconComponent } from '../mono/icons.tsx';
import { NotesView } from '../notes/NotesView.tsx';
import { WorkPanel } from '../work/WorkView.tsx';
import { Segmented } from '../mono/settings.tsx';
import { MessageStatus } from '../panes/CommsPane.tsx';
import { DecisionsView, IssuesView, RoutinesView, useSuperTabs } from '../panes/SuperPanel.tsx';
import { useNow } from '../ui/useNow.ts';
import { compactAgo, TIME_SLOT } from '../panelList.ts';
import { AgentAvatar } from '../ui/Avatar.tsx';
import { AgentName } from '../ui/AgentName.tsx';

// The Changes tab lives in its own file (ACH-78); the project column imports it from here.
export { ChangesView };

function CommsFeed({ agent }: { agent: Agent | undefined }) {
  const messages = useApp(s => s.snapshot?.messages);
  const channels = useApp(s => s.snapshot?.channels);
  const agents = useApp(s => s.snapshot?.agents);
  const [scope, setScope] = useState<'all' | 'agent'>('all');
  const now = useNow();
  const effective = scope === 'agent' && agent ? 'agent' : 'all';
  const list = useMemo(() => {
    const all = messages ?? [];
    const filtered = effective === 'agent' && agent ? all.filter(m => m.fromAgentId === agent.id || m.toAgentId === agent.id) : all;
    return filtered.slice(-120).reverse();
  }, [messages, effective, agent]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 px-2 py-2">
        <Segmented
          label="Messages"
          value={effective}
          onChange={setScope}
          options={[{ value: 'all', label: 'All agents' }, { value: 'agent', label: agent ? agent.name : 'This agent' }]}
        />
        <TextButton onClick={() => open({ kind: 'comms' })} className="ml-auto">Open all</TextButton>
      </div>
      {!list.length ? (
        <Empty icon={MessageMultiple} title="No messages yet">When agents message, delegate to or report back to each other, the traffic appears here as it happens.</Empty>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
          {list.map(message => (
            <button
              key={message.id}
              type="button"
              onClick={() => openToSide(message.channelId ? { kind: 'channel', channelId: message.channelId } : { kind: 'comms', conversationId: message.conversationId })}
              className="mb-0.5 block w-full rounded-lg px-2.5 py-2 text-left font-sans text-content transition-colors duration-100 hover:bg-content/5"
            >
              <div className="flex min-w-0 items-center gap-1.5 text-[12px]">
                <AgentAvatar agent={agents?.find(a => a.id === message.fromAgentId) ?? { id: message.fromAgentId }} className="size-3.5" />
                <span className="min-w-0 truncate font-medium">
                  {message.fromName} <span className="font-normal text-content/45">to</span>{' '}
                  <AgentAvatar agent={agents?.find(a => a.id === message.toAgentId) ?? { id: message.toAgentId }} animate={false} className="mr-1 inline-block size-3.5 align-[-0.2em]" />{message.toName}
                  {message.channelId ? <span className="font-normal text-content/45"> in #{channels?.find(c => c.id === message.channelId)?.name ?? 'deleted-channel'}</span> : null}
                </span>
                {/* The time only once it is no longer being worked on: its mark says so meanwhile (ACH-D193). */}
                {message.status === 'delivering' ? null : <time dateTime={new Date(message.ts).toISOString()} title={new Date(message.ts).toLocaleString()} className={`ml-auto ${TIME_SLOT} text-[11px] tabular-nums text-content/40`}>{compactAgo(message.ts, now)}</time>}
              </div>
              <p className="mt-0.5 line-clamp-2 text-[11px] leading-4 text-content/55">
                {message.report ? `${outcomeWords(message.report.outcome, reportKind(message, messages?.find(m => m.id === message.replyTo)))}: ${messagePreview(message)}` : message.delegation ? `${kindWords(message.delegation.kind)}: ${taskTitle(message.delegation.task)}` : messagePreview(message)}
              </p>
              <div className="mt-1 text-[11px]"><MessageStatus message={message} /></div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** One of the Overview's totals, inline: a number and its label, no box. */
function Stat({ value, label }: { value: ReactNode; label: string }) {
  return (
    <span className="flex items-baseline gap-1.5">
      <span className="text-[15px] font-semibold tabular-nums text-content">{value}</span>
      <span className="text-[12px] text-content/45">{label}</span>
    </span>
  );
}

function OverviewSection({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="px-4 pt-[22px]">
      <h3 className="flex items-center pb-1.5 text-[11px] font-medium tracking-[0.02em] text-content/40">
        {title}
        {count ? <span className="ml-auto font-normal tabular-nums text-content/30">{count}</span> : null}
      </h3>
      {children}
    </section>
  );
}

/** One agent in a team overview: logo, name and role, and how it is doing. Opens the agent. */
function TeamRow({ agent, pending }: { agent: Agent; pending: boolean }) {
  return (
    <button
      type="button"
      onClick={e => (e.metaKey || e.ctrlKey ? openToSide : open)({ kind: 'agent', agentId: agent.id })}
      title={`Open ${agent.name}`}
      className="flex w-full min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors duration-150 hover:bg-content/5"
    >
      <AgentAvatar agent={agent} className="size-[18px]" />
      <span className="shrink-0 text-[13px] font-medium text-content"><AgentName agent={agent} /></span>
      <span className="shrink-0 text-[11px] text-content/40">{rolePreset(agent.role).name}</span>
      <AgentStatus agent={agent} pending={pending} className="ml-auto min-w-0 max-w-[55%] text-[12px]" />
    </button>
  );
}

/**
 * The overview when no agent has focus: the focused channel's members, or everyone. The same
 * cards as an agent's, for the group: who is working, who needs you, turns and cost.
 */
function TeamOverview() {
  const layout = useLayout();
  const channelId = focusedChannelId(layout);
  const channel = useApp(s => s.snapshot?.channels.find(c => c.id === channelId));
  const everyone = useApp(s => s.snapshot?.agents);
  const approvals = useApp(s => s.snapshot?.approvals);
  const agents = useMemo(() => {
    const all = everyone ?? [];
    return channel ? all.filter(a => channel.memberIds.includes(a.id)) : all;
  }, [everyone, channel]);
  if (!agents.length && !channel) return <Empty icon={DashboardSquare} title="No agents yet">Add an agent to see how the team is doing.</Empty>;
  const pending = (agent: Agent) => Boolean(approvals?.some(a => a.agentId === agent.id));
  const working = agents.filter(a => a.status === 'working').length;
  const waiting = agents.filter(a => a.status === 'waiting' || pending(a)).length;
  const turns = agents.reduce((sum, a) => sum + a.turns, 0);
  const spent = agents.reduce((sum, a) => sum + a.costUsd, 0);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto pb-6 font-sans">
      <div className="flex items-center gap-3.5 px-4 pt-5">
        <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-xl bg-content/[0.06] text-content/55">
          {channel ? <span className="text-[18px] leading-none">#</span> : <Bot className="size-5" strokeWidth={1.75} />}
        </span>
        <div className="min-w-0">
          <p className="truncate text-[15px] font-semibold leading-6 text-content">{channel ? channel.name : 'Team'}</p>
          <p className="truncate text-[13px] text-content/50">
            {channel?.topic || `${agents.length} ${agents.length === 1 ? 'agent' : 'agents'}${channel ? ' in this channel' : ''}`}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-4 pt-4">
        <Stat value={working} label="working" />
        <Stat value={waiting ? <span className="text-warning">{waiting}</span> : 0} label={waiting === 1 ? 'needs you' : 'need you'} />
        <Stat value={turns} label={turns === 1 ? 'turn' : 'turns'} />
        <Stat value={cost(spent) || '$0'} label="spent" />
      </div>
      <OverviewSection title={channel ? 'Members' : 'Agents'} count={agents.length}>
        {agents.length ? (
          <div className="-mx-2 flex flex-col gap-px">
            {agents.map(agent => <TeamRow key={agent.id} agent={agent} pending={pending(agent)} />)}
          </div>
        ) : <p className="text-[13px] text-content/45">Nobody yet. Add members in the channel's settings.</p>}
      </OverviewSection>
    </div>
  );
}

/**
 * The Overview tab: the whole team by default, with a switch to the focused agent, as Comms has
 * (ACH-D114). Focusing another agent never swaps it while Team is chosen.
 */
function OverviewView({ focused }: { focused: Agent | undefined }) {
  const lead = useApp(s => s.snapshot?.agents.find(a => a.role === 'super'));
  const [scope, setScope] = useState<'team' | 'agent'>('team');
  const one = focused && focused.role !== 'super' ? focused : undefined;
  const root = useMemo(() => changesRoot(one), [one?.id, one?.projectIds?.[0]]);
  const { status: git } = useGitStatus(scope === 'agent' ? root : null, one ? `${one.status}:${one.turns}` : undefined);
  const effective = scope === 'agent' && one ? 'agent' : 'team';
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {one ? (
        <div className="flex shrink-0 items-center gap-2 px-2 py-2">
          <Segmented label="Overview" value={effective} onChange={setScope} options={[{ value: 'team', label: 'Team' }, { value: 'agent', label: one.name }]} />
        </div>
      ) : null}
      {effective === 'agent' && one ? <AgentOverview key={one.id} agent={one} git={git} />
        : lead ? <AgentOverview key={lead.id} agent={lead} git={null} team /> : <TeamOverview />}
    </div>
  );
}

type PanelView = Layout['rightView'];

/** Every panel's tabs, the SuperAgent's and every agent's, in one order (ACH-D114). */
const PANEL_TABS: { view: PanelView; label: string; icon: IconComponent }[] = [
  { view: 'issues', label: 'Issues', icon: CircleDot },
  { view: 'comms', label: 'Comms', icon: MessageMultiple },
  { view: 'work', label: 'Work', icon: GitBranch },
  { view: 'overview', label: 'Overview', icon: DashboardSquare },
  { view: 'notes', label: 'Notes', icon: StickyNote },
  { view: 'decisions', label: 'Decisions', icon: ListBullet },
  { view: 'routines', label: 'Routines', icon: Clock },
  { view: 'changes', label: 'Changes', icon: FileDiff },
];

/** What a tab's count means, for its tooltip and a screen reader. */
const COUNT_WORDS: Partial<Record<PanelView, (n: number) => string>> = {
  comms: n => `${n} on the way`,
  decisions: n => `${n} you can undo today`,
  issues: n => `${n} open`,
  routines: n => `${n} waiting for you`,
};

/**
 * The right panel, the user's view rather than the focused agent's (ACH-D114, ACH-D115): the same tabs
 * on every panel (Issues, Comms, Work, Overview, Notes, Decisions, Routines, Changes), and the same open
 * tab whoever is focused. Each tab has its own scope: Issues, Decisions and Routines show everything;
 * Comms and Overview the whole team, with a switch to the focused agent; Work, Changes and Notes the
 * project of the focused pane, with their pickers to switch. The tabs follow the ARIA tabs
 * pattern: one tab stop, the arrow keys (and Home and End) move between them and open the one reached.
 */
export function RightPanel() {
  const layout = useLayout();
  const agentId = focusedAgentId(layout);
  // The focused agent only narrows Comms and Overview when you ask; the panel itself never follows it (ACH-D114).
  const focused = useApp(s => s.snapshot?.agents.find(a => a.id === agentId));
  const inFlight = useApp(s => s.snapshot?.messages.filter(m => !m.channelId && (m.status === 'queued' || m.status === 'delivering')).length ?? 0);
  // Only for the Changes dot: one Work load, no polling, while another tab is open (ACH-81).
  const { choice: changes } = useChangesAgent('once');
  const { status: git } = useGitStatus(changes?.root ?? null, changes ? `${changes.agent.status}:${changes.agent.turns}` : undefined);
  const allTabs = PANEL_TABS;
  const requested: PanelView = PANEL_TABS.some(t => t.view === layout.rightView) ? layout.rightView : 'issues';
  const panelType = 'agent';
  // A hidden tab shows only while opened on purpose; a saved or default view that is hidden falls back (ACH-76).
  const revealed = layout.panelReveal?.view === requested;
  // One hidden list for both panels: a shared tab hidden here is hidden there too (ACH-D102).
  const hiddenTabs = layout.hiddenPanelTabs;
  const view: PanelView = shownPanelView(panelType, hiddenTabs, requested, revealed);
  const enabled = enabledPanelTabs(panelType, hiddenTabs);
  const visible = visiblePanelTabs(panelType, hiddenTabs, view);
  const tabs = allTabs.filter(t => visible.includes(t.view));
  const [customAnchor, setCustomAnchor] = useState<MenuAnchor | null>(null);
  const pick = (next: PanelView) => setRightView(next);
  const superTabs = useSuperTabs(view);
  const column = useColumnWidth('panel', 320, 260, 0.4);
  const list = useRef<HTMLDivElement>(null);
  // How tabs fit (panelTabsFit.ts): other names fold first, then other tabs go into "…",
  // then the open name folds only if it still cannot fit. Explicit showLabel makes IconTab switch the
  // whole word at once; a width animation would cut glyphs even when the final fit is correct.
  // The strip never reaches the collapse button.
  // Measured on the area that holds the tabs and the "…" button, so that button is counted once.
  const area = useRef<HTMLDivElement>(null);
  const stripWidth = useElementWidth(area);
  const [moreAnchor, setMoreAnchor] = useState<MenuAnchor | null>(null);
  const count = (tab: PanelView): number | undefined => {
    if (tab === 'comms') return inFlight || undefined;
    if (tab === 'issues' || tab === 'decisions' || tab === 'routines') return superTabs.counts[tab] || undefined;
    return undefined;
  };
  const dot = (tab: PanelView): boolean => {
    if (tab === 'changes') return view !== 'changes' && Boolean(git?.files.length);
    return (tab === 'issues' || tab === 'decisions' || tab === 'routines') && superTabs.dots[tab];
  };
  // Before the first measure, icons only: no names that open and then fold away.
  const fit = stripWidth === null
    ? { allLabelled: false, activeLabelled: false, visible: tabs.map(t => t.view), overflow: [] as PanelView[] }
    : fitPanelTabs(tabs.map(t => ({ view: t.view, label: t.label, count: count(t.view) })), view, stripWidth);
  const shown = tabs.filter(t => fit.visible.includes(t.view));
  const hidden = tabs.filter(t => fit.overflow.includes(t.view));
  // An arrow key may pick a tab that sits in the "…" menu; picking it opens it, and the open tab
  // is always in the strip, so focus follows it once the strip has re-rendered (panelTabsFit.ts).
  const focusAfterPick = useRef<PanelView | null>(null);
  useEffect(() => {
    const target = focusAfterPick.current;
    if (!target) return;
    focusAfterPick.current = null;
    list.current?.querySelector<HTMLElement>(`#panel-tab-${target}`)?.focus();
  }, [view, fit.visible.join(' ')]);
  const onKeyDown = (event: React.KeyboardEvent) => {
    const to = stripKeyTarget(tabs.map(t => t.view), view, event.key);
    if (!to) return;
    event.preventDefault();
    focusAfterPick.current = to;
    pick(to);
    // Already open (End on the last tab, say): no re-render to wait for.
    if (to === view) {
      focusAfterPick.current = null;
      list.current?.querySelector<HTMLElement>(`#panel-tab-${to}`)?.focus();
    }
  };
  return (
    <aside aria-label="Panel" style={{ width: column.width }} className="body-glass relative flex shrink-0 flex-col max-xl:absolute max-xl:inset-y-0 max-xl:right-0 max-xl:z-20 max-xl:border-l max-xl:border-stroke">
      {/* One gap between every tab and before the collapse button (ACH-D30); the strip is clipped, so
          it can never reach under that button. */}
      <div onContextMenu={e => { setMoreAnchor(null); openContextMenu(e, setCustomAnchor); }} className="flex h-9 shrink-0 items-center gap-1 pl-2 pr-1.5">
        <div ref={area} className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
        <div ref={list} role="tablist" aria-label="Panel" onKeyDown={onKeyDown} className="flex min-w-0 items-center gap-1">
          {shown.map(tab => {
            const n = count(tab.view);
            const fresh = dot(tab.view);
            const words = [tab.label, n ? COUNT_WORDS[tab.view]?.(n) : null, fresh ? 'new' : null].filter(Boolean).join(', ');
            return (
              <IconTab
                key={tab.view}
                id={`panel-tab-${tab.view}`}
                role="tab"
                aria-selected={view === tab.view}
                aria-controls="panel-view"
                tabIndex={view === tab.view ? 0 : -1}
                icon={tab.icon}
                label={tab.label}
                aria-label={words}
                title={words}
                selected={view === tab.view}
                showLabel={fit.allLabelled || (view === tab.view && fit.activeLabelled)}
                count={n}
                dot={fresh}
                onClick={() => pick(tab.view)}
              />
            );
          })}
        </div>
        {hidden.length ? (
          <HeaderButton
            icon={MoreHorizontal}
            label={`More: ${hidden.map(t => t.label).join(', ')}`}
            active={Boolean(moreAnchor)}
            aria-haspopup="menu"
            aria-expanded={Boolean(moreAnchor)}
            onClick={e => { const el = e.currentTarget; setMoreAnchor(a => (a ? null : el)); }}
          />
        ) : null}
        </div>
        <HeaderButton icon={PanelRight} label="Hide panel" onClick={() => setRightPanel(false)} />
        {customAnchor ? (
          <ContextMenu anchor={customAnchor} onClose={() => setCustomAnchor(null)} label="Show panel tabs">
            <p className="px-2 pb-1 pt-1 text-[11px] text-content/45">Show tabs</p>
            {allTabs.map(tab => <MenuRow key={tab.view} role="menuitemcheckbox" density="compact" icon={tab.icon} title={tab.label}
              checked={enabled.includes(tab.view)} hint={view === tab.view ? 'Open' : undefined}
              disabled={enabled.includes(tab.view) && !canHidePanelTab(panelType, hiddenTabs, view, tab.view)}
              onSelect={() => setHiddenPanelTabs(togglePanelTab(panelType, hiddenTabs, view, tab.view))} />)}
            <MenuRow title="Reset to default" density="compact" onSelect={() => { setHiddenPanelTabs(resetPanelTabs(panelType, hiddenTabs)); setCustomAnchor(null); }} />
            <p className="px-2 py-1 text-[11px] text-content/40">Hidden tabs are in the command palette.</p>
          </ContextMenu>
        ) : null}
        {moreAnchor && hidden.length ? (
          <ContextMenu anchor={moreAnchor} onClose={() => setMoreAnchor(null)} label="More panel tabs" width={200}>
            {hidden.map(tab => {
              const n = count(tab.view);
              return <MenuRow key={tab.view} icon={tab.icon} title={n ? `${tab.label} (${n})` : tab.label} onSelect={() => { setMoreAnchor(null); pick(tab.view); }} />;
            })}
            <MenuRow title="Customize tabs…" onSelect={() => { setCustomAnchor(moreAnchor); setMoreAnchor(null); }} />
          </ContextMenu>
        ) : null}
      </div>
      <div id="panel-view" role="tabpanel" aria-labelledby={`panel-tab-${view}`} className="flex min-h-0 flex-1 flex-col">
        {view === 'overview' ? <OverviewView focused={focused} />
          : view === 'changes' ? <PanelChanges />
          : view === 'decisions' ? <DecisionsView />
          : view === 'issues' ? <IssuesView />
          : view === 'routines' ? <RoutinesView />
          : view === 'notes' ? <NotesView agent={undefined} />
          : view === 'work' ? <WorkPanel />
          : <CommsFeed agent={focused?.role === 'super' ? undefined : focused} />}
      </div>
      <ResizeHandle column={column} edge="left" label="Resize panel" />
    </aside>
  );
}

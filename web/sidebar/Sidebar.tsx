import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import type { Agent, Channel, Project, TreeEntry } from '../../shared/types.ts';
import { rolePreset } from '../../shared/roles.ts';
import { api, type Root } from '../api.ts';
import { modelLabel, relativeTime, shortPath } from '../format.ts';
import { compactAgo, TIME_SLOT } from '../panelList.ts';
import { closeSettings, closeTab, focusedAgentId, focusedChannelId, focusedKind, navIsFull, open, openRailSection, openSettings, openToSide, RAIL_SECTIONS, setOpenSection, setProject, setRail, setSectionFolded, setWorkspaceColumn, setSettingsSection, setSidebarView, useLayout, type Layout, type RailSectionId, type RailSectionKey } from '../layout.ts';
import { ChangesView } from '../right/RightPanel.tsx';
import { attempt, useApp } from '../store.ts';
import { whereabouts } from '../whereabouts.ts';
import { BrandMark } from '../ui/BrandMark.tsx';
import { SidebarUpdateFooter, useDesktopUpdate } from './SidebarUpdate.tsx';
import { isUpdateActionable, updateLabel } from '../../shared/updates.ts';
import { DreamNowMenuRow } from '../ui/DreamNowMenuRow.tsx';
import { ResizeHandle, useColumnWidth, useWindowWidth } from '../ui/ResizeHandle.tsx';
import { SHORTCUTS, SHORTCUT_KEYS, MOD_CLICK } from '../shortcuts.ts';
import type { KeySpec } from '../keys.ts';
import { Kbd } from '../ui/Kbd.tsx';
import { showTerminal } from '../terminal/actions.ts';
import { openCount, usePrs, usePrsData } from '../prs/prsData.ts';
import { openIssueCount } from './navCounts.ts';
import { cx, Empty, HeaderButton, Loading, MenuDivider, MenuLabel, MenuRow, StatusLabel } from '../ui/common.tsx';
import { ArrowDownCircle, ArrowLeft, Bot, Computer, Wifi, ChevronDown, Clock, ChevronRight, ChevronsUpDown, File, Folder, FolderOpen, FolderPlus, GitBranch, GitPullRequest, CircleDashed, Info, MessageMultiple, Palette, MoreHorizontal, PanelLeft, Plus, RotateCcw, Search, Settings, Sparkles, SplitColumns, Square, StickyNote, Terminal, Trash2, Workflow, X, type IconComponent } from '../mono/icons.tsx';
import { Popover } from '../mono/Popover.tsx';
import { SecondaryButton } from '../mono/SecondaryButton.tsx';
import { Select } from '../mono/settings.tsx';
import { ContextMenu, openContextMenu, toggleMenu, type MenuAnchor } from '../ui/ContextMenu.tsx';
import { StatusMark } from '../ui/StatusMark.tsx';
import { useNow } from '../ui/useNow.ts';
import { AGENT_GROUP_LABEL, agentRowSlot, workingWords, agentsSummary, groupAgents, machineRailAgents, railAgents, railAgentStatus, showsWorkspace, type RailAgentStatus } from './agentRail.ts';
import { openAsks, openSuper } from '../super.ts';
import { APP_SECTION_IDS, sectionForKey, sectionGroups, type AppSettingsSection } from '../settingsSections.ts';
import { AgentAvatar, AvatarGlyph } from '../ui/Avatar.tsx';
import { canDo, MACHINE_ROW_WORDS, machineOf, machineRowTitle, removableHere } from '../remote/machines.ts';
import { friendlyMachineName } from '../../shared/machineName.ts';
import type { MachineView } from '../../shared/machines.ts';
import { useAgentModels, useMachines } from '../remote/machinesStore.ts';
import { AvatarStack } from '../ui/AvatarStack.tsx';
import { SUPER_LOOK } from '../../shared/avatar.ts';
import { Submenu, SubmenuRow } from '../issues/issueParts.tsx';
import { chooseLead, leadChoices, leadLine, leadTag, projectLead } from './projectLead.ts';
import { agentActivity, firstWorkingActivity } from '../agentActivity.ts';

export interface SidebarActions {
  /** null preselects No project; undefined starts from the current project. `machineId` makes it on that paired Mac (ACH-92). */
  newAgent: (projectId?: string | null, machineId?: string) => void;
  addProject: () => void;
  settings: () => void;
  /** About you: what every agent knows about the user (user.md). */
  profile: () => void;
  agentSettings: (agentId: string) => void;
  removeAgent: (agentId: string) => void;
  newChannel: () => void;
  channelSettings: (channelId: string) => void;
  palette: () => void;
}

function SidebarMenu({ anchor, onClose, children }: { anchor: MenuAnchor; onClose: () => void; children: ReactNode }) {
  return <ContextMenu anchor={anchor} onClose={onClose} label="Actions">{children}</ContextMenu>;
}

/** Everything you can do to an agent from the sidebar: right-click a card, or its ... button. */
function AgentMenu({ agent, anchor, actions, onClose }: { agent: Agent; anchor: MenuAnchor; actions: SidebarActions; onClose: () => void }) {
  const layout = useLayout();
  const tab = layout.tabs.find(t => t.content.kind === 'agent' && t.content.agentId === agent.id);
  const busy = agent.status === 'working' || agent.status === 'waiting';
  const run = (action: () => void) => () => { onClose(); action(); };
  // A machine's agent is removed from here like one on this Mac (ACH-92, ACH-D128), with the same
  // confirm, while that Mac can do it; never its SuperAgent.
  const removable = removableHere(agent, useMachines());
  const removeRow = <MenuRow icon={Trash2} danger title="Remove agent…" hint="Stops it and deletes its transcript." onSelect={run(() => actions.removeAgent(agent.id))} />;
  return (
    <SidebarMenu anchor={anchor} onClose={onClose}>
      <MenuLabel>{agent.name}</MenuLabel>
      <MenuRow icon={SplitColumns} title="Open to the side" onSelect={run(() => openToSide({ kind: 'agent', agentId: agent.id }))} />
      {tab ? <MenuRow icon={X} title="Close tab" hint={tab.pinned ? 'Pinned: unpin it first.' : 'The agent and its history stay.'} disabled={Boolean(tab.pinned)} onSelect={run(() => closeTab(tab.id))} /> : null}
      <MenuDivider />
      {busy ? <MenuRow icon={Square} title="Stop" hint="Interrupt the current turn." onSelect={run(() => void attempt(() => api.stop(agent.id)))} /> : null}
      <MenuRow icon={RotateCcw} title="New session" hint="Clear the conversation context." disabled={busy} onSelect={run(() => void attempt(() => api.newSession(agent.id)))} />
      {/* Every agent, a machine's too, as on this Mac (ACH-95, ACH-D130). Dream now hides itself for that Mac's SuperAgent (memoryHere, ACH-93); its settings show only what it may change from here. */}
      <DreamNowMenuRow agent={agent} run={run} />
      <MenuRow icon={Settings} title="Agent settings" onSelect={run(() => actions.agentSettings(agent.id))} />
      {removable ? <><MenuDivider />{removeRow}</> : null}
    </SidebarMenu>
  );
}

function ProjectMenu({ project, agents, anchor, actions, onClose }: { project: Project; agents: Agent[]; anchor: MenuAnchor; actions: SidebarActions; onClose: () => void }) {
  const run = (action: () => void) => () => { onClose(); action(); };
  const agentCount = agents.length;
  return (
    <SidebarMenu anchor={anchor} onClose={onClose}>
      <MenuLabel>{project.name}</MenuLabel>
      <MenuRow icon={Plus} title="New agent" onSelect={run(() => actions.newAgent(project.id))} />
      <MenuRow icon={Terminal} title="Open terminal" hint={`A shell in ${project.name}'s folder.`} disabled={!project.exists} onSelect={run(() => showTerminal(project.id))} />
      <LeadRow project={project} agents={agents} close={onClose} />
      <MenuDivider />
      <MenuRow
        icon={Trash2}
        danger
        title="Remove project"
        hint={agentCount ? 'Remove its agents first.' : 'Files stay on disk.'}
        disabled={agentCount > 0}
        onSelect={run(() => void attempt(() => api.removeProject(project.id)))}
      />
    </SidebarMenu>
  );
}

/**
 * The project's Lead row (ACH-140, ACH-D169): its value quietly at the end (the lead, or SuperAgent
 * when there is none), opening a submenu (ACH-D46, as the issue menu's Status and Priority) with None
 * first and then the project's agents; the value in force has the quiet fill. Pointing at another row
 * of the menu closes the submenu.
 */
function LeadRow({ project, agents, close }: { project: Project; agents: Agent[]; close: () => void }) {
  const [sub, setSub] = useState<{ anchor: HTMLElement; focus: boolean } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const menu = box.current?.closest('[role="menu"]');
    if (!menu || !sub) return;
    const over = (e: Event) => { if (!box.current?.contains(e.target as Node)) setSub(null); };
    menu.addEventListener('pointerover', over);
    return () => menu.removeEventListener('pointerover', over);
  }, [sub]);
  // Every agent that may lead it, all-projects agents included (Kai, ACH-140 MINOR 1), not only the
  // project's own agents the menu was opened with.
  const choices = leadChoices(project, useLocalAgents() ?? agents);
  const lead = projectLead(project, choices);
  const pick = (leadId: string | null) => { close(); void chooseLead(project, leadId, (id, lead) => attempt(() => api.setProjectLead(id, lead))); };
  return (
    <div ref={box}>
      <SubmenuRow icon={Workflow} title="Lead" value={lead ? lead.name : 'SuperAgent'} open={Boolean(sub)} onOpen={(anchor, focus) => setSub(s => (s && !focus ? s : { anchor, focus }))} />
      {sub ? (
        <Submenu key={String(sub.focus)} anchor={sub.anchor} focus={sub.focus} width={232} constrainHeight label={`Lead of ${project.name}`} onClose={() => setSub(null)}>
          <MenuRow density="inline" title="None" hint="The SuperAgent leads" current={!lead} onSelect={() => pick(null)} />
          <MenuDivider />
          {choices.map(a => (
            <MenuRow key={a.id} density="inline" leading={<AgentAvatar agent={a} className="size-4" />} title={a.name} hint={rolePreset(a.role).name} current={a.id === lead?.id} onSelect={() => pick(a.id)} />
          ))}
        </Submenu>
      ) : null}
    </div>
  );
}

function ChannelMenu({ channel, anchor, actions, onClose }: { channel: Channel; anchor: MenuAnchor; actions: SidebarActions; onClose: () => void }) {
  const layout = useLayout();
  const tab = layout.tabs.find(t => t.content.kind === 'channel' && t.content.channelId === channel.id);
  const run = (action: () => void) => () => { onClose(); action(); };
  return (
    <SidebarMenu anchor={anchor} onClose={onClose}>
      <MenuLabel>#{channel.name}</MenuLabel>
      <MenuRow icon={SplitColumns} title="Open to the side" onSelect={run(() => openToSide({ kind: 'channel', channelId: channel.id }))} />
      {tab ? <MenuRow icon={X} title="Close tab" hint={tab.pinned ? 'Pinned: unpin it first.' : 'The channel and its posts stay.'} disabled={Boolean(tab.pinned)} onSelect={run(() => closeTab(tab.id))} /> : null}
      <MenuDivider />
      <MenuRow icon={Settings} title="Channel settings" hint="Name, topic and members." onSelect={run(() => actions.channelSettings(channel.id))} />
    </SidebarMenu>
  );
}

/** Whether members are working in a channel right now, and whether one of them waits on you. */
function useChannelActivity(channelId: string): { working: boolean; waiting: boolean; worker?: Agent } {
  const worker = useApp(s => s.snapshot?.agents.find(a => a.currentTask?.channelId === channelId && a.status === 'working'));
  const waiting = useApp(s => Boolean(s.snapshot?.agents.some(a => a.currentTask?.channelId === channelId && a.status === 'waiting')));
  return { working: Boolean(worker), waiting, worker };
}

/** A channel with posts you have not opened: the accent pill a count would sit in. The server keeps no count, so it says "new". */
function UnreadPill() {
  return <span className="rounded bg-accent px-1 text-[10px] font-medium leading-4 text-white" title="Unread posts">new</span>;
}

/** The accent dot for news you have not opened yet. */
function UnreadDot() {
  return <span role="img" className="size-1.5 shrink-0 rounded-full bg-accent" title="Unread" aria-label="Unread" />;
}

/**
 * How an agent is doing, at the right of its name in a card or a sidebar row, always in the same
 * place: Needs you, its activity mark while it works, Failed, or how long ago it was active (with the
 * unread dot when it has news). The mark and the time never show together (ACH-D193): one slot of
 * fixed width holds either, the time in one unit with tabular numerals, so neither shifts the row.
 */
function AgentStateMark({ agent, pending, now }: { agent: Agent; pending: boolean; now: number }) {
  if (pending || agent.status === 'waiting') return <span className="text-[11px] font-medium text-warning">Needs you</span>;
  if (agent.status === 'working') {
    return (
      <span className={TIME_SLOT} title={workingWords(agent, ts => relativeTime(ts, now))}>
        <StatusMark state="pending" activity={workingMark(agent, 14)} />
      </span>
    );
  }
  if (agent.status === 'error') return <span className="text-[11px] text-danger">Failed</span>;
  return (
    <span className="flex items-center gap-1.5">
      {agent.unread ? <UnreadDot /> : null}
      <span className={cx(TIME_SLOT, 'text-[11px] tabular-nums text-content/40')}>{compactAgo(agent.lastActiveAt, now)}</span>
    </span>
  );
}

/**
 * An agent in the workspace column. The agent leads: its avatar in a column of its own, then its
 * name and role with its state at the right, what it is on, and, while it is active, one quiet line
 * with the model and the branch.
 */
function AgentCard({ agent, selected, now, actions, leads = null }: { agent: Agent; selected: boolean; now: number; actions: SidebarActions; /** "leads web" on the project's lead (ACH-140). */ leads?: string | null }) {
  const models = useAgentModels(agent);
  const pending = useApp(s => Boolean(s.snapshot?.approvals.some(a => a.agentId === agent.id)));
  const from = useApp(s => (agent.currentTask?.source === 'agent' ? s.snapshot?.agents.find(a => a.id === agent.currentTask?.fromAgentId)?.name : undefined));
  const projects = useLocalProjects();
  const where = whereabouts(agent, projects);
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const task = agent.status === 'error' && agent.error ? agent.error : agent.currentTask?.summary || agent.lastSummary || 'No task yet';
  const active = pending || agent.status === 'working' || agent.status === 'waiting';
  const place = where && (where.branch || !where.own) ? where : null;
  return (
    <div className="group relative" onContextMenu={e => openContextMenu(e, setMenu)}>
      <button
        type="button"
        onClick={e => (e.metaKey || e.ctrlKey ? openToSide : open)({ kind: 'agent', agentId: agent.id })}
        title={`Click to open, ${MOD_CLICK} to open beside, right-click for more`}
        aria-current={selected ? 'page' : undefined}
        className={cx('grid w-full grid-cols-[28px_minmax(0,1fr)] items-start gap-x-2.5 rounded-lg px-2.5 py-2 text-left font-sans transition-colors duration-100', selected || menu ? 'bg-selection text-content' : 'text-content/80 hover:bg-content/5 hover:text-content')}
      >
        <AgentAvatar agent={agent} className="mt-px size-7" />
        <span className="flex min-w-0 flex-col">
          {/* Keep the name visible; the role gives way to the fixed status slot (ACH-53). */}
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate text-[13px] font-semibold leading-[18px] text-content">{agent.name}</span>
            <span className="min-w-0 shrink-[999] truncate text-[11.5px] text-content/40" title={leads ? `${rolePreset(agent.role).name} · ${leads}` : undefined}>{rolePreset(agent.role).name}{leads ? <> <span aria-hidden className="text-content/25">·</span> {leads}</> : null}</span>
            {/* The ... button takes this spot on hover. */}
            <span className={cx('ml-auto flex shrink-0 items-center gap-1.5 pl-1.5 group-hover:invisible group-has-[[data-card-more]:focus-visible]:invisible', menu && 'invisible')}>
              {agent.queued > 0 ? <span className="rounded-full bg-content/10 px-1.5 text-[10px] tabular-nums text-content/70" title={`${agent.queued} ${agent.queued === 1 ? 'message' : 'messages'} waiting`}>{agent.queued > 99 ? '99+' : agent.queued}</span> : null}
              <AgentStateMark agent={agent} pending={pending} now={now} />
            </span>
          </span>
          <span className={cx('mt-px line-clamp-2 min-w-0 break-words text-[12px] leading-[17px]', agent.currentTask ? 'text-content/70' : 'text-content/45')}>
            {from ? <span className="text-content/50">from {from}: </span> : null}
            {task}
          </span>
          {active ? (
            <span className="mt-1 flex min-w-0 items-center gap-1.5 text-[11px] text-content/40" title={place ? `Working in ${place.project}${place.branch ? ` on ${place.branch}` : ''}` : undefined}>
              <span className="shrink-0">{modelLabel(agent, models)}</span>
              {place ? (
                <>
                  <span aria-hidden className="shrink-0 text-content/20">/</span>
                  <GitBranch className="size-3 shrink-0" strokeWidth={1.75} />
                  {/* The card sits under its own project already, so only another project is named. */}
                  {place.own ? null : <span className="max-w-[50%] shrink-0 truncate text-content/55">{place.project}</span>}
                  {place.branch ? <span className="min-w-0 truncate">{place.branch}</span> : null}
                </>
              ) : agent.status === 'working' && agent.activity ? (
                <>
                  <span aria-hidden className="shrink-0 text-content/20">/</span>
                  <span className="min-w-0 truncate">{agent.activity}</span>
                </>
              ) : null}
            </span>
          ) : null}
        </span>
      </button>
      <button
        type="button"
        data-card-more
        aria-label={`${agent.name} actions`}
        title="More actions"
        aria-haspopup="menu"
        aria-expanded={Boolean(menu)}
        onClick={e => toggleMenu(e, setMenu)}
        className={cx(
          'absolute right-1.5 top-1.5 grid size-5 place-items-center rounded text-content/55 transition-opacity duration-150 hover:bg-content/10 hover:text-content focus-visible:opacity-100',
          menu ? 'bg-content/10 opacity-100' : 'opacity-0 group-hover:opacity-100',
        )}
      >
        <MoreHorizontal className="size-3.5" strokeWidth={1.75} />
      </button>
      {menu ? <AgentMenu agent={agent} anchor={menu} actions={actions} onClose={() => setMenu(null)} /> : null}
    </div>
  );
}

function TreeNode({ root, entry, depth }: { root: Root; entry: TreeEntry; depth: number }) {
  const [expanded, setExpanded] = useState(false);
  const [children, setChildren] = useState<TreeEntry[] | null>(null);
  const toggle = async () => {
    if (!entry.dir) {
      open({ kind: 'file', root, path: entry.path });
      return;
    }
    if (!expanded && !children) {
      const listing = await attempt(() => api.tree(root, entry.path));
      setChildren(listing?.entries ?? []);
    }
    setExpanded(e => !e);
  };
  return (
    <>
      <button
        type="button"
        onClick={() => void toggle()}
        aria-expanded={entry.dir ? expanded : undefined}
        style={{ paddingLeft: 8 + depth * 12 }}
        className="flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md pr-2 text-left font-sans text-[13px] text-content/80 transition-colors duration-100 hover:bg-content/5 hover:text-content"
      >
        {entry.dir
          ? <>{expanded ? <ChevronDown className="size-3 shrink-0 text-content/40" strokeWidth={1.75} /> : <ChevronRight className="size-3 shrink-0 text-content/40" strokeWidth={1.75} />}{expanded ? <FolderOpen className="size-3.5 shrink-0 text-content/50" strokeWidth={1.75} /> : <Folder className="size-3.5 shrink-0 text-content/50" strokeWidth={1.75} />}</>
          : <><span className="w-3 shrink-0" /><File className="size-3.5 shrink-0 text-content/40" strokeWidth={1.75} /></>}
        <span className="min-w-0 truncate">{entry.name}</span>
      </button>
      {expanded && children?.map(child => <TreeNode key={child.path} root={root} entry={child} depth={depth + 1} />)}
      {expanded && children && !children.length ? <p style={{ paddingLeft: 32 + depth * 12 }} className="py-0.5 text-[12px] text-content/35">Empty</p> : null}
    </>
  );
}

/** The Files view: the project's folder, or one of its agents' workspaces. `projectId` limits the choice. */
function FileTree({ projectId }: { projectId?: string }) {
  const layout = useLayout();
  const agents = useLocalAgents();
  const projects = useLocalProjects();
  const home = useApp(s => s.snapshot?.home);
  const focused = focusedAgentId(layout);
  const [choice, setChoice] = useState<string | null>(null);
  const options = useMemo(() => [
    ...(agents ?? []).filter(a => !projectId || a.projectIds?.[0] === projectId).map(a => ({ value: `a:${a.id}`, root: { agent: a.id } as Root, label: `${a.name}'s workspace`, detail: a.worktree?.branch ?? '' })),
    ...(projects ?? []).filter(p => !projectId || p.id === projectId).map(p => ({ value: `p:${p.id}`, root: { project: p.id } as Root, label: p.name, detail: shortPath(p.path, home) })),
  ], [agents, projects, home, projectId]);
  // Follow the focused agent unless the user picked a root.
  const current = options.find(o => o.value === choice) ?? options.find(o => o.value === `a:${focused}`) ?? options.find(o => o.value.startsWith('p:'));
  const [entries, setEntries] = useState<TreeEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = current?.value;

  useEffect(() => {
    if (!current) return;
    let live = true;
    setEntries(null);
    setError(null);
    api.tree(current.root).then(listing => { if (live) setEntries(listing.entries); }, err => { if (live) setError((err as Error).message); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (!current) return <Empty icon={Folder} title="No project yet" />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center border-b border-stroke px-2 [&>div]:w-full [&>div]:max-w-none">
        <Select
          label="Browse"
          value={current.value}
          options={options.map(o => ({ value: o.value, label: o.label, icon: o.value.startsWith('a:') ? <GitBranch className="size-3.5 text-content/50" strokeWidth={1.75} /> : <Folder className="size-3.5 text-content/50" strokeWidth={1.75} /> }))}
          onChange={setChoice}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {error ? <p className="px-2 py-2 font-sans text-[12px] text-danger">{error}</p>
          : !entries ? <Loading className="px-2 py-2" />
          : entries.map(entry => <TreeNode key={`${current.value}:${entry.path}`} root={current.root} entry={entry} depth={0} />)}
      </div>
    </div>
  );
}

// ---- MonoCode's Classic shell: a navigation column, then the workspace column ----------------

/** "Issues" (ACH-D42): opens the Issues page; its count is the issues not done or canceled. */
function IssuesAction() {
  const count = useApp(s => openIssueCount(s.snapshot?.super.issues));
  const active = focusedKind(useLayout()) === 'issues';
  return (
    <RailAction icon={CircleDashed} label="Issues" active={active} onClick={() => open({ kind: 'issues' })}>
      {count ? <span className="shrink-0 text-[11px] tabular-nums text-content/40" title={`${count} open`}>{count}</span> : null}
    </RailAction>
  );
}

/** "Pull requests" (ACH-D42): opens the page; its count is the open PRs across the projects. */
function PullRequestsAction() {
  usePrsData();
  const count = usePrs(s => openCount(s.data));
  const active = focusedKind(useLayout()) === 'pullRequests';
  return (
    <RailAction icon={GitPullRequest} label="Pull requests" active={active} onClick={() => open({ kind: 'pullRequests' })}>
      {count ? <span className="shrink-0 text-[11px] tabular-nums text-content/40" title={`${count} open`}>{count}</span> : null}
    </RailAction>
  );
}

/** A row at the top or foot of the navigation column: MonoCode's RailAction. */
function RailAction({ icon: Icon, mark, label, hint, active = false, settings = false, onClick, children }: { icon: IconComponent; mark?: ReactNode; label: string; hint?: KeySpec; active?: boolean; /** MonoCode's settings NavRow (SettingsRail.tsx, ACH-D83): py-1.5, content/50 until active or hovered. */ settings?: boolean; onClick: () => void; children?: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={cx('relative flex w-full items-center gap-2 rounded-md px-2 text-left', settings ? 'py-1.5' : 'h-8 transition-colors duration-150', active ? 'bg-selection text-content' : settings ? 'text-content/50 hover:bg-content/5 hover:text-content' : 'text-content/50 hover:bg-content/10 hover:text-content')}
    >
      {mark ?? <Icon className="size-4 shrink-0 opacity-70" strokeWidth={1.75} />}
      <span className="min-w-0 flex-1 truncate text-sm font-medium leading-tight">{label}</span>
      {children}
      {/* MonoCode's shortcut hint at the end of the row, as in "Settings ⌘,". */}
      {hint ? <Kbd spec={hint} quiet /> : null}
    </button>
  );
}

/**
 * A titled list in the navigation column, with MonoCode's quiet + beside the title. The title folds
 * the list away (remembered in the layout) and carries its count; folded, it still says whether
 * something inside needs you or is working (`mark`). An empty section is its header alone: the +
 * is the one way to add.
 */
/** Projects on this Mac. A paired machine's projects are that Mac's (ACH-88); its agents show in its section. */
function useLocalProjects(): Project[] | undefined {
  const projects = useApp(s => s.snapshot?.projects);
  return useMemo(() => projects?.filter(p => !machineOf(p)), [projects]);
}

/** Agents on this Mac. A paired machine's agents have their own sections in the navigation column (ACH-88). */
function useLocalAgents(): Agent[] | undefined {
  const agents = useApp(s => s.snapshot?.agents);
  return useMemo(() => agents?.filter(a => !machineOf(a)), [agents]);
}

/**
 * One paired machine inside Machines (ACH-D135, ACH-D137): a one-line row with the friendly name, its
 * state as quiet words when not connected (never a mark, ACH-D99), its agent count and a chevron, and
 * its agents nested under it as Agents rows (ACH-D66). It folds on its own (`machine:<id>`); folded and
 * connected, it still says whether one of its agents needs you or works. Away, its rows dim and lose their time.
 */
function MachineGroup({ machine, agents, agentId, pendingIds, actions }: { machine: MachineView; agents: Agent[]; agentId: string | null; pendingIds: ReadonlySet<string>; actions: SidebarActions }) {
  const key: RailSectionKey = `machine:${machine.id}`;
  const folded = Boolean(useLayout().folded?.[key]);
  const away = machine.state !== 'connected';
  const name = friendlyMachineName(machine.name);
  // Short words here; the full sentence is the tooltip (ACH-109).
  const words = MACHINE_ROW_WORDS[machine.state];
  const summary = agentsSummary(agents, pendingIds);
  // Its + makes an agent there (ACH-92), shown while that Mac can take one; the same quiet ghost button as a section's.
  const canCreate = canDo(machine, 'agents:create');
  const Chevron = folded ? ChevronRight : ChevronDown;
  return (
    <div role="group" aria-label={name} data-machine-group className="flex flex-col gap-px">
      <div className="group/machine flex min-w-0 items-center gap-0.5">
      <button
        type="button"
        aria-expanded={!folded}
        onClick={() => setSectionFolded(key, !folded)}
        title={`${machineRowTitle(name, machine)}. Click to ${folded ? 'show' : 'hide'} its agents.`}
        data-machine-row
        className={cx(railSlotRow(), 'flex-1', away ? 'text-content/40 hover:bg-content/5 hover:text-content' : 'text-content/70 hover:bg-content/5 hover:text-content')}
      >
        <Computer className={cx('size-4 shrink-0', away ? 'opacity-45' : 'opacity-70')} strokeWidth={1.75} />
        {/* The name grows into what is left but keeps a floor (about "Mac m..."); only then does the word give way, so neither disappears (ACH-109, ACH-D142). */}
        <span className="min-w-[3.5rem] flex-1 truncate text-sm font-medium leading-tight">{name}</span>
        {words ? <span data-machine-words className="min-w-0 truncate text-[11px] text-content/35">{words}</span> : null}
        <span className="flex shrink-0 items-center gap-1">
          {folded && !away ? <SummaryMark needs={summary.needsYou} working={summary.working} agents={agents} /> : null}
          {agents.length ? <span className="text-[11px] tabular-nums text-content/30">{agents.length}</span> : null}
          <Chevron className="size-2.5 shrink-0 opacity-50" strokeWidth={2} />
        </span>
      </button>
      {canCreate ? (
        <button
          type="button"
          data-machine-add
          title={`New agent on ${name}`}
          aria-label={`New agent on ${name}`}
          onClick={() => actions.newAgent(undefined, machine.id)}
          className="grid size-5 shrink-0 place-items-center rounded-md text-content/50 opacity-0 transition-[color,background-color,opacity] duration-150 hover:bg-content/8 hover:text-content focus-visible:opacity-100 group-hover/machine:opacity-100"
        >
          <Plus className="size-3.5" strokeWidth={1.75} />
        </button>
      ) : null}
      </div>
      {folded ? null : <div className="flex flex-col gap-px pl-4">{agents.map(agent => <AgentRailRow key={agent.id} agent={agent} selected={agent.id === agentId} actions={actions} away={away} />)}</div>}
    </div>
  );
}

/**
 * Machines (ACH-D135): every paired machine, with its agents nested under it, even before it has
 * any. Folded, it says whether an agent on a connected machine needs you or works; + pairs a machine.
 */
function MachinesSection({ open, agentId, pendingIds, actions }: { open: boolean; agentId: string | null; pendingIds: ReadonlySet<string>; actions: SidebarActions }) {
  const all = useApp(s => s.snapshot?.agents);
  const machines = useMachines();
  const groups = useMemo(() => machines.map(machine => ({ machine, agents: machineRailAgents((all ?? []).filter(a => machineOf(a) === machine.id)) })), [machines, all]);
  const summary = agentsSummary(groups.filter(g => g.machine.state === 'connected').flatMap(g => g.agents), pendingIds);
  return (
    <RailSection id="machines" open={open} title="Machines" count={machines.length} mark={<SummaryMark needs={summary.needsYou} working={summary.working} agents={groups.filter(g => g.machine.state === 'connected').flatMap(g => g.agents)} />} addLabel="Add a machine" onAdd={() => openSettings('machines')}>
      {groups.map(({ machine, agents }) => <MachineGroup key={machine.id} machine={machine} agents={agents} agentId={agentId} pendingIds={pendingIds} actions={actions} />)}
    </RailSection>
  );
}

/**
 * One of the navigation's four sections (ACH-D135), which work as an accordion (ACH-D149): the open
 * one fills the room left and scrolls on its own; the others are one-line headers that keep their
 * count and their one mark. A header click opens its section (the open one stays open); + does its
 * action and opens its section, so what it adds is in view. No expand button: only +.
 */
function RailSection({ id, open, title, count, mark, addLabel, onAdd, children }: { id: RailSectionId; open: boolean; title: string; count: number; mark?: ReactNode; addLabel?: string; onAdd?: () => void; children: ReactNode }) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section aria-label={title} data-open={open || undefined} className={open ? 'flex min-h-0 flex-1 flex-col' : 'shrink-0'}>
      <div className="group/section flex h-7 items-center gap-1 px-3">
        <h2 className="flex min-w-0 flex-1">
          <button
            type="button"
            data-section-header={id}
            aria-expanded={open}
            onClick={() => setOpenSection(id)}
            title={open ? title : `Open ${title.toLowerCase()}`}
            className="-ml-0.5 flex h-5 min-w-0 flex-1 items-center gap-1.5 rounded px-1 text-xs font-medium leading-5 text-content/50 transition-colors duration-150 hover:text-content"
          >
            {/* The chevron keeps its place so titles never shift; folded it points right, open it shows when pointed at. */}
            <Chevron className={cx('-ml-0.5 size-2.5 shrink-0 transition-opacity duration-150', open ? 'opacity-0 group-hover/section:opacity-70 group-focus-within/section:opacity-70' : 'opacity-70')} strokeWidth={2} />
            <span className="min-w-0 truncate">{title}</span>
            {count ? <span className="shrink-0 tabular-nums text-content/30">{count}</span> : null}
            {!open && mark ? <span className="ml-0.5 flex shrink-0 items-center">{mark}</span> : null}
          </button>
        </h2>
        {onAdd ? (
          <button type="button" title={addLabel} aria-label={addLabel} onClick={() => { onAdd(); setOpenSection(id); }} className="grid size-5 shrink-0 place-items-center rounded-md text-content/50 transition-colors duration-150 hover:bg-content/8 hover:text-content">
            <Plus className="size-3.5" strokeWidth={1.75} />
          </button>
        ) : null}
      </div>
      {open ? <div className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto overscroll-none px-2 pb-2">{children}</div> : null}
    </section>
  );
}

/** What a folded section or a project says about its agents: how many need you, or that one is working. */
function SummaryMark({ needs, working, agents }: { needs: number; working: boolean; /** The agents it sums up: the first working one's mark shows (ACH-D179). */ agents?: readonly Agent[] }) {
  if (needs) return <span className="text-[11px] font-medium tabular-nums text-warning" title={`${needs} ${needs === 1 ? 'needs' : 'need'} you`}>{needs}</span>;
  return working ? <StatusMark state="pending" className="size-3.5" activity={firstWorkingActivity(agents, 14)} /> : null;
}

/** A rail row makes room at its end only for a status mark, or for the ... button while hovered (MonoCode's group-hover:pr-6). */
function railRow(reserve: boolean): string {
  return cx(
    'flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left transition-[background-color,color,padding] duration-150 group-hover:pr-7 group-focus-within:pr-7',
    reserve && 'pr-7',
  );
}

/**
 * A rail row with a fixed slot at its end (the Agents list, ACH-D66): its padding never changes, so
 * the slot keeps one right edge in every state. The slot hides under the ... button (visibility only,
 * keeping its width) instead of the row making room for the button. railRow's group-focus-within:pr-7
 * kept a clicked row 20px narrower after the pointer left, which shifted its slot left (ACH-52).
 */
function railSlotRow(): string {
  return 'flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left transition-colors duration-150';
}

function railRowState(selected: boolean): string {
  return selected ? 'bg-content/10 text-content' : 'text-content/65 hover:bg-content/5';
}

/** The ... at the end of a rail row: shows on hover or focus, and stays while its menu is open. */
function RowMore({ label, open: isOpen, onClick }: { label: string; open: boolean; onClick: (e: MouseEvent<HTMLElement>) => void }) {
  return (
    <button
      type="button"
      data-card-more
      aria-label={label}
      title="More actions"
      aria-haspopup="menu"
      aria-expanded={isOpen}
      onClick={onClick}
      className={cx(
        'absolute right-1 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-md text-content/55 transition-opacity duration-150 hover:bg-content/8 hover:text-content focus-visible:opacity-100',
        isOpen ? 'bg-content/8 opacity-100' : 'opacity-0 group-hover:opacity-100',
      )}
    >
      <MoreHorizontal className="size-3.5" strokeWidth={1.75} />
    </button>
  );
}

/** The end of a rail row: a status mark that gives way to the ... button on hover. */
function RowStatus({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  return (
    <span className={cx('pointer-events-none absolute right-2.5 top-1/2 flex -translate-y-1/2 items-center group-hover:invisible group-has-[[data-card-more]:focus-visible]:invisible', hidden && 'invisible')}>
      {children}
    </span>
  );
}

/** The warning dot a row shows while an agent there waits on you. */
function NeedsYouDot() {
  return <span role="img" aria-label="Needs you" title="Needs you" className="size-1.5 shrink-0 rounded-full bg-warning" />;
}

/** NeedsYouDot's danger twin, for an agent whose last turn failed. */
function FailedDot() {
  return <span role="img" aria-label="Failed" title="Failed" className="size-1.5 shrink-0 rounded-full bg-danger" />;
}

/** Whether an approval or question from this agent waits on you. */
function usePendingApproval(agentId: string): boolean {
  return useApp(s => Boolean(s.snapshot?.approvals.some(a => a.agentId === agentId)));
}

/** Opens an agent with no project from the navigation column; the workspace column keeps its project. */
function openRailAgent(agent: Agent, e: MouseEvent<HTMLElement>): void {
  (e.metaKey || e.ctrlKey ? openToSide : open)({ kind: 'agent', agentId: agent.id });
}

/** A working agent's mark in the sidebar (ACH-D178): what it is doing, in its own colour, from its activity line. */
function workingMark(agent: Agent, size: number) {
  return agentActivity(agent, size);
}

/** An agent's status at the end of a rail row or in a rail icon's corner; `compact` scales the mark down. */
function AgentRailMark({ status, agent, compact = false }: { status: RailAgentStatus; agent: Agent; compact?: boolean }) {
  switch (status) {
    case 'needs-you': return <NeedsYouDot />;
    case 'working': return <StatusMark state="pending" activity={workingMark(agent, compact ? 12 : 14)} label={workingWords(agent)} />;
    case 'failed': return <FailedDot />;
    case 'unread': return <UnreadDot />;
    default: return null;
  }
}

/**
 * An agent with no project in the navigation column; it works across all projects. One line: avatar,
 * name, and how it is doing (a spinner with the time it has worked, how long ago, or the needs-you
 * mark).
 */
function AgentRailRow({ agent, selected, actions, away = false }: { agent: Agent; selected: boolean; actions: SidebarActions; /** Its machine is not connected (ACH-88): the row dims and has no time. */ away?: boolean }) {
  const pending = usePendingApproval(agent.id);
  const now = useNow();
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const slot = agentRowSlot(agent, pending, ts => relativeTime(ts, now));
  return (
    // Away (its machine is not connected, ACH-88): the whole row dims, and the slot shows no time.
    <div className={cx('group relative', away && 'opacity-50')} data-away={away || undefined} onContextMenu={e => openContextMenu(e, setMenu)}>
      <button
        type="button"
        onClick={e => openRailAgent(agent, e)}
        title={`${agent.name}${machineOf(agent) ? '' : ', works across all projects'}. Click to open, ${MOD_CLICK} to open beside, right-click for more.`}
        aria-current={selected ? 'page' : undefined}
        data-agent-row
        className={cx(railSlotRow(), railRowState(selected || Boolean(menu)))}
      >
        {/* One box, every shape at the same visual size and centred in it (ACH-49). */}
        <AgentAvatar agent={agent} fit className="size-5" />
        {/* Bold means one thing: news you have not opened (ACH-49); there is no dot for it besides. */}
        <span className={cx('min-w-0 flex-1 truncate text-sm leading-tight', agent.unread ? 'font-semibold text-content' : 'font-normal')}>{agent.name}</span>
        {/* One slot at the right, aligned on every row: the status mark while it works, needs you or
            failed (ACH-D45); otherwise how long ago it was active, in one unit. The ... button takes it on hover. */}
        <span title={slot.words} className={cx('flex h-5 w-6 shrink-0 items-center justify-end leading-none group-hover:invisible group-has-[[data-card-more]:focus-visible]:invisible', menu && 'invisible', away && 'invisible')}>
          {slot.state ? <StatusMark state={slot.state} label={slot.words} className="size-3.5" activity={slot.state === 'pending' ? workingMark(agent, 14) : undefined} />
            : <span className="text-[11px] tabular-nums text-content/40">{compactAgo(agent.lastActiveAt, now)}</span>}
        </span>
      </button>
      <RowMore label={`${agent.name} actions`} open={Boolean(menu)} onClick={e => toggleMenu(e, setMenu)} />
      {menu ? <AgentMenu agent={agent} anchor={menu} actions={actions} onClose={() => setMenu(null)} /> : null}
    </div>
  );
}

/** A channel in the navigation column: a spinner while members work on it, a dot for unread replies. */
function ChannelRailRow({ channel, selected, actions }: { channel: Channel; selected: boolean; actions: SidebarActions }) {
  const { working, waiting, worker } = useChannelActivity(channel.id);
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  return (
    <div className="group relative" onContextMenu={e => openContextMenu(e, setMenu)}>
      <button
        type="button"
        onClick={e => (e.metaKey || e.ctrlKey ? openToSide : open)({ kind: 'channel', channelId: channel.id })}
        title={`${channel.topic || `#${channel.name}`}. Click to open, ${MOD_CLICK} to open beside, right-click for more.`}
        aria-current={selected ? 'page' : undefined}
        className={cx(railRow(waiting || working || channel.unread || Boolean(menu)), channel.unread && !waiting && !working && !menu && 'pr-10', railRowState(selected || Boolean(menu)))}
      >
        <span aria-hidden className="grid size-4 shrink-0 place-items-center text-[14px] leading-none opacity-70">#</span>
        <span className={cx('min-w-0 flex-1 truncate text-sm leading-tight', channel.unread ? 'font-semibold text-content' : 'font-medium')}>{channel.name}</span>
      </button>
      <RowStatus hidden={Boolean(menu)}>
        {waiting ? <NeedsYouDot /> : working ? <StatusMark state="pending" className="size-3.5" activity={worker ? agentActivity(worker, 14) : undefined} /> : channel.unread ? <UnreadPill /> : null}
      </RowStatus>
      <RowMore label={`#${channel.name} actions`} open={Boolean(menu)} onClick={e => toggleMenu(e, setMenu)} />
      {menu ? <ChannelMenu channel={channel} anchor={menu} actions={actions} onClose={() => setMenu(null)} /> : null}
    </div>
  );
}

/**
 * Selects a project: its agents fill the workspace column. A project with no agents has no
 * workspace column, so selecting it offers to add its first agent instead.
 */
function selectProject(project: Project, agentCount: number, actions: SidebarActions): void {
  setProject(project.id);
  if (!agentCount && project.exists) actions.newAgent(project.id);
}

/**
 * A project in the navigation column: selecting it fills the workspace column with its agents. The
 * current project is marked by brighter text and an open folder, never by the fill, which means
 * "open in front of you" and belongs to tabs. The row carries its agents' avatars, so you can see
 * where the team is without selecting each project; one with no agents is quieter.
 */
function ProjectRailRow({ project, agents, pendingIds, selected, actions }: { project: Project; agents: Agent[]; pendingIds: ReadonlySet<string>; selected: boolean; actions: SidebarActions }) {
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const summary = agentsSummary(agents, pendingIds);
  const Icon = selected ? FolderOpen : Folder;
  const quiet = !selected && (!agents.length || !project.exists);
  return (
    <div className="group relative" onContextMenu={e => openContextMenu(e, setMenu)}>
      <button
        type="button"
        onClick={() => selectProject(project, agents.length, actions)}
        title={`${project.path}${agents.length ? `. ${agents.map(a => a.name).join(', ')}` : ''}`}
        aria-current={selected ? 'true' : undefined}
        className={cx(
          railRow(Boolean(menu)),
          menu ? 'bg-selection-strong text-content' : selected ? 'text-content hover:bg-content/5' : quiet ? 'text-content/45 hover:bg-content/5 hover:text-content' : 'text-content/65 hover:bg-content/5 hover:text-content',
        )}
      >
        <Icon className="size-4 shrink-0 opacity-70" strokeWidth={1.75} />
        <span className={cx('min-w-0 flex-1 truncate text-sm leading-tight', quiet ? 'font-normal' : 'font-medium')}>{project.name}</span>
        {/* Marks first, then who is inside; the ... button takes the spot on hover. */}
        <span className={cx('flex shrink-0 items-center gap-1.5 group-hover:hidden group-has-[[data-card-more]:focus-visible]:hidden', menu && 'hidden')}>
          {!project.exists ? <span className="text-[11px] text-danger">missing</span> : <SummaryMark needs={summary.needsYou} working={summary.working} agents={agents} />}
          {agents.length ? <AvatarStack agents={agents} max={3} size="size-4" ring="bg-transparent" /> : null}
        </span>
      </button>
      <RowMore label={`${project.name} actions`} open={Boolean(menu)} onClick={e => toggleMenu(e, setMenu)} />
      {menu ? <ProjectMenu project={project} agents={agents} anchor={menu} actions={actions} onClose={() => setMenu(null)} /> : null}
    </div>
  );
}

/** The navigation column: New agent and Comms, channels, agents with no project, projects, and Settings at the foot. */
function NavRail({ actions, projectId }: { actions: SidebarActions; projectId: string | undefined }) {
  const layout = useLayout();
  const channels = useApp(s => s.snapshot?.channels);
  const projects = useLocalProjects();
  const agents = useLocalAgents();
  const inFlight = useApp(s => s.snapshot?.messages.filter(m => !m.channelId && (m.status === 'queued' || m.status === 'delivering')).length ?? 0);
  const waiting = useApp(s => s.snapshot?.profile.proposals.length ?? 0);
  const focusedPane = layout.panes.find(p => p.id === layout.focused);
  const commsOpen = layout.tabs.find(t => t.id === focusedPane?.tabId)?.content.kind === 'comms';
  const channelId = focusedChannelId(layout);
  const sorted = useMemo(() => [...(channels ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [channels]);
  const listed = useMemo(() => railAgents(agents ?? []), [agents]);
  const agentId = focusedAgentId(layout);
  const superId = useApp(s => s.snapshot?.super.agentId ?? null);
  const superWaiting = useApp(s => openAsks(s.snapshot?.super.asks).length);
  const column = useColumnWidth('nav', 200, 168, 0.3);
  const approvals = useApp(s => s.snapshot?.approvals);
  const pendingIds = useMemo(() => new Set((approvals ?? []).map(a => a.agentId)), [approvals]);
  // What each section says about itself while it is folded.
  const listedSummary = agentsSummary(listed, pendingIds);
  const projectSummary = agentsSummary((agents ?? []).filter(a => a.projectIds !== null), pendingIds);
  const channelsWaiting = (agents ?? []).some(a => a.currentTask?.channelId && a.status === 'waiting');
  const channelsWorking = (agents ?? []).some(a => a.currentTask?.channelId && a.status === 'working');
  const settingsOpen = Boolean(layout.settingsOpen);
  const openSection = openRailSection(layout);
  const section = (key: RailSectionId): ReactNode => {
    const isOpen = key === openSection;
    switch (key) {
      case 'channels':
        return (
          <RailSection
            key={key}
            id="channels"
            open={isOpen}
            title="Channels"
            count={sorted.length}
            mark={channelsWaiting ? <NeedsYouDot /> : channelsWorking ? <StatusMark state="pending" className="size-3.5" activity={firstWorkingActivity((agents ?? []).filter(a => a.currentTask?.channelId), 14)} /> : sorted.some(c => c.unread) ? <UnreadDot /> : null}
            addLabel="New channel"
            onAdd={actions.newChannel}
          >
            {sorted.map(channel => <ChannelRailRow key={channel.id} channel={channel} selected={channel.id === channelId} actions={actions} />)}
          </RailSection>
        );
      case 'agents':
        // Agents with no project, which work across all of them; a project's agents are in its workspace column.
        return (
          <RailSection key={key} id="agents" open={isOpen} title="Agents" count={listed.length} mark={<SummaryMark needs={listedSummary.needsYou} working={listedSummary.working} agents={listed} />} addLabel="New agent with no project" onAdd={() => actions.newAgent(null)}>
            {listed.map(agent => <AgentRailRow key={agent.id} agent={agent} selected={agent.id === agentId} actions={actions} />)}
          </RailSection>
        );
      case 'projects':
        return (
          <RailSection key={key} id="projects" open={isOpen} title="Projects" count={projects?.length ?? 0} mark={<SummaryMark needs={projectSummary.needsYou} working={projectSummary.working} agents={(agents ?? []).filter(a => a.projectIds !== null)} />} addLabel="Add project" onAdd={actions.addProject}>
            {(projects ?? []).map(project => (
              <ProjectRailRow key={project.id} project={project} agents={(agents ?? []).filter(a => Boolean(a.projectIds?.includes(project.id)))} pendingIds={pendingIds} selected={project.id === projectId} actions={actions} />
            ))}
          </RailSection>
        );
      case 'machines':
        return <MachinesSection key={key} open={isOpen} agentId={agentId} pendingIds={pendingIds} actions={actions} />;
    }
  };
  return (
    <nav aria-label="PodCode" style={{ width: column.width }} className="sidebar-glass relative flex shrink-0 flex-col border-r border-stroke font-sans">
      {/* In the desktop app the traffic lights take the brand's place, as in MonoCode. */}
      <div data-window-drag className="flex h-10 shrink-0 items-center gap-2 pl-3.5 pr-1.5 desktop:pl-[76px]">
        <span className="flex min-w-0 flex-1 items-center gap-2 desktop:invisible">
          <BrandMark />
          <span className="min-w-0 truncate text-[13px] font-semibold text-content/85">PodCode</span>
        </span>
      </div>
      {/* The app's navigation and the Settings sections share the column (ACH-D77); one shows at a time. */}
      <div className="settings-stack min-h-0 flex-1">
      <div data-swap="app" data-shown={!settingsOpen} inert={settingsOpen} className="settings-swap flex flex-col">
      {/* New agent is the one raised control; Search sits beside it as an icon. */}
      <div className="flex shrink-0 items-center gap-1.5 px-2 pb-2 pt-0.5">
        <button
          type="button"
          onClick={() => actions.newAgent(projectId)}
          className="flex h-[30px] min-w-0 flex-1 items-center gap-2 rounded-lg bg-content/[0.09] px-2.5 text-left text-[13px] font-medium text-content transition-colors duration-150 hover:bg-content/[0.14]"
        >
          <Plus className="size-4 shrink-0 opacity-70" strokeWidth={1.75} />
          <span className="min-w-0 flex-1 truncate">New agent</span>
          <Kbd spec={SHORTCUT_KEYS.newAgent} quiet className="font-normal" />
        </button>
        <button
          type="button"
          title={`Search (${SHORTCUTS.palette})`}
          aria-label={`Search (${SHORTCUTS.palette})`}
          onClick={actions.palette}
          className="grid size-[30px] shrink-0 place-items-center rounded-lg text-content/70 transition-colors duration-150 hover:bg-content/10 hover:text-content"
        >
          <Search className="size-4" strokeWidth={1.75} />
        </button>
      </div>
      <div className="flex shrink-0 flex-col gap-px px-2 pb-2">
        {/* SuperAgent, Issues, Pull requests, Comms (ACH-D143); the collapsed rail keeps the same order. */}
        <RailAction icon={Sparkles} mark={<SuperMark superId={superId} />} label="SuperAgent" hint={SHORTCUT_KEYS.superQuick} active={Boolean(superId) && agentId === superId} onClick={() => void openSuper()}>
          {superWaiting ? <span className="shrink-0 text-[11px] tabular-nums text-content/40" title={`${superWaiting} waiting for you`}>{superWaiting}</span> : null}
        </RailAction>
        <IssuesAction />
        <PullRequestsAction />
        <RailAction icon={MessageMultiple} label="Comms" active={commsOpen} onClick={() => open({ kind: 'comms' })}>
          {inFlight ? <span className="shrink-0 text-[11px] tabular-nums text-content/40" title={`${inFlight} in flight`}>{inFlight}</span> : null}
        </RailAction>
      </div>
      {/* Agents, Projects, Channels, Machines (ACH-D150), one open at a time (ACH-D149). */}
      <div data-rail-sections className="flex min-h-0 flex-1 flex-col pb-1 pt-1">{RAIL_SECTIONS.map(section)}</div>
      <SidebarUpdateFooter />
      {/* One row at the foot: About you with what waits there, then Settings and Collapse as icons. */}
      <div className="flex shrink-0 items-center gap-0.5 px-2 pb-2 pt-1.5">
        <button
          type="button"
          onClick={actions.profile}
          className="flex h-[30px] min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-[13px] font-medium text-content/70 transition-colors duration-150 hover:bg-content/10 hover:text-content"
        >
          <StickyNote className="size-4 shrink-0 opacity-70" strokeWidth={1.75} />
          <span className="min-w-0 flex-1 truncate">About you</span>
          {waiting ? <span className="min-w-4 shrink-0 rounded bg-content/[0.14] px-1 text-center text-[10px] font-medium leading-4 tabular-nums text-content/80" title={`${waiting} waiting for your approval`}>{waiting}</span> : null}
        </button>
        <HeaderButton data-settings-gear icon={Settings} label={`Settings (${SHORTCUTS.settings})`} onClick={actions.settings} className="size-[30px]" />
        <HeaderButton icon={PanelLeft} label="Collapse navigation" onClick={() => setRail(false)} className="size-[30px]" />
      </div>
      </div>
      <SettingsNav open={settingsOpen} section={layout.settingsSection ?? 'appearance'} />
      </div>
      <ResizeHandle column={column} edge="right" label="Resize navigation" />
    </nav>
  );
}

const SECTION_ICONS: Record<AppSettingsSection, IconComponent> = { appearance: Palette, messaging: MessageMultiple, engines: Bot, autonomy: Sparkles, limits: Clock, remote: Wifi, machines: Computer, storage: Folder, about: Info };

/**
 * The navigation column's body while Settings are open: MonoCode's SettingsNav (SettingsRail.tsx,
 * ACH-D83). The sections as its NavRows under small group labels, gap-5 between groups, and Back as
 * a NavRow at the foot where the gear was (ACH-D77). No shortcut hints (ACH-D81). Opening moves focus
 * to the section shown; closing gives it back to the gear.
 */
function SettingsNav({ open: isOpen, section }: { open: boolean; section: AppSettingsSection }) {
  const list = useRef<HTMLDivElement>(null);
  const was = useRef(isOpen);
  useEffect(() => {
    if (was.current === isOpen) return;
    was.current = isOpen;
    if (isOpen) list.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus({ preventScroll: true });
    else if (document.activeElement === document.body || list.current?.parentElement?.contains(document.activeElement)) document.querySelector<HTMLElement>('[data-settings-gear]')?.focus({ preventScroll: true });
  }, [isOpen]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = sectionForKey(section, event, true, APP_SECTION_IDS);
    if (!next || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    setSettingsSection(next);
    list.current?.querySelector<HTMLElement>(`[data-section="${next}"] button`)?.focus();
  };
  return (
    <div data-swap="nav" data-shown={isOpen} inert={!isOpen} className="settings-swap flex flex-col">
      <div ref={list} aria-label="Settings" onKeyDown={onKeyDown} className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-none px-2 py-3">
        {sectionGroups().map(({ group, sections }) => (
          <div key={group || 'top'} className="flex flex-col gap-px">
            {group ? <div className="px-2 pb-1 text-xs font-semibold text-content/35">{group}</div> : null}
            {sections.map(item => (
              <div key={item.id} data-section={item.id} className="contents">
                <RailAction settings icon={SECTION_ICONS[item.id]} label={item.label} active={item.id === section} onClick={() => setSettingsSection(item.id)} />
              </div>
            ))}
          </div>
        ))}
      </div>
      <div className="flex shrink-0 flex-col gap-px p-2">
        <RailAction settings icon={ArrowLeft} label="Back" onClick={closeSettings} />
      </div>
    </div>
  );
}

/** The workspace column's title: the project's name, opening a list of projects to switch to. */
function ProjectSwitcher({ project, projects, actions }: { project: Project; projects: Project[]; actions: SidebarActions }) {
  const home = useApp(s => s.snapshot?.home);
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const run = (action: () => void) => () => { setMenu(null); action(); };
  return (
    <>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={Boolean(menu)}
        title={`${project.path}. Switch project.`}
        onClick={e => toggleMenu(e, setMenu)}
        className="-ml-1.5 flex h-6.5 min-w-0 max-w-full items-center gap-2 rounded-md px-1.5 text-sm font-medium leading-tight text-content transition-colors duration-150 hover:bg-content/8 aria-expanded:bg-content/8"
      >
        <span className="min-w-0 truncate">{project.name}</span>
        <ChevronsUpDown className="size-3.5 shrink-0 text-content/45" strokeWidth={1.75} />
      </button>
      {menu ? (
        <SidebarMenu anchor={menu} onClose={() => setMenu(null)}>
          <MenuLabel>Projects</MenuLabel>
          {projects.map(p => <MenuRow key={p.id} icon={Folder} title={p.name} hint={shortPath(p.path, home)} selected={p.id === project.id} onSelect={run(() => setProject(p.id))} />)}
          <MenuDivider />
          <MenuRow icon={FolderPlus} title="Add project" onSelect={run(actions.addProject)} />
        </SidebarMenu>
      ) : null}
    </>
  );
}

const WORKSPACE_VIEWS: { value: Layout['sidebarView']; label: string }[] = [
  { value: 'agents', label: 'Agents' },
  { value: 'files', label: 'Files' },
  { value: 'changes', label: 'Changes' },
];

/**
 * The workspace column: the selected project's agents, files and changes, as MonoCode's sessions
 * column. Sidebars leaves it out for a project with no agents (see showsWorkspace). Its header lines up with whatever stands beside it: the 40px tab strip, or, when the
 * strip spans the window above (`titleBarAbove`), the panes' 36px headers.
 */
function WorkspaceColumn({ actions, project, titleBarAbove }: { actions: SidebarActions; project: Project | undefined; titleBarAbove: boolean }) {
  const layout = useLayout();
  const projects = useLocalProjects();
  const agents = useLocalAgents();
  const now = useNow();
  const [query, setQuery] = useState('');
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const selected = focusedAgentId(layout);
  const approvals = useApp(s => s.snapshot?.approvals);
  const pendingIds = useMemo(() => new Set((approvals ?? []).map(a => a.agentId)), [approvals]);
  const mine = useMemo(() => (agents ?? []).filter(a => Boolean(project && a.projectIds?.includes(project.id))).sort((a, b) => a.createdAt - b.createdAt), [agents, project?.id]);
  const column = useColumnWidth('workspace', window.innerWidth < 1200 ? 240 : 260, 220, 0.4);

  if (!project) {
    return (
      <aside aria-label="Workspace" style={{ width: column.width }} className="body-glass relative flex shrink-0 flex-col border-r border-stroke font-sans">
        <div data-window-drag className={cx('shrink-0 border-b border-stroke', titleBarAbove ? 'h-9' : 'h-10')} />
        <Empty icon={FolderPlus} title="Open a project folder" action={<SecondaryButton onClick={actions.addProject}><FolderPlus className="size-3.5" strokeWidth={1.75} /> Add project</SecondaryButton>}>
          Agents work inside a project folder. Add one to start.
        </Empty>
      </aside>
    );
  }

  const q = query.trim().toLowerCase();
  const shown = q
    ? mine.filter(a => [a.name, rolePreset(a.role).name, a.currentTask?.summary ?? '', a.lastSummary ?? ''].some(text => text.toLowerCase().includes(q)))
    : mine;
  // Changes follow the focused agent when it is in this project, else its most recently active one.
  const changesAgent = mine.find(a => a.id === selected) ?? [...mine].sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];

  return (
    <aside aria-label={`${project.name} workspace`} style={{ width: column.width }} className="body-glass relative flex shrink-0 flex-col border-r border-stroke font-sans">
      <ResizeHandle column={column} edge="right" label="Resize workspace" />
      <div data-window-drag className={cx('flex shrink-0 items-center gap-1 border-b border-stroke pl-3 pr-1.5', titleBarAbove ? 'h-9' : 'h-10')}>
        <div className="flex min-w-0 flex-1 items-center">
          <ProjectSwitcher project={project} projects={projects ?? []} actions={actions} />
        </div>
        <HeaderButton icon={MoreHorizontal} label={`${project.name} actions`} aria-haspopup="menu" aria-expanded={Boolean(menu)} onClick={e => toggleMenu(e, setMenu)} />
        <HeaderButton icon={Plus} label={`New agent in ${project.name}`} onClick={() => actions.newAgent(project.id)} />
        <HeaderButton icon={PanelLeft} label={`Hide project column (${SHORTCUTS.workspace})`} onClick={() => setWorkspaceColumn(false)} />
      </div>
      {menu ? <ProjectMenu project={project} agents={mine} anchor={menu} actions={actions} onClose={() => setMenu(null)} /> : null}
      <div role="radiogroup" aria-label="Workspace view" className="flex h-9 shrink-0 items-center gap-px border-b border-stroke px-2">
        {WORKSPACE_VIEWS.map(view => {
          const active = layout.sidebarView === view.value;
          return (
            <button
              key={view.value}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setSidebarView(view.value)}
              className={cx('flex h-6 min-w-0 flex-1 items-center justify-center rounded-md px-2 text-[12px] leading-none transition-colors duration-150', active ? 'bg-selection text-content' : 'text-content/50 hover:bg-content/5 hover:text-content')}
            >
              <span className="block truncate">{view.label}</span>
            </button>
          );
        })}
      </div>
      {layout.sidebarView === 'files' ? <FileTree key={project.id} projectId={project.id} />
        : layout.sidebarView === 'changes' ? <ChangesView agent={changesAgent} />
        : (
          <>
            <div className="flex h-9 shrink-0 items-center border-b border-stroke px-2">
              <label className="relative flex h-7 min-w-0 flex-1 items-center">
                <Search aria-hidden className="pointer-events-none absolute left-2 size-3 shrink-0 opacity-50" strokeWidth={1.75} />
                <input
                  type="search"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="Filter agents…"
                  aria-label="Filter agents"
                  className="h-full w-full min-w-0 rounded-md bg-transparent py-0 pl-7 pr-2 text-[12px] text-content outline-none placeholder:text-content/35"
                />
              </label>
            </div>
            <div className="sidebar-session-scroll min-h-0 flex-1 overflow-y-auto overscroll-none">
              <div className="flex flex-col gap-0.5 p-1.5 pb-10">
                {/* Who leads, in the group label's quiet type: words, not a status mark (ACH-140, ACH-D99). */}
                <p className="truncate px-2.5 pb-0.5 pt-2 text-[11px] text-content/40" data-lead-line>{leadLine(project, leadChoices(project, agents ?? []))}</p>
                {groupAgents(shown, pendingIds).map(group => (
                  <section key={group.key} aria-label={AGENT_GROUP_LABEL[group.key]} className="flex flex-col gap-0.5">
                    {/* A quiet label, no rule: the list sorts itself by what wants attention. */}
                    <h3 className="flex items-center gap-1.5 px-2.5 pb-0.5 pt-2 text-[11px] font-medium text-content/40">
                      {AGENT_GROUP_LABEL[group.key]}
                      <span className="font-normal tabular-nums text-content/25">{group.agents.length}</span>
                    </h3>
                    {group.agents.map(agent => <AgentCard key={agent.id} agent={agent} selected={agent.id === selected} now={now} actions={actions} leads={leadTag(agent, project)} />)}
                  </section>
                ))}
                {!mine.length ? (
                  <button type="button" onClick={() => actions.newAgent(project.id)} className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[13px] text-content/50 transition-colors duration-100 hover:bg-content/5 hover:text-content">
                    <Plus className="size-3.5" strokeWidth={1.75} /> Add an agent
                  </button>
                ) : !shown.length ? <p className="px-2.5 py-2 text-[12px] text-content/40">No agents match “{query.trim()}”.</p> : null}
              </div>
            </div>
          </>
        )}
    </aside>
  );
}

/** A button in the folded navigation rail: an icon, its name as the tooltip, and a status dot in the corner. */
/** The collapsed rail's Issues and Pull requests, with their counts in the label (ACH-D42). */
function IssuesIcon() {
  const count = useApp(s => openIssueCount(s.snapshot?.super.issues));
  const active = focusedKind(useLayout()) === 'issues';
  return (
    <RailIconButton label={count ? `Issues, ${count} open` : 'Issues'} active={active} onClick={() => open({ kind: 'issues' })}>
      <CircleDashed className="size-4" strokeWidth={1.75} />
    </RailIconButton>
  );
}

function PullRequestsIcon() {
  usePrsData();
  const count = usePrs(s => openCount(s.data)) ?? 0;
  const active = focusedKind(useLayout()) === 'pullRequests';
  return (
    <RailIconButton label={count ? `Pull requests, ${count} open` : 'Pull requests'} active={active} onClick={() => open({ kind: 'pullRequests' })}>
      <GitPullRequest className="size-4" strokeWidth={1.75} />
    </RailIconButton>
  );
}

function RailIconButton({ label, active = false, dot, dotBottom = false, badge = 0, onClick, onContextMenu, children }: {
  label: string;
  active?: boolean;
  dot?: ReactNode;
  /** The dot is a working agent's activity mark: in the bottom corner, whole, off the avatar's face (ACH-171). */
  dotBottom?: boolean;
  /** How many things behind this icon wait on you; shown as a count in place of the dot. */
  badge?: number;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  onContextMenu?: (e: MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
      onContextMenu={onContextMenu}
      className={cx('relative grid size-8 shrink-0 place-items-center rounded-md transition-colors duration-150', active ? 'bg-selection-strong text-content' : 'text-content/60 hover:bg-content/10 hover:text-content')}
    >
      {children}
      {badge > 0 ? (
        <span role="img" aria-label={`${badge} ${badge === 1 ? 'needs' : 'need'} you`} className="absolute -right-0.5 -top-0.5 min-w-[15px] rounded-full bg-warning px-[3px] text-center text-[10px] font-semibold leading-[15px] tabular-nums text-black">{badge > 9 ? '9+' : badge}</span>
      ) : dot ? <span className={cx('absolute flex', dotBottom ? 'bottom-0.5 right-0.5' : 'right-1 top-1')}>{dot}</span> : null}
    </button>
  );
}

function ChannelRailIcon({ channel, selected, actions }: { channel: Channel; selected: boolean; actions: SidebarActions }) {
  const { working, waiting, worker } = useChannelActivity(channel.id);
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  return (
    <>
      <RailIconButton
        label={`#${channel.name}`}
        active={selected || Boolean(menu)}
        dot={waiting ? <NeedsYouDot /> : working ? <StatusMark state="pending" className="size-2.5" label="Working" activity={worker ? agentActivity(worker, 12) : undefined} /> : channel.unread ? <UnreadDot /> : null}
        dotBottom={!waiting && working}
        onClick={e => (e.metaKey || e.ctrlKey ? openToSide : open)({ kind: 'channel', channelId: channel.id })}
        onContextMenu={e => openContextMenu(e, setMenu)}
      >
        <span aria-hidden className="text-[15px] leading-none">#</span>
      </RailIconButton>
      {menu ? <ChannelMenu channel={channel} anchor={menu} actions={actions} onClose={() => setMenu(null)} /> : null}
    </>
  );
}

function AgentRailIcon({ agent, selected, actions }: { agent: Agent; selected: boolean; actions: SidebarActions }) {
  const status = railAgentStatus(agent, usePendingApproval(agent.id));
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  return (
    <>
      <RailIconButton
        label={`${agent.name}, works across all projects`}
        active={selected || Boolean(menu)}
        dot={<AgentRailMark status={status} agent={agent} compact />}
        dotBottom={status === 'working'}
        onClick={e => openRailAgent(agent, e)}
        onContextMenu={e => openContextMenu(e, setMenu)}
      >
        <AgentAvatar agent={agent} className="size-4" />
      </RailIconButton>
      {menu ? <AgentMenu agent={agent} anchor={menu} actions={actions} onClose={() => setMenu(null)} /> : null}
    </>
  );
}

function ProjectRailIcon({ project, agents, selected, actions }: { project: Project; agents: Agent[]; selected: boolean; actions: SidebarActions }) {
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const approvals = useApp(s => s.snapshot?.approvals);
  const summary = agentsSummary(agents, new Set((approvals ?? []).map(a => a.agentId)));
  const Icon = selected ? FolderOpen : Folder;
  return (
    <>
      <RailIconButton
        label={summary.needsYou ? `${project.name}, ${summary.needsYou} ${summary.needsYou === 1 ? 'needs' : 'need'} you` : project.name}
        active={selected || Boolean(menu)}
        badge={summary.needsYou}
        dot={summary.working ? <StatusMark state="pending" className="size-2.5" label="Working" activity={firstWorkingActivity(agents, 12)} /> : null}
        dotBottom={summary.working && !summary.needsYou}
        onClick={() => selectProject(project, agents.length, actions)}
        onContextMenu={e => openContextMenu(e, setMenu)}
      >
        <Icon className="size-4" strokeWidth={1.75} />
      </RailIconButton>
      {menu ? <ProjectMenu project={project} agents={agents} anchor={menu} actions={actions} onClose={() => setMenu(null)} /> : null}
    </>
  );
}

/**
 * The navigation folded to icons, for narrow windows: everything stays one click away, names in
 * tooltips. As MonoCode's compact rail: an empty header lines up with the columns beside it, or
 * none when the desktop app's tab strip spans the window above (`titleBarAbove`).
 */
function CompactRail({ actions, projectId, titleBarAbove }: { actions: SidebarActions; projectId: string | undefined; titleBarAbove: boolean }) {
  const layout = useLayout();
  const channels = useApp(s => s.snapshot?.channels);
  const projects = useLocalProjects();
  const agents = useLocalAgents();
  const inFlight = useApp(s => s.snapshot?.messages.filter(m => !m.channelId && (m.status === 'queued' || m.status === 'delivering')).length ?? 0);
  const superWaiting = useApp(s => openAsks(s.snapshot?.super.asks).length);
  const superId = useApp(s => s.snapshot?.super.agentId ?? null);
  const update = useDesktopUpdate();
  const focusedPane = layout.panes.find(p => p.id === layout.focused);
  const commsOpen = layout.tabs.find(t => t.id === focusedPane?.tabId)?.content.kind === 'comms';
  const channelId = focusedChannelId(layout);
  const sorted = useMemo(() => [...(channels ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [channels]);
  const listed = useMemo(() => railAgents(agents ?? []), [agents]);
  const agentId = focusedAgentId(layout);
  // Agents, projects, then channels, as the full column orders its sections (ACH-D150), with a divider
  // between groups that have something in them.
  const groups = [
    listed.map(agent => <AgentRailIcon key={agent.id} agent={agent} selected={agent.id === agentId} actions={actions} />),
    (projects ?? []).map(project => (
      <ProjectRailIcon key={project.id} project={project} agents={(agents ?? []).filter(a => Boolean(a.projectIds?.includes(project.id)))} selected={project.id === projectId} actions={actions} />
    )),
    sorted.map(channel => <ChannelRailIcon key={channel.id} channel={channel} selected={channel.id === channelId} actions={actions} />),
  ].filter(group => group.length);
  return (
    <nav aria-label="PodCode" className="sidebar-glass relative flex w-12 shrink-0 flex-col items-center font-sans">
      {titleBarAbove ? null : <div data-window-drag className="h-10 w-full shrink-0 border-b border-stroke" />}
      {/* The edge starts under the header, so the header row reads as one band with the workspace's. */}
      <span aria-hidden className={cx('pointer-events-none absolute bottom-0 right-0 w-px bg-stroke', titleBarAbove ? 'top-0' : 'top-10')} />
      <div className="flex shrink-0 flex-col items-center gap-0.5 py-1.5">
        <RailIconButton label="Expand navigation" onClick={() => setRail(true)}><PanelLeft className="size-4" strokeWidth={1.75} /></RailIconButton>
        <RailIconButton label={`New agent (${SHORTCUTS.newAgent})`} onClick={() => actions.newAgent(projectId)}><Plus className="size-4" strokeWidth={1.75} /></RailIconButton>
        <RailIconButton label={`Search (${SHORTCUTS.palette})`} onClick={actions.palette}><Search className="size-4" strokeWidth={1.75} /></RailIconButton>
        {/* SuperAgent, Issues, Pull requests, Comms (ACH-D143), as in the full rail. */}
        <RailIconButton label={superWaiting ? `SuperAgent, ${superWaiting} waiting for you` : 'SuperAgent'} badge={superWaiting} onClick={() => void openSuper()}>
          <SuperMark superId={superId} />
        </RailIconButton>
        <IssuesIcon />
        <PullRequestsIcon />
        <RailIconButton label={inFlight ? `Comms, ${inFlight} in flight` : 'Comms'} active={commsOpen} dot={inFlight ? <span className="size-1.5 rounded-full bg-accent" /> : null} onClick={() => open({ kind: 'comms' })}>
          <MessageMultiple className="size-4" strokeWidth={1.75} />
        </RailIconButton>
      </div>
      <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-0.5 overflow-y-auto overscroll-none border-t border-stroke py-2">
        {groups.map((group, index) => (
          <Fragment key={index}>
            {index ? <span aria-hidden className="my-1 h-px w-5 shrink-0 bg-stroke" /> : null}
            {group}
          </Fragment>
        ))}
      </div>
      <div className="flex shrink-0 flex-col items-center gap-0.5 pb-2 pt-1">
        {update && isUpdateActionable(update) ? (
          <RailIconButton
            label={`${updateLabel(update)} (you have v${update.currentVersion})`}
            dot={<span className="size-1.5 rounded-full bg-accent" />}
            onClick={() => void window.podcodeDesktop?.updates?.install()}
          >
            <ArrowDownCircle className="size-4 text-accent" strokeWidth={1.75} />
          </RailIconButton>
        ) : null}
        <RailIconButton label="About you" onClick={actions.profile}><StickyNote className="size-4" strokeWidth={1.75} /></RailIconButton>
        <RailIconButton label={`Settings (${SHORTCUTS.settings})`} onClick={actions.settings}><Settings className="size-4" strokeWidth={1.75} /></RailIconButton>
      </div>
    </nav>
  );
}

/** Whether the navigation column shows in full: the user's pick, else folded below 1280px. */
export function useNavFull(): boolean {
  const { rail, settingsOpen } = useLayout();
  const width = useWindowWidth();
  // Settings list their sections in the full column, even when it is folded (ACH-D77).
  if (settingsOpen) return true;
  return navIsFull(rail, width);
}

/**
 * MonoCode's Classic sidebar: the navigation column, then the workspace column for the
 * selected project when it has agents of its own. Opening an agent from elsewhere (a tab, a
 * channel) brings its project in. `titleBarAbove`: the tab strip spans the window over both
 * (the desktop app, folded).
 */
export function Sidebars({ actions, titleBarAbove, part }: { actions: SidebarActions; titleBarAbove: boolean; part?: 'nav' | 'workspace' }) {
  const layout = useLayout();
  const projects = useLocalProjects();
  const agents = useLocalAgents();
  // App brings the focused agent's project in (setProject), for this column and the terminal.
  const project = projects?.find(p => p.id === layout.projectId) ?? projects?.[0];
  const full = useNavFull();
  // `part`: App places the two columns apart while Settings can cover the workspace column (ACH-D77).
  const nav = part === 'workspace' ? null : full ? <NavRail actions={actions} projectId={project?.id} /> : <CompactRail actions={actions} projectId={project?.id} titleBarAbove={titleBarAbove} />;
  // Collapsed (ACH-D80): the tab strip offers it back (offersProjectColumn).
  const workspace = part === 'nav' || layout.workspace === false ? null : showsWorkspace(agents ?? [], project?.id) ? <WorkspaceColumn actions={actions} project={project} titleBarAbove={titleBarAbove} /> : null;
  if (!nav && !workspace) return null;
  return (
    <div className="flex h-full shrink-0">
      {nav}
      {workspace}
    </div>
  );
}

/** The SuperAgent's own avatar, in its current mood once it exists. */
function SuperMark({ superId }: { superId: string | null | undefined }) {
  const agent = useApp(s => (superId ? s.snapshot?.agents.find(a => a.id === superId) : undefined));
  return agent ? <AgentAvatar agent={agent} className="size-4" /> : <AvatarGlyph look={SUPER_LOOK} seed="super" className="size-4" />;
}

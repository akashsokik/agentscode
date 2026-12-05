import { migratePanelTabs, PANEL_VIEWS, type PanelTabPreferences, type PanelView } from './right/panelTabVisibility.ts';
import { useSyncExternalStore } from 'react';
import type { Root } from './api.ts';
import { closedWeights, prunedWeights, weightOf } from './paneSizes.ts';
import { moveTab, orderTabs, othersToClose, rightToClose, setPinned } from './tabs.ts';
import { canVisitBack, canVisitForward, emptyTabVisits, pruneVisits, recordVisit, visitBack, visitForward, type TabVisits } from './tabVisits.ts';
import { appSection, type AppSettingsSection } from './settingsSections.ts';
import { settingsShortcut, type ShortcutAction } from './shortcutMap.ts';
import type { SplitTree } from './terminal/splits.ts';

/** What a tab shows. Tabs are keyed by content, so opening the same thing twice focuses it. */
export type TabContent =
  | { kind: 'agent'; agentId: string }
  | { kind: 'file'; root: Root; path: string }
  | { kind: 'diff'; root: Root; path: string }
  | { kind: 'comms'; conversationId?: string }
  /** One issue in the full pane (web/issues/IssueView.tsx, ACH-D43 phase 4). */
  | { kind: 'issue'; issueId: string }
  /** The Issues page (web/issues/IssuesPage.tsx, Fen's). */
  | { kind: 'issues'; issueId?: string }
  /** The Pull requests page (web/prs/PullRequestsPane.tsx); `prId` is the selected PR, owner/name#n. */
  | { kind: 'pullRequests'; prId?: string }
  /** The Work view as a pane (web/work/WorkView.tsx). */
  | { kind: 'work' }
  | { kind: 'channel'; channelId: string }
  /** `title` names the tab before the walkthrough has loaded. */
  | { kind: 'walkthrough'; agentId: string; id: string; title: string }
  /**
   * A browser tab (web/browser.ts). Keyed by its id, so navigating keeps it the same tab; `url`
   * and `title` follow the page so a restored layout reloads where it was. `agentId`: an agent
   * opened it and may drive it.
   */
  | { kind: 'browser'; id: string; url: string; title?: string; agentId?: string | null };

export interface Tab {
  id: string;
  content: TabContent;
  /** Pinned (ACH-D27): first in the strip, icon only, kept by Close others and across restarts. */
  pinned?: boolean;
}

export interface Pane {
  id: string;
  tabId: string | null;
}

/**
 * The navigation column's four sections, in their order (ACH-D150). They work as an accordion
 * (ACH-D149): one is open at a time, the one last opened (Agents the first time).
 */
export const RAIL_SECTIONS = ['agents', 'projects', 'channels', 'machines'] as const;
export type RailSectionId = (typeof RAIL_SECTIONS)[number];
export const DEFAULT_RAIL_SECTION: RailSectionId = 'agents';
export function isRailSection(value: unknown): value is RailSectionId {
  return (RAIL_SECTIONS as readonly unknown[]).includes(value);
}
/** A paired machine's own fold inside Machines (ACH-88, ACH-D135): machines still fold one by one. */
export type MachineFoldKey = `machine:${string}`;
/** Kept for older names: the folds the layout stores are the machines' now. */
export type RailSectionKey = MachineFoldKey;
const isMachineFold = (key: string): key is MachineFoldKey => key.startsWith('machine:');

/**
 * A layout saved before the accordion (ACH-D137 and earlier), as this build reads it: a full section
 * that build kept becomes the open one; else the first section in today's order that was not folded,
 * else Agents. Section folds go (one is open, the rest are folded, by the accordion); machine folds stay.
 */
export function migrateRailSections(saved: { openSection?: unknown; fullSection?: unknown; folded?: Record<string, boolean | undefined> }): { openSection: RailSectionId; folded: Partial<Record<MachineFoldKey, boolean>> } {
  const folded: Partial<Record<MachineFoldKey, boolean>> = {};
  for (const [key, value] of Object.entries(saved.folded ?? {})) if (isMachineFold(key) && value) folded[key] = true;
  const openSection = isRailSection(saved.openSection) ? saved.openSection
    : isRailSection(saved.fullSection) ? saved.fullSection
    : RAIL_SECTIONS.find(key => !saved.folded?.[key]) ?? DEFAULT_RAIL_SECTION;
  return { openSection, folded };
}

export interface Layout {
  tabs: Tab[];
  panes: Pane[];
  focused: string;
  sidebar: boolean;
  sidebarView: 'agents' | 'files' | 'changes';
  /** The project the workspace column shows; the first project when unset or gone. */
  projectId?: string | null;
  /**
   * The navigation column at full width (true) or folded to an icon rail (false). Unset until
   * the user picks, so the default follows the window: folded below 1280px.
   */
  rail?: boolean;
  /**
   * The project column (Agents / Files / Changes): shown when unset, collapsed when false (ACH-56,
   * ACH-D80). Settings cover it for a while without changing this (ACH-D77).
   */
  workspace?: boolean;
  /** Paired machines folded inside Machines (`machine:<id>`); one not listed is open. */
  folded?: Partial<Record<MachineFoldKey, boolean>>;
  /** The navigation section that is open, the others folded to their headers (ACH-D149); Agents when unset. */
  openSection?: RailSectionId;
  /** Column widths the user dragged to, in px; a column without one uses its default. */
  widths?: Partial<Record<ColumnKey, number>>;
  /** Right-panel tabs the user hid: one list for every panel (ACH-D92, ACH-D102); unset, the ACH-D103 defaults. */
  hiddenPanelTabs?: string[];
  /** Before ACH-D102: the shown tabs per panel type. Migrated at load, never written. */
  panelTabs?: PanelTabPreferences;
  rightPanel: boolean;
  /**
   * The right panel's open tab: one for every panel, the user's view whoever is focused (ACH-D114).
   * Switching agents never changes it.
   */
  rightView: PanelView;
  /** Before ACH-D114: the SuperAgent panel's own tab. Read once at load (into rightView when that is unset), never written. */
  superView?: SuperView;
  /** A panel view opened on purpose (a tab, the palette, "Open in the panel"): it may show while hidden (ACH-76). */
  panelReveal?: { view: string };
  /** The right panel was shown for the SuperAgent once; after that, opening it leaves the panel as you left it. */
  superPanelShown?: boolean;
  /** How side-by-side panes share the width, by pane id (web/paneSizes.ts); a pane without one weighs 1. */
  paneWeights?: Record<string, number>;
  /** The pane filling the whole width while the others wait, if one is maximized. */
  maximized?: string | null;
  /** The terminal panel under the panes: shown or hidden, and the height the user dragged it to. */
  terminal?: boolean;
  terminalHeight?: number;
  /** Each project's terminal in focus, by project id; its tab is the one in front. */
  terminalTabs?: Record<string, string>;
  /** Each project's terminal tabs as split trees. Read against the live list; written only by the user's actions. */
  terminalSplits?: Record<string, SplitTree[]>;
  /** The terminal filling its tab in each project, if one is zoomed. */
  terminalZoom?: Record<string, string>;
  /**
   * Settings fill the window (ACH-D71, ACH-D77): the navigation column shows their sections, and the
   * tab strip, panes and right panel are hidden, not closed. Never saved, so a reload opens the app.
   */
  settingsOpen?: boolean;
  /** The Settings section last shown; Settings open on it again. Appearance until one is picked. */
  settingsSection?: AppSettingsSection;
}

export type ColumnKey = 'nav' | 'workspace' | 'panel';

/** The right panel's tabs for the SuperAgent: its Overview, its own Decisions, Issues and Routines, Comms, and project Notes. */
export const SUPER_VIEWS = ['overview', 'decisions', 'issues', 'routines', 'comms', 'notes', 'work'] as const;
export type SuperView = (typeof SUPER_VIEWS)[number];

const STORAGE_KEY = 'podcode:layout';
const MAX_PANES = 3;

export function rootKey(root: Root): string {
  return 'agent' in root ? `a:${root.agent}` : root.folder ? `p:${root.project}:${root.folder}` : `p:${root.project}`;
}

export function tabKey(content: TabContent): string {
  switch (content.kind) {
    case 'agent': return `agent:${content.agentId}`;
    case 'file': return `file:${rootKey(content.root)}:${content.path}`;
    case 'diff': return `diff:${rootKey(content.root)}:${content.path}`;
    case 'comms': return 'comms';
    case 'issue': return `issue:${content.issueId}`;
    case 'issues': return 'issues';
    case 'pullRequests': return 'pullRequests';
    case 'work': return 'work';
    case 'channel': return `channel:${content.channelId}`;
    case 'walkthrough': return `walkthrough:${content.agentId}:${content.id}`;
    case 'browser': return `browser:${content.id}`;
  }
}

/** A SuperAgent tab saved under an old name, as its tab now: "goals" became "issues" (ACH-D38). */
export function migrateSuperView(view: string | undefined): SuperView | undefined {
  if (view === 'goals') return 'issues';
  return (SUPER_VIEWS as readonly string[]).includes(view ?? '') ? view as SuperView : undefined;
}

/**
 * The tab kinds this build can show. A saved layout can hold others (one from a newer or a feature
 * build, such as a tab kind that was later renamed); such a tab would crash the tab strip, so it is
 * dropped on load, and a pane that showed it shows nothing.
 */
/**
 * Every tab kind, as a record so the typecheck fails when a kind is added to TabContent but not
 * here: a kind missing from this list would make knownTabs drop those tabs on every reload.
 */
const TAB_KIND_SET: Record<TabContent['kind'], true> = {
  agent: true, file: true, diff: true, comms: true, issue: true, issues: true, pullRequests: true, work: true, channel: true, walkthrough: true, browser: true,
};
export const TAB_KINDS = Object.keys(TAB_KIND_SET) as TabContent['kind'][];

/** The saved tabs this build knows, and the panes with any unknown tab cleared. */
export function knownTabs(tabs: Tab[], panes: Pane[]): { tabs: Tab[]; panes: Pane[] } {
  const known = tabs.filter(t => Object.hasOwn(TAB_KIND_SET, String(t?.content?.kind)));
  const ids = new Set(known.map(t => t.id));
  return { tabs: known, panes: panes.map(p => (p.tabId && !ids.has(p.tabId) ? { ...p, tabId: null } : p)) };
}

function initial(): Layout {
  const fallback: Layout = { tabs: [], panes: [{ id: 'p1', tabId: null }], focused: 'p1', sidebar: true, sidebarView: 'agents', rightPanel: true, rightView: 'overview' };
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Layout | null;
    if (!saved || !Array.isArray(saved.tabs) || !Array.isArray(saved.panes) || !saved.panes.length) return fallback;
    // The SuperAgent's old in-pane sidebar kept its own open state and width; the right panel has its own now.
    const { superLog: _log, ...kept } = saved as Layout & { superLog?: unknown };
    const { superLog: _width, ...widths } = (kept.widths ?? {}) as Record<string, number>;
    const restored: Layout = { ...fallback, ...kept, ...(kept.widths ? { widths } : {}) };
    // One open tab for every panel (ACH-D114): the agents' saved tab, or else the SuperAgent's. The
    // Goals tab is the Issues tab now (ACH-D38).
    const superView = migrateSuperView(restored.superView);
    if (!(PANEL_VIEWS.agent as readonly string[]).includes(String(saved.rightView))) restored.rightView = superView ?? 'issues';
    delete restored.superView;
    // Tabs shown per panel type become one hidden list; nothing either panel hid comes back (ACH-D102).
    if (restored.panelTabs !== undefined) {
      // A user who never chose keeps no list, and gets the ACH-D103 defaults.
      if (restored.hiddenPanelTabs === undefined) {
        const hidden = migratePanelTabs(restored.panelTabs);
        if (hidden) restored.hiddenPanelTabs = hidden;
      }
      delete restored.panelTabs;
    }
    // A sidebar hidden before ACH-D204 opens as its icon rail: nothing hides it any more (ACH-249).
    if (restored.sidebar === false) Object.assign(restored, { sidebar: true, rail: false });
    // Sections from before the accordion (ACH-D137's full section and folds) as one open section (ACH-D149).
    Object.assign(restored, migrateRailSections(restored as Parameters<typeof migrateRailSections>[0]));
    delete (restored as { fullSection?: unknown }).fullSection;
    // A hidden tab opened on purpose shows until another is picked, never after a restart (ACH-76).
    delete restored.panelReveal;
    // Settings are never open at start, and a section this build lacks falls back to Appearance.
    delete restored.settingsOpen;
    // A section saved under its old id (ACH-D82) opens as today's; one this build lacks is dropped.
    const section = appSection(restored.settingsSection);
    if (section) restored.settingsSection = section;
    else delete restored.settingsSection;
    // A tab kind this build cannot show would crash the strip: drop it (TAB_KINDS).
    ({ tabs: restored.tabs, panes: restored.panes } = knownTabs(restored.tabs, restored.panes));
    // Pinned tabs come first; a layout saved before pins existed has none and keeps its order.
    restored.tabs = orderTabs(restored.tabs);
    const ids = restored.panes.map(p => p.id);
    return { ...restored, paneWeights: prunedWeights(restored.paneWeights, ids), maximized: restored.maximized && ids.includes(restored.maximized) && ids.length > 1 ? restored.maximized : null };
  } catch {
    return fallback;
  }
}

let layout: Layout = initial();
const listeners = new Set<() => void>();

/** The tab the focused pane shows, or null (an empty pane shows Home). */
function focusedTabId(l: Layout): string | null {
  return l.panes.find(p => p.id === l.focused)?.tabId ?? null;
}

// Back and Forward (ACH-31, ACH-D69): the main-pane tabs you focused, kept for this window only
// (web/tabVisits.ts). Every change of the focused tab is a visit, pinned tabs and the Issues and PR
// pages included; the right panel's views are not tabs, so they never enter it.
let visits: TabVisits = emptyTabVisits(focusedTabId(layout));
/** Set while Back or Forward moves focus, so that move is not recorded as a new visit. */
let navigating = false;
let nav = { canBack: false, canForward: false };

function followVisits(l: Layout): void {
  const ids = new Set(l.tabs.map(t => t.id));
  const focused = focusedTabId(l);
  let next = pruneVisits(visits, ids, focused);
  if (!navigating) next = recordVisit(next, focused);
  visits = pruneVisits(next, ids, focused);
  const canBack = canVisitBack(visits), canForward = canVisitForward(visits);
  if (canBack !== nav.canBack || canForward !== nav.canForward) nav = { canBack, canForward };
}

function set(next: Layout): void {
  layout = next;
  followVisits(layout);
  try {
    // An opened hidden tab is never a saved preference (ACH-76).
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...layout, settingsOpen: undefined, panelReveal: undefined }));
  } catch {
    // private mode or full storage: the layout just is not remembered
  }
  for (const listener of listeners) listener();
}

export function useLayout(): Layout {
  return useSyncExternalStore(listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => layout);
}

export function getLayout(): Layout {
  return layout;
}

/** Calls `listener` after every layout change; returns the unsubscribe. */
export function subscribeLayout(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether Back and Forward can move now (the title bar's buttons). */
export function useTabNav(): { canBack: boolean; canForward: boolean } {
  return useSyncExternalStore(listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => nav);
}

/** The visit history as it stands (for tests). */
export function getTabVisits(): TabVisits {
  return visits;
}

function goTo(step: (h: TabVisits) => TabVisits | null): void {
  const ids = new Set(layout.tabs.map(t => t.id));
  const next = step(pruneVisits(visits, ids, focusedTabId(layout)));
  const tab = next?.current ? layout.tabs.find(t => t.id === next.current) : undefined;
  if (!next || !tab) return;
  const before = nav;
  visits = next;
  navigating = true;
  try {
    open(tab.content);
  } finally {
    navigating = false;
  }
  // open() may change nothing (the tab was in focus already); the buttons still follow the move.
  followVisits(layout);
  if (nav !== before) for (const listener of listeners) listener();
}

/** Back to the tab focused before this one (Cmd+[). */
export function goBack(): void {
  goTo(visitBack);
}

/** Forward again after Back (Cmd+]). */
export function goForward(): void {
  goTo(visitForward);
}

let nextId = 0;
const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(nextId++).toString(36)}`;

function ensureTab(tabs: Tab[], content: TabContent): { tabs: Tab[]; tab: Tab } {
  const key = tabKey(content);
  const existing = tabs.find(t => tabKey(t.content) === key);
  if (existing) {
    // Comms, Issues and Pull requests tabs carry the selected item; keep the newest selection.
    if (content.kind === 'comms' || content.kind === 'issues' || content.kind === 'pullRequests') {
      const tab = { ...existing, content };
      return { tabs: tabs.map(t => (t.id === existing.id ? tab : t)), tab };
    }
    return { tabs, tab: existing };
  }
  const tab = { id: newId('t'), content };
  return { tabs: [...tabs, tab], tab };
}


/** What the focused pane shows, by kind: the sidebar marks its Comms, Issues and Pull requests rows. */
export function focusedKind(l: Layout): TabContent['kind'] | null {
  const pane = l.panes.find(p => p.id === l.focused);
  return l.tabs.find(t => t.id === pane?.tabId)?.content.kind ?? null;
}

/** Show content in the focused pane, or in the pane that already shows it. */
export function open(content: TabContent): void {
  // Showing something (from the palette, a link, a notification) leaves Settings for it.
  closeSettings();
  const { tabs, tab } = ensureTab(layout.tabs, content);
  const showing = layout.panes.find(p => p.tabId === tab.id);
  if (showing) {
    set({ ...layout, tabs, focused: showing.id });
    return;
  }
  const focused = layout.panes.find(p => p.id === layout.focused) ?? layout.panes[0];
  set({ ...layout, tabs, panes: layout.panes.map(p => (p.id === focused.id ? { ...p, tabId: tab.id } : p)), focused: focused.id });
}

/** Add a tab without showing it, unless it is there already. */
export function addTab(content: TabContent): void {
  const { tabs } = ensureTab(layout.tabs, content);
  if (tabs !== layout.tabs) set({ ...layout, tabs });
}

/** Follow a browser tab's page: its URL and title, for the tab strip and a restored layout. */
export function updateBrowserTab(id: string, patch: { url?: string; title?: string }): void {
  const tab = layout.tabs.find(t => t.content.kind === 'browser' && t.content.id === id);
  if (!tab || tab.content.kind !== 'browser') return;
  const next = { ...tab.content, ...patch };
  if (next.url === tab.content.url && next.title === tab.content.title) return;
  set({ ...layout, tabs: layout.tabs.map(t => (t.id === tab.id ? { ...t, content: next } : t)) });
}

/** Show content in a new pane to the right (or the rightmost pane when full). */
export function openToSide(content: TabContent): void {
  closeSettings();
  const { tabs, tab } = ensureTab(layout.tabs, content);
  const showing = layout.panes.find(p => p.tabId === tab.id);
  if (showing) {
    set({ ...layout, tabs, focused: showing.id });
    return;
  }
  if (layout.panes.length >= MAX_PANES) {
    const last = layout.panes[layout.panes.length - 1];
    set({ ...layout, tabs, panes: layout.panes.map(p => (p.id === last.id ? { ...p, tabId: tab.id } : p)), focused: last.id });
    return;
  }
  const focusedIndex = Math.max(0, layout.panes.findIndex(p => p.id === layout.focused));
  const pane = { id: newId('p'), tabId: tab.id };
  const panes = [...layout.panes.slice(0, focusedIndex + 1), pane, ...layout.panes.slice(focusedIndex + 1)];
  set({ ...layout, tabs, panes, focused: pane.id });
}

/** Split the focused pane: the new pane starts with the next tab not already on screen. */
export function splitPane(paneId: string): void {
  if (layout.panes.length >= MAX_PANES) return;
  const shown = new Set(layout.panes.map(p => p.tabId));
  const candidate = layout.tabs.find(t => !shown.has(t.id)) ?? null;
  const index = layout.panes.findIndex(p => p.id === paneId);
  const pane = { id: newId('p'), tabId: candidate?.id ?? null };
  // The new pane takes half of the one it split from, so the other panes keep their widths.
  const half = weightOf(layout.paneWeights, paneId) / 2;
  set({
    ...layout,
    panes: [...layout.panes.slice(0, index + 1), pane, ...layout.panes.slice(index + 1)],
    focused: pane.id,
    paneWeights: { ...layout.paneWeights, [paneId]: half, [pane.id]: half },
    maximized: null,
  });
}

/** After dragging a divider: the panes' new weights (web/paneSizes.ts). */
export function setPaneWeights(paneWeights: Record<string, number>): void {
  set({ ...layout, paneWeights: prunedWeights(paneWeights, layout.panes.map(p => p.id)) });
}

/** One pane fills the width, or (again) they share it. */
export function toggleMaximize(paneId: string): void {
  if (layout.panes.length < 2) return;
  set({ ...layout, maximized: layout.maximized === paneId ? null : paneId, focused: paneId });
}

export function focusPane(paneId: string): void {
  if (layout.focused !== paneId) set({ ...layout, focused: paneId });
}

export function closePane(paneId: string): void {
  if (layout.panes.length === 1) {
    set({ ...layout, panes: [{ ...layout.panes[0], tabId: null }] });
    return;
  }
  const index = layout.panes.findIndex(p => p.id === paneId);
  const panes = layout.panes.filter(p => p.id !== paneId);
  const focused = layout.focused === paneId ? panes[Math.max(0, index - 1)].id : layout.focused;
  // Its width goes to the neighbour that takes its place, so the rest stay put.
  const heir = panes[Math.max(0, index - 1)].id;
  const weights = { ...layout.paneWeights, [heir]: weightOf(layout.paneWeights, heir) + weightOf(layout.paneWeights, paneId) };
  set({
    ...layout,
    panes,
    focused,
    paneWeights: panes.length > 1 ? prunedWeights(weights, panes.map(p => p.id)) : undefined,
    maximized: layout.maximized === paneId || panes.length < 2 ? null : layout.maximized,
  });
}

/**
 * Close a tab the user asked to close. A pinned tab stays open by every route (the X, middle-click,
 * Cmd+W, menus, the palette) until it is unpinned (ACH-D59). Returns whether it closed.
 */
export function closeTab(tabId: string): boolean {
  const tab = layout.tabs.find(t => t.id === tabId);
  if (!tab || tab.pinned) return false;
  dropTab(tabId);
  return true;
}

/** Whether the user can close this tab now: it exists and is not pinned (ACH-D59). */
export function canCloseTab(tabId: string | null | undefined): boolean {
  const tab = tabId ? layout.tabs.find(t => t.id === tabId) : undefined;
  return Boolean(tab && !tab.pinned);
}

/**
 * Take a tab away whatever its pin: only for tabs whose content is gone (a removed agent or channel,
 * a browser tab closed by its page). The user's own close goes through closeTab.
 */
function dropTab(tabId: string): void {
  const index = layout.tabs.findIndex(t => t.id === tabId);
  if (index === -1) return;
  const tabs = layout.tabs.filter(t => t.id !== tabId);
  const emptied = new Set(layout.panes.filter(p => p.tabId === tabId).map(p => p.id));
  // Extra panes that showed the tab close; a lone pane shows the neighbouring tab instead.
  let panes = layout.panes.filter(p => !emptied.has(p.id));
  if (!panes.length) {
    const shown = new Set(layout.panes.map(p => p.tabId));
    const neighbours = [...layout.tabs.slice(index + 1), ...layout.tabs.slice(0, index).reverse()];
    const next = neighbours.find(t => !shown.has(t.id));
    panes = [{ ...layout.panes[0], tabId: next?.id ?? null }];
  }
  const focused = panes.some(p => p.id === layout.focused) ? layout.focused : panes[0].id;
  // Closed panes hand their width on, as closePane does, so the rest still fill the row.
  const ids = panes.map(p => p.id);
  const paneWeights = closedWeights(layout.paneWeights, layout.panes.map(p => p.id), ids);
  const maximized = layout.maximized && ids.includes(layout.maximized) && ids.length > 1 ? layout.maximized : null;
  set({ ...layout, tabs, panes, focused, paneWeights, maximized });
}

/** Pin or unpin a tab (ACH-D27): pinned tabs sit first and stay through Close others. */
export function pinTab(tabId: string, pinned: boolean): void {
  const tabs = setPinned(layout.tabs, tabId, pinned);
  if (tabs !== layout.tabs) set({ ...layout, tabs });
}

/** Close every unpinned tab but this one, and show this one. */
export function closeOtherTabs(tabId: string): void {
  const keep = layout.tabs.find(t => t.id === tabId);
  if (!keep) return;
  for (const tab of othersToClose(layout.tabs, tabId)) closeTab(tab.id);
  open(keep.content);
}

/** Close the unpinned tabs after this one. */
export function closeTabsToRight(tabId: string): void {
  for (const tab of rightToClose(layout.tabs, tabId)) closeTab(tab.id);
}

/** Drag a tab to another tab's place, within its own group (pinned or not). */
export function reorderTab(tabId: string, targetId: string): void {
  const tabs = moveTab(layout.tabs, tabId, targetId);
  if (tabs !== layout.tabs) set({ ...layout, tabs });
}

/** A browser tab whose page closed itself: its content is gone, so it goes even when pinned. */
export function dropBrowserTab(tabId: string): void {
  const tab = layout.tabs.find(t => t.id === tabId);
  if (tab?.content.kind === 'browser') dropTab(tabId);
}

/** Drop tabs whose agent or channel was removed. */
export function pruneTabs(agentIds: Set<string>, channelIds: Set<string>): void {
  const stale = layout.tabs.filter(t => {
    const c = t.content;
    if (c.kind === 'agent' || c.kind === 'walkthrough') return !agentIds.has(c.agentId);
    if (c.kind === 'channel') return !channelIds.has(c.channelId);
    if (c.kind === 'browser') return Boolean(c.agentId) && !agentIds.has(c.agentId!);
    if ((c.kind === 'file' || c.kind === 'diff') && 'agent' in c.root) return !agentIds.has(c.root.agent);
    return false;
  });
  // Their content is gone: dropped even when pinned (closeTab would keep a pinned one).
  for (const tab of stale) dropTab(tab.id);
}

/** Settings as a full-window page (ACH-D77), on `section` or the one last shown. */
export function openSettings(section?: AppSettingsSection): void {
  const settingsSection = section ?? layout.settingsSection ?? 'appearance';
  if (layout.settingsOpen && layout.settingsSection === settingsSection) return;
  set({ ...layout, settingsOpen: true, settingsSection });
}

/** Back to the app as it was: the tabs, panes and panels were only hidden. */
export function closeSettings(): void {
  if (layout.settingsOpen) set({ ...layout, settingsOpen: false });
}

export function setSettingsSection(settingsSection: AppSettingsSection): void {
  if (layout.settingsSection !== settingsSection) set({ ...layout, settingsSection });
}

/**
 * An app shortcut while Settings are open (web/shortcuts.ts, ACH-D77, ACH-D81): Cmd+[ closes them,
 * and the shortcuts for the hidden tabs and panels wait. True when the key is
 * done with; false when Settings are closed or the shortcut should run as usual.
 */
export function settingsShortcutStep(action: ShortcutAction): boolean {
  if (!layout.settingsOpen) return false;
  const step = settingsShortcut(action);
  if (step.kind === 'close') closeSettings();
  return step.kind !== 'run';
}

export function setSidebar(sidebar: boolean): void { set({ ...layout, sidebar }); }

/** Below this window width the navigation column folds to its rail until the user picks (useNavFull). */
export const NAV_FULL_MIN_WIDTH = 1280;

/** Whether the navigation column shows at full width: as the user left it, else by the window's width. */
export function navIsFull(rail: boolean | undefined, windowWidth: number): boolean {
  return rail ?? windowWidth >= NAV_FULL_MIN_WIDTH;
}

/**
 * Cmd+B and the sidebar toggle (ACH-249, ACH-D204): the left sidebar switches between expanded and its
 * icon rail, and never hides. A sidebar hidden before this rule comes back expanded. The project
 * column keeps its own toggle (ACH-D80).
 */
export function sidebarToggle(l: Pick<Layout, 'sidebar' | 'rail'>, windowWidth: number): Pick<Layout, 'sidebar' | 'rail'> {
  if (!l.sidebar) return { sidebar: true, rail: true };
  return { sidebar: true, rail: !navIsFull(l.rail, windowWidth) };
}

/** Cmd+B and the palette's toggle; `windowWidth` decides the column's width until the user has picked. */
export function toggleSidebar(windowWidth: number): void {
  set({ ...layout, ...sidebarToggle(layout, windowWidth) });
}
export function setSidebarView(sidebarView: Layout['sidebarView']): void { set({ ...layout, sidebar: true, sidebarView }); }
export function setRail(rail: boolean): void { set({ ...layout, sidebar: true, rail }); }
/** Collapse or reopen the project column (ACH-D80); reopening also brings the sidebar back if it was hidden. */
export function setWorkspaceColumn(open: boolean): void {
  set(open ? { ...layout, sidebar: true, workspace: undefined } : { ...layout, workspace: false });
}
/**
 * Whether the tab strip offers "Show project column": only while it is collapsed, the sidebar is
 * shown (otherwise Show sidebar stands there) and the selected project has a column to show.
 */
export function offersProjectColumn(l: Pick<Layout, 'sidebar' | 'workspace'>, columnShows: boolean): boolean {
  return l.sidebar && l.workspace === false && columnShows;
}
export function setColumnWidth(key: ColumnKey, width: number | undefined): void {
  const widths = { ...layout.widths };
  if (width === undefined) delete widths[key];
  else widths[key] = width;
  set({ ...layout, widths });
}
/** Folds or opens one paired machine inside Machines; the others keep theirs. */
export function setSectionFolded(key: MachineFoldKey, folded: boolean): void {
  const next = { ...layout.folded };
  if (folded) next[key] = true;
  else delete next[key];
  set({ ...layout, folded: next });
}
/** The open navigation section (ACH-D149): the one last opened, Agents the first time. */
export function openRailSection(current: Pick<Layout, 'openSection'> = layout): RailSectionId {
  return isRailSection(current.openSection) ? current.openSection : DEFAULT_RAIL_SECTION;
}
/** Opens a navigation section and folds the others; opening the open one changes nothing (ACH-D149). */
export function setOpenSection(section: RailSectionId): void {
  if (layout.openSection === section) return;
  set({ ...layout, openSection: section });
}
export function setProject(projectId: string): void { if (layout.projectId !== projectId) set({ ...layout, projectId }); }
/** The right-panel tabs hidden on every panel that has them (ACH-D102): the user's choice, even an empty one. */
export function setHiddenPanelTabs(hidden: readonly string[]): void { set({ ...layout, hiddenPanelTabs: [...hidden] }); }
export function setRightPanel(rightPanel: boolean): void { set({ ...layout, rightPanel }); }
/** The SuperAgent's tab by its older name: the panel is one now (ACH-D114), so this opens it for everyone. */
export function setSuperView(superView: SuperView): void { setRightView(superView); }
/** The first time the SuperAgent opens, show the right panel (where its Decisions, Issues and Routines are); never again after. */
export function showPanelForSuperOnce(): void { if (!layout.superPanelShown) set({ ...layout, rightPanel: true, superPanelShown: true }); }
/** Open a right-panel tab: the same tab on every panel, whoever is focused (ACH-D114). */
export function setRightView(rightView: Layout['rightView']): void {
  set({ ...layout, rightPanel: true, rightView, panelReveal: { view: rightView } });
}
/** Show the Notes tab. */
export function showNotesPanel(): void { setRightView('notes'); }
export function setTerminal(terminal: boolean): void { if (Boolean(layout.terminal) !== terminal) set({ ...layout, terminal }); }
export function setTerminalHeight(terminalHeight: number | undefined): void { set({ ...layout, terminalHeight }); }
export function setTerminalSplits(projectId: string, trees: SplitTree[]): void {
  set({ ...layout, terminalSplits: { ...layout.terminalSplits, [projectId]: trees } });
}
export function setTerminalZoom(projectId: string, terminalId: string | null): void {
  if ((layout.terminalZoom?.[projectId] ?? null) === terminalId) return;
  const terminalZoom = { ...layout.terminalZoom };
  if (terminalId) terminalZoom[projectId] = terminalId;
  else delete terminalZoom[projectId];
  set({ ...layout, terminalZoom });
}
export function setTerminalTab(projectId: string, terminalId: string): void {
  if (layout.terminalTabs?.[projectId] !== terminalId) set({ ...layout, terminalTabs: { ...layout.terminalTabs, [projectId]: terminalId } });
}

/** The project the sidebar and the terminal panel show: the chosen one, else the first. */
export function currentProjectId(l: Layout, projectIds: string[]): string | undefined {
  return l.projectId && projectIds.includes(l.projectId) ? l.projectId : projectIds[0];
}

/** The channel behind the focused pane, if any. */
export function focusedChannelId(l: Layout): string | null {
  const pane = l.panes.find(p => p.id === l.focused);
  const c = l.tabs.find(t => t.id === pane?.tabId)?.content;
  return c?.kind === 'channel' ? c.channelId : null;
}

/** The agent behind the focused pane, if any: drives the Changes panel and the Files tab. */
export function focusedAgentId(l: Layout): string | null {
  const pane = l.panes.find(p => p.id === l.focused);
  const tab = l.tabs.find(t => t.id === pane?.tabId);
  if (!tab) return null;
  const c = tab.content;
  if (c.kind === 'agent') return c.agentId;
  if (c.kind === 'browser' && c.agentId) return c.agentId;
  if ((c.kind === 'file' || c.kind === 'diff') && 'agent' in c.root) return c.root.agent;
  return null;
}

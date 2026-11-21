/**
 * Which right-panel tabs show (ACH-D92, ACH-D102): one shared list of hidden tabs. A tab both panels
 * have (Overview, Comms, Notes, Work) is hidden on every agent and on the SuperAgent at once; a tab only
 * one panel has (Decisions, Issues, Routines; Changes) only ever affects that panel. An opened hidden
 * view is transient, never a preference edit.
 */
export const PANEL_VIEWS = {
  agent: ['overview', 'comms', 'changes', 'notes', 'work'],
  super: ['overview', 'decisions', 'issues', 'routines', 'comms', 'notes', 'work'],
} as const;
export type PanelType = keyof typeof PANEL_VIEWS;
export type PanelView = (typeof PANEL_VIEWS)[PanelType][number];
export const PANEL_VIEW_LABELS: Record<PanelView, string> = { overview: 'Overview', comms: 'Comms', changes: 'Changes', notes: 'Notes', work: 'Work', decisions: 'Decisions', issues: 'Issues', routines: 'Routines' };
/** Before ACH-D102: the shown tabs, saved per panel type. Read once, to migrate. */
export type PanelTabPreferences = Partial<Record<PanelType, readonly string[]>>;

const TYPES = Object.keys(PANEL_VIEWS) as PanelType[];
/** Every view either panel has, each once, in one fixed order (the saved list keeps it). */
const ALL_VIEWS: PanelView[] = [...new Set<PanelView>([...PANEL_VIEWS.super, ...PANEL_VIEWS.agent])];
const hasView = (type: PanelType, view: string): view is PanelView => (PANEL_VIEWS[type] as readonly string[]).includes(view);

/** The saved hidden list, cleaned: known views only, each once, in a fixed order. */
export function hiddenPanelTabs(saved: unknown): PanelView[] {
  return Array.isArray(saved) ? ALL_VIEWS.filter(view => saved.includes(view)) : [];
}

/** A panel's tabs that are not hidden, in canonical order; never none (all of them, then). */
export function enabledPanelTabs(type: PanelType, hidden: unknown): PanelView[] {
  const off = hiddenPanelTabs(hidden);
  const enabled = PANEL_VIEWS[type].filter(view => !off.includes(view));
  return enabled.length ? enabled : [...PANEL_VIEWS[type]];
}

/**
 * The view the panel shows (ACH-76): the requested one while it is enabled, or while the user opened it
 * on purpose for this panel (`revealed`: the palette, "Open in the panel"); otherwise the first enabled
 * tab in canonical order. A default or a view left over from another agent never shows a hidden tab.
 */
export function shownPanelView(type: PanelType, hidden: unknown, requested: string, revealed: boolean): PanelView {
  const enabled = enabledPanelTabs(type, hidden);
  if ((enabled as readonly string[]).includes(requested)) return requested as PanelView;
  if (revealed && hasView(type, requested)) return requested;
  return enabled[0];
}

export function visiblePanelTabs(type: PanelType, hidden: unknown, active: string): PanelView[] {
  const enabled = enabledPanelTabs(type, hidden);
  return PANEL_VIEWS[type].filter(view => enabled.includes(view) || view === active);
}

/**
 * Whether a tab may be hidden from this panel: never the open one, and never one whose hiding would leave
 * any panel that has it with no tab at all (a shared tab hides on both).
 */
export function canHidePanelTab(type: PanelType, hidden: unknown, active: string, target: string): boolean {
  if (target === active || !hasView(type, target)) return false;
  const off = [...hiddenPanelTabs(hidden), target];
  return TYPES.every(t => !hasView(t, target) || PANEL_VIEWS[t].some(view => !off.includes(view)));
}

/** The hidden list after ticking or unticking `target` on this panel; unchanged when the guard refuses. */
export function togglePanelTab(type: PanelType, hidden: unknown, active: string, target: PanelView): PanelView[] {
  const off = hiddenPanelTabs(hidden);
  if (!hasView(type, target)) return off;
  if (off.includes(target)) return off.filter(view => view !== target);
  if (!canHidePanelTab(type, off, active, target)) return off;
  return ALL_VIEWS.filter(view => view === target || off.includes(view));
}

/** "Reset to default" on a panel: every tab it has shows again (a shared one on the other panel too). */
export function resetPanelTabs(type: PanelType, hidden: unknown): PanelView[] {
  return hiddenPanelTabs(hidden).filter(view => !hasView(type, view));
}

/**
 * The ACH-D102 migration: from the shown tabs saved per panel type to one hidden list. Whatever either
 * panel hid stays hidden, so nothing is lost; a shared tab hidden on one panel is hidden on both now.
 * A panel's saved list that was empty or unreadable showed every tab, and hides nothing.
 */
export function migratePanelTabs(saved: unknown): PanelView[] {
  if (!saved || typeof saved !== 'object') return [];
  const prefs = saved as Record<string, unknown>;
  const off = TYPES.flatMap(type => {
    const shown = Array.isArray(prefs[type]) ? (prefs[type] as unknown[]).filter(view => hasView(type, String(view))) : [];
    return shown.length ? PANEL_VIEWS[type].filter(view => !shown.includes(view)) : [];
  });
  return hiddenPanelTabs(off);
}

/**
 * Which right-panel tabs show (ACH-D92, ACH-D102): one shared list of hidden tabs. A tab both panels
 * have (Issues, Overview, Comms, Notes, Work) is hidden on every agent and on the SuperAgent at once; a
 * tab only one panel has (Decisions, Routines; Changes) only ever affects that panel. An opened hidden
 * view is transient, never a preference edit. With nothing saved, the defaults apply (ACH-D113): Issues,
 * Comms and Work show on every panel, everything else starts hidden.
 */
export const PANEL_VIEWS = {
  // Every agent's panel has the SuperAgent's Issues tab, first: the whole backlog (ACH-D113, ACH-80).
  agent: ['issues', 'overview', 'comms', 'changes', 'notes', 'work'],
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

/**
 * The tabs shown until the user chooses (ACH-D113, replacing ACH-D103): Issues, Comms and Work, in that
 * order, on every panel. "Reset to default" restores exactly these.
 */
export const DEFAULT_SHOWN_TABS: readonly PanelView[] = ['issues', 'comms', 'work'];
/** The hidden list until the user chooses: every other tab. */
export const DEFAULT_HIDDEN_TABS: readonly PanelView[] = ALL_VIEWS.filter(view => !DEFAULT_SHOWN_TABS.includes(view));

/**
 * The saved hidden list, cleaned: known views only, each once, in a fixed order. Nothing saved (not a
 * list) is the defaults; a saved list, even an empty one, is the user's own choice.
 */
export function hiddenPanelTabs(saved: unknown): PanelView[] {
  return Array.isArray(saved) ? ALL_VIEWS.filter(view => saved.includes(view)) : [...DEFAULT_HIDDEN_TABS];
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

/**
 * "Reset to default" on a panel: its tabs go back to the defaults (ACH-D103), a shared one on the other
 * panel too; the other panel's own tabs keep the user's choice.
 */
export function resetPanelTabs(type: PanelType, hidden: unknown): PanelView[] {
  const off = hiddenPanelTabs(hidden);
  return ALL_VIEWS.filter(view => (hasView(type, view) ? DEFAULT_HIDDEN_TABS.includes(view) : off.includes(view)));
}

/**
 * The ACH-D102 migration: from the shown tabs saved per panel type to one hidden list. Whatever either
 * panel hid stays hidden, so nothing is lost; a shared tab hidden on one panel is hidden on both now.
 * A panel's saved list that was empty or unreadable showed every tab, and hides nothing. With no
 * readable list for either panel the user never chose: undefined, and the ACH-D103 defaults apply.
 */
export function migratePanelTabs(saved: unknown): PanelView[] | undefined {
  if (!saved || typeof saved !== 'object') return undefined;
  const prefs = saved as Record<string, unknown>;
  const views = (type: PanelType): readonly PanelView[] => LEGACY_VIEWS[type];
  const chosen = TYPES.map(type => ({ type, shown: Array.isArray(prefs[type]) ? (prefs[type] as unknown[]).filter(view => views(type).includes(String(view) as PanelView)) : [] }))
    .filter(({ shown }) => shown.length);
  if (!chosen.length) return undefined;
  let off = hiddenPanelTabs(chosen.flatMap(({ type, shown }) => views(type).filter(view => !shown.includes(view))));
  // The union can hide every tab of a panel ({agent: [changes], super: [notes]}), which would show all of
  // them again: that panel keeps the tabs it had shown instead.
  for (const { type, shown } of chosen) {
    if (views(type).every(view => off.includes(view))) off = off.filter(view => !shown.includes(view));
  }
  return off;
}

/**
 * The tabs each panel had when the per-type lists were saved (before ACH-80): an agent's had no Issues,
 * so an old agent list never hides Issues. Only the SuperAgent's own choice about Issues carries over.
 */
const LEGACY_VIEWS: Record<PanelType, readonly PanelView[]> = {
  agent: ['overview', 'comms', 'changes', 'notes', 'work'],
  super: PANEL_VIEWS.super,
};

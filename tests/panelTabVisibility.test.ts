import assert from 'node:assert/strict';
import test from 'node:test';
import { canHidePanelTab, enabledPanelTabs, hiddenPanelTabs, migratePanelTabs, resetPanelTabs, visiblePanelTabs, togglePanelTab, PANEL_VIEWS } from '../web/right/panelTabVisibility.ts';
import { fitPanelTabs, stripKeyTarget } from '../web/right/panelTabsFit.ts';

// ACH-D92 and ACH-D102: one hidden list for both panels. A shared tab (Overview, Comms, Notes, Work)
// hides on every panel; Decisions, Issues, Routines and Changes only ever affect their own panel.

test('the hidden list is canonical, robust to stale or invalid values, and a panel never shows no tab', () => {
  for (const input of [undefined, null, {}, [], ['unknown'], 'notes']) assert.deepEqual(enabledPanelTabs('agent', input), PANEL_VIEWS.agent);
  assert.deepEqual(hiddenPanelTabs(['notes', 'overview', 'notes', 'nope']), ['overview', 'notes']);
  assert.deepEqual(enabledPanelTabs('super', ['overview', 'decisions', 'routines', 'changes']), ['issues', 'comms', 'notes', 'work']);
  assert.deepEqual(enabledPanelTabs('agent', [...PANEL_VIEWS.agent]), PANEL_VIEWS.agent, 'everything hidden reads as nothing hidden');
});

test('a shared tab hidden on one panel is hidden on the other; panel-only tabs stay apart', () => {
  const hidden = togglePanelTab('agent', [], 'comms', 'overview');
  assert.deepEqual(hidden, ['overview']);
  assert.ok(!enabledPanelTabs('agent', hidden).includes('overview'));
  assert.ok(!enabledPanelTabs('super', hidden).includes('overview'), 'Overview is gone from the SuperAgent too');
  const decisions = togglePanelTab('super', hidden, 'issues', 'decisions');
  assert.deepEqual(enabledPanelTabs('agent', decisions), ['comms', 'changes', 'notes', 'work'], 'agents have no Decisions to lose');
  const changes = togglePanelTab('agent', decisions, 'comms', 'changes');
  assert.ok(enabledPanelTabs('super', changes).includes('issues'), 'hiding Changes leaves the SuperAgent alone');
  assert.deepEqual(togglePanelTab('agent', changes, 'comms', 'overview'), ['decisions', 'changes'], 'ticking it again shows it on both');
});

test('the open tab, and the last tab of any panel that has it, cannot be hidden', () => {
  assert.deepEqual(togglePanelTab('agent', [], 'overview', 'overview'), []);
  assert.equal(canHidePanelTab('agent', [], 'overview', 'overview'), false);
  assert.deepEqual(togglePanelTab('agent', [], 'overview', 'issues'), [], 'a view this panel lacks is ignored');
  // Agents down to Work: it cannot go, though the SuperAgent still has Issues.
  const agentsOnlyWork = ['overview', 'comms', 'changes', 'notes'];
  assert.equal(canHidePanelTab('agent', agentsOnlyWork, 'overview', 'work'), false);
  // The SuperAgent down to Comms: hiding Comms from an agent panel would empty the SuperAgent's.
  const superOnlyComms = ['overview', 'decisions', 'issues', 'routines', 'notes', 'work'];
  assert.equal(canHidePanelTab('agent', superOnlyComms, 'changes', 'comms'), false);
  assert.deepEqual(togglePanelTab('agent', superOnlyComms, 'changes', 'comms'), superOnlyComms);
});

test('opening a hidden view reveals it transiently and leaving restores the saved configuration', () => {
  const hidden = ['comms', 'changes', 'notes', 'work'];
  assert.deepEqual(visiblePanelTabs('agent', hidden, 'notes'), ['overview', 'notes']);
  assert.deepEqual(visiblePanelTabs('agent', hidden, 'overview'), ['overview']);
  assert.deepEqual(hidden, ['comms', 'changes', 'notes', 'work']);
});

test("Reset to default shows every tab of that panel, the shared ones everywhere, and keeps the other panel's own", () => {
  assert.deepEqual(resetPanelTabs('agent', ['overview', 'decisions', 'changes']), ['decisions']);
  assert.deepEqual(resetPanelTabs('super', ['overview', 'decisions', 'changes']), ['changes']);
});

test("migration: the user's saved SuperAgent tabs [issues, comms, work] hide Overview and Notes everywhere", () => {
  const hidden = migratePanelTabs({ super: ['issues', 'comms', 'work'] });
  assert.deepEqual(hidden, ['overview', 'decisions', 'routines', 'notes']);
  assert.deepEqual(enabledPanelTabs('super', hidden), ['issues', 'comms', 'work']);
  assert.deepEqual(enabledPanelTabs('agent', hidden), ['comms', 'changes', 'work'], 'Overview and Notes are gone from agents too');
  // Anything either panel hid stays hidden; a panel saved empty, unreadable or absent hid nothing.
  assert.deepEqual(migratePanelTabs({ agent: ['comms', 'notes'], super: ['overview', 'issues', 'comms', 'notes', 'work'] }), ['overview', 'decisions', 'routines', 'work', 'changes']);
  for (const old of [undefined, null, {}, { agent: [] }, { agent: 'x' }, { super: ['nope'] }]) assert.deepEqual(migratePanelTabs(old), []);
});

test('a saved layout migrates once at load and the old per-panel lists are dropped', async () => {
  const storage = new Map<string, string>([['podcode:layout', JSON.stringify({ tabs: [], panes: [{ id: 'p1', tabId: null }], focused: 'p1', rightPanel: true, rightView: 'notes', superView: 'comms', panelTabs: { super: ['issues', 'comms', 'work'] } })]]);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) } });
  const L = await import('../web/layout.ts');
  assert.deepEqual(L.getLayout().hiddenPanelTabs, ['overview', 'decisions', 'routines', 'notes']);
  assert.equal(L.getLayout().panelTabs, undefined);
  L.setRightView('notes'); // the palette: transient, never a preference edit
  assert.deepEqual(L.getLayout().hiddenPanelTabs, ['overview', 'decisions', 'routines', 'notes']);
  const saved = JSON.parse(storage.get('podcode:layout')!);
  assert.deepEqual(saved.hiddenPanelTabs, ['overview', 'decisions', 'routines', 'notes']);
  assert.equal(saved.panelTabs, undefined);
  L.setHiddenPanelTabs([]);
  assert.equal(L.getLayout().hiddenPanelTabs, undefined, 'nothing hidden leaves nothing saved');
});

test('overflow and arrow navigation only contain configured views plus the active transient view', () => {
  const views = visiblePanelTabs('super', ['decisions', 'routines', 'comms', 'changes'], 'issues');
  const tabs = views.map(view => ({view, label:view}));
  for (const width of [180, 214, 260, 340]) {
    const fit = fitPanelTabs(tabs, 'issues', width);
    assert.ok(fit.visible.includes('issues'));
    assert.equal([...fit.visible,...fit.overflow].includes('decisions' as never), false);
  }
  assert.equal(stripKeyTarget(views, 'overview', 'ArrowRight'), 'issues');
  assert.equal(stripKeyTarget(views, 'work', 'ArrowRight'), 'overview');
});

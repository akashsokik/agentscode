import assert from 'node:assert/strict';
import test from 'node:test';
import { canHidePanelTab, DEFAULT_HIDDEN_TABS, enabledPanelTabs, hiddenPanelTabs, migratePanelTabs, resetPanelTabs, visiblePanelTabs, togglePanelTab, PANEL_VIEWS } from '../web/right/panelTabVisibility.ts';
import { fitPanelTabs, stripKeyTarget } from '../web/right/panelTabsFit.ts';

// ACH-D92 and ACH-D102: one hidden list for both panels. A shared tab (Overview, Comms, Notes, Work)
// hides on every panel; Decisions, Issues, Routines and Changes only ever affect their own panel.
// ACH-D103: with nothing saved, only Issues, Comms and Work show.

test('fresh defaults (ACH-D103): Issues, Comms and Work on the SuperAgent, Comms and Work on agents', () => {
  for (const nothing of [undefined, null, {}, 'notes']) {
    assert.deepEqual(enabledPanelTabs('super', nothing), ['issues', 'comms', 'work']);
    assert.deepEqual(enabledPanelTabs('agent', nothing), ['comms', 'work']);
  }
  assert.deepEqual(DEFAULT_HIDDEN_TABS, ['overview', 'decisions', 'routines', 'notes', 'changes']);
  // Everything else is hidden, not gone: still in the right-click menu (PANEL_VIEWS) and openable.
  assert.deepEqual(visiblePanelTabs('agent', undefined, 'overview'), ['overview', 'comms', 'work']);
});

test('the hidden list is canonical, robust to stale or invalid values, and a panel never shows no tab', () => {
  for (const shownAll of [[], ['unknown']]) assert.deepEqual(enabledPanelTabs('agent', shownAll), PANEL_VIEWS.agent, 'a saved empty list is the user showing every tab');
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

test("Reset to default restores exactly the ACH-D103 defaults on that panel and keeps the other panel's own tabs", () => {
  const user: string[] = []; // the user showed everything
  const superReset = resetPanelTabs('super', user);
  assert.deepEqual(enabledPanelTabs('super', superReset), ['issues', 'comms', 'work']);
  assert.ok(enabledPanelTabs('agent', superReset).includes('changes'), "agents' own Changes keeps the user's choice");
  const agentReset = resetPanelTabs('agent', ['issues']); // the SuperAgent's Issues hidden by the user
  assert.deepEqual(enabledPanelTabs('agent', agentReset), ['comms', 'work']);
  assert.ok(agentReset.includes('issues'), "the SuperAgent's own Issues stays hidden");
  assert.deepEqual(resetPanelTabs('super', resetPanelTabs('agent', user)), [...DEFAULT_HIDDEN_TABS], 'both panels reset: the defaults');
});

test("migration: the user's saved SuperAgent tabs [issues, comms, work] hide Overview and Notes everywhere", () => {
  const hidden = migratePanelTabs({ super: ['issues', 'comms', 'work'] });
  assert.deepEqual(hidden, ['overview', 'decisions', 'routines', 'notes']);
  assert.deepEqual(enabledPanelTabs('super', hidden), ['issues', 'comms', 'work']);
  assert.deepEqual(enabledPanelTabs('agent', hidden), ['comms', 'changes', 'work'], 'Overview and Notes are gone from agents too');
  // Anything either panel hid stays hidden; a panel saved empty, unreadable or absent hid nothing.
  assert.deepEqual(migratePanelTabs({ agent: ['comms', 'notes'], super: ['overview', 'issues', 'comms', 'notes', 'work'] }), ['overview', 'decisions', 'routines', 'work', 'changes']);
  // A union that would hide every tab of a panel keeps that panel's own saved tabs instead (Ivy L1).
  const both = migratePanelTabs({ agent: ['changes'], super: ['notes'] })!;
  assert.deepEqual(enabledPanelTabs('super', both), ['notes']);
  assert.deepEqual(enabledPanelTabs('agent', both), ['changes', 'notes']);
  // A user who saved all tabs shown keeps them all; one who never chose gets the defaults (undefined).
  assert.deepEqual(migratePanelTabs({ agent: [...PANEL_VIEWS.agent] }), []);
  for (const old of [undefined, null, {}, { agent: [] }, { agent: 'x' }, { super: ['nope'] }]) assert.equal(migratePanelTabs(old), undefined);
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
  assert.deepEqual(L.getLayout().hiddenPanelTabs, [], 'showing everything is saved as a choice, not as the defaults');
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

test('the Customise menu ticks only tabs that are shown, never an open hidden one (Ivy L2)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../web/right/RightPanel.tsx', import.meta.url), 'utf8');
  assert.match(src, /checked=\{enabled\.includes\(tab\.view\)\}/);
  assert.doesNotMatch(src, /checked=\{enabled\.includes\(tab\.view\) \|\| view === tab\.view\}/);
});

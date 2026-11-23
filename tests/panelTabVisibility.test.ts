import assert from 'node:assert/strict';
import test from 'node:test';
import { canHidePanelTab, DEFAULT_HIDDEN_TABS, enabledPanelTabs, hiddenPanelTabs, migratePanelTabs, resetPanelTabs, visiblePanelTabs, togglePanelTab, PANEL_VIEWS } from '../web/right/panelTabVisibility.ts';
import { fitPanelTabs, stripKeyTarget } from '../web/right/panelTabsFit.ts';

// ACH-D114 (with ACH-D92, ACH-D102, ACH-D113): the right panel is the user's view. Every panel has the
// same tabs in the same order, one shared hidden list covers them all, and the defaults are Issues, Comms
// and Work.

const ORDER = ['issues', 'comms', 'work', 'overview', 'notes', 'decisions', 'routines', 'changes'];

test('one tab set, in one order, on every panel (ACH-D114)', () => {
  assert.deepEqual([...PANEL_VIEWS.agent], ORDER);
  assert.deepEqual([...PANEL_VIEWS.super], ORDER);
});

test('fresh defaults: Issues, Comms and Work, in that order, on every panel', () => {
  for (const nothing of [undefined, null, {}, 'notes']) {
    assert.deepEqual(enabledPanelTabs('super', nothing), ['issues', 'comms', 'work']);
    assert.deepEqual(enabledPanelTabs('agent', nothing), ['issues', 'comms', 'work']);
  }
  assert.deepEqual(DEFAULT_HIDDEN_TABS, ['overview', 'notes', 'decisions', 'routines', 'changes']);
  // Everything else is hidden, not gone: still in the right-click menu and openable.
  assert.deepEqual(visiblePanelTabs('agent', undefined, 'overview'), ['issues', 'comms', 'work', 'overview']);
});

test('the hidden list is canonical, robust to stale or invalid values, and a panel never shows no tab', () => {
  for (const shownAll of [[], ['unknown']]) assert.deepEqual(enabledPanelTabs('agent', shownAll), ORDER, 'a saved empty list is the user showing every tab');
  assert.deepEqual(hiddenPanelTabs(['notes', 'overview', 'notes', 'nope']), ['overview', 'notes']);
  assert.deepEqual(enabledPanelTabs('agent', ORDER), ORDER, 'everything hidden reads as nothing hidden');
});

test('every tab is shared: hidden from any panel, hidden on all; ticked, shown on all', () => {
  for (const tab of ORDER) {
    const hidden = togglePanelTab('agent', [], 'issues' === tab ? 'comms' : 'issues', tab as never);
    assert.deepEqual(hidden, [tab]);
    assert.equal(enabledPanelTabs('super', hidden).includes(tab as never), false, `${tab} is gone from the SuperAgent's panel too`);
    assert.deepEqual(togglePanelTab('super', hidden, 'comms', tab as never), [], 'ticking it again shows it everywhere');
  }
});

test('the open tab, and the last visible tab, cannot be hidden', () => {
  assert.deepEqual(togglePanelTab('agent', [], 'overview', 'overview'), []);
  assert.equal(canHidePanelTab('agent', [], 'overview', 'overview'), false);
  const onlyWork = ORDER.filter(v => v !== 'work');
  assert.equal(canHidePanelTab('agent', onlyWork, 'issues', 'work'), false);
  assert.deepEqual(togglePanelTab('super', onlyWork, 'issues', 'work'), onlyWork);
});

test('opening a hidden view reveals it transiently and leaving restores the saved configuration', () => {
  const hidden = ['issues', 'comms', 'work', 'decisions', 'routines', 'changes'];
  assert.deepEqual(visiblePanelTabs('agent', hidden, 'decisions'), ['overview', 'notes', 'decisions']);
  assert.deepEqual(visiblePanelTabs('agent', hidden, 'overview'), ['overview', 'notes']);
  assert.deepEqual(hidden, ['issues', 'comms', 'work', 'decisions', 'routines', 'changes']);
});

test('Reset to default restores exactly the defaults', () => {
  assert.deepEqual(resetPanelTabs('agent', []), [...DEFAULT_HIDDEN_TABS]);
  assert.deepEqual(resetPanelTabs('super', ['issues', 'comms']), [...DEFAULT_HIDDEN_TABS]);
  assert.deepEqual(enabledPanelTabs('agent', resetPanelTabs('super', ['work'])), ['issues', 'comms', 'work']);
});

test("the user's saved hidden list keeps every choice: nothing hidden comes back, nothing flips", () => {
  // The user's own list today (ACH-D102): Overview, Decisions, Routines and Notes hidden.
  const user = ['overview', 'decisions', 'routines', 'notes'];
  assert.deepEqual(enabledPanelTabs('agent', user), ['issues', 'comms', 'work', 'changes']);
  assert.deepEqual(enabledPanelTabs('super', user), ['issues', 'comms', 'work', 'changes'], 'the same panel everywhere');
});

test('old per-panel lists migrate as their union: what either panel hid is hidden on every panel', () => {
  const hidden = migratePanelTabs({ super: ['issues', 'comms', 'work'] });
  assert.deepEqual(hidden, ['overview', 'notes', 'decisions', 'routines']);
  // A tab a panel never had is never hidden by that panel's list.
  assert.equal(migratePanelTabs({ agent: ['comms', 'work'] })!.some(v => v === 'issues' || v === 'decisions' || v === 'routines'), false);
  assert.equal(migratePanelTabs({ super: ['issues', 'comms'] })!.includes('changes'), false);
  assert.deepEqual(migratePanelTabs({ agent: ['comms', 'notes'], super: ['overview', 'issues', 'comms', 'notes', 'work'] }), ['work', 'overview', 'decisions', 'routines', 'changes']);
  // A union that would hide every tab of a panel keeps that panel's own saved tabs instead (Ivy L1).
  const both = migratePanelTabs({ agent: ['changes'], super: ['notes'] })!;
  assert.ok(enabledPanelTabs('agent', both).includes('notes'));
  assert.deepEqual(migratePanelTabs({ agent: ['overview', 'comms', 'changes', 'notes', 'work'] }), []);
  for (const old of [undefined, null, {}, { agent: [] }, { agent: 'x' }, { super: ['nope'] }]) assert.equal(migratePanelTabs(old), undefined);
});

test('a saved layout migrates once at load: one open tab, the old lists and the SuperAgent tab dropped', async () => {
  const storage = new Map<string, string>([['podcode:layout', JSON.stringify({ tabs: [], panes: [{ id: 'p1', tabId: null }], focused: 'p1', rightPanel: true, rightView: 'notes', superView: 'comms', panelTabs: { super: ['issues', 'comms', 'work'] } })]]);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) } });
  const L = await import('../web/layout.ts');
  assert.deepEqual(L.getLayout().hiddenPanelTabs, ['overview', 'notes', 'decisions', 'routines']);
  assert.equal(L.getLayout().panelTabs, undefined);
  assert.equal(L.getLayout().rightView, 'notes', "the agents' saved tab wins");
  assert.equal(L.getLayout().superView, undefined);
  L.setRightView('notes'); // the palette: transient, never a preference edit
  assert.deepEqual(L.getLayout().hiddenPanelTabs, ['overview', 'notes', 'decisions', 'routines']);
  const saved = JSON.parse(storage.get('podcode:layout')!);
  assert.equal(saved.panelTabs, undefined);
  assert.equal(saved.panelReveal, undefined);
  L.setHiddenPanelTabs([]);
  assert.deepEqual(L.getLayout().hiddenPanelTabs, [], 'showing everything is saved as a choice, not as the defaults');
});

test('overflow and arrow navigation only contain configured views plus the active transient view', () => {
  const views = visiblePanelTabs('super', ['decisions', 'routines', 'comms', 'changes'], 'issues');
  const tabs = views.map(view => ({ view, label: view }));
  for (const width of [180, 214, 260, 340]) {
    const fit = fitPanelTabs(tabs, 'issues', width);
    assert.ok(fit.visible.includes('issues'));
    assert.equal([...fit.visible, ...fit.overflow].includes('decisions' as never), false);
  }
  assert.equal(stripKeyTarget(views, 'issues', 'ArrowRight'), 'work');
  assert.equal(stripKeyTarget(views, 'notes', 'ArrowRight'), 'issues');
});

test('the Customise menu ticks only tabs that are shown, never an open hidden one (Ivy L2)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../web/right/RightPanel.tsx', import.meta.url), 'utf8');
  assert.match(src, /checked=\{enabled\.includes\(tab\.view\)\}/);
  assert.doesNotMatch(src, /checked=\{enabled\.includes\(tab\.view\) \|\| view === tab\.view\}/);
});

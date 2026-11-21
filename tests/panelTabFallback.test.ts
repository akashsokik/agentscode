import assert from 'node:assert/strict';
import test from 'node:test';
import { shownPanelView, visiblePanelTabs, type PanelType } from '../web/right/panelTabVisibility.ts';
import { getLayout, open, panelOwner, setPanelTabs, setRightView, setSuperView, SUPER_VIEWS } from '../web/layout.ts';
import { superPanelView } from '../web/superText.ts';

// ACH-76: a hidden right-panel tab must not come back when focus moves between agents, or between an
// agent and the SuperAgent. Only a tab opened on purpose (a tab, the palette, "Open in the panel")
// shows while hidden, and only on the panel it was opened for.

/** What RightPanel shows for a panel type, from the layout as it is now. */
function shown(type: PanelType): string {
  const l = getLayout();
  const requested = type === 'super' ? superPanelView(l.superView, SUPER_VIEWS) : l.rightView;
  const revealed = l.panelReveal?.view === requested && l.panelReveal.owner === panelOwner(l);
  return shownPanelView(type, l.panelTabs?.[type], requested, revealed);
}

test('a default or left-over view falls back to the first enabled tab, never a hidden one', () => {
  assert.equal(shownPanelView('agent', ['comms', 'notes'], 'overview', false), 'comms');
  assert.equal(shownPanelView('agent', ['notes', 'work'], 'overview', false), 'notes', 'canonical order, not the saved order');
  assert.equal(shownPanelView('agent', ['comms', 'notes'], 'notes', false), 'notes', 'an enabled view stays');
  assert.equal(shownPanelView('agent', ['comms'], 'overview', true), 'overview', 'opened on purpose: shows while hidden');
  assert.equal(shownPanelView('agent', ['comms'], 'decisions', true), 'comms', 'a view the panel type lacks never shows');
  assert.equal(shownPanelView('super', ['issues', 'comms'], 'decisions', false), 'issues', "the SuperAgent's Decisions default too");
  assert.equal(shownPanelView('agent', undefined, 'overview', false), 'overview', 'nothing hidden: unchanged');
});

test('hide Overview, then switch agent A to B: Overview stays hidden and the first visible tab shows', () => {
  open({ kind: 'agent', agentId: 'a' });
  setRightView('comms');
  setPanelTabs('agent', ['comms', 'notes', 'work']);
  // The view left over from an earlier session (or a fresh install) is Overview.
  setRightView('overview');
  open({ kind: 'agent', agentId: 'b' });
  assert.equal(shown('agent'), 'comms');
  assert.ok(!visiblePanelTabs('agent', getLayout().panelTabs?.agent, shown('agent')).includes('overview'));
  open({ kind: 'agent', agentId: 'a' });
  assert.equal(shown('agent'), 'comms', 'and coming back to A does not bring it back either');
});

test('the palette still reveals a hidden tab transiently, on that agent only', () => {
  setPanelTabs('agent', ['comms', 'notes']);
  open({ kind: 'agent', agentId: 'a' });
  setRightView('overview'); // "Open Overview panel tab" from the palette
  assert.equal(shown('agent'), 'overview');
  assert.deepEqual(visiblePanelTabs('agent', getLayout().panelTabs?.agent, 'overview'), ['overview', 'comms', 'notes']);
  assert.deepEqual(getLayout().panelTabs?.agent, ['comms', 'notes'], 'never a preference edit');
  open({ kind: 'agent', agentId: 'b' });
  assert.equal(getLayout().panelReveal, undefined, 'focus moved: the reveal is dropped');
  assert.equal(shown('agent'), 'comms');
});

test('SuperAgent to an agent and back never reveals a hidden tab on either panel', () => {
  setPanelTabs('agent', ['comms', 'notes']);
  setPanelTabs('super', ['issues', 'comms', 'work']);
  open({ kind: 'agent', agentId: 'super' });
  setSuperView('overview'); // opened on purpose on the SuperAgent's panel
  assert.equal(shown('super'), 'overview');
  open({ kind: 'agent', agentId: 'a' });
  assert.equal(shown('agent'), 'comms');
  open({ kind: 'agent', agentId: 'super' });
  assert.equal(shown('super'), 'issues', "back on the SuperAgent: its first enabled tab, Overview stays hidden");
  // "Open in the panel" for Work sets the SuperAgent's view too; on an agent whose Work is hidden it falls back.
  setPanelTabs('agent', ['notes']);
  open({ kind: 'agent', agentId: 'a' });
  setRightView('work');
  open({ kind: 'agent', agentId: 'super' });
  assert.equal(shown('super'), 'work', 'Work is enabled for the SuperAgent');
  open({ kind: 'agent', agentId: 'b' });
  assert.equal(shown('agent'), 'notes');
});

test('with only one tab left visible, every fallback lands on it', () => {
  setPanelTabs('agent', ['work']);
  setPanelTabs('super', ['routines']);
  for (const id of ['a', 'b']) {
    open({ kind: 'agent', agentId: id });
    assert.equal(shown('agent'), 'work');
  }
  open({ kind: 'agent', agentId: 'super' });
  assert.equal(shown('super'), 'routines');
});

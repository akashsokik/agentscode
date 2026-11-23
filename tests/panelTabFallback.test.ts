import assert from 'node:assert/strict';
import test from 'node:test';
import { shownPanelView, visiblePanelTabs, type PanelType } from '../web/right/panelTabVisibility.ts';
import { getLayout, open, panelOwner, setHiddenPanelTabs, setRightView, setSuperAgentId, setSuperView, SUPER_VIEWS } from '../web/layout.ts';
import { superPanelView } from '../web/superText.ts';

// ACH-76, ACH-D102: a hidden right-panel tab must not come back when focus moves between agents, or between an
// agent and the SuperAgent. Only a tab opened on purpose (a tab, the palette, "Open in the panel")
// shows while hidden, and only on the panel it was opened for.

// The snapshot says which agent is the SuperAgent (web/store.ts); here it is 'super'.
setSuperAgentId('super');

/** What RightPanel shows for a panel type, from the layout as it is now. */
function shown(type: PanelType): string {
  const l = getLayout();
  const requested = type === 'super' ? superPanelView(l.superView, SUPER_VIEWS) : l.rightView;
  const revealed = l.panelReveal?.view === requested && l.panelReveal.owner === panelOwner(l);
  return shownPanelView(type, l.hiddenPanelTabs, requested, revealed);
}

test('a default or left-over view falls back to the first enabled tab, never a hidden one', () => {
  assert.equal(shownPanelView('agent', ['overview'], 'overview', false), 'issues');
  assert.equal(shownPanelView('agent', ['work', 'issues', 'overview', 'comms', 'changes'], 'overview', false), 'notes', 'canonical order');
  assert.equal(shownPanelView('agent', ['overview'], 'notes', false), 'notes', 'an enabled view stays');
  assert.equal(shownPanelView('agent', ['overview'], 'overview', true), 'overview', 'opened on purpose: shows while hidden');
  assert.equal(shownPanelView('agent', ['overview'], 'decisions', true), 'issues', 'a view the panel type lacks never shows');
  assert.equal(shownPanelView('super', ['overview', 'decisions'], 'decisions', false), 'issues', "the SuperAgent's Decisions default too");
  assert.equal(shownPanelView('agent', [], 'overview', false), 'overview', 'nothing hidden: unchanged');
});

test('with the ACH-D113 defaults the fallback lands on Issues on every panel', () => {
  assert.equal(shownPanelView('super', undefined, 'decisions', false), 'issues');
  assert.equal(shownPanelView('super', undefined, 'overview', false), 'issues');
  assert.equal(shownPanelView('agent', undefined, 'overview', false), 'issues');
  assert.equal(shownPanelView('agent', undefined, 'changes', false), 'issues');
  assert.equal(shownPanelView('agent', undefined, 'work', false), 'work', 'a default tab that is open stays');
});

test('a fresh install: switching agents and the SuperAgent shows the defaults', () => {
  assert.equal(getLayout().hiddenPanelTabs, undefined, 'nothing saved yet');
  open({ kind: 'agent', agentId: 'a' });
  assert.equal(shown('agent'), 'issues', 'the initial Overview view falls back to Issues');
  open({ kind: 'agent', agentId: 'super' });
  assert.equal(shown('super'), 'issues', 'the initial Decisions view falls back to Issues');
});

test('hide Overview, then switch agent A to B: Overview stays hidden and the first visible tab shows', () => {
  open({ kind: 'agent', agentId: 'a' });
  setRightView('comms');
  setHiddenPanelTabs(['overview']);
  // The view left over from an earlier session (or a fresh install) is Overview.
  setRightView('overview');
  open({ kind: 'agent', agentId: 'b' });
  assert.equal(shown('agent'), 'issues');
  assert.ok(!visiblePanelTabs('agent', getLayout().hiddenPanelTabs, shown('agent')).includes('overview'));
  open({ kind: 'agent', agentId: 'a' });
  assert.equal(shown('agent'), 'issues', 'and coming back to A does not bring it back either');
});

test('Overview hidden on an agent is hidden on the SuperAgent too (ACH-D102)', () => {
  setHiddenPanelTabs(['overview']);
  open({ kind: 'agent', agentId: 'super' });
  assert.equal(shown('super'), 'decisions');
  assert.ok(!visiblePanelTabs('super', getLayout().hiddenPanelTabs, shown('super')).includes('overview'));
});

test('the palette still reveals a hidden tab transiently, on that agent only', () => {
  setHiddenPanelTabs(['overview', 'changes', 'work']);
  open({ kind: 'agent', agentId: 'a' });
  setRightView('overview'); // "Open Overview panel tab" from the palette
  assert.equal(shown('agent'), 'overview');
  assert.deepEqual(visiblePanelTabs('agent', getLayout().hiddenPanelTabs, 'overview'), ['issues', 'overview', 'comms', 'notes']);
  assert.deepEqual(getLayout().hiddenPanelTabs, ['overview', 'changes', 'work'], 'never a preference edit');
  open({ kind: 'agent', agentId: 'b' });
  assert.equal(getLayout().panelReveal, undefined, 'focus moved: the reveal is dropped');
  assert.equal(shown('agent'), 'issues');
});

test('SuperAgent to an agent and back never reveals a hidden tab on either panel', () => {
  // The user's own choice, migrated: Overview, Decisions, Routines and Notes hidden.
  setHiddenPanelTabs(['overview', 'decisions', 'routines', 'notes']);
  open({ kind: 'agent', agentId: 'super' });
  assert.equal(shown('super'), 'issues', 'the Decisions default falls back to the first visible tab');
  setSuperView('overview'); // opened on purpose on the SuperAgent's panel
  assert.equal(shown('super'), 'overview');
  open({ kind: 'agent', agentId: 'a' });
  setRightView('notes'); // a stale view on the agent panel, then focus moves
  open({ kind: 'agent', agentId: 'b' });
  assert.equal(shown('agent'), 'issues');
  open({ kind: 'agent', agentId: 'super' });
  assert.equal(shown('super'), 'issues', 'back on the SuperAgent: Overview stays hidden');
  // "Open in the panel" for Work sets the SuperAgent's view too; where Work is hidden it falls back.
  setHiddenPanelTabs(['overview', 'decisions', 'routines', 'notes', 'work']);
  open({ kind: 'agent', agentId: 'a' });
  setRightView('work');
  assert.equal(shown('agent'), 'work', 'opened on purpose on this agent');
  open({ kind: 'agent', agentId: 'super' });
  assert.equal(shown('super'), 'issues');
  open({ kind: 'agent', agentId: 'b' });
  assert.equal(shown('agent'), 'issues');
});

test('with only one tab left visible, every fallback lands on it', () => {
  setHiddenPanelTabs(['overview', 'comms', 'changes', 'notes', 'decisions', 'issues', 'routines']);
  for (const id of ['a', 'b']) {
    open({ kind: 'agent', agentId: id });
    assert.equal(shown('agent'), 'work');
  }
  open({ kind: 'agent', agentId: 'super' });
  assert.equal(shown('super'), 'work');
});

test("the SuperAgent's panel has one owner: its own pane and the Issues, issue and PR pages (ACH-D55)", () => {
  const userHidden = ['overview', 'decisions', 'routines', 'notes'];
  // Ivy's probe: Decisions revealed on the SuperAgent's pane, then an issue opens from the panel.
  setHiddenPanelTabs(userHidden);
  open({ kind: 'agent', agentId: 'super' });
  assert.equal(panelOwner(getLayout()), '@super-panel');
  setSuperView('decisions');
  assert.equal(shown('super'), 'decisions');
  open({ kind: 'issues', issueId: 'i1' });
  assert.equal(panelOwner(getLayout()), '@super-panel');
  assert.equal(shown('super'), 'decisions', 'the panel stays as it was while the issue opens');
  // Issues hidden and revealed, then an issue clicked in that list: the list stays.
  setHiddenPanelTabs([...userHidden, 'issues']);
  open({ kind: 'agent', agentId: 'super' });
  setSuperView('issues');
  open({ kind: 'issues', issueId: 'i2' });
  assert.equal(shown('super'), 'issues');
  open({ kind: 'issue', issueId: 'i2' });
  assert.equal(shown('super'), 'issues', 'the issue in its own tab keeps the list too');
  // The reverse: Routines revealed on the Issues page, then the SuperAgent's own pane.
  setHiddenPanelTabs(userHidden);
  open({ kind: 'pullRequests' });
  setSuperView('routines');
  open({ kind: 'agent', agentId: 'super' });
  assert.equal(shown('super'), 'routines');
  // Moving to another agent still drops it.
  open({ kind: 'agent', agentId: 'a' });
  open({ kind: 'agent', agentId: 'super' });
  assert.equal(shown('super'), 'issues');
});

test('an opened hidden tab is never written to the saved layout', () => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) } });
  open({ kind: 'agent', agentId: 'a' });
  setRightView('overview');
  assert.ok(getLayout().panelReveal);
  assert.equal(JSON.parse(storage.get('podcode:layout')!).panelReveal, undefined);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { shownPanelView, visiblePanelTabs } from '../web/right/panelTabVisibility.ts';
import { getLayout, open, setHiddenPanelTabs, setRightView, setSuperView, showNotesPanel } from '../web/layout.ts';

// ACH-76 and ACH-D114: the right panel is the user's view. Switching agents, or between an agent and
// the SuperAgent or the Issues page, never changes the open tab. A hidden tab shows only while opened on
// purpose; a saved or default view that is hidden falls back to the first visible tab.

/** What RightPanel shows, from the layout as it is now (the same on every panel). */
function shown(): string {
  const l = getLayout();
  return shownPanelView('agent', l.hiddenPanelTabs, l.rightView, l.panelReveal?.view === l.rightView);
}

test('a default or saved view that is hidden falls back to the first visible tab, never a hidden one', () => {
  assert.equal(shownPanelView('agent', undefined, 'overview', false), 'issues', 'the defaults: Issues first');
  assert.equal(shownPanelView('agent', ['issues', 'overview'], 'overview', false), 'comms');
  assert.equal(shownPanelView('agent', ['issues', 'comms', 'work', 'decisions'], 'decisions', false), 'overview', 'canonical order');
  assert.equal(shownPanelView('agent', undefined, 'work', false), 'work', 'a visible tab stays');
  assert.equal(shownPanelView('agent', undefined, 'routines', true), 'routines', 'opened on purpose: shows while hidden');
  assert.equal(shownPanelView('agent', undefined, 'nonsense', true), 'issues', 'an unknown view never shows');
});

test('a fresh install opens on Issues, whoever is focused', () => {
  assert.equal(getLayout().hiddenPanelTabs, undefined, 'nothing saved yet');
  for (const kind of [{ kind: 'agent', agentId: 'a' }, { kind: 'agent', agentId: 'super' }, { kind: 'issues' }] as const) {
    open(kind);
    assert.equal(shown(), 'issues');
  }
});

test('switching agents, or to the SuperAgent or the Issues page, never changes the open tab', () => {
  setHiddenPanelTabs(['overview', 'decisions', 'routines', 'notes']); // the user's own choice
  open({ kind: 'agent', agentId: 'a' });
  setRightView('work');
  for (const kind of [{ kind: 'agent', agentId: 'b' }, { kind: 'agent', agentId: 'super' }, { kind: 'issues', issueId: 'i1' }, { kind: 'pullRequests' }, { kind: 'agent', agentId: 'a' }] as const) {
    open(kind);
    assert.equal(shown(), 'work', `still Work with ${JSON.stringify(kind)} in front`);
    assert.deepEqual(visiblePanelTabs('agent', getLayout().hiddenPanelTabs, shown()), ['issues', 'comms', 'work', 'changes']);
  }
});

test('a hidden tab opened on purpose stays open across switches, until another tab is picked', () => {
  setHiddenPanelTabs(['overview', 'decisions', 'routines', 'notes']);
  open({ kind: 'agent', agentId: 'a' });
  setSuperView('decisions'); // the palette, or the older SuperAgent name for it
  assert.equal(shown(), 'decisions');
  open({ kind: 'agent', agentId: 'b' });
  open({ kind: 'issues', issueId: 'i2' });
  assert.equal(shown(), 'decisions', 'the user opened it; focus does not take it away');
  assert.deepEqual(getLayout().hiddenPanelTabs, ['overview', 'decisions', 'routines', 'notes'], 'never a preference edit');
  setRightView('comms');
  assert.equal(shown(), 'comms');
  showNotesPanel();
  assert.equal(shown(), 'notes', '"Open in Notes" opens it even while hidden');
});

test('a hidden saved view falls back after a restart: the reveal is never saved', () => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) } });
  setHiddenPanelTabs(['overview']);
  setRightView('overview');
  assert.ok(getLayout().panelReveal);
  const saved = JSON.parse(storage.get('podcode:layout')!);
  assert.equal(saved.panelReveal, undefined);
  assert.equal(shownPanelView('agent', saved.hiddenPanelTabs, saved.rightView, false), 'issues');
});

test('with only one tab left visible, every fallback lands on it', () => {
  setHiddenPanelTabs(['issues', 'comms', 'overview', 'notes', 'decisions', 'routines', 'changes']);
  setRightView('work');
  setRightView('comms');
  setHiddenPanelTabs(['issues', 'comms', 'overview', 'notes', 'decisions', 'routines', 'changes']);
  open({ kind: 'agent', agentId: 'x' });
  assert.equal(shownPanelView('agent', getLayout().hiddenPanelTabs, 'issues', false), 'work');
  assert.equal(shownPanelView('agent', getLayout().hiddenPanelTabs, 'changes', false), 'work');
});

test("each tab's scope (ACH-D115): Changes follows the project, Comms and Overview the team, the rest everything", async () => {
  const fs = await import('node:fs');
  const panel = fs.readFileSync(new URL('../web/right/RightPanel.tsx', import.meta.url), 'utf8');
  const changes = fs.readFileSync(new URL('../web/right/ChangesView.tsx', import.meta.url), 'utf8');
  // Changes: the focused pane's project (layout.projectId, as Work), an agent picked per project.
  assert.match(changes, /const projectId = currentProjectId\(layout, /);
  assert.match(changes, /const here = choices\.filter\(a => projectId !== undefined && a\.projectIds!\.includes\(projectId\)\)/);
  assert.match(changes, /if \(target !== projectId\) setProject\(target\);/, 'picking another project\'s agent switches the project');
  // Work keeps its own project scope; Issues, Decisions and Routines take nothing from the focus.
  assert.match(panel, /view === 'work' \? <WorkPanel \/>/);
  assert.match(panel, /view === 'issues' \? <IssuesView \/>/);
  assert.match(panel, /view === 'decisions' \? <DecisionsView \/>/);
  assert.match(panel, /view === 'routines' \? <RoutinesView \/>/);
  // Comms and Overview: the team, with a switch to the focused agent.
  assert.match(panel, /<OverviewView focused=\{focused\} \/>/);
  assert.match(panel, /options=\{\[\{ value: 'team', label: 'Team' \}, \{ value: 'agent', label: one\.name \}\]\}/);
});

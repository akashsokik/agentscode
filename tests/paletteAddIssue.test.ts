import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { requestAddIssue, takeAddIssue } from '../web/issues/addIssueRequest.ts';

// ACH-209 (Rhea's notes on ALL-3): the palette's Add issue opens the composer in the focused Issues pane
// only, through a request that pane takes once, with no setTimeout or window event.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('a request is taken once, and only by the focused pane', () => {
  assert.equal(takeAddIssue(true), false, 'nothing asked yet');
  requestAddIssue();
  // Two Issues panes are open; only the focused one opens its composer.
  assert.equal(takeAddIssue(false), false, 'an unfocused pane leaves it');
  assert.equal(takeAddIssue(true), true, 'the focused pane takes it');
  assert.equal(takeAddIssue(true), false, 'once');
  assert.equal(takeAddIssue(false), false);
  // A second request is a new one.
  requestAddIssue();
  requestAddIssue();
  assert.equal(takeAddIssue(true), true);
  assert.equal(takeAddIssue(true), false, 'two requests before a take still open one composer');
});

test('the palette has Add issue; it opens the Issues tab and asks the focused pane, with no timer or window event', () => {
  const palette = read('web/ui/CommandPalette.tsx');
  assert.match(palette, /action\(\{ id: 'add-issue', title: 'Add issue', [^}]*run: actions\.addIssue \}\);/);
  assert.match(palette, /addIssue: \(\) => void;/, 'in PaletteActions');
  const app = read('web/App.tsx');
  const addIssue = app.slice(app.indexOf('addIssue: () => {'), app.indexOf('palette: () => setDialog'));
  assert.match(addIssue, /open\(\{ kind: 'issues' \}\);[\s\S]*requestAddIssue\(\);/);
  assert.doesNotMatch(addIssue, /setTimeout|dispatchEvent/);
  const page = read('web/issues/IssuesPage.tsx');
  assert.match(page, /const addRequest = useAddIssueRequest\(\);\n  useEffect\(\(\) => \{\n    if \(takeAddIssue\(chrome\.focused\)\) setAdding\(true\);\n  \}, \[addRequest, chrome\.focused\]\);/);
  assert.doesNotMatch(page, /podcode:add-issue/, 'no global event: every mounted pane would open');
});

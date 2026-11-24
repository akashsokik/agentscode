import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// ACH-96 S9.3 (ACH-D141: built as the approved demo, ec52da5 next.patch): a paired Mac's agent tab
// in the existing BrowserPane, fed by its stream. These pin the wiring the demo's rules cannot see:
// that the pane follows what that Mac says, and that input only goes while this Mac drives.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const pane = read('web/panes/BrowserPane.tsx');
const remote = pane.slice(pane.indexOf('function RemoteBrowserPane('), pane.indexOf('function LocalBrowserPane('));
const store = read('web/remoteBrowser.ts');

test('a tab is a paired Mac\'s by its id, and shows that Mac\'s stream only where the Mac lists browser', () => {
  assert.match(pane, /const machineId = splitRemoteId\(props\.id\)\?\.machineId;/);
  assert.match(remote, /const away = !machine \|\| !canDo\(machine, 'browser'\);/);
  assert.match(remote, /useEffect\(\(\) => \(away \? undefined : watchRemoteTab\(id\)\), \[id, away\]\);/, 'the socket is held only while the pane shows the tab');
  assert.match(remote, /new ResizeObserver\(\(\) => sizeRemoteTab\(id, el\.clientWidth, el\.clientHeight\)\)/);
});

test('watching leaves the page alone: input handlers, the address bar and navigation only while this Mac drives', () => {
  assert.match(remote, /const driving = Boolean\(tab\?\.paused\);/);
  assert.match(remote, /const input = driving \? \{/);
  assert.match(remote, /readOnly=\{!driving\}/);
  for (const label of ['Back', 'Forward']) assert.match(remote, new RegExp(`label="${label}" disabled=\\{!driving \\|\\| `));
  assert.match(remote, /disabled=\{!driving\} onClick=\{\(\) => nav\(tab\?\.loading \? 'stop' : 'reload'\)\}/);
  assert.match(remote, /if \(driving && value\.trim\(\)\) sendRemoteInput\(id, \{ t: 'nav', op: 'navigate'/);
  // Cmd stays with this Mac; that Mac drops it too (blockedRemoteKey).
  assert.match(remote, /if \(e\.metaKey \|\| e\.nativeEvent\.isComposing/);
  // DevTools, the error count and opening outside stay on that Mac.
  assert.doesNotMatch(remote, /'devtools'|'external'|ExternalLink|icon=\{Code\}|tab\??\.errors/);
});

test('the pane follows that Mac: driving is what it says, never a local flip', () => {
  assert.match(store, /tab: \{ \.\.\.tab, paused: controller === 'you' \}/);
  assert.match(store, /export function setRemoteDriving\(id: string, paused: boolean\): void \{\n  send\(id, \{ t: paused \? 'take-over' : 'hand-back' \}\);\n\}/);
  assert.doesNotMatch(store, /__remoteBrowser/, 'the demo\'s hook is gone');
  assert.match(store, /if \(opened && heard\.has\(machineId\)/, 'a reconnect does not pop every tab open');
  assert.match(store, /!listed\.has\(t\.content\.id\)\) dropBrowserTab\(t\.id\)/, 'a tab closed there leaves the layout');
  assert.match(store, /const FINAL = new Set\(\[4403, 4404, 4409, 4429, 4503\]\);/, 'refused, gone or too old: not retried');
});

test('the driver bar names the Mac: "Hal on Mac mini" there (ACH-D141), and "M3 laptop took over this tab" on the Mac whose tab it is', () => {
  assert.match(pane, /const who = place \? `\$\{name\} on \$\{place\}` : name;/);
  assert.match(pane, /tab\.takenBy \? `\$\{tab\.takenBy\} took over this tab` : `You have this tab\. \$\{name\} waits until you hand it back\.`/);
  assert.match(remote, /const note = driving \? `Signed-in sessions on \$\{place\} are visible here\.`/, 'ACH-D140');
});

test('this Mac\'s native browser never syncs or destroys a paired Mac\'s tab ids', () => {
  assert.match(read('web/browser.ts'), /tab\.content\.kind === 'browser' && !isRemoteId\(tab\.content\.id\)/);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { STATUS_MARKS, statusTone, type StatusState } from '../web/ui/statusMarks.ts';

const web = new URL('../web/', import.meta.url);
function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? sources(path.join(dir, entry.name)) : /\.(tsx?|css)$/.test(entry.name) ? [path.join(dir, entry.name)] : []);
}

test('ACH-57: StatusMark is the sole working spinner; no copied glyph, frame loop, pulsing dot or CSS spinner', () => {
  const failures: string[] = [];
  for (const file of sources(web.pathname)) {
    const name = path.relative(web.pathname, file);
    const source = fs.readFileSync(file, 'utf8');
    // The icon facade still exports the glyph; nothing draws it (ACH-229, ACH-D192: StatusMark included).
    if (name === 'mono/icons.tsx') continue;
    const variants = /TerminalSpinner|DotSpinner|WorkingDot|tile-spinner|zen-tool-spin|zen-spin|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]|\banimate-(?:spin|pulse)\b|\b(?:Loader|LoaderCircle|Loading\w*Icon)\b|(?:function|const)\s+\w*Spinner\b/;
    if (variants.test(source)) failures.push(name);
  }
  assert.deepEqual(failures, [], 'working and loading marks must render through StatusMark pending');
  // Pending is the dots engine's mark, stilled by the engine under Reduce Motion (ACH-D192), not a spun glyph.
  assert.equal(STATUS_MARKS.pending.glyph, 'ActivityMark');
  for (const state of Object.keys(STATUS_MARKS) as StatusState[]) for (const quiet of [false, true]) assert.doesNotMatch(statusTone(state, quiet), /animate-/);
});

test('ACH-57: a running phase keeps the pending glyph when motion is reduced', () => {
  const tile = fs.readFileSync(new URL('../web/mono/ActivityTile.tsx', import.meta.url), 'utf8');
  const transcript = fs.readFileSync(new URL('../web/panes/Transcript.tsx', import.meta.url), 'utf8');
  // A running phase's mark: the activity mark in a transcript (its still glyph under Reduce Motion, ACH-D177), else the spinner.
  assert.match(tile, /spinning \? working : mark/);
  assert.match(tile, /const working = colour && motion \? <StatusMark state="pending" activity=/);
  assert.match(transcript, /spinning=\{active\}/);
  assert.doesNotMatch(transcript, /spinning=\{active && !reducedMotion\(\)\}/);
});

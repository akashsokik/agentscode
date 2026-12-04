import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { COARSE_MAX_PX, LOADING_COLOUR, LOADING_MOTION } from '../web/activityMotion.ts';
import { markPx, STATUS_MARKS, statusTone, statusWord, statusWordsTone, type StatusState } from '../web/ui/statusMarks.ts';

// ACH-D45: one status mark in MonoCode's style (InboxPrChecks checkMark), never a bare tick or cross.

test('each state uses MonoCode\'s circled glyph and the theme colour', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(STATUS_MARKS).map(([s, m]) => [s, m.glyph])), {
    pass: 'CheckCircle', fail: 'CircleX', pending: 'ActivityMark', cancel: 'Minus', skip: 'CircleDashed', unknown: 'CircleHelp', warn: 'AlertCircle',
  });
  assert.equal(STATUS_MARKS.pass.tone, 'text-success');
  assert.equal(STATUS_MARKS.fail.tone, 'text-danger');
  assert.equal(STATUS_MARKS.pending.tone, 'text-content', 'pending is the dots mark in the neutral text colour (ACH-D192), no spin');
  for (const m of Object.values(STATUS_MARKS)) assert.ok(!['Check', 'X', 'CheckCheck'].includes(m.glyph as string), 'never a bare tick, cross or double tick');
});

test('quiet drops the colour but keeps the glyph; words colour only failures and warnings', () => {
  assert.equal(statusTone('pass', true), 'text-content/40');
  assert.equal(statusTone('pending', true), 'text-content/40');
  for (const state of Object.keys(STATUS_MARKS) as StatusState[]) assert.doesNotMatch(statusTone(state), /animate-/, `${state}: no CSS animation (ACH-D192)`);
  assert.equal(statusWordsTone('fail'), 'text-danger');
  assert.equal(statusWordsTone('warn'), 'text-warning');
  assert.equal(statusWordsTone('pass'), 'text-content/55');
  assert.equal(statusWord('pending' as StatusState), 'In progress');
});

test('the status places listed for ACH-D45 use the shared mark, not a bare tick or cross', () => {
  const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const pr = read('web/prs/PullRequestsPane.tsx');
  assert.doesNotMatch(pr, /icon: (Check|X)\b/);
  assert.match(pr, /<StatusMark state=\{state\}/);
  assert.doesNotMatch(read('web/panes/CommsPane.tsx'), /CheckCheck, className/, 'handled is no longer a double tick');
  assert.match(read('web/panes/CommsPane.tsx'), /node=\{<StatusMark state="warn" \/>\}/, 'the used-up message budget is the warn mark');
  assert.doesNotMatch(read('web/panes/CommsPane.tsx'), /AlertCircle/);
  assert.doesNotMatch(read('web/panes/Transcript.tsx'), /<X className="size-3.5 shrink-0 text-danger"/);
  assert.match(read('web/panes/PeerMessages.tsx'), /<StatusMark state=\{TONE_STATE\[tone\]\}/);
  assert.match(read('web/App.tsx'), /<StatusMark state=\{t.tone === 'error' \? 'fail' : 'pass'\}/);
});

test('ACH-D48: stopped is the cancel mark, a gone tab is a dashed circle, decision chips carry a D and can drop it', () => {
  const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const comms = read('web/panes/CommsPane.tsx');
  assert.match(comms, /stopped: \{ status: 'cancel' \}/, 'a stopped conversation in the list');
  assert.match(comms, /node=\{<StatusMark state="cancel" \/>\}>\s*<p[^>]*>\s*<span[^>]*>Conversation stopped/, 'and in its timeline');
  const app = read('web/App.tsx');
  assert.match(app, /const GONE_ICON = <CircleDashed className="size-3.5 shrink-0 text-content\/40"/);
  assert.equal(app.match(/icon: GONE_ICON, headline: '(Removed|Deleted)'/g)?.length, 2, 'removed agent and deleted channel');
  assert.doesNotMatch(app, /icon: <X /, 'no tab shows the close glyph as its icon');
  const parts = read('web/notes/parts.tsx');
  const decision = parts.slice(parts.indexOf('export function DecisionGlyph'), parts.indexOf('export function NoteGlyph'));
  assert.match(decision, /M4\.5 3h3\.2a4\.8 5 0 0 1 0 10H4\.5Z/, 'an outlined D');
  assert.doesNotMatch(decision, /m3\.5 8\.5 3 3 6-7/, 'not the tick');
  assert.match(parts, /if \(!show\) return null;/);
  const chip = read('web/notes/RefChip.tsx');
  assert.match(chip, /glyph = true \}: \{/, 'RefChip takes glyph, on by default');
  assert.match(chip, /glyph=\{glyph \? <span/, 'the thin variant honours context glyphs for both modes through the base');
});

test('the pending chips on delegations and threads use the shared mark, with their own words (ACH-39)', () => {
  const peer = fs.readFileSync(new URL('../web/panes/PeerMessages.tsx', import.meta.url), 'utf8');
  const chip = peer.slice(peer.indexOf('function StateChip('), peer.indexOf('function StateChip(') + 500);
  assert.match(chip, /<StatusText state="pending">\{state\.label\}<\/StatusText>/, 'a delegation at work: the pending mark, then its label');
  assert.doesNotMatch(peer, /TerminalSpinner/, 'no spinner of its own');
  const posts = fs.readFileSync(new URL('../web/panes/ChannelPosts.tsx', import.meta.url), 'utf8');
  const card = posts.slice(posts.indexOf('function ThreadCard('), posts.indexOf('function ThreadCard(') + 1200);
  assert.match(card, /working`, icon: <StatusMark state="pending" activity=\{agentActivity\(working\[0\], 16\)\} \/> \}/, 'a thread someone works on: the first worker\'s activity mark (ACH-D179); its label stays in the title');
  assert.doesNotMatch(card, /<Loader\b/, 'no hand-picked loader');
});

test('a channel post\'s delivery line uses the shared pending mark, no spinner of its own (ACH-44)', () => {
  const src = fs.readFileSync(new URL('../web/panes/ChannelPosts.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /TerminalSpinner/, 'no TerminalSpinner left in ChannelPosts');
  assert.match(src, /<StatusText key=\{status\} state="pending">\{n\} \{DELIVERY_LABEL\[status\]\.toLowerCase\(\)\}<\/StatusText>/, 'the counts row');
  assert.match(src, /<StatusText state="pending">\{DELIVERY_LABEL\[d\.status\]\}<\/StatusText>/, 'each agent, keeping its label');
});

test('ACH-229, ACH-D192: pending is the app\'s one loading mark, the thinking dots in the neutral text colour, at the row\'s icon size', () => {
  assert.equal(LOADING_MOTION, 'thinking');
  assert.equal(LOADING_COLOUR, 'var(--color-content)', 'the text colour as the theme sets it, resolved on the page');
  // Each site keeps its icon size; never below the coarse field's 12 px (ACH-171); the default size-4 is 16.
  assert.deepEqual(['size-2.5', 'size-3', 'size-3.5', 'size-4', 'size-10', '', 'mt-0.5 size-3.5', 'size-3.5 shrink-0', 'max-size-3'].map(markPx), [12, 12, 14, 16, 40, 16, 14, 14, 16]);
  assert.equal(COARSE_MAX_PX, 12);
  const mark = fs.readFileSync(new URL('../web/ui/StatusMark.tsx', import.meta.url), 'utf8');
  assert.match(mark, /if \(state === 'pending'\) return <ActivityCanvas activity=\{activity \?\? \{ motion: LOADING_MOTION, colour: LOADING_COLOUR, size: markPx\(className\) \}\} label=\{label\} named=\{Boolean\(activity\)\} \/>;/, 'every pending mark is the engine\'s; an agent\'s activity when given');
  assert.match(mark, /title=\{named \? MOTION_LABEL\[activity\.motion\] : undefined\}/, 'loading is not named "Thinking" on hover');
  assert.doesNotMatch(mark, /LoaderCircle|animate-spin/);
  assert.doesNotMatch(fs.readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8'), /--animate-spin|spin-turns/, 'the spin token went with the spinner');
});

test('ACH-229: the Comms delegation chip sits centred on its line, in a flex parent, not on the text baseline', () => {
  const peer = fs.readFileSync(new URL('../web/panes/PeerMessages.tsx', import.meta.url), 'utf8');
  assert.match(peer, /<span className="ml-2 flex shrink-0 items-center text-\[12px\]"><StateChip state=\{state\} \/><\/span>/);
  assert.doesNotMatch(peer, /<span className="ml-2 text-\[12px\]"><StateChip/);
});

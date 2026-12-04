import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { compactAgo, TIME_SLOT } from '../web/panelList.ts';

// ACH-234 (ACH-D193): a working or loading mark and a time never show together. While an agent works,
// its row shows the mark only, with no ticking clock beside it; once it stops, the time only, in one
// unit, with tabular numerals, in a slot of fixed width, so changing digits never shift the row.
// The rows are .tsx, so they are read as source.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
/** A function's source, from its declaration to the next top-level declaration. */
function fn(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  const end = source.slice(start + 1).search(/\n(?:export )?(?:function|const|\/\*\*) /);
  return source.slice(start, end < 0 ? undefined : start + 1 + end);
}
const CLOCK = /relativeTime\(|compactAgo\(|elapsedWords\(|shortAgo\(|useElapsedFrom|formatWorkingDuration|useNow\(/;

test('the slot is one fixed width, right-aligned, and the time in it one unit of at most three characters', () => {
  for (const cls of ['w-6', 'shrink-0', 'justify-end']) assert.ok(TIME_SLOT.split(' ').includes(cls), cls);
  assert.doesNotMatch(TIME_SLOT, /\b(?:min-w|max-w|w-auto|w-fit)\b/);
  const now = Date.UTC(2026, 11, 4, 12);
  const times = [0, 20_000, 5 * 60_000, 59 * 60_000, 2 * 3_600_000, 23 * 3_600_000, 3 * 86_400_000].map(ago => compactAgo(now - ago, now));
  assert.deepEqual(times, ['now', 'now', '5m', '59m', '2h', '23h', '3d']);
  for (const time of times) assert.ok(time.length <= 3, time);
});

test('sidebar agent card: the mark alone while working, the time alone when idle', () => {
  const mark = fn(read('web/sidebar/Sidebar.tsx'), 'AgentStateMark');
  const working = mark.slice(mark.indexOf("if (agent.status === 'working')"), mark.indexOf("if (agent.status === 'error')"));
  assert.match(working, /<span className=\{TIME_SLOT\} title=\{workingWords\(agent, ts => relativeTime\(ts, now\)\)\}>\s*<StatusMark state="pending" activity=\{workingMark\(agent, 14\)\} \/>\s*<\/span>/, 'the mark, its words only on hover');
  assert.doesNotMatch(working.replace('title={workingWords(agent, ts => relativeTime(ts, now))}', ''), CLOCK, 'no time beside the mark');
  const idle = mark.slice(mark.indexOf("if (agent.status === 'error')"));
  assert.match(idle, /<span className=\{cx\(TIME_SLOT, 'text-\[11px\] tabular-nums text-content\/40'\)\}>\{compactAgo\(agent\.lastActiveAt, now\)\}<\/span>/);
  assert.doesNotMatch(idle, /StatusMark/, 'no mark beside the time');
});

test('Home and the right panel: the mark alone while working, the time alone when idle', () => {
  const home = fn(read('web/panes/HomePane.tsx'), 'AgentRow');
  assert.match(home, /agent\.status === 'working' \? <span className=\{TIME_SLOT\}><StatusMark state="pending" className="size-3\.5" activity=\{agentActivity\(agent, 14\)\} \/><\/span>/);
  assert.match(home, /: <span className=\{`\$\{TIME_SLOT\} tabular-nums text-content\/35`\}>\{compactAgo\(agent\.lastActiveAt, now\)\}<\/span>;/);
  assert.doesNotMatch(home, /turnStartedAt/, 'no clock from the turn\'s start');
  const overview = read('web/right/AgentOverview.tsx');
  assert.match(overview, /meta=\{working \? <span className=\{TIME_SLOT\}><StatusMark state="pending" quiet className="size-3" activity=\{agentActivity\(a, 12\)\} \/><\/span>\n\s+: <>\{failed \? <StatusMark state="fail" className="size-3" \/> : null\}<span className=\{TIME_SLOT\}>\{time\}<\/span><\/>\}>/);
});

test('the transcript working row: the activity mark alone while live; the clock once the turn settles', () => {
  const transcript = read('web/panes/Transcript.tsx');
  const live = fn(transcript, 'LiveFoldTitle');
  assert.doesNotMatch(live, CLOCK, 'no ticking "working for 3s"');
  assert.doesNotMatch(live, /startedAt/);
  assert.match(live, /<StatusMark state="pending" activity=\{\{ motion, colour, size: 20 \}\} label="Working" \/>/);
  assert.match(live, /if \(paused\) return <Shimmer[^>]*>\{waitingLabel \?\? 'waiting for approval'\}<\/Shimmer>;/, 'held for an approval: words, no mark');
  assert.doesNotMatch(transcript, /function useElapsedFrom/, 'nothing ticks a turn clock any more');
  assert.match(fn(transcript, 'formatWorkingDuration'), /`worked for \$\{elapsed\}`/, 'a settled turn keeps "worked for 8s"');
  assert.match(transcript, /\? <LiveFoldTitle paused=\{waiting\} agent=\{agent\} items=\{turn\.items\} \/>\n\s+: formatWorkingDuration\(elapsedMs\)\}/);
});

test('Comms and channel threads: no time while someone works on it; the time once no one does', () => {
  // The list row keeps its fixed slot, empty, while working: the count and the unread dot beside it never shift (Rhea's L3).
  const comms = read('web/panes/CommsPane.tsx');
  assert.match(comms, /\{state === 'working' \? <span aria-hidden className=\{TIME_SLOT\} \/> : <time dateTime=\{new Date\(thread\.lastTs\)\.toISOString\(\)\} title=\{new Date\(thread\.lastTs\)\.toLocaleString\(\)\} className=\{cx\(TIME_SLOT, 'text-\[11px\] tabular-nums text-content\/45'\)\}>\{compactAgo\(thread\.lastTs, now\)\}<\/time>\}/, 'the list row');
  assert.match(comms, /started \{state === 'working' \? '' : `\$\{ago\(thread\.conversation\?\.createdAt \?\? first\.ts, now\)\} `\}by \{starterName\}/, 'the conversation\'s bar');
  const card = fn(read('web/panes/ChannelPosts.tsx'), 'ThreadCard');
  assert.match(card, /working\.length\s+\? \{ label: `\$\{someNames\(working\.map\(a => a\.name\)\)\} working`, icon: <StatusMark state="pending"/, 'the working mark shows when someone works and no one waits');
  assert.match(card, /\{working\.length && !waiting\.length \? null : <span className="tabular-nums text-content\/45"> · \{last === 'now' \? 'just now' : `\$\{last\} ago`\}<\/span>\}/, 'so the time hides exactly then');
});

test('the right panel\'s Comms list: no time on a message being worked on', () => {
  const panel = read('web/right/RightPanel.tsx');
  assert.match(panel, /\{message\.status === 'delivering' \? null : <time dateTime=\{new Date\(message\.ts\)\.toISOString\(\)\} title=\{new Date\(message\.ts\)\.toLocaleString\(\)\} className=\{`ml-auto \$\{TIME_SLOT\} text-\[11px\] tabular-nums text-content\/40`\}>\{compactAgo\(message\.ts, now\)\}<\/time>\}/);
  assert.match(read('web/panes/CommsPane.tsx'), /busy=\{message\.status === 'delivering'\}/, 'delivering is exactly when its status shows the loading mark');
});

test('Issues rows: the claim time in the fixed slot, one unit; pull requests: no time while their checks run', () => {
  for (const file of ['web/issues/IssueInbox.tsx', 'web/issues/IssueBoard.tsx']) {
    assert.match(read(file), /<span aria-hidden className="shrink-0 text-content\/35">·<\/span><span className=\{`\$\{TIME_SLOT\} tabular-nums text-content\/35`\}>\{since\}<\/span>/, file);
  }
  assert.match(fn(read('web/issues/issueClaims.ts'), 'claimSince'), /compactAgo\(issue\.claim\.claimedAt, now\)/);
  assert.match(read('web/prs/PullRequestsPane.tsx'), /\{checks\.tone === 'pending' \? null : <time dateTime=\{new Date\(when\)\.toISOString\(\)\} title=\{new Date\(when\)\.toLocaleString\(\)\} className=\{cx\(TIME_SLOT, 'text-\[11px\] tabular-nums text-content\/45'\)\}>\{compactAgo\(when, now\)\}<\/time>\}/);
});

test('tabs already show the mark alone: a working tab carries no time', () => {
  const app = read('web/App.tsx');
  assert.doesNotMatch(fn(app, 'describeTab'), CLOCK);
  assert.match(app, /: busy \? <StatusMark state="pending" className="size-3\.5" activity=\{working\} \/> : null;/);
});

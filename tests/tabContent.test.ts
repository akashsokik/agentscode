import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { Agent, SuperAction, SuperAsk, SuperRoutine } from '../shared/types.ts';
import { citedLabel, decisionOrigin, decisionTimeline, noteSort, onItsOwn, routineWhen } from '../web/panelList.ts';
import { elapsedWords, outcomeWord, overviewStatus, plural, shortAgo } from '../web/right/overviewPresentation.ts';

// ACH-77 (ACH-D107), with the Overview as reworked in ACH-79: what is inside the Overview, Notes, Decisions and Routines tabs. The rules each
// tab draws from are pure and tested here; the markup rules that cannot be seen without a DOM are
// pinned on the source, as elsewhere in this suite. The built UI is checked in a browser by
// docs/demos/ACH-77/build/check.mjs.

const NOW = new Date(2026, 10, 21, 12, 30).getTime();
const at = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m).getTime();
const MIN = 60_000, HOUR = 3_600_000;
const source = (file: string) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

// ---- Decisions ---------------------------------------------------------------------------------

const LOG = [
  { id: 'rename', at: at(21, 12, 13), tool: 'update_agent', summary: 'Renamed Dev 3 to Rowan', why: 'It kept its default name', undo: { kind: 'agent' } },
  { id: 'asked', at: at(21, 10, 58), tool: 'delegate_task', summary: 'Asked Ellis to keep the result in view', why: 'You asked for it', forUser: true },
  { id: 'merge', at: at(20, 9, 12), tool: 'take_action', summary: 'Merged feat/search into main', why: 'Tests passed', autonomy: 'full', undo: { kind: 'reverse', how: 'Revert it' } },
  { id: 'removed', at: at(20, 8, 0), tool: 'remove_issue', summary: 'Removed SAP-9', why: '' },
  { id: 'undone', at: at(19, 8, 10), tool: 'add_issue', summary: 'Added SAP-9', why: 'Nobody owned it', undo: { kind: 'issue' }, undoneAt: at(19, 9, 0) },
] as unknown as SuperAction[];
const ASKS = [
  { id: 'open', question: 'Push local main to origin now?', detail: 'Three merges are local only.', options: ['Push', 'Not yet'], createdAt: at(21, 12, 0) },
  { id: 'wrap', question: 'Which way at the list end?', options: ['Wrap', 'Stop'], createdAt: at(21, 6, 30), answeredAt: at(21, 6, 43), answer: 'Wrap' },
  { id: 'aside', question: 'Add a second reviewer?', options: ['Yes', 'No'], createdAt: at(20, 8, 0), answeredAt: at(20, 8, 20), dismissed: true },
] as SuperAsk[];
const ids = (r: ReturnType<typeof decisionTimeline>) => r.groups.map(g => [g.label, g.items.map(i => i.id)]);

test('Decisions: one timeline of what it did and what you answered, in order, by day; a waiting question comes apart, first', () => {
  const all = decisionTimeline(LOG, ASKS, 'all', '', NOW);
  assert.deepEqual(ids(all), [['Today', ['rename', 'asked', 'wrap']], ['Yesterday', ['merge', 'aside', 'removed']], ['19 Nov', ['undone']]]);
  assert.deepEqual(all.waiting.map(a => a.id), ['open'], 'the open question is not in the timeline: it has not happened yet');
  assert.deepEqual(all.groups[0].items.map(i => i.kind), ['action', 'action', 'answer']);
  assert.deepEqual(all.counts, { all: 7, own: 3, asked: 2 });
});

test('Decisions filters: On its own leaves out your requests, what you did yourself, and every question; Asked you is the questions only', () => {
  const own = decisionTimeline(LOG, ASKS, 'own', '', NOW);
  assert.deepEqual(ids(own), [['Today', ['rename']], ['Yesterday', ['merge']], ['19 Nov', ['undone']]]);
  assert.deepEqual(own.waiting, [], 'a question is not something it did on its own');
  const asked = decisionTimeline(LOG, ASKS, 'asked', '', NOW);
  assert.deepEqual(ids(asked), [['Today', ['wrap']], ['Yesterday', ['aside']]]);
  assert.deepEqual(asked.waiting.map(a => a.id), ['open']);
  assert.equal(onItsOwn(LOG[0]), true);
  assert.equal(onItsOwn(LOG[1]), false, 'for your request');
  assert.equal(onItsOwn(LOG[3]), false, 'you removed it yourself');
});

test('Decisions search: over summaries, reasons, questions and answers; it hides the waiting question and leaves the counts alone', () => {
  const found = decisionTimeline(LOG, ASKS, 'all', 'wrap', NOW);
  assert.deepEqual(ids(found), [['Today', ['wrap']]]);
  assert.deepEqual(found.waiting, []);
  assert.deepEqual(found.counts, { all: 7, own: 3, asked: 2 });
  assert.deepEqual(ids(decisionTimeline(LOG, ASKS, 'all', 'tests PASSED', NOW)), [['Yesterday', ['merge']]], 'the reason is searched too');
  assert.deepEqual(decisionTimeline(undefined, undefined, 'all', '', NOW), { counts: { all: 0, own: 0, asked: 0 }, waiting: [], groups: [] });
});

test('Decisions: how a step came about is said in words, and only when it is worth saying', () => {
  assert.deepEqual(decisionOrigin(LOG[0]), [], 'an ordinary step of its own says nothing');
  assert.deepEqual(decisionOrigin(LOG[1]), ['for your request']);
  assert.deepEqual(decisionOrigin(LOG[2]), ['Full autonomy']);
  assert.deepEqual(decisionOrigin(LOG[3]), ['you did this']);
  assert.deepEqual(decisionOrigin({ tool: 'take_action', forUser: true, autonomy: 'full' }), ['for your request', 'Full autonomy']);
});

test('Decisions markup: Undo on the row, the reason under the step, a waiting question with the real answer call, no boxed banner, no capital badges', () => {
  const src = source('web/panes/SuperPanel.tsx');
  const view = src.slice(src.indexOf('export function DecisionsView'), src.indexOf('/** Issues are one line'));
  assert.match(view, /decisionTimeline\(log, asks, filter, query, now\)/);
  // A step's summary can be a paragraph: Decisions holds it to two lines itself, whole when opened.
  assert.match(view, /title=\{<span className="line-clamp-2">\{summary\}<\/span>\}/);
  assert.match(view, /title=\{<span className="line-clamp-2">\{ask\.question\}<\/span>\}/);
  assert.match(view, /options: \[\{ value: 'all', label: 'All' \}, \{ value: 'own', label: 'On its own' \}, \{ value: 'asked', label: 'Asked you' \}\]/);
  assert.match(view, /<PanelSection label="Waiting for your answer"/);
  assert.match(view, /api\.answerSuper\(ask\.id, body\)/, 'the same call the card above the composer makes');
  assert.match(view, /send\(\{ dismiss: true \}\)\}>Not now</);
  assert.match(view, /sub=\{<>[\s\S]{0,400}action\.why \? <span className="min-w-0 truncate">/, 'the reason is on the row, and is what truncates');
  assert.match(view, /actions=\{undoable \? <RowAction label=\{`Undo: \$\{summary\}`\}[\s\S]{0,80}api\.undoSuper|api\.undoSuper\(action\.id\)/);
  assert.doesNotMatch(view, /VIA DELEGATE|>FULL</, 'no capital badges: the words are in the second line');
  const line = view.slice(view.indexOf('function AutonomyLine'), view.indexOf('function WaitingAsk'));
  assert.doesNotMatch(line, /\bborder\b|rounded-lg|truncate/, 'two plain lines: no box, never cut');
  assert.match(line, /api\.updateSettings\(\{ superPaused: !paused \}\)/);
  assert.match(line, /of today’s steps can still be undone/);
});

// ---- Routines ----------------------------------------------------------------------------------

const routine = (over: Partial<SuperRoutine>): SuperRoutine => ({ id: 'r', name: 'Check', projectId: null, instruction: 'Do it', schedule: { kind: 'daily', at: '09:00' }, enabled: true, by: 'user', createdAt: NOW - 5 * 24 * HOUR, ...over });

test('Routines: the schedule in words and the last run; next only for one that runs every few hours', () => {
  assert.deepEqual(routineWhen(routine({ lastRunAt: NOW - 30 * MIN }), NOW), { schedule: 'Daily at 09:00', last: 'ran 30m ago', next: '' });
  assert.deepEqual(routineWhen(routine({ schedule: { kind: 'every', hours: 12 }, lastRunAt: NOW - 2 * HOUR }), NOW), { schedule: 'Every 12 hours', last: 'ran 2h ago', next: 'next in 10h' });
  assert.deepEqual(routineWhen(routine({ schedule: { kind: 'every', hours: 6 }, createdAt: NOW - HOUR }), NOW), { schedule: 'Every 6 hours', last: 'not run yet', next: 'next in 5h' }, 'never run: counted from when it was made, as the server does');
  assert.equal(routineWhen(routine({ schedule: { kind: 'every', hours: 1 }, lastRunAt: NOW - 2 * HOUR }), NOW).next, 'due now');
  assert.equal(routineWhen(routine({ lastRunAt: NOW - 20_000 }), NOW).last, 'ran just now');
  assert.equal(routineWhen(routine({ lastRunAt: at(13, 17, 30) }), NOW).last, 'ran 13 Nov', 'older than a day: the date');
});

test('Routines: one that is off says Off and when it last ran, and never a next run; a proposal has no next run either', () => {
  assert.deepEqual(routineWhen(routine({ enabled: false, schedule: { kind: 'every', hours: 6 }, lastRunAt: at(13, 17, 30) }), NOW), { schedule: 'Off', last: 'last ran 13 Nov', next: '' });
  assert.deepEqual(routineWhen(routine({ enabled: false, proposed: true, schedule: { kind: 'every', hours: 6 } }), NOW), { schedule: 'Off', last: 'not run yet', next: '' });
});

test('Routines markup: a switch on each row, proposals shown open with Confirm and Reject, Edit through the same form, nothing that needs data that does not exist', () => {
  const src = source('web/panes/SuperPanel.tsx');
  const view = src.slice(src.indexOf('export function RoutinesView'));
  assert.match(view, /actions=\{<Toggle label=\{`\$\{on \? 'Turn off' : 'Turn on'\} \$\{named\}`\} on=\{on\}/);
  assert.match(view, /api\.updateRoutine\(routine\.id, \{ enabled: !on \}\)/);
  const proposal = view.slice(view.indexOf('function RoutineProposal'), view.indexOf('function RoutineItem'));
  assert.doesNotMatch(proposal, /PanelRow|expanded/, 'a proposal is not a row to open: it is already open');
  assert.match(proposal, /api\.updateRoutine\(routine\.id, \{ confirm: true \}\)[\s\S]*>Confirm</);
  assert.match(proposal, /api\.removeRoutine\(routine\.id\)[\s\S]*>Reject</);
  assert.match(proposal, /routine\.why \? /);
  assert.match(view, /routine \? api\.updateRoutine\(routine\.id, body\) : api\.addRoutine\(body\)/, 'Edit and Add share one form');
  const form = view.slice(view.indexOf('function RoutineForm'), view.indexOf('function RoutineProposal'));
  assert.doesNotMatch(form.slice(form.indexOf('return (')).split('\n')[1], /\bborder\b/, 'the form has no box');
  assert.doesNotMatch(view, /Run now|run history|Recent runs/i);
  assert.match(view, /Routines run within your wake limits and daily budget\./);
});

// ---- Notes -------------------------------------------------------------------------------------

test('Notes: a note\'s sort moves out of its title; anything else is left alone', () => {
  assert.deepEqual(noteSort('Lesson: run keyboard tests with --runInBand'), { sort: 'Lesson', title: 'Run keyboard tests with --runInBand' });
  assert.deepEqual(noteSort('Known problem: results flicker'), { sort: 'Known problem', title: 'Results flicker' });
  assert.deepEqual(noteSort('lesson:  use scrollToIndex'), { sort: 'Lesson', title: 'Use scrollToIndex' });
  assert.deepEqual(noteSort('Where the search index lives'), { sort: null, title: 'Where the search index lives' });
  assert.deepEqual(noteSort('Lesson:'), { sort: null, title: 'Lesson:' }, 'a title that is only the word keeps it');
  assert.deepEqual(noteSort('Lessons from the search work'), { sort: null, title: 'Lessons from the search work' });
});

test('Notes: "cited 3×" when an entry is cited, nothing when it is not', () => {
  assert.equal(citedLabel(3), 'cited 3×');
  assert.equal(citedLabel(1), 'cited 1×');
  assert.equal(citedLabel(0), '');
  assert.equal(citedLabel(undefined), '');
});

test('Notes markup: the title first on a two-line row, the chip whole under it, what an entry replaces under its title', () => {
  const src = source('web/notes/NotesView.tsx');
  const row = src.slice(src.indexOf('function Row('), src.indexOf('/** A heading inside an open entry'));
  assert.match(row, /title=\{<Highlight text=\{title\} words=\{words\} \/>\}/, 'the title is the title, not a chip beside a title');
  assert.match(row, /sub=\{old && entry\.replacedBy \?/);
  assert.match(row, /\{sort \? <span className="shrink-0">\{sort\}<\/span> : null\}/);
  assert.match(row, /citedLabel\(entry\.mentions\)/);
  assert.doesNotMatch(row, /\bmeta=/, 'nothing at the right end to squeeze the title');
  assert.match(src, /<PanelSection label="Decisions in force"/);
  assert.match(src, /\{inForce\} in force · \{live\} \{live === 1 \? 'note' : 'notes'\}/);
  const detail = src.slice(src.indexOf('function DetailBody'));
  assert.match(detail, /data-note-replaces[\s\S]{0,200}<RefWithTitle id=\{detail\.replaces\} \/>/);
  assert.doesNotMatch(detail, /Nothing<\/span>|'Recorded by'/, 'no empty "Replaces" row; "Added by", not "Recorded by"');
  assert.ok(detail.indexOf('data-note-replaces') < detail.indexOf('<Markdown inert'), 'what it replaces comes before the text');
});

// ---- Overview ----------------------------------------------------------------------------------

const agent = (over: Partial<Agent>) => ({ status: 'working', turnStartedAt: NOW - 14 * MIN - 33_000, lastActiveAt: NOW - 26 * MIN, ...over }) as Agent;

test('Overview status line: the state and for how long; only an agent that needs you is in the warning tone', () => {
  assert.deepEqual(overviewStatus(agent({}), false, NOW), { text: 'Working · 14m', tone: 'pending', attention: false });
  assert.deepEqual(overviewStatus(agent({ status: 'waiting', turnStartedAt: NOW - 6 * MIN }), false, NOW), { text: 'Waiting for you · 6m', tone: 'warn', attention: true });
  assert.deepEqual(overviewStatus(agent({}), true, NOW), { text: 'Waiting for you · 14m', tone: 'warn', attention: true }, 'working, with something for you to approve');
  assert.deepEqual(overviewStatus(agent({ status: 'done', turnStartedAt: null }), false, NOW), { text: 'Idle · finished 26m ago', tone: 'pass', attention: false });
  assert.deepEqual(overviewStatus(agent({ status: 'error', turnStartedAt: null }), false, NOW), { text: 'Stopped with an error · 26m ago', tone: 'fail', attention: false });
  assert.equal(overviewStatus(agent({ status: 'idle', turnStartedAt: null, lastActiveAt: NOW - 5_000 }), false, NOW).text, 'Idle · finished just now');
  assert.equal(overviewStatus(agent({ turnStartedAt: null }), false, NOW).text, 'Working', 'no start time: no invented duration');
});

test('Overview: elapsed time has no ticking seconds past the first minute', () => {
  assert.equal(elapsedWords(45_000), '45s');
  assert.equal(elapsedWords(14 * MIN + 33_000), '14m');
  assert.equal(elapsedWords(2 * HOUR + 5 * MIN), '2h 5m');
});

test('Overview rows: the short time at the right, and a report\'s outcome as one word', () => {
  assert.deepEqual([5_000, 9 * MIN, 3 * HOUR, 4 * 24 * HOUR].map(shortAgo), ['now', '9m', '3h', '4d']);
  assert.deepEqual((['passed', 'failed', 'blocked', 'done'] as const).map(outcomeWord), ['Passed', 'Failed', 'Blocked', 'Done']);
  assert.deepEqual([plural(1, 'file', 'files'), plural(9, 'file', 'files'), plural(0, 'agent', 'agents')], ['1 file', '9 files', '0 agents']);
});

// The terse Overview (ACH-79, ACH-D110, ACH-D111). Its counts, fold and ordering are tested on the
// model in overviewOutputRows.test.ts, and the built UI in a browser by docs/demos/ACH-79/build/check.mjs.
test('Overview markup: "Needs you" first and only when something waits, then the team or the state, then Produced; one line per item', () => {
  const src = source('web/right/AgentOverview.tsx');
  const body = src.slice(src.indexOf('export function AgentOverview'));
  assert.match(src, /const count = approvals\.length \+ waiting\.length;\n  if \(!count\) return null;/, 'no "Nothing waiting on you" section');
  const order = ['<NeedsYou ', 'data-overview-team', 'data-overview-now', '<Produced '].map(mark => body.indexOf(mark, body.indexOf('return <div className="@container/overview')));
  assert.deepEqual([...order].sort((x, y) => x - y), order, 'Needs you, then the team (or the agent\'s state), then Produced');
  assert.ok(order.every(i => i > 0));
  // Every item is a PanelRow: one line. Nothing in the Overview takes PanelRow's second line.
  assert.ok((src.match(/<PanelRow /g) ?? []).length >= 10);
  assert.doesNotMatch(src, /\bsub=/);
  assert.doesNotMatch(src, /text-\[16px\]|text-\[21px\]/, 'no headline: the task is one line');
  assert.doesNotMatch(src, /<TextButton disabled=/, 'a button that can do nothing is left out, not greyed');
  assert.doesNotMatch(src, /<progress|role="progressbar"|StepBar|\.plan\b/, 'ACH-D100: no plan steps or bars');
  assert.doesNotMatch(src, /\.model\b|engine/i, 'ACH-D70: no model details');
  assert.doesNotMatch(src, /shadow|border-l|border-r|border-t|border-b|rounded-xl border/, 'flat: no shadow, one-sided border or boxed card');
});

test('Overview markup: the team lists who is at work and folds the idle into one line with their count', () => {
  const src = source('web/right/AgentOverview.tsx');
  assert.match(src, /const split = teamSplit\(members, pending\);/);
  assert.match(src, /<PanelSection label="Team" count=\{members\.length\} \/>\n\s+\{split\.shown\.map\(a => <Member /);
  assert.match(src, /<PanelRow id="idle" dim lead=\{<ChevronRight [^>]+\/>\} title="Idle" label=\{`Idle: \$\{plural\(split\.idle\.length, 'agent', 'agents'\)\}`\} meta=\{String\(split\.idle\.length\)\} expanded=\{opened\.has\('idle'\)\} onOpen=\{\(\) => opened\.toggle\('idle'\)\} \/>/);
  assert.match(src, /\{opened\.has\('idle'\) \? <div className=\{FOLD\} data-overview-fold="idle">\{split\.idle\.map\(/, 'the idle rows exist only while the fold is open');
  assert.match(src, /\{split\.idle\.length \? <>/, 'no fold when nobody is idle');
  // A member's row: the name and the chip whole; the task goes first when the panel is narrow.
  assert.match(src, /\{working && issue \? <IssueKeyChip issueKey=\{issue\.key\} inert \/> : null\}/);
  assert.match(src, /data-overview-task className="hidden min-w-0 truncate text-content\/50 @min-\[20rem\]\/overview:block"/);
});

test('Overview markup: Produced is one line per kind with its count; a failure is red in the count; a report row is its issue and its outcome', () => {
  const src = source('web/right/AgentOverview.tsx');
  assert.match(src, /const KIND: Record<ProducedKind, string> = \{ report: 'Reports', commit: 'Commits', walkthrough: 'Walkthroughs', diff: 'Not committed' \};/);
  assert.match(src, /groups\.map\(g => <Kind key=\{g\.kind\} group=\{g\}/);
  assert.match(src, /c\.tone === 'fail' \? 'text-danger' : c\.tone === 'warn' \? 'text-warning' : ''/);
  assert.match(src, /\{opened\.has\(id\) \? <div className=\{FOLD\} data-overview-fold=\{group\.kind\}>/, 'a kind\'s items exist only while it is unfolded');
  assert.match(src, /\{item\.issueKey \? <IssueKeyChip issueKey=\{item\.issueKey\} inert \/> : null\}\n\s+<span className="min-w-0 truncate">\{outcomeWord\(outcome\)\}<span className="text-content\/50"> · report\{item\.issueKey \? '' : ` to \$\{item\.toName\}`\}<\/span><\/span>/);
  assert.match(src, /<p className="line-clamp-5 break-words">\{item\.summary\}<\/p>/, 'the report\'s text only under an opened row');
  assert.doesNotMatch(src.slice(src.indexOf('function Item('), src.indexOf('function Kind(')).replace(/<p className="line-clamp-5 break-words">\{item\.summary\}<\/p>/, ''), /item\.summary/, 'and nowhere else');
  assert.match(src, /const label = team \? 'Produced today' : 'Produced';/);
});

test('Overview markup: a question keeps the real answer call, and anything else the real question form or approval row', () => {
  const src = source('web/right/AgentOverview.tsx');
  const need = src.slice(src.indexOf('function Need('), src.indexOf('/** What waits for you, first'));
  assert.match(need, /api\.resolveApproval\(approval\.id, \{ allow: true, answers: \{ \[one\.prompt\]: selectedAnswerLabels\(one, /, 'the reply the question form sends');
  assert.match(need, /<QuestionPrompt approval=\{approval\} compact asker=\{own \? undefined : agent\} \/> : <ApprovalRow approval=\{approval\} compact \/>/);
  assert.match(need, /\$\{opened\.has\(id\) \? '' : 'line-clamp-2'\}/, 'a question may take a second line, and opens whole');
  assert.match(need, /isOtherOption\(o\) \? setFull\(true\) : answer\(o\.id\)/);
});

test('PanelRow and PanelToolbar: the second line and the wrap are opt-in, so a row or toolbar without them is as before', () => {
  const src = source('web/ui/PanelList.tsx');
  assert.match(src, /const two = sub !== undefined && sub !== null && sub !== false;/);
  assert.match(src, /\$\{two \? 'min-h-\[30px\] items-start' : 'h-\[30px\] items-center'\}/, 'one line stays 30px');
  assert.match(src, /\{!two && meta \? <span/, 'a two-line row has no meta to swap with');
  assert.match(src, /<span data-panel-row-title className=\{`block break-words leading-\[1\.4\] /, 'the title of a two-line row is whole: the row never cuts it');
  assert.match(src, /\$\{two \? 'flex pt-\[5px\]' : focused \? 'flex' : 'hidden group-hover\/row:flex'\}/, 'so its actions always show');
  assert.match(src, /wrap = false/);
  assert.match(src, /\$\{wrap \? 'min-h-9 flex-wrap gap-y-1 py-\[5px\]' : 'h-9'\}/);
  // Issues is out of scope (ACH-D104 to ACH-D107): its rows and toolbar take neither.
  const panel = source('web/panes/SuperPanel.tsx');
  const issues = panel.slice(panel.indexOf('export function IssuesView'), panel.indexOf('/**\n * Scheduled routines'));
  assert.ok(issues.length > 1000);
  assert.doesNotMatch(issues, /\bsub=|\bwrap\b/);
});

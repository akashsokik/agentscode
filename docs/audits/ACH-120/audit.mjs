#!/usr/bin/env node
// ACH-120 (ALL-D15): audit every question put to the user from 2026-11-23 to 2026-11-30.
//
// It covers the SuperAgent's ask_user calls and the leads' and agents' AskUserQuestion calls. Each
// one is classified as needed or avoidable under ALL-D15.
//
// Needed under ALL-D15:
//   action: an Autonomy ask-first step (push, deploy, delete data, outside accounts, removing user agents, force-push).
//   look:   the one final OK on a finished look demo, before it goes into an app.
// Avoidable (decide, then tell the user in one line):
//   option: picking between options or policies.
//   vague:  clarifying vague feedback (make the best reading and act).
//   agent:  a choice an agent raised.
//   design: an intermediate design step.
//   budget: budget or restart handling.
//   other:  anything else, including a manual step only the user can do. That is a one-line request, not a question.
//
// The input is read-only: ~/.podcode/transcripts/*.jsonl, plus ~/.podcode/super.json and state.json
// to cross-check and to name the askers. It never writes there and never prints a token. The host
// names, IP addresses, email addresses and the user's account name are redacted (ACH-D16).
//
// Usage: node docs/audits/ACH-120/audit.mjs [--home <dir>] [--out <file>] [--with-questions]
// The questions themselves are left out unless --with-questions is given: this repository is public,
// so write that copy outside it (--out).
// The default output is audit.md beside this script. It exits 1 if an ask in the window has no class.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const HOME = opt('--home', path.join(os.homedir(), '.podcode'));
const OUT = opt('--out', path.join(path.dirname(new URL(import.meta.url).pathname), 'audit.md'));
const WITH_QUESTIONS = args.includes('--with-questions');
// Local time, as the user reads their days.
const FROM = new Date(2026, 10, 23).getTime();
const TO = new Date(2026, 11, 1).getTime();

const NEEDED = new Set(['action', 'look']);
const CLASSES = ['action', 'look', 'option', 'vague', 'agent', 'design', 'budget', 'other'];

/**
 * The classification: [asker id prefix, the ask's minute in UTC (with #n when the same asker asked
 * more than once that minute), class, why]. The judgment is written here, not guessed by pattern
 * matching. An ask that is not listed counts as action only if it has for_action; otherwise the build fails.
 */
const JUDGED = [
  ['38c33798', '2026-11-23T11:27', 'action', 'push to origin, an ask-first step, with for_action'],
  ['38c33798', '2026-11-23T11:28', 'option', 'whether a warning shows on the row; decide from the approved demo'],
  ['38c33798', '2026-11-23T11:37#0', 'vague', 'clarifying vague feedback that a change did not show; refused by PodCode as a repeat, never shown'],
  ['38c33798', '2026-11-23T11:37#1', 'vague', 'clarifying vague feedback that a change did not show; make the best reading and act'],
  ['38c33798', '2026-11-23T11:38', 'vague', 'whether they want it bolder: the feedback already said so'],
  ['38c33798', '2026-11-23T11:52', 'option', 'picking one of three Overview demos'],
  ['38c33798', '2026-11-23T12:08', 'option', 'how far to take a chosen style'],
  ['38c33798', '2026-11-23T15:07', 'design', 'adding an Issues tab to agent panels, an intermediate design step'],
  ['38c33798', '2026-11-23T15:27', 'look', 'final OK on the finished ACH-80 look, with a walkthrough'],
  ['38c33798', '2026-11-23T16:13', 'action', 'push to origin, with for_action'],
  ['38c33798', '2026-11-23T16:23', 'option', 'picking one of three composer footers'],
  ['38c33798', '2026-11-23T20:34', 'action', 'push to origin, with for_action'],
  ['38c33798', '2026-11-23T21:04', 'other', 'confirming which machine the mini is; check from the network, then say'],
  ['38c33798', '2026-11-23T21:08', 'other', 'a manual macOS switch only the user can turn on: a one-line request'],
  ['38c33798', '2026-11-23T21:36', 'design', 'a refinement to a rule the user already set'],
  ['38c33798', '2026-11-24T07:01', 'other', 'a manual macOS switch: a one-line request'],
  ['38c33798', '2026-11-24T07:24', 'budget', 'restarting while an agent is mid-turn; wait for idle (ALL-D1)'],
  ['38c33798', '2026-11-24T07:28', 'other', 'a manual Terminal step: a one-line request'],
  ['38c33798', '2026-11-24T07:30', 'other', 'a manual Terminal step: a one-line request'],
  ['38c33798', '2026-11-24T07:42', 'option', 'picking a way round a failed SSH setup'],
  ['38c33798', '2026-11-24T08:01', 'other', 'stopping an app on the mini: say you will, or ask once with the fix'],
  ['38c33798', '2026-11-24T08:31', 'other', 'the same app again, minutes later: a repeat ask'],
  ['38c33798', '2026-11-24T10:17', 'option', 'remote permission policy; 1 of 6 asks in 3 minutes (batch into one)'],
  ['38c33798', '2026-11-24T10:19', 'option', 'remote permission policy; 2 of 6 in a row'],
  ['38c33798', '2026-11-24T10:20#0', 'option', 'remote permission policy; 3 of 6 in a row'],
  ['38c33798', '2026-11-24T10:20#1', 'option', 'remote permission policy; 4 of 6 in a row'],
  ['38c33798', '2026-11-24T10:20#2', 'option', 'remote permission policy; 5 of 6 in a row'],
  ['38c33798', '2026-11-24T10:20#3', 'option', 'remote permission policy; 6 of 6 in a row'],
  ['38c33798', '2026-11-24T10:22', 'design', 'how @mentions tell same-named agents apart'],
  ['38c33798', '2026-11-24T11:41', 'other', 'asking whether the user stopped agents: the decision log says'],
  ['38c33798', '2026-11-24T12:16', 'look', 'final OK on the ACH-92 demo before building'],
  ['38c33798', '2026-11-24T12:19', 'option', 'picking one of the ACH-99 sidebar options'],
  ['38c33798', '2026-11-24T12:52', 'look', 'final OK on the ACH-98 demo, with one variant offered'],
  ['38c33798', '2026-11-24T13:33', 'other', 'rebooting the mini: a manual step, a one-line request'],
  ['38c33798', '2026-11-24T13:34', 'agent', 'what a stopped agent does next; leave it stopped and say so'],
  ['38c33798', '2026-11-24T13:44', 'option', 'which signing fix to use'],
  ['38c33798', '2026-11-24T13:49', 'other', 'asking ahead whether the user will run a script later'],
  ['38c33798', '2026-11-24T14:13', 'design', 'whether remote SuperAgent tabs show, an intermediate step'],
  ['38c33798', '2026-11-24T14:29', 'look', 'final OK on the ACH-96 demo before building'],
  ['38c33798', '2026-11-24T14:36', 'look', 'final OK on the ACH-109 change, with a walkthrough'],
  ['38c33798', '2026-11-24T15:27', 'look', 'a second look OK on ACH-96, for a new screen'],
  ['38c33798', '2026-11-24T17:06', 'agent', 'keeping limits an agent proposed'],
  ['38c33798', '2026-11-24T17:12', 'design', 'a wording change an agent listed'],
  ['38c33798', '2026-11-24T17:18', 'option', 'picking how agents get access for remote checks'],
  ['38c33798', '2026-11-25T07:26', 'look', 'final OK on the ACH-115 look'],
  ['38c33798', '2026-11-25T07:44', 'vague', 'clarifying what is wrong on the user\'s screen'],
  ['38c33798', '2026-11-25T07:56', 'option', 'picking a sidebar look option'],
  ['38c33798', '2026-11-25T08:01', 'action', 'push to origin, with for_action'],
  ['38c33798', '2026-11-25T08:58', 'option', 'a performance against look trade-off'],
  ['b51675eb', '2026-11-25T20:46', 'option', 'real screenshots or demo images; a lead asked the user directly'],
  ['38c33798', '2026-11-25T20:47', 'action', 'a temporary user in an outside account (Clerk), with for_action'],
  ['b51675eb', '2026-11-25T21:00', 'action', 'the same outside-account step, asked directly by a lead; it errored'],
  ['b51675eb', '2026-11-26T09:43', 'option', 'which contrast option ships, and as which PR; a lead asked directly'],
  ['38c33798', '2026-11-26T10:25', 'look', 'final OK on the ACH-118 look, with a walkthrough'],
  ['b51675eb', '2026-11-26T12:06', 'vague', 'clarifying vague feedback asking for a stronger look: make the best reading; a lead asked directly'],
  ['38c33798', '2026-11-26T12:11', 'budget', 'over the daily budget: work the user asked for runs on (ALL-D2)'],
  ['38c33798', '2026-11-28T12:43', 'action', 'push a branch and open a PR, with for_action'],
  ['38c33798', '2026-11-28T18:58', 'option', 'picking one of three redesign concepts'],
  ['38c33798', '2026-11-28T19:03', 'vague', 'what to start from after a rejection; make the best reading'],
  ['38c33798', '2026-11-28T23:26', 'design', 'which PodCode traits brain-dump takes, an intermediate step'],
  ['38c33798', '2026-11-29T11:31', 'option', 'picking a font'],
  ['38c33798', '2026-11-29T12:34', 'vague', 'clarifying what the user disliked'],
];

// ---------------------------------------------------------------- read

const read = file => { try { return fs.readFileSync(path.join(HOME, file), 'utf8'); } catch { return null; } };
const names = new Map();
try {
  for (const a of JSON.parse(read('state.json') ?? '{}').agents ?? []) names.set(a.id, a.name);
} catch { /* names stay ids */ }
const asker = id => names.get(id) ?? id.slice(0, 8);

/** The question an ask put, from its tool input. */
function parseAsk(name, detail) {
  let input;
  try { input = JSON.parse(detail ?? ''); } catch { return null; }
  if (name === 'AskUserQuestion') {
    const q = input.questions?.[0];
    return q ? { question: q.question ?? '', options: (q.options ?? []).map(o => o.label ?? String(o)), forAction: null, extra: (input.questions.length > 1 ? input.questions.length - 1 : 0) } : null;
  }
  return { question: input.question ?? '', options: input.options ?? [], forAction: input.for_action ?? null, extra: 0 };
}

const asks = [];
const dir = path.join(HOME, 'transcripts');
for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort()) {
  const agentId = file.slice(0, -'.jsonl'.length);
  const byId = new Map(); // a tool entry is written when it starts and again when it ends: keep the last
  for (const line of fs.readFileSync(path.join(dir, file), 'utf8').split('\n')) {
    if (!line.includes('ask_user') && !line.includes('AskUserQuestion')) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const name = e.tool?.name ?? '';
    if (e.kind === 'tool' && (/(^|__)ask_user$/.test(name) || name === 'AskUserQuestion')) byId.set(e.id, e);
  }
  for (const e of byId.values()) {
    if (e.ts < FROM || e.ts >= TO) continue;
    const ask = parseAsk(e.tool.name, e.tool.detail);
    if (!ask) continue;
    asks.push({ agentId, ts: e.ts, tool: e.tool.name.replace(/^mcp__\w+__/, ''), status: e.tool.status, ...ask });
  }
}
asks.sort((a, b) => a.ts - b.ts || a.agentId.localeCompare(b.agentId));

// Same asker and minute: number them in order (#0, #1, ...) so each has its own key.
const minuteKey = a => `${a.agentId.slice(0, 8)} ${new Date(a.ts).toISOString().slice(0, 16)}`;
const perMinute = asks.reduce((m, a) => m.set(minuteKey(a), (m.get(minuteKey(a)) ?? 0) + 1), new Map());
const seen = new Map();
const judged = new Map(JUDGED.map(([who, at, cls, why]) => [`${who} ${at}`, { cls, why }]));
const missing = [];
for (const a of asks) {
  const k = minuteKey(a);
  const n = seen.get(k) ?? 0; seen.set(k, n + 1);
  const key = perMinute.get(k) > 1 ? `${k}#${n}` : k;
  const j = judged.get(key);
  if (j) { a.cls = j.cls; a.why = j.why; judged.delete(key); }
  else if (a.forAction) { a.cls = 'action'; a.why = `${a.forAction.kind ?? 'ask-first'} step with for_action`; }
  else missing.push(key);
}
if (missing.length) {
  console.error(`No class for ${missing.length} ask(s): ${missing.join(', ')}. Add them to JUDGED.`);
  process.exit(1);
}
for (const a of asks) if (!CLASSES.includes(a.cls)) { console.error(`Unknown class ${a.cls}`); process.exit(1); }

// Cross-check: super.json keeps the SuperAgent's newest asks; each in the window should be one of ours.
let superCheck = 'super.json could not be read';
try {
  const stored = JSON.parse(read('super.json') ?? '{}').asks ?? [];
  const inWindow = stored.filter(s => s.createdAt >= FROM && s.createdAt < TO);
  const ours = new Set(asks.filter(a => a.tool === 'ask_user').map(a => a.question));
  const matched = inWindow.filter(s => ours.has(s.question)).length;
  const oldest = inWindow.length ? new Date(Math.min(...inWindow.map(s => s.createdAt))).toISOString().slice(0, 16) : '-';
  superCheck = `super.json holds ${inWindow.length} SuperAgent asks in the window (it keeps the newest ${stored.length}; its oldest here is ${oldest} UTC); ${matched} match an ask_user call in the transcript, which also has the older ones.`;
} catch { /* reported as unreadable */ }

// ---------------------------------------------------------------- write

const user = os.userInfo().username;
const redact = text => text
  .replace(new RegExp(`\\b${user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g'), '<user>')
  .replace(/\b[\w-]+\.local\b/g, '<host>.local')
  .replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '<ip>')
  .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>');
const cell = text => redact(text).replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
const trim = (text, n) => { const t = cell(text); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const date = ts => new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : '0%');

const total = asks.length;
const needed = asks.filter(a => NEEDED.has(a.cls)).length;
const shown = asks.filter(a => a.status !== 'error');
const byClass = CLASSES.map(c => [c, asks.filter(a => a.cls === c).length]);
const askers = [...new Set(asks.map(a => a.agentId))];
const byAsker = askers.map(id => {
  const mine = asks.filter(a => a.agentId === id);
  return [asker(id), mine.length, mine.filter(a => NEEDED.has(a.cls)).length];
});
const actionNoFor = asks.filter(a => a.cls === 'action' && !a.forAction);
const looks = asks.filter(a => a.cls === 'look');
const repeats = (() => { // runs of avoidable asks within 10 minutes of each other
  let runs = 0, run = 1;
  for (let i = 1; i < asks.length; i++) {
    if (asks[i].agentId === asks[i - 1].agentId && asks[i].ts - asks[i - 1].ts < 10 * 60_000) run++;
    else { if (run > 1) runs++; run = 1; }
  }
  return run > 1 ? runs + 1 : runs;
})();

const lines = [
  '# ACH-120 audit: questions put to the user, 2026-11-23 to 2026-11-30',
  '',
  `Built by \`docs/audits/ACH-120/audit.mjs\` from the agents' transcripts (read-only). This covers every SuperAgent \`ask_user\` call and every lead or agent \`AskUserQuestion\` call in the window: ${total} asks. ${superCheck}`,
  '',
  'Each is classified under ALL-D15:',
  '- **Needed:**',
  '  - action: an Autonomy ask-first step;',
  '  - look: the one final OK on a finished look demo.',
  '- **Avoidable**, to decide and then report in one line:',
  '  - option: picking between options;',
  '  - vague: clarifying vague feedback;',
  '  - agent: a choice an agent raised;',
  '  - design: an intermediate design step;',
  '  - budget: budget or restart handling;',
  '  - other: anything else, such as a manual step, which is a request rather than a question.',
  '',
  'Host names, IP addresses, email addresses and the account name are redacted.',
  '',
  '## Counts',
  '',
  '| | Asks | Share |',
  '|---|---|---|',
  `| Total | ${total} | 100% |`,
  `| Needed | ${needed} | ${pct(needed, total)} |`,
  `| Avoidable | ${total - needed} | ${pct(total - needed, total)} |`,
  `| Refused by PodCode before the user saw them | ${total - shown.length} | ${pct(total - shown.length, total)} |`,
  '',
  '| Class | Kind | Asks | Share |',
  '|---|---|---|---|',
  ...byClass.map(([c, n]) => `| ${c} | ${NEEDED.has(c) ? 'needed' : 'avoidable'} | ${n} | ${pct(n, total)} |`),
  '',
  '| Asker | Asks | Needed | Avoidable |',
  '|---|---|---|---|',
  ...byAsker.map(([who, n, need]) => `| ${who} | ${n} | ${need} | ${n - need} |`),
  '',
  '## Findings',
  '',
  `- **Avoidable asks:** ${total - needed} of ${total} (${pct(total - needed, total)}) under ALL-D15. The biggest classes:`,
  ...byClass.filter(([c]) => !NEEDED.has(c)).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, n]) => `  - ${c}: ${n}`),
  `- **Bursts:** ${repeats} times, one asker asked again within 10 minutes. The worst was six remote-permission asks in 3 minutes on 2026-11-24, which ALL-D15 says to batch into one.`,
  `- **Needed actions:** ${asks.filter(a => a.cls === 'action').length} asks were Autonomy ask-first steps. ${actionNoFor.length ? `${actionNoFor.length} had no \`for_action\` (asked by ${[...new Set(actionNoFor.map(a => asker(a.agentId)))].join(', ')}); it should go through the SuperAgent, which asks once with \`for_action\`.` : 'All of them had `for_action`.'}`,
  `- **Look OKs:** ${looks.length} asks were final OKs on a finished look. None carried a walkthrough id, because there was no field for one. The new \`look_ok: { walkthrough_id }\` field makes that explicit.`,
  `- **Leads:** ${byAsker.filter(([w]) => w !== asker('38c33798-bd5e-493b-bdd6-c1fd811c37b3')).reduce((n, r) => n + r[1], 0)} asks came from leads through \`AskUserQuestion\`. Under ALL-D15, leads bring decisions to the SuperAgent, not to the user.`,
  '',
  '## Every ask',
  '',
  WITH_QUESTIONS ? '| Date (UTC) | Asker | Question (first 100 characters) | Class | Why |' : '| Date (UTC) | Asker | Class | Why |',
  WITH_QUESTIONS ? '|---|---|---|---|---|' : '|---|---|---|---|',
  ...asks.map(a => `| ${date(a.ts)} | ${asker(a.agentId)}${a.status === 'error' ? ' (refused)' : ''} | ${WITH_QUESTIONS ? `${trim(a.question, 100)} | ` : ''}${a.cls}${NEEDED.has(a.cls) ? '' : ' (avoidable)'} | ${cell(a.why)} |`),
  '',
];
fs.writeFileSync(OUT, lines.join('\n'));
console.log(`${total} asks: ${needed} needed, ${total - needed} avoidable -> ${OUT}`);

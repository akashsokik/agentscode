// The demo's check (docs/demos/ACH-79/capture/check.mjs on the demo branch), ported to the built app:
// every rule the Overview states, in a real browser on the fixture's data, and every action through
// the real API. It first proves each rule can fail (ALL-N16).
// node docs/demos/ACH-79/build/check.mjs <fixture.json>
// Run it on a fresh fixture: it goes through the states once, in order, and answers what waits.
import fs from 'node:fs';
import { connect } from './cdp.mjs';

const info = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { ids, project, origin, control } = info;
const page = await connect();
await page.viewport(1440, 1100, 1);
await page.dark(true);
await page.goto(info.login, 1200);

const tabs = Object.entries(ids).map(([name, agentId]) => ({ id: `t-${name}`, content: { kind: 'agent', agentId } }));
async function show(who, { width = 360, theme = 'dark', wait = 1500 } = {}) {
  await page.dark(theme === 'dark');
  const layout = { tabs, panes: [{ id: 'p1', tabId: `t-${who}` }], focused: 'p1', sidebar: true, sidebarView: 'agents', rail: true, rightPanel: true, rightView: 'overview', superView: 'overview', superPanelShown: true, hiddenPanelTabs: [], widths: { panel: width }, projectId: project };
  await page.goto(origin + '/', 200);
  await page.eval(`localStorage.setItem('podcode:layout', ${JSON.stringify(JSON.stringify(layout))}); localStorage.setItem('podcode:theme', ${JSON.stringify(theme)})`);
  await page.goto(origin + '/', wait);
  await page.eval(SCAN);
}
const state = async name => { const res = await fetch(`${control}/state/${name}`); if (!res.ok) throw new Error(`state ${name}: ${await res.text()}`); };
const ev = x => page.eval(x);
const S = '[data-overview-sheet]';
const row = id => `${S} [data-panel-row="${id}"] [data-panel-row-main]`;
const click = async sel => { const ok = await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`); await page.sleep(400); return ok; };
const clickText = async (sel, text) => { const ok = await ev(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find(e => e.textContent.trim() === ${JSON.stringify(text)}); if (!el) return false; el.click(); return true; })()`); await page.sleep(700); return ok; };
const text = sel => ev(`(document.querySelector(${JSON.stringify(sel)})?.innerText ?? '').replace(/\\s*\\n\\s*/g, ' | ')`);
const count = sel => ev(`document.querySelectorAll(${JSON.stringify(sel)}).length`);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).slice(0, 300)})` : ''}`); };

// Returns the rules a sheet breaks, each as "rule: what".
const SCAN = `window.scan = (sheet, wantNeeds) => { const bad = []; const pr = sheet.getBoundingClientRect();
  const name = el => (el.closest('[data-panel-row]')?.dataset.panelRow || el.getAttribute('aria-label') || el.className?.baseVal || el.className || el.tagName).toString().slice(0, 48);
  const say = (rule, el) => bad.push(rule + ': ' + name(el));
  const cut = el => el.scrollWidth > el.clientWidth + 1;
  const shown = el => Boolean(el.offsetParent);
  // 1. one line per item: a row's line is 30px; only a waiting question may take a second line
  for (const r of sheet.querySelectorAll('[data-panel-row]')) { const line = r.firstElementChild; if (shown(line) && Math.abs(line.getBoundingClientRect().height - 30) > 0.5) say('one line', r); }
  for (const q of sheet.querySelectorAll('[data-overview-need] > button')) if (q.getAttribute('aria-expanded') !== 'true' && q.getBoundingClientRect().height > 49) say('one line', q);
  for (const el of sheet.querySelectorAll('[data-overview-state], [data-overview-actions], h4')) if (el.getBoundingClientRect().height > 31) say('one line', el);
  // 2. no prose in a closed row: nothing over 90 characters, and no second sentence
  for (const b of sheet.querySelectorAll('[data-panel-row-main]')) { const t = b.querySelector(':scope > span.flex-1'); if (!t || !shown(b)) continue; const words = t.innerText.replace(/\\s+/g, ' ').trim(); if (words.length > 90 || /[.!?] +[A-Z]/.test(words)) say('prose', b); }
  // 3. names, states, counts, chips and buttons are never cut; only a task or a title may end in an ellipsis
  for (const el of sheet.querySelectorAll('[data-panel-row-main] .font-medium, [data-panel-row-main] > span.shrink-0:last-child, h4 > span, [data-overview-actions] button, [data-overview-need] button, [data-overview-state] span')) { if (!shown(el)) continue; if (cut(el) || el.getBoundingClientRect().right > pr.right + 0.5) say('cut', el); }
  for (const chip of sheet.querySelectorAll('.ref-chip')) { if (!shown(chip)) continue; if (getComputedStyle(chip).flexShrink !== '0' || cut(chip)) say('chip shrinks', chip); if (!chip.querySelector('svg')) say('chip without its mark', chip);
    const holder = chip.closest('[data-panel-row-main]'); if (holder && chip.getBoundingClientRect().right > holder.getBoundingClientRect().right + 0.5) say('chip shrinks', chip); }
  // 4. flat: no shadow, no one-sided border, no boxed card; nothing outside the panel
  for (const el of sheet.querySelectorAll('*')) { const s = getComputedStyle(el); if (s.display === 'none') continue; const r = el.getBoundingClientRect();
    if (r.width && r.height && (r.right > pr.right + 0.5 || r.left < pr.left - 0.5)) say('outside the panel', el);
    if (s.boxShadow !== 'none' || s.textShadow !== 'none') say('shadow', el);
    const b = [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].map(parseFloat);
    if (new Set(b).size > 1) say('one-sided border', el);
    if (b[0] > 0 && r.height > 44) say('boxed card', el); }
  // 5. no model or engine names; no plan steps or bars
  if (/claude|codex|opus|sonnet|haiku|gpt-|orcacode/i.test(sheet.innerText)) bad.push('model name');
  if (sheet.querySelector('progress, [role=progressbar], [data-steps]')) bad.push('step bar');
  // 6. "Needs you" comes first, and only when something waits
  const needs = sheet.querySelector('[data-overview-needs]');
  if (Boolean(needs) !== wantNeeds > 0 || (needs && needs.querySelectorAll('[data-overview-need], [data-panel-row^="waiting:"]').length !== wantNeeds)) bad.push('needs you: wrong presence');
  if (needs && needs.previousElementSibling?.tagName !== 'HEADER') bad.push('needs you: not first');
  return [...new Set(bad)]; }`;
const scan = needs => ev(`window.scan(document.querySelector('${S}'), ${needs})`);

const broken = [];
let views = 0;
/** Scans the view as it is now. */
async function rules(label, needs = 0) { views++; const bad = await scan(needs); if (bad.length) broken.push(`${label}: ${bad.slice(0, 3).join('; ')}`); }
/** A view in both themes at both widths, with what is opened in it. */
async function everywhere(label, who, needs, opens = []) {
  for (const theme of ['dark', 'light']) for (const width of [360, 280]) {
    await show(who, { theme, width });
    const w = await ev(`Math.round(document.querySelector('aside[aria-label="Panel"]').getBoundingClientRect().width)`);
    if (w !== width) broken.push(`${label} ${theme}/${width}: the panel is ${w}px wide`);
    await rules(`${label} ${theme}/${width}`, needs);
    for (const sel of opens) { await click(sel); await rules(`${label} ${theme}/${width}, opened ${sel.slice(-40)}`, needs); }
  }
}

// ---- idle team ---------------------------------------------------------------------------------
await state('idle');
await show('SuperAgent');
// each rule can fail: break a copy of the sheet on purpose and expect the scan to say so
await state('busy');
await show('SuperAgent');
const self = await ev(`(() => { const out = {}; const src = document.querySelector('${S}');
  const tryIt = (name, breakIt, needs = 0) => { const p = src.cloneNode(true); src.parentElement.appendChild(p); breakIt(p); out[name] = window.scan(p, needs); p.remove(); };
  const first = p => p.querySelector('[data-panel-row^="member:"]');
  tryIt('one line', p => { const r = first(p); r.firstElementChild.style.height = 'auto'; const b = r.querySelector('[data-panel-row-main]'); b.style.height = 'auto'; const t = b.querySelector(':scope > span.flex-1'); t.style.whiteSpace = 'normal'; t.insertAdjacentText('beforeend', ' wraps on purpose '.repeat(8)); });
  tryIt('prose', p => { first(p).querySelector(':scope [data-panel-row-main] > span.flex-1').insertAdjacentText('beforeend', ' Nothing was pushed. I have sent the log path.'); });
  tryIt('cut', p => { const m = first(p).querySelector('[data-panel-row-main] > span.shrink-0:last-child'); m.style.width = '12px'; m.style.overflow = 'hidden'; });
  tryIt('chip shrinks', p => { const c = p.querySelector('.ref-chip'); c.style.flexShrink = '1'; c.style.width = '30px'; c.style.overflow = 'hidden'; });
  tryIt('shadow', p => { first(p).style.boxShadow = '0 1px 2px #000'; });
  tryIt('one-sided border', p => { first(p).style.borderLeft = '2px solid red'; });
  tryIt('boxed card', p => { p.querySelector('[data-overview-team]').style.border = '1px solid red'; });
  tryIt('outside the panel', p => { first(p).style.marginRight = '-40px'; });
  tryIt('model name', p => { first(p).querySelector('[data-panel-row-main] > span.flex-1').insertAdjacentText('beforeend', ' Opus 5.5'); });
  tryIt('needs you', p => { p.querySelector('header').insertAdjacentHTML('afterend', '<section data-overview-needs></section>'); });
  out.clean = window.scan(src, 0); return out; })()`);
for (const [rule, found] of Object.entries(self)) {
  if (rule === 'clean') check('self-test: the untouched Overview is clean', found.length === 0, found.join('; '));
  else check(`self-test: breaking "${rule}" is caught`, found.some(f => f.startsWith(rule)), found.join('; '));
}

await state('idle');
await everywhere('team, idle', 'SuperAgent', 0, [row('idle'), row('kind:report'), row('report:r-push')]);
await everywhere('agent, idle', 'Jun', 0, [row('last'), row('kind:commit')]);
await show('SuperAgent');
const idle = { team: await text(`${S} [data-overview-team]`), fold: await count(`${S} [data-overview-fold="idle"] [data-panel-row]`), produced: await text(`${S} [data-overview-produced]`), needs: await count(`${S} [data-overview-needs]`) };
check('idle team: no "Needs you", the team is its count and one folded line, Produced is one line per kind with its count', idle.needs === 0 && idle.team === 'Team | 9 | Idle | 9' && idle.fold === 0 && idle.produced === 'Produced today | Reports | 5 passed | Commits | 3 | Walkthroughs | 1', JSON.stringify(idle));
await click(row('idle'));
const unfolded = await ev(`[...document.querySelectorAll('${S} [data-overview-fold="idle"] [data-panel-row-main]')].map(b => b.innerText.replace(/\\s*\\n\\s*/g, ' '))`);
check('the fold: one click lists the nine idle agents, most recently active first, each as a name and a time', unfolded.length === 9 && unfolded[0] === 'Jun 9m' && unfolded[8] === 'Bo 9d' && unfolded.every(t => /^\w+ \d+[mhd]$/.test(t)), unfolded.join(', '));
await click(row('idle'));
check('the fold closes again', await count(`${S} [data-overview-fold="idle"]`) === 0);
await click(row('kind:report'));
const reports = await ev(`[...document.querySelectorAll('${S} [data-overview-fold="report"] [data-panel-row-main]')].map(b => b.querySelector(':scope > span.flex-1').innerText.replace(/\\s*\\n\\s*/g, ' '))`);
check('report rows: the issue of the handoff the report answers and how it ended; without an issue, who it went to; never the report\'s text', reports.join(' | ') === 'Passed · report to SuperAgent | Passed · report to SuperAgent | ACH-77 Passed · report | ACH-78 Passed · report | ACH-77 Passed · report', reports.join(' | '));
check('a closed Overview holds none of a report\'s text', !/fast-forward|Typecheck|1205/.test(await text(S)));
await click(row('report:r-77-review'));
const opened = await text(`${S} [data-panel-row="report:r-77-review"]`);
check('a report opens in place: its text, and the way to Comms', /PASS feat\/ACH-77-tab-content-build at 54084df/.test(opened) && /Open in Comms$/.test(opened), opened.slice(-160));
await show('Jun');
const agentIdle = { state: await text(`${S} [data-overview-state]`), last: await text(`${S} [data-panel-row="last"] [data-panel-row-main]`), acts: await text(`${S} [data-overview-actions]`), produced: await text(`${S} [data-overview-produced]`) };
check('agent, idle: the state in words, the last report as one line, no Stop, Produced counted by kind', /^Idle · finished \d+m ago$/.test(agentIdle.state) && /^Passed · report to SuperAgent \| \d+m$/.test(agentIdle.last) && agentIdle.acts === 'Message | Open branch' && agentIdle.produced === 'Produced | Reports | 3 passed | Commits | 2 | Walkthroughs | 1', JSON.stringify(agentIdle));

// ---- busy team ---------------------------------------------------------------------------------
await state('busy');
await everywhere('team, busy', 'SuperAgent', 0, [row(`member:${ids.Jun}`), row('idle')]);
await everywhere('agent, working', 'Jun', 0, [row('task')]);
await show('SuperAgent');
const busy = await ev(`[...document.querySelectorAll('${S} [data-overview-team] [data-panel-row-main]')].map(b => b.innerText.replace(/\\s*\\n\\s*/g, ' '))`);
check('busy team: who is at work, longest first, each with its issue chip, task and time; then the idle fold with its count', busy.length === 4 && /^Jun ACH-79 Terse Overview demo 1[45]m$/.test(busy[0]) && /^Cy ACH-80 Changes: follow a renamed folder [34]m$/.test(busy[1]) && /^Ivy ACH-78 Review the Changes tab [12]m$/.test(busy[2]) && busy[3] === 'Idle 6', busy.join(' | '));
check('busy team: uncommitted work is counted with its lines', (await text(`${S} [data-panel-row="kind:diff"] [data-panel-row-main]`)) === 'Not committed | 12 files | +164 | −38', await text(`${S} [data-panel-row="kind:diff"] [data-panel-row-main]`));
await click(row(`member:${ids.Jun}`));
const member = await text(`${S} [data-panel-row="member:${ids.Jun}"]`);
check('a member opens in place: the task, what it is doing now, the conversation and Stop', /one line per item, counts in place of sentences/.test(member) && /Now: Editing docs\/demos\/ACH-79\/demo\.js/.test(member) && /Open conversation \| Stop$/.test(member), member.slice(-200));
await show('SuperAgent', { width: 280 });
const narrow = await ev(`(() => { const b = document.querySelector('${row(`member:${ids.Jun}`)}'); return { task: getComputedStyle(b.querySelector('[data-overview-task]')).display, chip: b.querySelector('.ref-chip').innerText, name: b.querySelector('.font-medium').innerText, time: b.querySelector(':scope > span.shrink-0:last-child').innerText.trim() }; })()`);
check('at 280px the task text goes first; the name, the chip and the time stay whole', narrow.task === 'none' && narrow.chip === 'ACH-79' && narrow.name === 'Jun' && /^1[45]m$/.test(narrow.time), JSON.stringify(narrow));
await show('Jun');
const working = { state: await text(`${S} [data-overview-state]`), task: await text(`${S} [data-panel-row="task"] [data-panel-row-main]`), acts: await text(`${S} [data-overview-actions]`) };
check('agent, working: the state and for how long, the task on one line with its issue chip, Stop offered', /^Working · 1[45]m$/.test(working.state) && working.task === 'ACH-79 | Terse Overview demo' && working.acts === 'Message | Stop | Open branch', JSON.stringify(working));

// ---- needs you ---------------------------------------------------------------------------------
await state('needs');
await everywhere('team, needs you', 'SuperAgent', 2, [row('idle')]);
await everywhere('agent, needs you', 'Cy', 1, [row('task')]);
await show('SuperAgent');
const needs = await ev(`(() => { const s = document.querySelector('${S}'); const n = s.querySelector('[data-overview-needs]'), t = s.querySelector('[data-overview-team]'); return { first: n.previousElementSibling.tagName === 'HEADER' && Boolean(n.compareDocumentPosition(t) & 4), label: n.querySelector('h4').innerText.replace(/\\s*\\n\\s*/g, ' | '), amber: getComputedStyle(n.querySelector('h4')).color === getComputedStyle(n.querySelector('[data-overview-need] > button > span:last-child')).color, question: n.querySelector('[data-overview-question]').innerText.replace(/\\s*\\n\\s*/g, ' '), answers: [...n.querySelectorAll('[data-overview-need="q-push"] > div button')].map(b => b.innerText), approval: n.querySelector('[data-overview-need="a-publish"]').innerText.replace(/\\s*\\n\\s*/g, ' | ') }; })()`);
check('needs you: first, in the warning colour, with the question, its answers under it, and the real approval row with its command in view', needs.first && needs.label === 'Needs you | 2 waiting' && needs.amber && needs.question === 'Cy Push local main to origin now?' && needs.answers.slice(0, 2).join(',') === 'Push,Not yet' && /Ada \| needs your OK/.test(needs.approval) && /npm publish --tag next/.test(needs.approval) && /Allow \| Deny/.test(needs.approval), JSON.stringify(needs));
await click(row('idle'));
const listed = await ev(`[...document.querySelectorAll('${S} [data-overview-team] [data-panel-row-main] .font-medium')].map(e => e.innerText)`);
check('needs you: who waits on you is named there and not again in the team list', listed.length === 7 && !listed.includes('Cy') && !listed.includes('Ada') && listed[0] === 'Jun' && (await text(`${S} [data-overview-team] h4`)) === 'Team | 9', listed.join(', '));
await clickText(`${S} [data-overview-need="q-push"] button`, 'Not yet');
const after = { waiting: await text(`${S} [data-overview-needs] h4`), gone: await count(`${S} [data-overview-need="q-push"]`) };
check('answering the question through the real call clears it; the approval still waits', after.gone === 0 && after.waiting === 'Needs you | 1 waiting', JSON.stringify(after));
await clickText(`${S} [data-overview-need="a-publish"] button`, 'Allow');
check('allowing the approval through the real call clears "Needs you" altogether', await count(`${S} [data-overview-needs]`) === 0);

// ---- a lived-in day ----------------------------------------------------------------------------
await state('day');
await everywhere('team, a lived-in day', 'SuperAgent', 0, [row('kind:report'), row('report:r-80'), row('kind:commit'), row('kind:diff'), row('idle')]);
await everywhere('agent, a lived-in day', 'Jun', 0, [row('kind:commit'), row('kind:walkthrough')]);
await show('SuperAgent');
const day = await text(`${S} [data-overview-produced]`);
const red = await ev(`(() => { const spans = [...document.querySelectorAll('${row('kind:report')} > span.shrink-0:last-child > span')]; const fail = spans.find(s => /failed/.test(s.innerText)), pass = spans.find(s => /passed/.test(s.innerText)); return { fail: fail?.className, differs: getComputedStyle(fail).color !== getComputedStyle(pass).color }; })()`);
check('a lived-in day: still one line per kind; the failure is in the count, in red', day === 'Produced today | Reports | 8 passed | · 1 failed | Commits | 14 | Walkthroughs | 3 | Not committed | 23 files | +412 | −96' && red.fail === 'text-danger' && red.differs, `${day} ${JSON.stringify(red)}`);
await click(row('kind:commit'));
const kept = { rows: await count(`${S} [data-overview-fold="commit"] [data-panel-row]`), more: await text(`${S} [data-overview-fold="commit"] > div:last-child`) };
check('a kind unfolds to its latest five, and says how many more there are', kept.rows === 5 && kept.more === '9 more in Work', JSON.stringify(kept));
await click(row('kind:diff'));
const whose = await ev(`[...document.querySelectorAll('${S} [data-overview-fold="diff"] [data-panel-row-main]')].map(b => b.innerText.replace(/\\s*\\n\\s*/g, ' '))`);
check('the team\'s uncommitted work unfolds to whose it is', whose.length === 2 && whose.some(t => /^Jun on feat\/jun-work 14 files \+286 −71$/.test(t)) && whose.some(t => /^Cy on feat\/cy-work 9 files \+126 −25$/.test(t)), whose.join(' | '));

check(`the rules hold in ${views} views (team and agent, four states, what opens; dark and light; 360 and 280px)`, broken.length === 0, broken.slice(0, 6).join(' | '));
check('no page errors', page.errors.length === 0, page.errors.join('; '));
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
await page.close();
process.exit(failed ? 1 : 0);

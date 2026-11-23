// Checks the built tabs in a real browser against the fixture: the UI rules, and every action through
// the real API (Undo, answering, Pause, the routine switch, Confirm, Edit, a question's buttons).
// It changes the fixture's data, so take screenshots first. node docs/demos/ACH-77/build/check.mjs <fixture.json> [login]
import fs from 'node:fs';
import { connect } from './cdp.mjs';

const info = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { ids, project, origin } = info;
const page = await connect();
await page.viewport(1440, 900, 1);
if (process.argv[3] === 'login') { await page.dark(true); await page.goto(info.login, 1200); }
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
const ev = x => page.eval(x);
const tabs = Object.entries(ids).map(([name, agentId]) => ({ id: `t-${name}`, content: { kind: 'agent', agentId } }));
async function show(who, view, { width = 340, theme = 'dark' } = {}) {
  await page.dark(theme === 'dark');
  const layout = { tabs, panes: [{ id: 'p1', tabId: `t-${who}` }], focused: 'p1', sidebar: true, sidebarView: 'agents', rail: true, rightPanel: true, rightView: view, superView: view, superPanelShown: true, hiddenPanelTabs: [], widths: { panel: width }, projectId: project };
  await page.goto(origin + '/', 200);
  await ev(`localStorage.setItem('podcode:layout', ${JSON.stringify(JSON.stringify(layout))}); localStorage.setItem('podcode:theme', ${JSON.stringify(theme)})`);
  await page.goto(origin + '/', 1600);
}
const V = '#panel-view';
const text = sel => ev(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`);
const clickText = (sel, t) => ev(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find(e => e.textContent.trim() === ${JSON.stringify(t)} || e.textContent.trim().startsWith(${JSON.stringify(t)})); if (!el) return false; el.click(); return true; })()`);
const wait = ms => page.sleep(ms);

// ---- The UI rules, in every tab, both themes, three widths --------------------------------------
const SCAN = `(() => { const bad = []; const view = document.querySelector('${V}'); const pr = view.getBoundingClientRect();
  const say = (el, why) => bad.push(why + ': ' + el.tagName.toLowerCase() + '.' + String(el.className.baseVal ?? el.className).split(' ').slice(0, 2).join('.'));
  for (const el of view.querySelectorAll('*')) { const s = getComputedStyle(el); if (s.display === 'none') continue; const r = el.getBoundingClientRect();
    if (r.width && r.height && (r.right > pr.right + 0.5 || r.left < pr.left - 0.5)) say(el, 'outside the panel');
    if (s.boxShadow !== 'none' || s.textShadow !== 'none') say(el, 'shadow');
    const b = [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].map(parseFloat);
    if (new Set(b).size > 1) say(el, 'one-sided border');
    if (b[0] > 0 && r.height > 44 && !el.matches('textarea')) say(el, 'boxed card'); }
  for (const chip of view.querySelectorAll('.ref-chip')) { const s = getComputedStyle(chip);
    if (s.flexShrink !== '0' || chip.scrollWidth > chip.clientWidth + 1) say(chip, 'chip shrinks');
    if (!chip.querySelector('svg')) say(chip, 'chip without its glyph'); }
  // A note's or decision's title is always whole. A step in Decisions may run past three lines and is whole when opened.
  if (view.querySelector('[data-notes-counts]')) for (const t of view.querySelectorAll('[data-panel-row-title]')) if (t.scrollHeight > t.clientHeight + 1) say(t, 'title cut');
  if (/claude|codex|opus|sonnet|haiku|gpt-|orcacode/i.test(view.innerText)) bad.push('a model or engine name');
  return [...new Set(bad)]; })()`;
const VIEWS = [['Ellis', 'overview'], ['Rowan', 'overview'], ['June', 'overview'], ['SuperAgent', 'overview'], ['Ellis', 'notes'], ['SuperAgent', 'decisions'], ['SuperAgent', 'routines']];
const broken = [];
let scans = 0;
for (const theme of ['dark', 'light']) for (const width of [280, 340, 420]) for (const [who, view] of VIEWS) {
  await show(who, view, { theme, width });
  const bad = await ev(SCAN);
  scans++;
  if (bad.length) broken.push(`${theme}/${width}/${who}/${view}: ${bad.slice(0, 4).join('; ')}`);
}
check(`UI rules in ${scans} views (7 tab states x 3 widths x 2 themes): nothing outside the panel, no shadow, no one-sided border, no boxed card, chips whole with their glyph, row titles whole, no model names`, broken.length === 0, broken.slice(0, 4).join(' | '));

// ---- Overview -----------------------------------------------------------------------------------
await show('Ellis', 'overview');
const ov = await ev(`(() => { const v = document.querySelector('${V}'); const now = v.querySelector('[data-overview-now]'), acts = v.querySelector('[data-overview-actions]'), prod = v.querySelector('[data-overview-produced]'); return { needs: Boolean(v.querySelector('[data-overview-needs]')), h: getComputedStyle(now.querySelector('h2')).fontSize, order: Boolean(acts.compareDocumentPosition(prod) & 4), state: v.querySelector('[data-overview-state]').innerText, acts: acts.innerText.replace(/\\n/g, ' | '), label: prod.querySelector('h3').innerText.replace(/\\n/g, ' | '), avatar: Boolean(v.querySelector('header svg, header img, header canvas')) }; })()`);
check('Overview, working: no "Needs you", a 16px task, the actions before Produced, "Open diff · 9 files", Produced counted', !ov.needs && ov.h === '16px' && ov.order && /^Working · \d+m$/.test(ov.state) && /Open diff · 9 files/.test(ov.acts) && /2 commits · 9 files · 1 walkthrough · 1 report/.test(ov.label), JSON.stringify(ov));
await show('June', 'overview');
check('Overview, idle: "Last result" as text, no headline, no Stop', await ev(`(() => { const v = document.querySelector('${V}'); return !v.querySelector('[data-overview-now] h2') && /Last result/.test(v.innerText) && /^Idle · finished/.test(v.querySelector('[data-overview-state]').innerText) && !/Stop/.test(v.querySelector('[data-overview-actions]').innerText); })()`));
await show('SuperAgent', 'overview');
check('Overview, team: "Needs you" first, then the team with each state in words', await ev(`(() => { const v = document.querySelector('${V}'); const need = v.querySelector('[data-overview-needs]'), team = v.querySelector('[data-overview-team]'); return need && (need.compareDocumentPosition(team) & 4) && /Rowan asks:/.test(need.innerText) && /Needs you · \\d+m/.test(team.innerText) && /1 working · 1 needs you · 2 idle/.test(team.innerText); })()`), (await text(`${V} [data-overview-team]`)).slice(0, 80).replace(/\n/g, ' '));
await show('Rowan', 'overview');
const before = await ev(`(() => { const v = document.querySelector('${V}'); const need = v.querySelector('[data-overview-needs]'), now = v.querySelector('[data-overview-now]'); return { first: Boolean(need.compareDocumentPosition(now) & 4), amber: getComputedStyle(v.querySelector('[data-overview-state]')).color !== getComputedStyle(v.querySelector('header p')).color, state: v.querySelector('[data-overview-state]').innerText }; })()`);
await clickText(`${V} [data-overview-needs] button`, 'Keep it minimal');
await wait(900);
check('Overview, waiting: the question comes first with its real buttons; answering it through the real approval call clears it', before.first && before.amber && /^Waiting for you/.test(before.state) && !(await ev(`/Which empty state/.test(document.querySelector('${V}').innerText)`)), JSON.stringify(before));

// ---- Notes --------------------------------------------------------------------------------------
await show('Ellis', 'notes');
const nt = await ev(`(() => { const v = document.querySelector('${V}'); const rows = [...v.querySelectorAll('[data-panel-row]')]; return { rows: rows.length, counts: v.querySelector('[data-notes-counts]')?.innerText, first: rows[0].querySelector('[data-panel-row-title]').innerText, sub: rows[0].querySelector('[data-panel-row-sub]').innerText.replace(/\\n/g, ' '), lesson: rows.map(r => r.innerText).filter(t => /Lesson/.test(t)).map(t => t.split('\\n')[0]), chipFirst: rows.every(r => r.querySelector('[data-panel-row-title]').compareDocumentPosition(r.querySelector('.ref-chip')) & 4) }; })()`);
check('Notes: the title first and whole, the chip under it, the header counts, "Lesson" out of the title', nt.rows === 8 && nt.counts === '4 in force · 4 notes' && nt.first === 'Empty search shows one line and no illustration' && /^SAP-D5/.test(nt.sub) && nt.chipFirst && nt.lesson.length === 2 && nt.lesson.every(t => !/^Lesson:/.test(t)), JSON.stringify(nt));
const cited = await ev(`(() => { const sub = id => document.querySelector('${V} [data-panel-row="' + id + '"] [data-panel-row-sub]').innerText.replace(/\\s*\\n\\s*/g, ' '); return [sub('SAP-D5'), sub('SAP-D4'), sub('SAP-D2'), sub('SAP-N3')]; })()`);
check('Notes: the line under a title says how often it is cited, from the real citation count, and nothing when it is not', /cited 3×$/.test(cited[0]) && /cited 5×$/.test(cited[1]) && !/cited/.test(cited[2]) && /June .* cited 2×$/.test(cited[3]), JSON.stringify(cited));
await ev(`document.querySelector('${V} [data-panel-row="SAP-D4"] [data-panel-row-main]').click()`);
await wait(700);
check('Notes: an open entry shows what it replaces under its title, and no empty rows', await ev(`(() => { const v = document.querySelector('${V}'); const rep = v.querySelector('[data-note-replaces]'); return rep && /Replaces\\s*SAP-D1\\s*Arrow keys stop/.test(rep.innerText.replace(/\\n/g, ' ')) && !/Nothing|Recorded by/.test(v.innerText) && /Added by/.test(v.innerText); })()`), (await text(`${V} [data-note-replaces]`)).replace(/\n/g, ' '));
check('Notes: an open entry lists where it is mentioned', /Mentioned in\s*5/.test((await text(V)).replace(/\n/g, ' ')), (await text(V)).replace(/\n/g, ' ').slice(-140));
await ev(`document.querySelector('${V} button[aria-label="Back to the list"]').click()`);
await wait(400);
await ev(`(() => { const i = document.querySelector('${V} input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'runInBand'); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
await wait(900);
check('Notes: search finds one entry and marks the word', await ev(`document.querySelectorAll('${V} [data-panel-row]').length === 1 && Boolean(document.querySelector('${V} mark'))`));

// ---- Decisions ----------------------------------------------------------------------------------
await show('SuperAgent', 'decisions');
const dc = await ev(`(() => { const v = document.querySelector('${V}'); const banner = v.querySelector('[data-autonomy-banner]'); const rows = [...v.querySelectorAll('[data-panel-row]')]; return { banner: banner.innerText.replace(/\\s*\\n\\s*/g, ' | '), border: getComputedStyle(banner).borderTopWidth, filters: [...v.querySelectorAll('[role=group] button')].map(b => b.innerText).join(','), waiting: v.querySelector('[data-decisions-waiting]')?.innerText.replace(/\\s*\\n\\s*/g, ' | ').slice(0, 90), undo: v.querySelectorAll('[data-panel-row-actions] button').length, first: rows[0].innerText.replace(/\\s*\\n\\s*/g, ' | '), kinds: rows.slice(0, 5).map(r => (/you answered/.test(r.innerText) ? 'answer' : 'step')).join(',') }; })()`);
check('Decisions: the autonomy line whole and unboxed with Pause, the three filters, the waiting question at the top, Undo on the rows, one timeline', /^Full autonomy \| Pause \| It merges, restarts and pushes on its own\. \d of today’s steps can still be undone\.$/.test(dc.banner) && dc.border === '0px' && dc.filters === 'All,On its own,Asked you' && /^Waiting for your answer \| 1 \| Push local main to origin now\?/.test(dc.waiting) && dc.undo >= 3 && /Renamed agent .* \| \d\d:\d\d \| · It had kept/.test(dc.first) && dc.kinds.includes('answer') && dc.kinds.includes('step'), JSON.stringify(dc));
const undoBefore = dc.undo;
await ev(`document.querySelector('${V} [data-panel-row-actions] button').click()`);
await wait(1200);
const undone = await ev(`(() => { const v = document.querySelector('${V}'); const row = v.querySelector('[data-panel-row]'); return { undo: v.querySelectorAll('[data-panel-row-actions] button').length, sub: row.querySelector('[data-panel-row-sub]').innerText.replace(/\\n/g, ' '), hasUndo: Boolean(row.querySelector('[data-panel-row-actions] button')) }; })()`);
const renamed = await ev(`fetch('/api/state').then(r => r.json()).then(s => s.agents.find(a => a.id === ${JSON.stringify(ids.Rowan)}).name)`);
check('Decisions: Undo on the row calls the real undo (the agent is renamed back) and the row says undone', undone.undo === undoBefore - 1 && /undone/.test(undone.sub) && !undone.hasUndo && renamed === 'Dev 3', `${JSON.stringify(undone)} agent is now "${renamed}"`);
await clickText(`${V} [data-decisions-waiting] button`, 'Not yet');
await wait(1200);
check('Decisions: answering the waiting question through the real call moves it into the timeline', await ev(`(() => { const v = document.querySelector('${V}'); return !v.querySelector('[data-decisions-waiting]') && /Push local main to origin now\\?[\\s\\S]{0,40}you answered: Not yet/.test(v.innerText); })()`));
await clickText(`${V} [role=group] button`, 'On its own');
await wait(400);
const own = await ev(`(() => { const t = document.querySelector('${V}').innerText; return { answers: /you answered/.test(t), yours: /for your request/.test(t), rows: document.querySelectorAll('${V} [data-panel-row]').length }; })()`);
await clickText(`${V} [role=group] button`, 'Asked you');
await wait(400);
const asked = await ev(`(() => { const rows = [...document.querySelectorAll('${V} [data-panel-row]')]; return { rows: rows.length, all: rows.every(r => /you answered/.test(r.innerText)) }; })()`);
check('Decisions filters: On its own has no questions and none of your requests; Asked you has only questions', !own.answers && !own.yours && own.rows > 3 && asked.rows === 5 && asked.all, `${JSON.stringify(own)} ${JSON.stringify(asked)}`);
await clickText(`${V} [data-autonomy-banner] button`, 'Pause');
await wait(900);
const paused = await text(`${V} [data-autonomy-banner]`);
await clickText(`${V} [data-autonomy-banner] button`, 'Resume');
await wait(900);
check('Decisions: Pause and Resume work from the line', /^Paused/.test(paused) && /starts nothing on its own/.test(paused) && /^Full autonomy/.test(await text(`${V} [data-autonomy-banner]`)), paused.replace(/\n/g, ' | '));

// ---- Routines -----------------------------------------------------------------------------------
await show('SuperAgent', 'routines');
const rt = await ev(`(() => { const v = document.querySelector('${V}'); const rows = [...v.querySelectorAll('[data-panel-row]')]; const p = v.querySelector('[data-routine-proposal]'); return { proposal: p.innerText.replace(/\\n/g, ' | ').slice(0, 60), buttons: [...p.querySelectorAll('button')].map(b => b.innerText).join(','), rows: rows.map(r => r.innerText.replace(/\\n/g, ' | ')), switches: v.querySelectorAll('[role=switch]').length, note: v.querySelector('[data-routines-note]').innerText }; })()`);
check('Routines: the proposal open with Confirm and Reject; each routine with its schedule, last run and a switch', /^Stale review reminder \| The SuperAgent proposed this/.test(rt.proposal) && rt.buttons === 'Confirm,Reject' && rt.switches === 3 && /^Morning CI check \| Daily at 09:00 \| · ran \d+m ago$/.test(rt.rows[0]) && /^Merged branch cleanup \| Every 12 hours \| · ran 2h ago · next in 10h$/.test(rt.rows[1]) && /^Friday summary \| Off \| · last ran \d+ Nov$/.test(rt.rows[2]) && /wake limits and daily budget/.test(rt.note), JSON.stringify(rt.rows));
await ev(`document.querySelector('${V} [data-panel-row] [role=switch]').click()`);
await wait(900);
const off = await ev(`(() => { const r = document.querySelector('${V} [data-panel-row]'); return { on: r.querySelector('[role=switch]').getAttribute('aria-checked'), sub: r.querySelector('[data-panel-row-sub]').innerText.replace(/\\n/g, ' ') }; })()`);
await ev(`document.querySelector('${V} [data-panel-row] [role=switch]').click()`);
await wait(900);
check('Routines: the switch turns a routine off through the real call, and on again', off.on === 'false' && /^Off/.test(off.sub) && await ev(`document.querySelector('${V} [data-panel-row] [role=switch]').getAttribute('aria-checked') === 'true'`), JSON.stringify(off));
await clickText(`${V} [data-routine-proposal] button`, 'Confirm');
await wait(1000);
check('Routines: Confirm makes the proposal a routine, switched on', await ev(`(() => { const v = document.querySelector('${V}'); const rows = [...v.querySelectorAll('[data-panel-row]')]; const r = rows.find(x => /Stale review reminder/.test(x.innerText)); return !v.querySelector('[data-routine-proposal]') && rows.length === 4 && r?.querySelector('[role=switch]').getAttribute('aria-checked') === 'true' && /Every 6 hours/.test(r.innerText); })()`));
await ev(`[...document.querySelectorAll('${V} [data-panel-row]')].find(r => /Merged branch cleanup/.test(r.innerText)).querySelector('[data-panel-row-main]').click()`);
await wait(400);
await clickText(`${V} [data-panel-row] button`, 'Edit');
await wait(500);
const form = await ev(`(() => { const f = document.querySelector('${V} [data-routine-form]'); return f ? { name: f.querySelector('input[aria-label="Routine name"]').value, text: f.querySelector('textarea').value.slice(0, 30), how: f.querySelector('select').value, hours: f.querySelector('input[type=number]')?.value, save: [...f.querySelectorAll('button')].map(b => b.innerText).join(',') } : null; })()`);
await ev(`(() => { const i = document.querySelector('${V} [data-routine-form] input[aria-label="Routine name"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'Branch cleanup, twice a day'); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
await clickText(`${V} [data-routine-form] button`, 'Save');
await wait(1000);
check('Routines: Edit opens the form filled in, and Save changes the routine through the real call', form && form.name === 'Merged branch cleanup' && form.how === 'every' && form.hours === '12' && form.save === 'Cancel,Save' && await ev(`!document.querySelector('${V} [data-routine-form]') && /Branch cleanup, twice a day/.test(document.querySelector('${V}').innerText) && !/Merged branch cleanup/.test(document.querySelector('${V}').innerText)`), JSON.stringify(form));
check('Routines: nothing offers a run history or Run now', !/Run now|history|Recent runs/i.test(await text(V)));

check('no page errors', page.errors.length === 0, page.errors.join('; ').slice(0, 300));
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
await page.close();
process.exit(failed ? 1 : 0);

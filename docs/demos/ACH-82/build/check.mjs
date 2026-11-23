// The demo's check (docs/demos/ACH-82/capture/check.mjs on the demo branch), ported to the built app:
// every rule the one-row footer states, in a real browser on the fixture's data, at every pane width
// from 300 to 900px. It first proves each rule can fail (ALL-N16).
// node docs/demos/ACH-82/build/check.mjs <fixture.json>
import fs from 'node:fs';
import { connect } from './cdp.mjs';

const info = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { ids, project, origin, control } = info;
const page = await connect();
await page.viewport(900, 700, 1);
await page.dark(true);
await page.goto(info.login, 1200);
await page.send('Network.enable');
const calls = [];
page.on('Network.responseReceived', p => { if (/\/api\/agents\/[^/]+\/(stop|tasks|messages|message)/.test(p.response.url)) calls.push(`${p.response.status} ${p.response.url.replace(/.*\/api\/agents\/[^/]+\//, '')}`); });

const tabs = Object.entries(ids).map(([name, agentId]) => ({ id: `t-${name}`, content: { kind: 'agent', agentId } }));
async function show(who, { width = 734, theme = 'dark' } = {}) {
  await page.viewport(width, 700, 1);
  await page.dark(theme === 'dark');
  const layout = { tabs, panes: [{ id: 'p1', tabId: `t-${who}` }], focused: 'p1', sidebar: false, rail: false, rightPanel: false, superPanelShown: false, hiddenPanelTabs: [], projectId: project };
  await page.goto(origin + '/', 200);
  await page.eval(`localStorage.setItem('podcode:layout', ${JSON.stringify(JSON.stringify(layout))}); localStorage.setItem('podcode:theme', ${JSON.stringify(theme)})`);
  await page.goto(origin + '/', 1400);
  await page.eval(SCAN);
}
const ev = x => page.eval(x);
const state = async name => { const res = await fetch(`${control}/state/${name}`); if (!res.ok) throw new Error(await res.text()); await page.sleep(350); };
const type = async text => { await ev(`(() => { const t = document.querySelector('[data-composer] textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, ${JSON.stringify(text)}); t.dispatchEvent(new Event('input', { bubbles: true })); })()`); await page.sleep(120); };
const width = async w => { await page.viewport(w, 700, 1); await page.sleep(60); };
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).slice(0, 340)})` : ''}`); };

// Returns the rules the composer breaks, each as "rule: what". `want` says what this moment should show.
const SCAN = `window.scan = (c, want) => { const bad = []; const say = (rule, what) => bad.push(rule + ': ' + String(what).slice(0, 44));
  const box = c.querySelector('[data-composer-box]'), row = c.querySelector('[data-composer-toolbar]'), slot = c.querySelector('[data-composer-extras]');
  const pr = box.getBoundingClientRect(), sr = slot.getBoundingClientRect();
  const cut = el => el.scrollWidth > el.clientWidth + 1;
  // What is in the slot but wrapped below it is not there: the slot is one line high and hides the rest.
  const wrapped = el => slot.contains(el) && el !== slot && el.closest('[data-composer-extras] > *').getBoundingClientRect().top >= sr.bottom - 0.5;
  const shown = el => Boolean(el.offsetParent) && !wrapped(el);
  const name = el => el.getAttribute('aria-label') || [...el.attributes].find(a => a.name.startsWith('data-composer') || a.name.startsWith('data-model') || a.name.startsWith('data-access'))?.name || el.className || el.tagName;
  const texts = [...c.querySelectorAll('*')].filter(shown).flatMap(el => [...el.childNodes].filter(n => n.nodeType === 3 && n.textContent.trim()).map(n => ({ el, text: n.textContent.trim() })));
  // 1. one row: no line under the box
  if (c.querySelector('[data-composer-workspace-bar]')) say('one row', 'a line under the box');
  if (c.getBoundingClientRect().bottom - pr.bottom > 8) say('one row', 'something under the box');
  // 2. flat: no shadow, no one-sided border
  for (const el of c.querySelectorAll('*')) { const s = getComputedStyle(el); if (s.boxShadow !== 'none' || s.textShadow !== 'none') say('shadow', name(el)); const b = [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].map(parseFloat); if (new Set(b).size > 1) say('one-sided border', name(el)); }
  // 3. nothing outside the box, and nothing in the row overlaps its neighbour
  const parts = [...row.querySelectorAll('button, [data-composer-queued], [data-composer-branch], [data-composer-context], [data-composer-extras] > [aria-hidden]:not(:first-child)')].filter(el => shown(el) && !el.closest('[role=dialog], [role=menu], [role=listbox]') && !el.parentElement.closest('[data-composer-context]'));
  for (const el of parts) { const r = el.getBoundingClientRect(); if (r.right > pr.right - 0.5 || r.left < pr.left + 0.5) say('outside', name(el)); }
  const inOrder = [...parts].sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  for (let i = 1; i < inOrder.length; i++) if (inOrder[i].getBoundingClientRect().left < inOrder[i - 1].getBoundingClientRect().right - 0.5) say('overlap', name(inOrder[i]) + ' on ' + name(inOrder[i - 1]));
  // 4. the row is even: every control is 26px high, and everything is on one centre line
  const mid = el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
  const controls = parts.filter(el => el.tagName === 'BUTTON');
  for (const el of controls) if (Math.abs(el.getBoundingClientRect().height - 26) > 0.5) say('row height', name(el));
  for (const el of parts) if (Math.abs(mid(el) - mid(controls[0])) > 1) say('row centre', name(el));
  // 5. a label is whole or not there; only the branch may end in an ellipsis, and then it keeps 7rem
  for (const el of row.querySelectorAll('[data-model-picker] > button span, [data-access-picker-trigger] span, [data-composer-queued], [data-composer-context] > span, [data-composer-send], [data-composer-stop]')) if (shown(el) && cut(el)) say('cut', el.textContent.trim() || name(el));
  for (const el of slot.children) { const r = el.getBoundingClientRect(); if (r.top < sr.bottom - 0.5 && (r.right > sr.right + 0.5 || r.left < sr.left - 0.5 || r.bottom > sr.bottom + 0.5)) say('cut', 'half in the row: ' + name(el)); }
  const branch = row.querySelector('[data-composer-branch]');
  if (branch && shown(branch) && cut(branch.querySelector('span')) && branch.getBoundingClientRect().width < 111.5) say('cut', 'the branch is shortened to under 7rem');
  // 6. the model and its effort are named in the picker and nowhere else (ACH-D70)
  if (c.querySelectorAll('[data-model-picker]').length !== 1) say('model picker', 'not exactly one');
  for (const { el, text } of texts) if (/Opus|GPT|Codex|Sonnet|Haiku|\\bMedium\\b|\\bHigh\\b|effort/i.test(text) && !el.closest('[data-model-picker]')) say('model outside the picker', text);
  // 7. no raw path and no agent id
  for (const { text } of texts) if (/\\.podcode|\\/Users\\/|\\/var\\/folders|~\\/|[0-9a-f]{8}-[0-9a-f]{4}-/.test(text)) say('raw path', text);
  // 8. the context is said once: one number with its ring beside Send or Stop, and no word beside it
  const ctx = c.querySelectorAll('[data-composer-context]');
  if (ctx.length !== (want.context ? 1 : 0)) say('context', 'wanted ' + (want.context ? 'one gauge' : 'none'));
  if (ctx.length === 1) { if (!/^\\d+%$/.test(ctx[0].textContent.trim()) || ctx[0].querySelectorAll('svg').length !== 1) say('context', 'not one number with its ring'); const action = row.querySelector('[data-composer-send], [data-composer-stop]'); const gap = action.getBoundingClientRect().left - ctx[0].getBoundingClientRect().right; if (gap < 0 || gap > 12) say('context', 'not beside Send or Stop'); }
  for (const { text } of texts) if (/context/i.test(text)) say('context', 'the word beside the ring');
  // 9. the model picker has no fill until it is open or pointed at
  const fill = getComputedStyle(c.querySelector('[data-model-picker] > button')).backgroundColor;
  if (!/rgba\\(0, 0, 0, 0\\)|transparent/.test(fill)) say('picker fill', fill);
  // 10. Stop is neutral and never has Send's fill; Send keeps it
  const probe = document.createElement('button'); probe.className = 'primary-action'; c.appendChild(probe); const bright = getComputedStyle(probe).backgroundColor; probe.remove();
  const stop = row.querySelector('[data-composer-stop]'), send = row.querySelector('[data-composer-send]');
  if (want.action === 'stop') { if (!stop || send) say('stop', 'wanted Stop alone'); else if (getComputedStyle(stop).backgroundColor === bright) say('stop', 'has the look of Send'); }
  else { if (!send || stop) say('send', 'wanted Send alone'); else if (send.disabled !== (want.action === 'send-off')) say('send', send.disabled ? 'is off' : 'is on'); else if (!send.disabled && getComputedStyle(send).backgroundColor !== bright) say('send', 'lost its fill'); }
  // 11. no shortcut is added: today's two hints, only while there is something to send, and only whole
  const hints = [...slot.querySelectorAll(':scope > [aria-hidden]:not(:first-child) > span')].filter(shown).map(h => h.textContent.trim().replace(/^.*?(send|queue|new line)$/, '$1'));
  if (hints.length && (!want.typing || hints.join(',') !== (want.busy ? 'queue,new line' : 'send,new line'))) say('shortcuts', hints.join(',') || 'none');
  if (want.typing && branch && shown(branch)) say('shortcuts', 'the branch beside the hints');
  return [...new Set(bad)]; }`;
const scan = want => ev(`window.scan(document.querySelector('[data-composer]'), ${JSON.stringify(want)})`);

// ---- each rule can fail: break a copy of the composer on purpose and expect the scan to say so ----
await state('running');
await show('Jun');
const want = { context: true, action: 'stop', typing: false, busy: true };
const self = await ev(`(() => { const out = {}; const src = document.querySelector('[data-composer]'); const want = ${JSON.stringify(want)};
  const tryIt = (name, breakIt, w = want) => { const c = src.cloneNode(true); src.parentElement.insertBefore(c, src); breakIt(c); out[name] = window.scan(c, w); c.remove(); };
  const row = c => c.querySelector('[data-composer-toolbar]');
  tryIt('one row', c => { c.insertAdjacentHTML('beforeend', '<div data-composer-workspace-bar style="height:20px">agent-comms-harness</div>'); });
  tryIt('shadow', c => { c.querySelector('[data-composer-box]').style.boxShadow = '0 1px 3px #000'; });
  tryIt('one-sided border', c => { row(c).style.borderTop = '1px solid red'; });
  tryIt('outside', c => { c.querySelector('[data-composer-stop]').style.marginRight = '-30px'; });
  tryIt('overlap', c => { c.querySelector('[data-composer-context]').style.marginRight = '-30px'; });
  tryIt('row height', c => { c.querySelector('[data-model-picker] > button').style.height = '32px'; });
  tryIt('row centre', c => { c.querySelector('[data-composer-stop]').style.alignSelf = 'flex-start'; c.querySelector('[data-composer-stop]').parentElement.style.alignItems = 'flex-start'; c.querySelector('[data-composer-stop]').parentElement.style.height = '40px'; });
  tryIt('cut', c => { const q = c.querySelector('[data-composer-queued]'); q.style.width = '20px'; q.style.overflow = 'hidden'; });
  tryIt('model outside the picker', c => { c.querySelector('[data-composer-queued]').textContent = 'Opus 5.5'; });
  tryIt('raw path', c => { c.querySelector('[data-composer-queued]').textContent = '~/.podcode/agents/906646e1-8ab5/workspace'; });
  tryIt('context', c => { c.querySelector('[data-composer-context]').insertAdjacentHTML('afterbegin', '<span>context</span>'); });
  tryIt('picker fill', c => { c.querySelector('[data-model-picker] > button').classList.add('bg-selection'); });
  tryIt('stop', c => { c.querySelector('[data-composer-stop]').className = 'primary-action grid size-6.5 place-items-center rounded-lg'; });
  tryIt('send', c => { const s = c.querySelector('[data-composer-stop]'); s.removeAttribute('data-composer-stop'); s.setAttribute('data-composer-send', ''); }, { ...want, action: 'send' });
  tryIt('shortcuts', c => { c.querySelector('[data-composer-extras]').insertAdjacentHTML('beforeend', '<span aria-hidden="true" class="flex h-6.5 shrink-0 items-center"><span>⌘K commands</span></span>'); });
  out.clean = window.scan(src, want); return out; })()`);
for (const [rule, found] of Object.entries(self)) {
  if (rule === 'clean') check('self-test: the untouched composer is clean', found.length === 0, found.join('; '));
  else check(`self-test: breaking "${rule}" is caught`, found.some(f => f.startsWith(rule)), found.join('; '));
}

// ---- every agent kind, every state, every width -------------------------------------------------
const WIDTHS = Array.from({ length: 31 }, (_, i) => 300 + i * 20);
const TYPED = 'Keep the ring beside the number, and say where it works in a word.';
const broken = [];
let scans = 0;
const seen = { branch: new Set(), queued: new Set(), hints: new Set(), names: new Set(), access: new Set() };
for (const [who, context] of [['Jun', true], ['Cody', false], ['SuperAgent', true], ['Solo', true]]) {
  await state('idle');
  await show(who);
  for (const st of ['idle', 'running']) {
    await state(st);
    for (const typing of [false, true]) {
      await type(typing ? TYPED : '');
      const w = { context, action: typing ? 'send' : st === 'running' ? 'stop' : 'send-off', typing, busy: st === 'running' };
      for (const px of WIDTHS) {
        await width(px);
        const bad = await scan(w);
        scans++;
        if (bad.length) broken.push(`${who} ${st}${typing ? ' typing' : ''} ${px}px: ${bad.slice(0, 3).join('; ')}`);
        if (who === 'Jun') { const vis = await ev(`(() => { const c = document.querySelector('[data-composer]'), slot = c.querySelector('[data-composer-extras]').getBoundingClientRect(); const on = sel => { const el = c.querySelector(sel); return Boolean(el && el.offsetParent && (!el.closest('[data-composer-extras]') || el.closest('[data-composer-extras] > *').getBoundingClientRect().top < slot.bottom - 0.5)); }; return { branch: on('[data-composer-branch]'), queued: on('[data-composer-queued]'), hints: on('[data-composer-extras] > [aria-hidden]:not(:first-child)'), names: on('[data-model-picker] > button span'), access: on('[data-access-picker-trigger] span') }; })()`); for (const k of Object.keys(seen)) if (vis[k]) seen[k].add(px); }
      }
    }
  }
  // The composer keeps a draft for each agent: leave none behind.
  await type('');
}
const range = set => (set.size ? `${Math.min(...set)}px and up` : 'never');
check(`the rules hold in ${scans} scans (4 agents x idle and running x empty and typing x ${WIDTHS.length} pane widths from 300 to 900px)`, broken.length === 0, broken.slice(0, 5).join(' | '));
console.log(`\nWhat shows from which pane width (Jun): model name ${range(seen.names)}; access level ${range(seen.access)}; queued ${range(seen.queued)}; branch ${range(seen.branch)}; key hints ${range(seen.hints)}\n`);
check('wide: the model, its effort, the access level, what is queued, the branch and the key hints all get shown; narrow: the row is icons, the context and Send or Stop', seen.names.has(900) && seen.access.has(900) && seen.queued.has(900) && seen.branch.has(900) && seen.hints.has(900) && !seen.names.has(340) && !seen.access.has(340) && !seen.branch.has(340));

// ---- both themes at the demo's two widths -------------------------------------------------------
const themed = [];
for (const theme of ['dark', 'light']) for (const px of [734, 340]) {
  await state('running');
  await show('Jun', { width: px, theme });
  const bad = await scan({ context: true, action: 'stop', typing: false, busy: true });
  const look = await ev(`(() => { const c = document.querySelector('[data-composer]'); const probe = document.createElement('button'); probe.className = 'primary-action'; c.appendChild(probe); const bright = getComputedStyle(probe).backgroundColor; probe.remove(); return { stop: getComputedStyle(c.querySelector('[data-composer-stop]')).backgroundColor, bright, h: Math.round(c.getBoundingClientRect().height) }; })()`);
  if (bad.length || look.stop === look.bright) themed.push(`${theme} ${px}: ${bad.join('; ')} ${JSON.stringify(look)}`);
  if (theme === 'dark' && px === 734) console.log(`Composer height, running, wide: ${look.h}px (the demo's option B: 122px with its own 12px top padding; today: 147px)\n`);
}
check('dark and light, wide (734px pane) and narrow (340px): the rules hold and Stop is not Send\'s colour', themed.length === 0, themed.join(' | '));

// ---- the states, and the real calls -------------------------------------------------------------
await state('idle');
await show('Jun');
const idle = await ev(`(() => { const c = document.querySelector('[data-composer]'); return { send: c.querySelector('[data-composer-send]')?.disabled, stop: Boolean(c.querySelector('[data-composer-stop]')), ctx: c.querySelector('[data-composer-context]').textContent.trim(), branch: c.querySelector('[data-composer-branch]').textContent.trim(), tip: c.querySelector('[data-composer-branch]').title, picker: c.querySelector('[data-model-picker] > button').innerText.replace(/\\s*\\n\\s*/g, ' ') }; })()`);
check('idle: Send is off, no Stop; the context is "31%" with its ring; the branch is named and its tooltip has the folder', idle.send === true && !idle.stop && idle.ctx === '31%' && idle.branch === 'feat/ACH-82-composer-footer-demo' && /^Branch feat\/ACH-82-composer-footer-demo, from main\. Folder: /.test(idle.tip) && idle.picker === 'Opus 5.5 Medium', JSON.stringify(idle));
await type(TYPED);
check('typing: Send is on and bright', await ev(`(() => { const s = document.querySelector('[data-composer-send]'); return s && !s.disabled && s.getAttribute('aria-label') === 'Send'; })()`));
await state('running');
check('typing while it works: Send queues the message, and there is no Stop', await ev(`(() => { const c = document.querySelector('[data-composer]'); return c.querySelector('[data-composer-send]')?.getAttribute('aria-label') === 'Queue message' && !c.querySelector('[data-composer-stop]'); })()`));
await type('');
const before = calls.length;
await ev(`document.querySelector('[data-composer-stop]').click()`);
await page.sleep(700);
check('running: Stop is there, and clicking it makes the real stop call', calls.slice(before).some(c => /^2\d\d stop/.test(c)), calls.slice(before).join(', '));

// ---- the folder's path stays reachable, for every kind of agent ----------------------------------
const paths = {};
for (const who of ['Jun', 'Solo', 'SuperAgent']) {
  await state('idle');
  await show(who);
  await ev(`document.querySelector('[data-composer] button[aria-label="Session actions"]').click()`);
  await page.sleep(350);
  paths[who] = await ev(`(document.querySelector('[data-composer-folder]')?.innerText ?? '').replace(/\\s*\\n\\s*/g, ' | ')`);
}
check('the folder\'s path is in the session menu for a branch agent, a one-project agent and the SuperAgent', /^Copy folder path \| ~\/worktrees\//.test(paths.Jun) && paths.Solo === 'Copy folder path | ~/agent-comms-harness' && /^Copy folder path \| ~\/\.podcode\/agents\/[0-9a-f-]+\/workspace$/.test(paths.SuperAgent), JSON.stringify(paths));

check('no page errors', page.errors.length === 0, page.errors.join('; '));
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
await page.close();
process.exit(failed ? 1 : 0);

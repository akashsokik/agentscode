// The demo's rules (ACH-98), on every scenario, dark and light: ACH-88's that apply here, and
// ACH-D134's own. First each rule is broken on purpose and must be caught (ALL-N16); then every rule
// must hold. Screen 06 (sidebar-literal, variant (a), drawn by hand) is shot but not held to the rules.
// node docs/demos/ACH-98/capture/check.mjs <dist>   (Chrome headless on port 9398, or CDP_PORT)
import path from 'node:path';
import { openApp } from './app.mjs';
import { SCENARIOS, show } from './scenarios.mjs';
import { MINI_NAME } from './fixture.mjs';

const page = await openApp(path.resolve(process.argv[2] ?? 'dist'));

const RULES = String.raw`
const MAC = ${JSON.stringify(MINI_NAME)};
const mine = () => [...document.querySelectorAll('[data-mention-picker], .ref-chip, [role="tooltip"], [data-agent-row]')];
const all = sel => mine().flatMap(r => [r, ...r.querySelectorAll(sel)]);
const where = el => el.tagName.toLowerCase() + '.' + String(el.className && el.className.baseVal === undefined ? el.className : '').trim().split(/\s+/).slice(0, 3).join('.');
function neutral(color) {
  const n = (color.match(/-?[\d.]+(e-?\d+)?/g) || []).map(Number);
  if (color.startsWith('rgb')) return Math.max(n[0], n[1], n[2]) - Math.min(n[0], n[1], n[2]) < 24;
  if (color.startsWith('oklab')) return Math.abs(n[1]) < 0.03 && Math.abs(n[2]) < 0.03;
  if (color.startsWith('oklch')) return n[1] < 0.03;
  if (color.startsWith('color(srgb')) return Math.max(n[0], n[1], n[2]) - Math.min(n[0], n[1], n[2]) < 0.1;
  return false;
}
const alpha = color => { const m = /\/\s*([\d.]+%?)\s*\)$/.exec(color) || /rgba\([^)]*,\s*([\d.]+)\)$/.exec(color); return m ? (m[1].endsWith('%') ? parseFloat(m[1]) / 100 : parseFloat(m[1])) : 1; };
// Every place an agent's name shows on these screens, as [surface, label, is it a paired Mac's agent (when known)].
function labels() {
  const out = [];
  for (const row of document.querySelectorAll('[data-mention-picker] [role="option"]')) {
    if (!row.querySelector('[data-agent-avatar], svg') || row.querySelector('.font-mono')) continue;
    const name = row.querySelector('span.truncate');
    if (name) out.push(['picker', name.textContent.trim(), null]);
  }
  for (const chip of document.querySelectorAll('[data-ref-kind="Agent"] .ref-chip-label')) out.push(['chip', chip.textContent.trim().replace(/^@/, ''), null]);
  for (const tab of document.querySelectorAll('[draggable="true"] button[aria-label]:not([aria-label^="Close "])')) out.push(['tab', tab.getAttribute('aria-label').replace(/, (pinned|needs you).*$/, ''), null]);
  for (const head of document.querySelectorAll('span.shrink-0.text-\\[13px\\].text-content')) {
    const pane = head.closest('[data-pane], section, main') || document;
    const folder = pane.querySelector('[data-composer-folder]')?.textContent || '';
    out.push(['header', head.textContent.trim(), folder.endsWith(' on ' + MAC)]);
  }
  for (const row of document.querySelectorAll('[data-agent-row] span.flex-1')) out.push(['sidebar', row.textContent.trim(), Boolean(row.closest('[data-machine-group]'))]);
  return out;
}
window.RULES = {
  'no shadows': () => all('*').filter(el => { const s = getComputedStyle(el); return s.boxShadow !== 'none' || s.textShadow !== 'none' || /drop-shadow/.test(s.filter); }).map(where),
  'no single-sided coloured border': () => all('*').filter(el => {
    const s = getComputedStyle(el);
    const sides = ['Top', 'Right', 'Bottom', 'Left'].filter(k => parseFloat(s['border' + k + 'Width']) > 0 && s['border' + k + 'Style'] !== 'none');
    return sides.length > 0 && sides.length < 4 && sides.some(k => !neutral(s['border' + k + 'Color']));
  }).map(where),
  'no shortcut hints': () => [...all('kbd').filter(el => el.tagName === 'KBD').map(where), ...mine().filter(r => /[⌘⇧⌥⌃]/.test(r.innerText)).map(where)],
  'sidebar agent rows are one 30px line': () => [...document.querySelectorAll('[data-agent-row]')].filter(row => {
    const name = row.querySelector('span.flex-1');
    return Math.round(row.getBoundingClientRect().height) !== 30 || name.getBoundingClientRect().height > 20;
  }).map(where),
  'no name is cut off': () => [
    ...[...document.querySelectorAll('[data-mention-picker] [role="option"] span.truncate, [data-agent-row] span.flex-1, .ref-chip-label')].filter(el => el.scrollWidth > el.clientWidth + 0.5).map(el => where(el) + ' "' + el.textContent.slice(0, 30) + '"'),
    ...[...document.querySelectorAll('.ref-chip')].filter(el => getComputedStyle(el).flexShrink !== '0').map(el => 'chip shrinks: ' + el.textContent),
  ],
  'the Mac is named on a clash, only on its own agent, in quiet words': async () => {
    const snap = await (await fetch('/api/__snapshot')).json();
    const count = {};
    for (const a of snap.agents) count[a.name.toLowerCase()] = (count[a.name.toLowerCase()] || 0) + 1;
    const out = [];
    const plainBySurface = {};
    for (const [surface, label, remote] of labels()) {
      const [base, mac] = label.split(' · ');
      const clash = count[base.toLowerCase()] > 1;
      if (mac && !clash) out.push(surface + ': "' + label + '" names a Mac with no clash');
      if (mac && mac !== MAC) out.push(surface + ': "' + label + '" is not the friendly name ' + MAC);
      // Variant (b), as the patch draws it: a paired Mac's agents sit under its row, which names it, and stay plain.
      if (surface === 'sidebar' && mac) out.push('sidebar: "' + label + '" repeats the Mac its row sits under');
      if (surface === 'header' && clash && remote && !mac) out.push('header: the Mac mini\'s ' + base + ' does not name its Mac');
      if (surface === 'header' && remote === false && mac) out.push('header: this Mac\'s ' + base + ' names a Mac');
      if (!mac && clash && surface !== 'sidebar') {
        const key = surface + ':' + base.toLowerCase();
        plainBySurface[key] = (plainBySurface[key] || 0) + 1;
        if (plainBySurface[key] > 1 && surface !== 'chip') out.push(surface + ': two plain "' + base + '"');
      }
    }
    // Chips: each @Ada resolved by id, so this Mac's is plain and the Mac mini's names it.
    const chips = [...document.querySelectorAll('[data-ref-kind="Agent"] .ref-chip-label')].map(c => c.textContent.trim());
    if (chips.length && chips.filter(c => /^@Ada$/.test(c)).length > 1) out.push('chips: both @Ada plain');
    for (const el of document.querySelectorAll('[data-name-machine]:not([data-by-hand])')) {
      const c = getComputedStyle(el).color;
      if (!neutral(c) || alpha(c) > 0.75) out.push('the Mac\'s name is not quiet: ' + c);
    }
    return out;
  },
};`;

const BREAK = {
  'no shadows': ['picker-all', `document.querySelector('[data-mention-picker]').style.boxShadow = '0 1px 3px #000'`],
  'no single-sided coloured border': ['message-chips', `(el => { el.style.setProperty('border', '0', 'important'); el.style.setProperty('border-left', '2px solid rgb(59,130,246)', 'important'); })(document.querySelector('.ref-chip'))`],
  'no shortcut hints': ['picker-clash', `document.querySelector('[data-mention-picker] [role="option"] span.truncate').insertAdjacentHTML('beforeend', '<kbd>⌘1</kbd>')`],
  'sidebar agent rows are one 30px line': ['sidebar-header', `document.querySelector('[data-agent-row]').style.height = '44px'`],
  'no name is cut off': ['message-chips', `(el => { el.style.maxWidth = '40px'; el.style.overflow = 'hidden'; el.style.textOverflow = 'ellipsis'; el.style.display = 'inline-block'; el.style.whiteSpace = 'nowrap'; })([...document.querySelectorAll('.ref-chip-label')][1])`],
  'the Mac is named on a clash, only on its own agent, in quiet words': [
    ['picker-all', `[...document.querySelectorAll('[data-mention-picker] [data-name-machine]')].find(s => s.closest('span.truncate').textContent.startsWith('Ada')).remove()`],
    ['no-clash', `document.querySelector('[data-mention-picker] [role="option"] span.truncate').insertAdjacentHTML('beforeend', '<span data-name-machine> · Mac mini</span>')`],
    ['sidebar-header', `document.querySelector('[data-pane-focused] [data-name-machine], span.shrink-0.text-\\\\[13px\\\\].text-content [data-name-machine]').remove()`],
    ['picker-clash', `document.querySelector('[data-name-machine]').style.color = 'rgb(59,130,246)'`],
  ],
};
const byId = Object.fromEntries(SCENARIOS.map(s => [s.id, s]));
const names = Object.keys(BREAK);
const held = SCENARIOS.filter(s => !s.compare);
const run = name => page.eval(`(async () => await window.RULES[${JSON.stringify(name)}]())()`);

let failed = 0;
console.log('Self-test: each rule must catch its own break');
for (const name of names) {
  const breaks = Array.isArray(BREAK[name][0]) ? BREAK[name] : [BREAK[name]];
  for (const [scenario, breakIt] of breaks) {
    await show(page, byId[scenario], 'dark');
    await page.eval(RULES);
    const before = await run(name);
    await page.eval(breakIt);
    await page.sleep(400);
    const found = await run(name);
    if (before.length || !found.length) failed++;
    console.log(`  ${before.length ? 'BROKEN BEFORE' : found.length ? 'caught' : 'MISSED'}  ${name}  (${scenario}${found.length ? `: ${found[0]}` : ''}${before.length ? `; before: ${before[0]}` : ''})`);
  }
}
for (const theme of ['dark', 'light']) {
  const fails = {};
  for (const s of held) {
    await show(page, s, theme);
    await page.eval(RULES);
    for (const name of names) {
      const found = await run(name);
      if (found.length) (fails[name] ??= []).push(`${s.id}: ${found.slice(0, 2).join('; ')}`);
    }
  }
  console.log(`${theme}: ${held.length} screens (variant (a), drawn by hand, is not held to the rules)`);
  for (const name of names) {
    if (fails[name]) failed++;
    console.log(`  ${fails[name] ? 'FAIL' : 'holds'}  ${name}${fails[name] ? `\n      ${fails[name].slice(0, 4).join('\n      ')}` : ''}`);
  }
}
console.log('page errors', JSON.stringify(page.errors));
await page.close();
console.log(failed || page.errors.length ? `FAILED (${failed})` : 'All rules hold, and each was shown to fail when broken.');
process.exit(failed || page.errors.length ? 1 : 0);

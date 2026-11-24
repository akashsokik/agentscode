// The demo's rules (ACH-96 S9.3), on every screen, dark and light. First each rule is broken on
// purpose and must be caught (ALL-N16); then every rule must hold.
// node docs/demos/ACH-96/capture/check.mjs <dist>   (Chrome headless on port 9396, or CDP_PORT)
import path from 'node:path';
import { openApp } from './app.mjs';
import { SCENARIOS, show } from './scenarios.mjs';

const page = await openApp(path.resolve(process.argv[2] ?? 'dist'));

const RULES = String.raw`
// The Mac mini's tab here, or (screen 07, the build only) this Mac's own tab a paired Mac drives.
const hostBar = () => [...document.querySelectorAll('div')].find(d => /took over this tab$/.test(d.querySelector(':scope > span.min-w-0')?.textContent?.trim() ?? ''));
const remotePane = () => document.querySelector('[data-remote-browser]')?.closest('section');
const pane = () => remotePane() ?? hostBar()?.closest('section');
const mine = () => [pane()].filter(Boolean);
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
const alpha = c => { const m = /\/\s*([\d.]+%?)\s*\)$/.exec(c) || /rgba\([^)]*,\s*([\d.]+)\)$/.exec(c); return m ? (m[1].endsWith('%') ? parseFloat(m[1]) / 100 : parseFloat(m[1])) : 1; };
const bar = () => pane()?.querySelector('[data-browser-note]')?.parentElement ?? [...(pane()?.querySelectorAll('div') ?? [])].find(d => /^(Take over|Hand back)$/.test(d.querySelector('button:last-child')?.textContent?.trim() ?? ''));
const driving = () => /Hand back/.test(bar()?.innerText ?? '');
window.RULES = {
  'no shadows': () => all('*').filter(el => { const s = getComputedStyle(el); return s.boxShadow !== 'none' || s.textShadow !== 'none' || /drop-shadow/.test(s.filter); }).map(where),
  'no single-sided coloured border': () => all('*').filter(el => {
    const s = getComputedStyle(el);
    const sides = ['Top', 'Right', 'Bottom', 'Left'].filter(k => parseFloat(s['border' + k + 'Width']) > 0 && s['border' + k + 'Style'] !== 'none');
    return sides.length > 0 && sides.length < 4 && sides.some(k => !neutral(s['border' + k + 'Color']));
  }).map(where),
  'no shortcut hints': () => [...all('kbd').filter(el => el.tagName === 'KBD').map(where), ...mine().filter(r => /[⌘⇧⌥⌃]/.test(r.innerText)).map(where)],
  'the driver bar is one quiet line': () => {
    const b = bar();
    if (!b) return [];
    const out = [];
    if (Math.round(b.getBoundingClientRect().height) !== 28) out.push('the bar is ' + Math.round(b.getBoundingClientRect().height) + 'px, not one 28px line');
    const note = b.querySelector('[data-browser-note]');
    if (note && (!neutral(getComputedStyle(note).color) || alpha(getComputedStyle(note).color) > 0.75)) out.push('its note is not quiet: ' + getComputedStyle(note).color);
    return out;
  },
  'the signed-in line shows whole, and only while you drive': () => {
    const b = bar();
    if (!b || !remotePane()) return [];
    const note = b.querySelector('[data-browser-note]');
    const says = note && /^Signed-in sessions on Mac mini are visible here\.$/.test(note.textContent.trim());
    if (driving() && !says) return ['driving without the signed-in line'];
    if (!driving() && says) return ['the signed-in line while only watching'];
    if (says && note.scrollWidth > note.clientWidth + 0.5) return ['the signed-in line is cut off'];
    return [];
  },
  'watching leaves the page alone; driving moves it': () => {
    const p = pane();
    if (!p || !bar()) return [];
    const address = p.querySelector('input[aria-label="Address"]');
    const nav = ['Back', 'Reload'].map(l => p.querySelector('button[aria-label="' + l + '"]'));
    const out = [];
    if (!driving() && (!address.readOnly || nav.some(b => b && !b.disabled))) out.push('watching, yet the address or navigation works');
    if (driving() && (address.readOnly || nav[1]?.disabled)) out.push('driving, yet the address or reload is held');
    return out;
  },
  'DevTools, errors and Open in your browser stay on that Mac': () => {
    const p = remotePane();
    if (!p) return [];
    return [...p.querySelectorAll('button')].filter(b => /DevTools|Open in your browser|\d+ errors?/.test((b.getAttribute('aria-label') ?? '') + ' ' + b.textContent)).map(b => 'offers ' + ((b.getAttribute('aria-label') || b.textContent).trim()));
  },
  'this Mac\'s own window says which Mac took its tab over, with Hand back': () => {
    if (window.__scenario !== 'host-window') return [];
    const b = hostBar();
    if (!b) return ['no driver bar names the Mac that took the tab over'];
    const out = [];
    if (b.querySelector(':scope > span.min-w-0').textContent.trim() !== 'M3 laptop took over this tab') out.push('it reads: ' + b.textContent);
    if (b.querySelector('button:last-child')?.textContent.trim() !== 'Hand back') out.push('no Hand back');
    return out;
  },
};`;

const BREAK = {
  'no shadows': ['view', `document.querySelector('[data-remote-browser]').style.boxShadow = '0 1px 3px #000'`],
  'no single-sided coloured border': ['view', `(el => { el.style.setProperty('border-left', '2px solid rgb(59,130,246)', 'important'); })(document.querySelector('[data-remote-browser]'))`],
  'no shortcut hints': ['view', `document.querySelector('[data-remote-browser]').insertAdjacentHTML('beforeend', '<kbd>⌘L</kbd>')`],
  'the driver bar is one quiet line': [
    ['screenshots', `document.querySelector('[data-browser-note]').style.color = 'rgb(220,38,38)'`],
    ['take-over', `document.querySelector('[data-browser-note]').parentElement.style.height = '44px'`],
  ],
  'the signed-in line shows whole, and only while you drive': [
    ['take-over', `document.querySelector('[data-browser-note]').remove()`],
    ['take-over', `(n => { n.style.display = 'inline-block'; n.style.width = '60px'; n.style.overflow = 'hidden'; n.style.whiteSpace = 'nowrap'; })(document.querySelector('[data-browser-note]'))`],
  ],
  'watching leaves the page alone; driving moves it': ['view', `document.querySelector('[data-remote-browser]').closest('section').querySelector('input[aria-label="Address"]').readOnly = false`],
  'this Mac\'s own window says which Mac took its tab over, with Hand back': [
    ['host-window', `[...document.querySelectorAll('div')].find(d => /took over this tab$/.test(d.querySelector(':scope > span.min-w-0')?.textContent?.trim() ?? '')).querySelector(':scope > span.min-w-0').textContent = 'You have this tab. Ada waits until you hand it back.'`],
    ['host-window', `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Hand back').textContent = 'Take over'`],
  ],
  'DevTools, errors and Open in your browser stay on that Mac': ['view', `document.querySelector('[data-remote-browser]').closest('section').querySelector('button[aria-label="Back"]').insertAdjacentHTML('afterend', '<button aria-label="DevTools">D</button>')`],
};
const isDemo = async () => { await show(page, SCENARIOS[0], 'dark'); return page.eval(`typeof window.__remoteBrowser === 'function'`); };
const demo = await isDemo();
const screens = SCENARIOS.filter(s => !(demo && s.build));
const byId = Object.fromEntries(screens.map(s => [s.id, s]));
const showing = async (s, theme) => { await show(page, s, theme); await page.eval(`window.__scenario = ${JSON.stringify(s.id)}`); };
const names = Object.keys(BREAK);
const run = name => page.eval(`(async () => await window.RULES[${JSON.stringify(name)}]())()`);

let failed = 0;
console.log('Self-test: each rule must catch its own break');
for (const name of names) {
  const breaks = Array.isArray(BREAK[name][0]) ? BREAK[name] : [BREAK[name]];
  for (const [scenario, breakIt] of breaks) {
    if (!byId[scenario]) continue;
    await showing(byId[scenario], 'dark');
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
  for (const s of screens) {
    await showing(s, theme);
    await page.eval(RULES);
    for (const name of names) {
      const found = await run(name);
      if (found.length) (fails[name] ??= []).push(`${s.id}: ${found.slice(0, 2).join('; ')}`);
    }
  }
  console.log(`${theme}: ${screens.length} screens`);
  for (const name of names) {
    if (fails[name]) failed++;
    console.log(`  ${fails[name] ? 'FAIL' : 'holds'}  ${name}${fails[name] ? `\n      ${fails[name].slice(0, 4).join('\n      ')}` : ''}`);
  }
}
console.log('page errors', JSON.stringify(page.errors));
await page.close();
console.log(failed || page.errors.length ? `FAILED (${failed})` : 'All rules hold, and each was shown to fail when broken.');
process.exit(failed || page.errors.length ? 1 : 0);

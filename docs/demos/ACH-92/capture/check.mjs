// The demo's rules (ACH-92): ACH-88's, ported, and this flow's own, on every scenario, dark and
// light. First each rule is broken on purpose and must be caught (ALL-N16); then every rule must hold.
// node docs/demos/ACH-92/capture/check.mjs <dist>   (Chrome headless on port 9392, or CDP_PORT)
import path from 'node:path';
import { openApp } from './app.mjs';
import { SCENARIOS, show } from './scenarios.mjs';
import { MINI_HOME, MINI_NAME } from './fixture.mjs';

const page = await openApp(path.resolve(process.argv[2] ?? 'dist'));

// The surfaces this work changes: New agent and Add project, their lists, the agent menu, the Mac's section.
const RULES = String.raw`
const MINI = ${JSON.stringify(MINI_NAME)};
const mine = () => [...document.querySelectorAll('[role="dialog"], [role="menu"], [role="listbox"], section[aria-label="' + MINI + '"]')];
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
const dialog = title => [...document.querySelectorAll('[role="dialog"]')].find(d => d.querySelector('h2')?.textContent.startsWith(title));
const lines = el => el.innerText.split('\n').map(s => s.trim()).filter(Boolean);
const machineOf = d => d?.querySelector('button[aria-label^="Machine:"]')?.getAttribute('aria-label').slice('Machine: '.length);
// Every row New agent has on this Mac; with a paired Mac chosen it must have them all (ACH-D128).
// Own git worktree and Branch depend on the start folder, Reasoning effort on the model: as on this Mac.
const LOCAL_ROWS = ['Agent', 'Name', 'Avatar', 'Machine', 'Projects', 'Engine', 'Role', 'Model and access', 'Model', 'Access', 'Workspace', 'Load my MCP servers', 'Soul', 'First task'];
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
  'machine words are quiet': () => [...document.querySelectorAll('[data-machine-words]')].filter(el => el.children.length || !neutral(getComputedStyle(el).color)).map(where),
  'no text is cut off': () => all('*').filter(el => !el.matches('input') && getComputedStyle(el).textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 0.5 && el.closest('[role="dialog"], [role="listbox"], [role="menu"]')).map(el => where(el) + ' "' + el.textContent.slice(0, 30) + '"'),
  'New agent on a paired Mac has every row it has here': () => {
    const d = dialog('New agent');
    if (!d || !machineOf(d) || machineOf(d) === 'This Mac') return [];
    const have = new Set(lines(d));
    return LOCAL_ROWS.filter(label => !have.has(label)).map(label => 'no ' + label + ' row on ' + machineOf(d));
  },
  'a Mac that cannot take an agent is not offered, and Create waits': () => {
    const out = [];
    const list = document.querySelector('[role="listbox"][aria-label="Machine"]');
    for (const o of list ? list.querySelectorAll('[role="option"]') : []) {
      const words = o.innerText.split('\n').map(s => s.trim()).filter(Boolean);
      const hint = words.length > 1 ? words[words.length - 1] : null;
      const off = o.disabled || o.getAttribute('aria-disabled') === 'true';
      if (hint && !off && o.getAttribute('aria-selected') !== 'true') out.push(words[0] + ' (' + hint + ') can be picked');
      if (!hint && off) out.push(words[0] + ' is disabled with no word why');
    }
    const d = dialog('New agent');
    const create = d && [...d.querySelectorAll('button')].find(b => /^(Create agent|Creating…)$/.test(b.textContent.trim()));
    const away = d && / is (unreachable|connecting|revoked|blocked|update needed)\.|needs a newer PodCode/.test(d.innerText);
    if (create && away && !create.disabled) out.push('Create agent enabled while ' + machineOf(d) + ' cannot take it');
    const section = document.querySelector('section[aria-label="' + MINI + '"]');
    if (section?.querySelector('[data-machine-words]') && section.querySelector('button[aria-label^="New agent on"]')) out.push('the section offers New agent while ' + section.querySelector('[data-machine-words]').textContent);
    return out;
  },
  'the projects listed are that Mac\'s': () => {
    const d = dialog('New agent');
    const list = d?.querySelector('[role="listbox"][aria-label="Projects"]');
    if (!list) return [];
    const there = machineOf(d) ?? 'This Mac';
    const names = [...list.querySelectorAll('[role="option"]')].map(o => o.innerText.split('\n')[0].trim());
    const expected = there === MINI ? ['agent-comms-harness', 'notes-app', 'orca-site', 'scratch'] : ['agent-comms-harness', 'podcode-site'];
    const add = there === MINI ? 'Add project on ' + MINI + '…' : 'Add project…';
    return names.filter(n => n !== add && !expected.includes(n)).map(n => n + ' listed on ' + there).concat(names.includes(add) ? [] : ['no "' + add + '" row']);
  },
  'a paired Mac\'s folders: its home, folders only, none created': () => {
    const d = dialog('Add project on ');
    if (!d) return [];
    const out = [];
    if (/Create this folder/.test(d.innerText)) out.push('offers Create this folder');
    if (d.querySelector('svg.text-accent')) out.push('marks a folder as a code project');
    const at = d.querySelector('input[aria-label="Folder"]').value;
    if (at === ${JSON.stringify(MINI_HOME)} && /Up one folder/.test(d.innerText)) out.push('goes up from its home');
    const open = [...d.querySelectorAll('button')].find(b => b.textContent.trim() === 'Open this folder');
    if (/is not shared/.test(d.innerText) && !open?.disabled) out.push('Open this folder enabled on a refused folder');
    return out;
  },
  'a paired Mac\'s agent is removed like one here': () => {
    const out = [];
    const menu = document.querySelector('[role="menu"]');
    if (menu && menu.innerText.split('\n')[0].trim().toLowerCase() === 'hal' && ![...menu.querySelectorAll('[role="menuitem"]')].some(b => b.innerText.startsWith('Remove agent…'))) out.push('no Remove agent… in its menu');
    const d = dialog('Remove ');
    if (d) {
      const options = [...d.querySelectorAll('[role="radiogroup"][aria-label="Worktree"] [role="radio"]')];
      if (options.map(o => o.textContent.trim()).join(',') !== 'Keep,Remove,Discard') out.push('worktree choices: ' + options.map(o => o.textContent.trim()).join(','));
      if (options.find(o => o.getAttribute('aria-checked') === 'true')?.textContent.trim() !== 'Keep') out.push('the worktree choice does not start at Keep');
      if (![...d.querySelectorAll('button')].some(b => b.textContent.trim() === 'Remove agent')) out.push('no Remove agent button');
    }
    return out;
  },
};`;

const BREAK = {
  'no shadows': ['machine-list', `document.querySelector('[role="dialog"] button[aria-label^="Machine:"]').style.boxShadow = '0 1px 3px #000'`],
  'no single-sided coloured border': ['machine-projects', `(el => { el.style.setProperty('border-left', '2px solid rgb(59,130,246)', 'important'); el.style.setProperty('border-bottom-width', '0', 'important'); })(document.querySelector('[role="dialog"] .settings-row'))`],
  'no shortcut hints': ['add-folder', `document.querySelector('[role="dialog"] h2').insertAdjacentHTML('beforeend', '<kbd>⌘O</kbd>')`],
  'sidebar agent rows are one 30px line': ['sidebar', `document.querySelector('[data-agent-row]').style.height = '44px'`],
  'machine words are quiet': ['error-unreachable', `document.querySelector('[data-machine-words]').style.color = 'rgb(220,38,38)'`],
  'no text is cut off': ['machine-projects', `(el => { el.classList.add('truncate'); el.style.width = '20px'; el.style.display = 'block'; })(document.querySelector('[role="dialog"] h2'))`],
  'New agent on a paired Mac has every row it has here': ['no-project', `[...document.querySelectorAll('[role="dialog"] *')].find(el => el.children.length === 0 && el.textContent.trim() === 'Soul').closest('section, div.mb-6, div').remove()`],
  // Both: a Mac that is away offered in the list, and Create enabled while the chosen one is away.
  'a Mac that cannot take an agent is not offered, and Create waits': [
    ['machine-list', `(o => { o.disabled = false; o.removeAttribute('aria-disabled'); })([...document.querySelectorAll('[role="listbox"][aria-label="Machine"] [role="option"]')].find(o => o.innerText.includes('Den Mac mini')))`],
    ['error-unreachable', `[...document.querySelectorAll('[role="dialog"] button')].find(b => b.textContent.trim() === 'Create agent').disabled = false`],
  ],
  'the projects listed are that Mac\'s': ['machine-projects', `(l => l.insertAdjacentHTML('afterbegin', '<div role="option">podcode-site</div>'))(document.querySelector('[role="listbox"][aria-label="Projects"]'))`],
  'a paired Mac\'s folders: its home, folders only, none created': [
    ['add-folder', `document.querySelector('[role="dialog"] h2').closest('[role="dialog"]').insertAdjacentHTML('beforeend', '<button>Create this folder</button>')`],
    ['error-folder-refused', `[...document.querySelectorAll('[role="dialog"] button')].find(b => b.textContent.trim() === 'Open this folder').disabled = false`],
  ],
  'a paired Mac\'s agent is removed like one here': [
    ['agent-menu', `[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find(b => b.innerText.startsWith('Remove agent')).remove()`],
    ['remove-confirm', `(rs => { rs[0].setAttribute('aria-checked', 'false'); rs[2].setAttribute('aria-checked', 'true'); })(document.querySelectorAll('[role="radiogroup"][aria-label="Worktree"] [role="radio"]'))`],
  ],
};
const byId = Object.fromEntries(SCENARIOS.map(s => [s.id, s]));
const names = Object.keys(BREAK);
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
    await page.sleep(400); // let transitions (transition-colors) finish before reading computed styles
    const found = await run(name);
    if (before.length || !found.length) failed++;
    console.log(`  ${before.length ? 'BROKEN BEFORE' : found.length ? 'caught' : 'MISSED'}  ${name}  (${scenario}${found.length ? `: ${found[0]}` : ''}${before.length ? `; before: ${before[0]}` : ''})`);
  }
}
for (const theme of ['dark', 'light']) {
  const fails = {};
  for (const s of SCENARIOS) {
    await show(page, s, theme);
    await page.eval(RULES);
    for (const name of names) {
      const found = await run(name);
      if (found.length) (fails[name] ??= []).push(`${s.id}: ${found.slice(0, 2).join('; ')}`);
    }
  }
  console.log(`${theme}: ${SCENARIOS.length} screens`);
  for (const name of names) {
    if (fails[name]) failed++;
    console.log(`  ${fails[name] ? 'FAIL' : 'holds'}  ${name}${fails[name] ? `\n      ${fails[name].slice(0, 4).join('\n      ')}` : ''}`);
  }
}
console.log('page errors', JSON.stringify(page.errors));
await page.close();
console.log(failed || page.errors.length ? `FAILED (${failed})` : 'All rules hold, and each was shown to fail when broken.');
process.exit(failed || page.errors.length ? 1 : 0);

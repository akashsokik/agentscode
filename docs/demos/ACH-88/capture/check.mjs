// The ACH-86 demo's rules, on the real app (ACH-88): every scenario, dark and light. First each rule
// is broken on purpose and must be caught (ALL-N16); then every rule must hold.
// node docs/demos/ACH-88/capture/check.mjs <dist>   (Chrome headless on port 9388)
import path from 'node:path';
import { openApp } from './app.mjs';
import { SCENARIOS, show } from './scenarios.mjs';
import { LINK } from './fixture.mjs';

const page = await openApp(path.resolve(process.argv[2] ?? 'dist'));

// The surfaces this work owns: the Settings page, its dialogs, the Machines section (ACH-99: one row per machine, its agents under it), the composers.
const RULES = String.raw`
const mine = () => [...document.querySelectorAll('[role="region"][aria-label="Settings"], [role="dialog"], section[aria-label="Machines"], [data-composer]')];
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
  'the LAN note is quiet': () => {
    const row = document.getElementById('remote-address');
    const select = row?.querySelector('button[aria-label^="Address:"]');
    if (!row || !/LAN/.test(select?.getAttribute('aria-label') || '')) return [];
    const note = row.querySelector('p');
    return note.textContent === 'Traffic on your local network is not encrypted. Tailscale is recommended.' && neutral(getComputedStyle(note).color) && !note.querySelector('svg') ? [] : ['remote-address: the LAN note is not the quiet line'];
  },
  'gating: the laptop waits for the permission, the host never does': () => {
    const out = [];
    const state = document.querySelector('[data-permission-state]');
    const host = document.getElementById('remote-local-network');
    if (host) {
      if (host.querySelector('[data-permission-state], button')) out.push('host: the Local Network row has a state or a button');
      if (/waits for Local Network/.test(document.querySelector('[role="region"][aria-label="Settings"]').innerText)) out.push('host: something waits for the permission');
      const pair = [...document.querySelectorAll('button')].find(b => b.textContent.includes('Create pairing link'));
      const listening = /^On\. Paired devices reach/.test(document.querySelector('#remote-access p')?.textContent || '');
      if (pair && pair.disabled === listening) out.push('host: Create pairing link ' + (pair.disabled ? 'disabled while listening' : 'enabled while not listening'));
    }
    if (state) {
      // Only "Not allowed yet" gates; "Allowed" and "Can't check right now" let the user go on.
      const blocked = state.textContent === 'Not allowed yet';
      const waits = /waits for Local Network permission/.test(document.querySelector('[role="region"][aria-label="Settings"]').innerText);
      for (const b of document.querySelectorAll('[data-add-machine], [data-add-continue], [data-add-connect]')) {
        if (blocked && !b.disabled) out.push(where(b) + ' enabled while Not allowed yet');
      }
      const add = document.querySelector('[data-add-machine]');
      if (!blocked && add?.disabled) out.push('Add a machine disabled while ' + state.textContent);
      if (blocked !== waits) out.push(blocked ? 'no line says why it waits' : 'a line says it waits while ' + state.textContent);
      if (state.textContent !== 'Not allowed yet' && !neutral(getComputedStyle(state.closest('.settings-row').querySelector('p')).color)) out.push('the ' + state.textContent + ' line is not quiet');
    }
    return out;
  },
  'no text is cut off': () => all('*').filter(el => !el.matches('input') && getComputedStyle(el).textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 0.5 && el.closest('[role="region"][aria-label="Settings"], [role="dialog"]')).map(el => where(el) + ' "' + el.textContent.slice(0, 30) + '"'),
  'the code decodes to the link, shown whole, one Copy': async () => {
    const svg = document.querySelector('svg[data-qr]');
    if (!svg) return [];
    const img = new Image();
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(svg));
    await img.decode();
    const c = document.createElement('canvas'); c.width = c.height = 480;
    const g = c.getContext('2d'); g.imageSmoothingEnabled = false; g.drawImage(img, 0, 0, 480, 480);
    const found = await new BarcodeDetector({ formats: ['qr_code'] }).detect(c);
    const dialog = svg.closest('[role="dialog"]');
    const field = dialog.querySelector('[data-link-field]');
    const out = [];
    if (found[0]?.rawValue !== field.textContent.trim() || field.textContent.trim() !== ${JSON.stringify(LINK)}) out.push('decodes to ' + JSON.stringify(found[0]?.rawValue));
    if (field.scrollWidth > field.clientWidth) out.push('the link is cut off');
    const copies = [...dialog.querySelectorAll('button')].filter(b => /copy/i.test(b.textContent + ' ' + (b.getAttribute('aria-label') || '')));
    if (copies.length !== 1) out.push(copies.length + ' copy controls');
    return out;
  },
  'a remote pane is a local pane': () => {
    const composers = [...document.querySelectorAll('[data-composer]')];
    if (composers.length !== 2) return [];
    const shape = c => [...c.querySelectorAll('*')].filter(el => !el.closest('svg')).map(el => el.tagName + ' ' + (el.getAttribute('class') || ''));
    const [a, b] = composers.map(shape);
    const out = a.length !== b.length ? ['composers differ: ' + a.length + ' vs ' + b.length + ' elements'] : a.flatMap((x, i) => x === b[i] ? [] : ['composer element ' + i + ' differs']);
    if (!/ on Mac mini$/.test(composers[1].querySelector('[data-composer-folder]')?.textContent || '')) out.push('the remote folder word does not name the Mac');
    return out;
  },
};`;

const BREAK = {
  'no shadows': ['host-on', `document.querySelector('#remote-access button[role=switch]').style.boxShadow = '0 1px 3px #000'`],
  'no single-sided coloured border': ['host-on', `(el => { el.style.setProperty('border-left', '2px solid rgb(59,130,246)', 'important'); el.style.setProperty('border-bottom-width', '0', 'important'); })(document.getElementById('remote-access'))`],
  'no shortcut hints': ['host-on', `document.querySelector('[role="region"][aria-label="Settings"] h1').insertAdjacentHTML('beforeend', '<kbd>⌘,</kbd>')`],
  'sidebar agent rows are one 30px line': ['sidebar', `document.querySelector('[data-agent-row]').style.height = '44px'`],
  'machine words are quiet': ['unreachable', `document.querySelector('[data-machine-words]').style.color = 'rgb(220,38,38)'`],
  'the LAN note is quiet': ['host-on-lan', `document.querySelector('#remote-address p').classList.add('text-warning')`],
  // Both directions: blocked must gate, and unknown ("Can't check right now") must not.
  'gating: the laptop waits for the permission, the host never does': [['machines-blocked', `document.querySelector('[data-add-machine]').disabled = false`], ['machines-unknown', `document.querySelector('[data-add-machine]').disabled = true`]],
  'no text is cut off': ['machines', `(el => { el.classList.add('truncate'); el.style.width = '20px'; })(document.querySelector('[role="region"][aria-label="Settings"] h1'))`],
  'the code decodes to the link, shown whole, one Copy': ['host-pair', `document.querySelector('svg[data-qr] path').setAttribute('d', 'M4 4h1v1h-1z')`],
  'a remote pane is a local pane': ['pane-split', `document.querySelectorAll('[data-composer]')[1].querySelector('[data-composer-folder] span').textContent = 'agent-comms-harness'`],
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
    await page.eval(breakIt);
    await page.sleep(400); // let transitions (transition-colors) finish before reading computed styles
    const found = await run(name);
    if (!found.length) failed++;
    console.log(`  ${found.length ? 'caught' : 'MISSED'}  ${name}${found.length ? `  (${scenario}: ${found[0]})` : `  (${scenario})`}`);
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
console.log(failed || page.errors.length ? `FAILED (${failed})` : 'All rules hold on the real app, and each was shown to fail when broken.');
process.exit(failed || page.errors.length ? 1 : 0);

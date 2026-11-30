// The bot heads (ACH-121, ACH-D158): twelve dot-matrix heads of our own in Codync's lighting, the
// vivid palette, faces made of gaps, and no two agents alike.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  agentLook, AVATAR_COLORS, AVATAR_FILL, AVATAR_HEAD, AVATAR_HEADS, avatarMarkup, avatarParts, isSuperPair, lookFromId, moodLids, SUPER_LOOK,
  type AvatarHead, type AvatarLook, type AvatarPart,
} from '../shared/avatar.ts';
import { AVATAR_MASKS, avatarBot, cellDot, OPACITY_STEP } from '../shared/avatarBots.ts';

const read = (path: string) => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const demo = JSON.parse(read('./fixtures/avatar-bots-v2.json')) as { headOf: Record<string, string>; vivid: Record<string, string>; cells: Record<string, [number, number, number, number, number][]> };
const cells = (head: AvatarHead, c: string) => AVATAR_MASKS[head].flatMap((row, j) => [...row].flatMap((ch, i) => (ch === c ? [[i, j] as [number, number]] : [])));

test('the heads, the light and the palette are the approved demo\'s (demo/avatar-bots 192084f)', () => {
  assert.deepEqual(Object.keys(demo.cells).sort(), [...AVATAR_HEADS].sort());
  for (const head of AVATAR_HEADS) {
    const dots = cells(head, '#');
    assert.deepEqual(dots.map(([i, j]) => `${i},${j}`).sort(), demo.cells[head].map(([i, j]) => `${i},${j}`).sort(), `${head}: the same dots`);
    for (const [i, j, r, base, lit] of demo.cells[head]) assert.deepEqual(cellDot(i, j), [r, base, lit], `${head} ${i},${j}: the same light`);
  }
  assert.deepEqual(AVATAR_HEAD, demo.headOf, 'each shape draws the same head');
  assert.deepEqual(AVATAR_FILL, Object.fromEntries(AVATAR_COLORS.map(c => [c, demo.vivid[c]])), 'the vivid palette, all eighteen');
});

test('every head is a 9 x 9 mask with a face of gaps inside it, and no two read alike', () => {
  for (const head of AVATAR_HEADS) {
    const mask = AVATAR_MASKS[head];
    assert.equal(mask.length, 9, head);
    for (const row of mask) assert.match(row, /^[#o.]{9}$/, head);
    const face = cells(head, 'o');
    assert.ok(face.length >= 4, `${head} has a face`);
    for (const [i, j] of face) {
      for (const [x, y] of [[i - 1, j], [i + 1, j], [i, j - 1], [i, j + 1]]) assert.ok('#o'.includes(mask[y]?.[x] ?? '.'), `${head}: the gap at ${i},${j} is closed in`);
    }
    // Two eyes two dots tall, or the Visor's slot.
    const sides = avatarBot(head).lids.map(l => l[5]);
    if (head === 'visor') assert.ok(sides.every(s => s === 'slot'));
    else assert.deepEqual(sides.filter(s => s === 'top').length, 2, `${head}: two eyes`), assert.deepEqual(sides.filter(s => s === 'bottom').length, 2);
  }
  for (let a = 0; a < AVATAR_HEADS.length; a++) for (let b = a + 1; b < AVATAR_HEADS.length; b++) {
    const [x, y] = [AVATAR_MASKS[AVATAR_HEADS[a]].join(''), AVATAR_MASKS[AVATAR_HEADS[b]].join('')];
    // Outline and face together: the Visor is the Round's outline with a slot for a face.
    const differ = [...x].filter((c, k) => c !== y[k]).length;
    assert.ok(differ >= 6, `${AVATAR_HEADS[a]} and ${AVATAR_HEADS[b]} differ by ${differ} cells`);
  }
});

test('the light: full colour at the upper left fading to ink at the lower right, the dots shrinking and the ink thinning with it', () => {
  const [r, base, lit] = cellDot(2, 2);
  assert.ok(r === 0.4 && base === 0.8 && lit > 0.98, 'the dot nearest the light: full size, full ink, near full colour');
  assert.equal(cellDot(8, 8)[2], 0, 'no colour at the far corner');
  for (let j = 0; j < 9; j++) for (let i = 0; i < 9; i++) {
    const [r, base, lit] = cellDot(i, j);
    assert.ok(r >= 0.316 && r <= 0.4 && base >= 0.52 && base <= 0.8 && lit >= 0 && lit <= 1, `${i},${j}`);
    if (i < 8) assert.ok(cellDot(i + 1, j)[2] <= lit + 1e-9 || i < 2, 'fades to the right of the light');
  }
});

test('a head draws as one path per opacity: every dot once in ink, the lit ones once in colour, the gaps as lids', () => {
  const circles = (d: string) => d.match(/M/g)?.length ?? 0;
  for (const head of AVATAR_HEADS) {
    const bot = avatarBot(head);
    const dots = cells(head, '#');
    assert.equal(bot.ink.reduce((n, [, d]) => n + circles(d), 0), dots.length, `${head}: ink`);
    const lit = dots.filter(([i, j]) => Math.round(cellDot(i, j)[2] / OPACITY_STEP) > 0).length;
    assert.equal(bot.colour.reduce((n, [, d]) => n + circles(d), 0), lit, `${head}: colour`);
    assert.equal(bot.lids.length, cells(head, 'o').length, `${head}: lids`);
    for (const [opacity] of [...bot.ink, ...bot.colour]) assert.ok(opacity > 0 && opacity <= 1 && Math.abs(opacity / OPACITY_STEP - Math.round(opacity / OPACITY_STEP)) < 1e-9, `${head}: opacity in steps of ${OPACITY_STEP}`);
    assert.ok(bot.ink.length + bot.colour.length <= 30, `${head}: a few paths, not a circle each`);
    assert.equal(avatarBot(head), avatarBot(head), 'built once');
  }
});

test('the dot parts: ink under colour under the lids, the agent\'s colour on top, the SuperAgent in ink', () => {
  const look: AvatarLook = { shape: 'tile', color: 'mint', eyes: 'round' };
  const parts = avatarParts(look, 'calm', false);
  const order = parts.map(p => (p.kind === 'dots' ? p.layer : p.kind));
  assert.deepEqual([...new Set(order)], ['ink', 'colour', 'lid'], 'ink discs, then colour discs, then the lids');
  assert.ok(parts.every(p => p.kind === 'dots' || p.kind === 'lid'), 'no body or pills: a bot head');
  for (const p of parts) {
    if (p.kind === 'dots') assert.equal(p.fill, p.layer === 'ink' ? 'var(--color-content)' : AVATAR_FILL.mint);
    if (p.kind === 'lid') assert.ok(p.fill === AVATAR_FILL.mint && p.ink === 'var(--color-content)');
  }
  assert.ok(avatarParts(SUPER_LOOK, 'calm', false).every(p => p.fill === 'var(--color-content)'), 'the SuperAgent\'s head in ink, as its Block was (ACH-D60)');
  assert.equal(AVATAR_HEAD[SUPER_LOOK.shape], 'square', 'its own shape, the Block, as a head (ACH-D158)');
  // The moods only show lids; they draw nothing else.
  for (const mood of ['calm', 'busy', 'waiting', 'down'] as const) assert.deepEqual(avatarParts(look, mood, false), parts);
});

test('moods are lids: waiting shows the lower ones (eyes up), a failed turn the upper ones (eyes down), a blink all', () => {
  assert.equal(moodLids('calm'), null);
  assert.equal(moodLids('busy'), null);
  assert.equal(moodLids('waiting'), 'bottom');
  assert.equal(moodLids('down'), 'top');
  const look: AvatarLook = { shape: 'disc', color: 'teal', eyes: 'round' };
  const lids = (svg: string) => svg.match(/class="avatar-lid"/g)?.length ?? 0;
  assert.equal(lids(avatarMarkup(look, 'calm', 40, { still: true })), 0, 'still and calm: the gaps open');
  assert.equal(lids(avatarMarkup(look, 'waiting', 40, { still: true })), 2);
  assert.equal(lids(avatarMarkup(look, 'down', 40, { still: true })), 2);
  const live = avatarMarkup(look, 'calm', 40, { live: true, seed: 'x' });
  assert.match(live, /<g class="avatar-blink">(<g class="avatar-lid">.*?<\/g>){4}<\/g><g class="avatar-lids-top">(<g class="avatar-lid">.*?<\/g>){2}<\/g><g class="avatar-lids-bottom">/, 'live: the blink, top and bottom groups the CSS works');
  assert.doesNotMatch(avatarMarkup(look, 'calm', 40, { still: true }), /var\(|Gradient|filter|stroke|shadow/, 'outside the app: plain colours, flat');
});

test('the CSS: a blink in the same 70 s loop, the moods hold under Reduce motion (ACH-D154), only the blink stops', () => {
  const css = read('../web/styles.css');
  assert.match(css, /\.avatar-bot \.avatar-blink,\s*\.avatar-bot \.avatar-lids-top,\s*\.avatar-bot \.avatar-lids-bottom \{\s*opacity: 0;/);
  assert.match(css, /\.avatar-live\.avatar-bot \.avatar-blink \{\s*animation: avatar-lid-blink 70s infinite;/);
  assert.match(css, /\.avatar-bot\[data-avatar-mood='waiting'\] \.avatar-lids-bottom \{\s*opacity: 1;/);
  assert.match(css, /\.avatar-bot\[data-avatar-mood='down'\] \.avatar-lids-top \{\s*opacity: 1;/);
  const start = css.indexOf('@media (prefers-reduced-motion: reduce) {\n  .avatar-live .avatar-eye,');
  assert.ok(start >= 0, 'the avatars\' Reduce motion block');
  const reduced = css.slice(start, css.indexOf('\n}\n', start) + 3);
  assert.match(reduced, /\.avatar-live\.avatar-bot \.avatar-blink \{\s*animation: none;/, 'Reduce motion stops the blink');
  assert.doesNotMatch(reduced, /avatar-lids-(top|bottom)/, 'and leaves the moods');
});

test('no two agents look alike: the team\'s looks (2026-11-30) are all different heads or colours, none the SuperAgent\'s', () => {
  // The looks stored for the team on 2026-11-30 (the demo's), and the SuperAgent.
  const team: [string, AvatarLook][] = [
    ['Fen', { shape: 'arch', color: 'orange', eyes: 'tall' }], ['Ada', { shape: 'disc', color: 'amber', eyes: 'wide' }],
    ['Rhea', { shape: 'pentagon', color: 'slate', eyes: 'wide' }], ['Bo', { shape: 'dome', color: 'green', eyes: 'wide' }],
    ['Cy', { shape: 'bucket', color: 'olive', eyes: 'wide' }], ['Gus', { shape: 'pick', color: 'sky', eyes: 'wide' }],
    ['Ivy', { shape: 'slice', color: 'indigo', eyes: 'round' }], ['Eli', { shape: 'bean', color: 'rose', eyes: 'wide' }],
    ['Jun', { shape: 'slice', color: 'olive', eyes: 'wide' }], ['Dee', { shape: 'almond', color: 'coral', eyes: 'round' }],
    ['Hal', { shape: 'kite', color: 'plum', eyes: 'wide' }], ['Kai', { shape: 'tile', color: 'teal', eyes: 'wide' }],
    ['Lux', { shape: 'pick', color: 'rose', eyes: 'wide' }], ['Mo', { shape: 'bean', color: 'amber', eyes: 'wide' }],
    ['Nia', { shape: 'arch', color: 'slate', eyes: 'wide' }], ['Oz', { shape: 'almond', color: 'orange', eyes: 'tall' }],
  ];
  const keys = [...team.map(([, l]) => `${AVATAR_HEAD[l.shape]}:${l.color}`), `${AVATAR_HEAD[SUPER_LOOK.shape]}:${SUPER_LOOK.color}`];
  assert.equal(new Set(keys).size, 17, 'seventeen heads and colours, all different');
  for (const [name, look] of team) assert.ok(!isSuperPair(look), `${name} is not the SuperAgent's look`);
});

test('no agent is drawn as the SuperAgent: a violet Bucket (from an id, or stored before) or an old Block draws as the Bucket in indigo', () => {
  for (let i = 0; i < 5000; i++) {
    const look = agentLook({ id: `agent-${i}-${(i * 7919).toString(36)}` });
    assert.ok(!isSuperPair(look), `agent-${i}: ${look.shape} ${look.color}`);
  }
  assert.ok(Array.from({ length: 5000 }, (_, i) => lookFromId(`agent-${i}-${(i * 7919).toString(36)}`)).some(isSuperPair), 'ids do give that look, so the guard is needed');
  assert.deepEqual(agentLook({ id: 'x', avatar: { shape: 'bucket', color: 'violet', eyes: 'tall' } }), { shape: 'bucket', color: 'indigo', eyes: 'tall' });
  assert.deepEqual(agentLook({ id: 'x', avatar: { shape: 'block', color: 'teal', eyes: 'wide' } }), { shape: 'bucket', color: 'teal', eyes: 'wide' });
  assert.deepEqual(agentLook({ id: 'x', avatar: { shape: 'bucket', color: 'teal', eyes: 'wide' } }), { shape: 'bucket', color: 'teal', eyes: 'wide' }, 'any other look is drawn as it is');
  assert.deepEqual(agentLook({ id: 'x', role: 'super' }), SUPER_LOOK);
});

test('the eighteen colours stay apart: no two closer than 0.08 in OKLab', () => {
  const lab = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map(k => { const c = parseInt(hex.slice(k, k + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
  };
  let closest = Infinity;
  for (let a = 0; a < AVATAR_COLORS.length; a++) for (let b = a + 1; b < AVATAR_COLORS.length; b++) {
    const [x, y] = [lab(AVATAR_FILL[AVATAR_COLORS[a]]), lab(AVATAR_FILL[AVATAR_COLORS[b]])];
    closest = Math.min(closest, Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]));
  }
  assert.ok(closest >= 0.08, `closest pair ${closest.toFixed(3)}`);
});

test('every avatar in the app draws a bot head through AvatarGlyph; the logo, tray and notification icon draw PodCode\'s logo (shared/logo.ts)', () => {
  const glyph = read('../web/ui/Avatar.tsx');
  assert.match(glyph, /if \(!alwaysInk\) return <BotGlyph parts=\{parts\} mood=\{mood\} seed=\{seed\} className=\{className\} animate=\{animate\} \/>;/);
  assert.match(glyph, /className=\{`avatar avatar-bot shrink-0 select-none \$\{animate \? 'avatar-live' : ''\} \$\{className\}`\}/);
  assert.match(glyph, /<g className="avatar-blink">/);
  // The logo, the tray and the notification icon draw PodCode's logo (shared/logo.ts, ACH-D161), not an avatar.
  assert.match(read('../web/ui/BrandMark.tsx'), /logoSolidPath\(\)/, 'the logo');
  assert.match(read('../electron/trayMark.ts'), /logoCells\(\)/, 'the tray');
  assert.equal(avatarParts(SUPER_LOOK, 'calm', true, { mark: true }).filter((p: AvatarPart) => p.kind === 'eye').length, 2, 'the mark (the style before, the gallery draws it) keeps its two pills');
  assert.match(read('../web/super.ts'), /logoMark\(64, LEAD_INK_LIGHT\.body\)/, 'the notification icon');
  // The picker: a head and a colour (eighteen), no eyes (the face is the head's).
  const picker = read('../web/dialogs/AvatarPicker.tsx');
  assert.match(picker, /aria-label="Head"[\s\S]*CHOOSABLE_SHAPES\.map/);
  assert.match(picker, /AVATAR_COLORS\.map\(color =>/);
  assert.doesNotMatch(picker, /aria-label="Eyes"/);
  // The Home crew sits side by side: overlapping dot grids would merge.
  const home = read('../web/panes/HomePane.tsx');
  assert.equal(home.match(/className="mx-px size-(\[34px\]|10)"/g)?.length, 3);
  assert.doesNotMatch(home, /-mx-\[3px\]/);
});
